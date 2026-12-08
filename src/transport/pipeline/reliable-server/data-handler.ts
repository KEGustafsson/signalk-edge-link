"use strict";

/**
 * Signal K Edge Link - Reliable Server Pipeline: DATA packet handling
 *
 * Decrypt → decompress → sequence-track → decode → dispatch for DATA (0x05)
 * packets, including per-session rate limiting, duplicate-ACK reflection, and
 * packet-loss window accounting.
 *
 * @module transport/pipeline/reliable-server/data-handler
 */

import { decryptBinary } from "../../../codec/crypto";
import { decodeDelta } from "../../../codec/path-dictionary";
import {
  decompressForParse,
  PayloadTooLargeError,
  safeMsgpackDecode
} from "../../../codec/safe-decode";
import { sanitizeDeltaForSignalK } from "../../../codec/delta-sanitizer";
import { createValueDedupState, undedupDelta } from "../../../codec/value-dedup";
import { isCompactDeltaArray, decodeCompactDeltaArray } from "../../../codec/compact-delta";
import { handleMessageBySource, normalizeDeltaSourceRefs } from "../../../codec/source-dispatch";
import { ParsedPacket } from "../../../codec/packet-codec";
import {
  buildSessionAck,
  getOrCreateSession,
  recordDataReceipt,
  sendUDP,
  sendFullStatusRequest,
  udpPacketRateLimited
} from "./sessions";
import { ingestRemoteTelemetry } from "./telemetry";
import { fleetOriginRejected } from "./fleet";
import { noteUplink } from "./fleet-relay";
import type { ServerContext, ClientSession } from "./context";
import type { Delta } from "../../../foundation/types";

import { MAX_PARSE_PAYLOAD_SIZE, MAX_DELTAS_PER_PACKET } from "../../../foundation/constants";

import { getReplayGuard, handshakedPeerAddress } from "./context";

import { serialAhead as isAhead } from "../../../foundation/serial";

/** Minimum spacing of FULL_STATUS_REQUESTs caused by an unusable dedup baseline. */
const DEDUP_RESYNC_REQUEST_INTERVAL_MS = 30_000;

/**
 * Send an immediate ACK in response to a duplicate DATA packet so the client
 * stops retransmitting without waiting for the next periodic ACK tick.
 */
async function ackDuplicate(
  ctx: ServerContext,
  session: ClientSession,
  rinfo: { address: string; port: number }
): Promise<void> {
  const { app, metrics } = ctx;
  const currentExpected = session.sequenceTracker.expectedSeq! >>> 0;
  const ackSeq = (currentExpected - 1) >>> 0;
  try {
    const ackPacket = buildSessionAck(ctx, session, ackSeq);
    await sendUDP(ctx, ackPacket, { address: rinfo.address, port: rinfo.port });
    session.lastAckSeq = ackSeq;
    session.lastAckSentAt = Date.now();
    metrics.acksSent = (metrics.acksSent ?? 0) + 1;
    app.debug(`Sent immediate ACK on duplicate to ${session.key}: seq=${ackSeq}`);
  } catch (ackErr: unknown) {
    app.error(
      `Failed to send immediate ACK to ${session.key}: ${ackErr instanceof Error ? ackErr.message : String(ackErr)}`
    );
  }
}

/** Update a session's packet-loss window for a freshly-accepted DATA seq. */
function updateLossWindow(
  ctx: ServerContext,
  session: ClientSession,
  dataSeq: number,
  resynced: boolean
): void {
  if (resynced || session.lossBaseSeq === null) {
    session.lossBaseSeq = dataSeq;
    session.lossHighestSeq = dataSeq;
    session.lossReceivedCount = 1;
    session.lastLossExpected = 0;
    session.lastLossReceived = 0;
    ctx.app.debug(`v2 sequence resync at seq=${dataSeq} for ${session.key}`);
  } else {
    session.lossReceivedCount++;
    if (isAhead(dataSeq, session.lossHighestSeq ?? 0)) {
      session.lossHighestSeq = dataSeq;
    }
  }
}

/** Decode the decompressed DATA payload into an array of deltas. */
function decodeDeltas(ctx: ServerContext, jsonContent: unknown): Delta[] {
  if (isCompactDeltaArray(jsonContent)) {
    return decodeCompactDeltaArray(jsonContent);
  }
  if (Array.isArray(jsonContent)) {
    return jsonContent as Delta[];
  }
  if (Array.isArray((jsonContent as Delta).updates)) {
    return [jsonContent as Delta];
  }
  return Object.values(jsonContent as Record<string, Delta>);
}

/** Upsert a delta into the source registry under a stable source-client id. */
function upsertSourceRegistry(
  ctx: ServerContext,
  deltaMessage: Delta,
  session: ClientSession | null
): void {
  const { state } = ctx;
  if (!state.sourceRegistry || typeof state.sourceRegistry.upsertFromDelta !== "function") {
    return;
  }
  const deltaRecord = deltaMessage as unknown as Record<string, unknown>;
  const deltaSourceInstanceId =
    typeof deltaRecord.sourceClientInstanceId === "string"
      ? (deltaRecord.sourceClientInstanceId as string) || null
      : null;
  const stableSourceClientId =
    (session && (session.sourceClientInstanceId || session.clientId)) ||
    deltaSourceInstanceId ||
    "unknown";
  state.sourceRegistry.upsertFromDelta(deltaMessage, stableSourceClientId);
}

/**
 * Count values whose path is still a number after path-dictionary decoding:
 * the sender's dictionary has an ID this one lacks. Sanitize drops them.
 */
function countUnknownPathIds(ctx: ServerContext, delta: Delta): void {
  if (!Array.isArray(delta.updates)) {
    return;
  }
  let unknown = 0;
  for (const update of delta.updates) {
    if (!update || !Array.isArray(update.values)) {
      continue;
    }
    for (const value of update.values) {
      if (value && typeof (value as { path?: unknown }).path === "number") {
        unknown++;
      }
    }
  }
  if (unknown > 0) {
    ctx.metrics.unknownPathIdValues = (ctx.metrics.unknownPathIdValues ?? 0) + unknown;
  }
}

/** Process a single decoded delta: dedup-expand, sanitize, ingest, dispatch. */
function processDelta(
  ctx: ServerContext,
  rawDelta: Delta,
  index: number,
  session: ClientSession | null,
  decompressedLength: number,
  totalDeltas: number,
  dataSeq: number,
  onMissingBaseline?: () => void
): void {
  const { app, trackPathStats, metrics } = ctx;
  let deltaMessage: Delta | null | undefined = rawDelta;

  if (deltaMessage === null || deltaMessage === undefined) {
    app.debug(`v2 skipping null delta at index ${index}`);
    return;
  }

  deltaMessage = decodeDelta(deltaMessage);

  if (deltaMessage === null || deltaMessage === undefined) {
    app.debug(`v2 skipping null delta after decoding at index ${index}`);
    return;
  }
  countUnknownPathIds(ctx, deltaMessage);

  // Expand same-as-last sentinels using the per-session cache.
  if (session) {
    if (!session.valueDedupState) {
      session.valueDedupState = createValueDedupState();
    }
    // Pass the DATA sequence so a reordered older packet cannot roll the
    // receive cache backwards: payloads are dispatched in arrival order, and a
    // cache left holding a superseded value expands every later sentinel to it.
    // The tracker lets a sentinel be refused when a packet between the cached
    // value and this one is missing: that packet may have changed the value.
    deltaMessage = undedupDelta(
      deltaMessage,
      session.valueDedupState,
      dataSeq,
      onMissingBaseline,
      session.sequenceTracker
    );
  }

  const sanitizedDelta = sanitizeDeltaForSignalK(deltaMessage);
  if (sanitizedDelta === null) {
    app.debug(`v2 skipping delta with no valid Signal K values at index ${index}`);
    return;
  }
  deltaMessage = sanitizedDelta;
  deltaMessage = normalizeDeltaSourceRefs(deltaMessage);

  // Fleet origin authority: another member's vessel enters only from that member.
  if (fleetOriginRejected(ctx, deltaMessage, session)) {
    return;
  }
  // Before dispatch: dispatch fans the delta out to the fleet synchronously.
  noteUplink(ctx, session, deltaMessage.context);

  ingestRemoteTelemetry(ctx, deltaMessage, session);
  if (!Array.isArray(deltaMessage.updates) || deltaMessage.updates.length === 0) {
    return;
  }
  upsertSourceRegistry(ctx, deltaMessage, session);

  trackPathStats(deltaMessage, decompressedLength / totalDeltas);

  handleMessageBySource(app, deltaMessage);
  metrics.deltasReceived++;
}

/**
 * Persistent anti-replay gate (H3). Unlike the per-session SequenceTracker, the
 * per-peer replay window survives session idle expiry and eviction, so a
 * captured DATA datagram cannot be replayed after the live session is gone.
 * Enforced only once the peer has completed the epoch handshake
 * (guard.epoch > 0); pre-H3 peers keep legacy behavior. A rejected sequence is
 * handled like a duplicate (ACK to suppress retransmit; never re-injected).
 *
 * @returns true when the packet was a replay and must be dropped.
 */
async function rejectReplayedDataPacket(
  ctx: ServerContext,
  session: ClientSession | null,
  parsed: ParsedPacket,
  rinfo?: { address: string; port: number }
): Promise<boolean> {
  if (!rinfo) {
    return false;
  }
  const peerKey = `${rinfo.address}:${rinfo.port}`;
  const existingGuard = ctx.replayGuards.get(peerKey);

  // A guard is created lazily per `address:port`, so a datagram arriving from a
  // source port we have never seen gets an empty window that accepts every
  // sequence, and an epoch of 0 that disables enforcement. Rotating the source
  // port would therefore bypass replay protection entirely — including while
  // the legitimate session is still live. Fail closed instead: a legitimate v3
  // peer always completes a HELLO handshake (retried until acknowledged) before
  // sending DATA, so an unhandshaked port on an address that has handshaked is
  // either a replay from a rotated port or DATA that overtook its own HELLO.
  //
  // The check reads the guard without creating one, so a refused packet
  // allocates nothing. A guard that accepted DATA before the address's first
  // handshake is exempt (see ReplayGuard.grandfathered).
  if (
    !existingGuard?.handshaked &&
    !existingGuard?.grandfathered &&
    handshakedPeerAddress(ctx, rinfo.address)
  ) {
    ctx.app.debug(
      `v2 replay rejected: unhandshaked source port ${rinfo.port} for known peer ${rinfo.address} (seq=${parsed.sequence >>> 0})`
    );
    ctx.metrics.replayedPackets = (ctx.metrics.replayedPackets ?? 0) + 1;
    if (session) {
      session.dataRefusedAt = Date.now();
    }
    return true;
  }

  const guard = existingGuard ?? getReplayGuard(ctx, peerKey);
  const fresh = guard.window.accept(parsed.sequence >>> 0);
  if (fresh || guard.epoch === 0) {
    return false;
  }
  // Classify before counting: this gate runs ahead of processSequence, so an
  // ordinary in-window duplicate (a retransmit crossing an ACK, still in the
  // live session's seen-set) is a duplicate, not a suspected replay. Only a
  // sequence the session has no record of counts against replayedPackets.
  const knownDuplicate =
    session !== null && session.sequenceTracker.receivedSeqs.has(parsed.sequence >>> 0);
  ctx.app.debug(
    `v2 ${knownDuplicate ? "duplicate" : "replay/too-old"} DATA rejected: seq=${parsed.sequence >>> 0}`
  );
  if (knownDuplicate) {
    ctx.metrics.duplicatePackets = (ctx.metrics.duplicatePackets ?? 0) + 1;
  } else {
    ctx.metrics.replayedPackets = (ctx.metrics.replayedPackets ?? 0) + 1;
  }
  if (session && session.sequenceTracker.expectedSeq !== null) {
    await ackDuplicate(ctx, session, rinfo);
  }
  return true;
}

/**
 * Drop a packet the receive window has already accounted for.
 *
 * Besides an outright duplicate, this covers a *late arrival*: a retransmission
 * that reached us after the window advanced past it, so its entry had aged out
 * of the tracker's seen-set and the duplicate check cannot catch it. Its payload
 * was either already dispatched or declared lost, so dispatching it now would
 * re-inject a stale delta into the Signal K tree. Both cases still ACK, so the
 * sender stops retransmitting.
 *
 * @returns true when the packet was handled here and must not be processed.
 */
async function rejectAlreadySeenPacket(
  ctx: ServerContext,
  session: ClientSession | null,
  parsed: ParsedPacket,
  seqResult: { duplicate: boolean; lateArrival?: boolean },
  rinfo?: { address: string; port: number }
): Promise<boolean> {
  if (!seqResult.duplicate && !seqResult.lateArrival) {
    return false;
  }
  const { app, metrics } = ctx;
  app.debug(`v2 ${seqResult.lateArrival ? "late" : "duplicate"} packet: seq=${parsed.sequence}`);
  metrics.duplicatePackets = (metrics.duplicatePackets ?? 0) + 1;
  if (session && session.sequenceTracker.expectedSeq !== null && rinfo) {
    await ackDuplicate(ctx, session, rinfo);
  }
  return true;
}

/**
 * Sequence-track an authenticated DATA packet that passed the replay gate.
 * Returns false (stop) for a duplicate (after reflecting an immediate ACK);
 * otherwise records the accepted packet's bookkeeping (counters, full-status
 * trigger, loss window) and returns true to continue with payload processing.
 */
async function trackDataSequence(
  ctx: ServerContext,
  session: ClientSession | null,
  parsed: ParsedPacket,
  secretKey: string,
  rinfo?: { address: string; port: number }
): Promise<boolean> {
  const { app, state, metrics } = ctx;

  const seqResult = session
    ? session.sequenceTracker.processSequence(parsed.sequence)
    : { duplicate: false, resynced: false, lateArrival: false, recovered: false };

  if (await rejectAlreadySeenPacket(ctx, session, parsed, seqResult, rinfo)) {
    return false;
  }
  if (session) {
    session.dataRefusedAt = 0;
    recordDataReceipt(session, parsed.sequence, Date.now());
    if (seqResult.resynced) {
      // The sender's dedup cache is not aligned with a stream the tracker
      // just re-baselined on; expand nothing from the old cache.
      session.valueDedupState = null;
    }
    if (seqResult.recovered) {
      app.debug(`v2 seq ${parsed.sequence >>> 0} arrived after it was given up; delivering it`);
    }
  }

  // Count valid DATA packets for accurate packet loss calculation
  metrics.dataPacketsReceived = (metrics.dataPacketsReceived ?? 0) + 1;
  if (session) {
    session.hasReceivedData = true;
  }
  // On first DATA from a new session, request full-status replay if enabled.
  if (session && !session.statusRequested && state.options?.requestFullStatusOnRestart) {
    session.statusRequested = true;
    sendFullStatusRequest(ctx, session, secretKey).catch((err: unknown) => {
      app.debug(
        `[v2-server] FULL_STATUS_REQUEST (data trigger) send failed: ${err instanceof Error ? err.message : String(err)}`
      );
    });
  }
  if (session) {
    updateLossWindow(ctx, session, parsed.sequence >>> 0, seqResult.resynced);
  }
  return true;
}

/** Log and record a DATA payload refused for exceeding MAX_PARSE_PAYLOAD_SIZE. */
function reportPayloadTooLarge(ctx: ServerContext, size: string): void {
  ctx.app.error(
    `[v2] Received decompressed payload too large to parse: ${size} bytes ` +
      `(limit ${MAX_PARSE_PAYLOAD_SIZE})`
  );
  ctx.recordError(
    "general",
    `[v2] Payload too large to parse: ${size} bytes (limit ${MAX_PARSE_PAYLOAD_SIZE})`
  );
}

/**
 * Parse a decompressed DATA payload (MessagePack with JSON fallback, or JSON).
 * Returns null (after recording the error) when the payload is too large or is
 * not an object/array.
 */
function parsePayloadContent(
  ctx: ServerContext,
  decompressed: Buffer,
  parsed: ParsedPacket
): unknown | null {
  const { app, recordError } = ctx;
  // Reject payloads that exceed the safe parse limit to prevent DoS.
  if (decompressed.length > MAX_PARSE_PAYLOAD_SIZE) {
    reportPayloadTooLarge(ctx, String(decompressed.length));
    return null;
  }

  let jsonContent: unknown;
  if (parsed.flags.messagepack) {
    try {
      jsonContent = safeMsgpackDecode(decompressed);
    } catch (msgpackErr: unknown) {
      app.debug(
        `MessagePack decode failed (${msgpackErr instanceof Error ? msgpackErr.message : String(msgpackErr)}), falling back to JSON`
      );
      jsonContent = JSON.parse(decompressed.toString());
    }
  } else {
    jsonContent = JSON.parse(decompressed.toString());
  }

  if (jsonContent === null || typeof jsonContent !== "object") {
    app.error("v2 received non-object payload, skipping");
    recordError("general", "v2 received non-object payload");
    return null;
  }
  return jsonContent;
}

/**
 * One-shot full-status trigger for a receiver that lost its dedup baseline.
 *
 * A sentinel with no cached baseline means the sender is deduping against a
 * cache this (new) session does not have — a server restart or session
 * expiry/eviction — and every affected path stays silently absent until its
 * value actually changes. Request a full replay once per session, independent
 * of `requestFullStatusOnRestart`; the client rate-limits replays to one per
 * 10s, and `statusRequested` keeps this to a single request.
 */
function makeMissingBaselineHandler(
  ctx: ServerContext,
  session: ClientSession | null,
  secretKey: string
): (() => void) | undefined {
  if (!session) {
    return undefined;
  }
  return () => {
    // Rate-limited rather than once per session: a sentinel refused because
    // an earlier packet was lost for good stays unusable until the sender
    // re-baselines, which only a full-status replay makes it do.
    const now = Date.now();
    if (now - (session.dedupResyncRequestedAt ?? 0) < DEDUP_RESYNC_REQUEST_INTERVAL_MS) {
      return;
    }
    session.dedupResyncRequestedAt = now;
    session.statusRequested = true;
    ctx.app.debug(
      `[v2-server] value-dedup sentinel with no baseline from ${session.key} — requesting full status replay`
    );
    sendFullStatusRequest(ctx, session, secretKey).catch((err: unknown) => {
      ctx.app.debug(
        `[v2-server] FULL_STATUS_REQUEST (dedup trigger) send failed: ${err instanceof Error ? err.message : String(err)}`
      );
    });
  };
}

/** Decode the payload into deltas (capped) and dispatch each one. */
function decodeAndDispatchPayload(
  ctx: ServerContext,
  decompressed: Buffer,
  session: ClientSession | null,
  packet: Buffer,
  parsed: ParsedPacket,
  secretKey: string
): void {
  const { app } = ctx;
  const jsonContent = parsePayloadContent(ctx, decompressed, parsed);
  if (jsonContent === null) {
    return;
  }

  // Process deltas: payload may be compact-encoded, a plain Array, a bare
  // Delta, or an indexed object.
  const deltas = decodeDeltas(ctx, jsonContent);
  const deltaCount = Math.min(deltas.length, MAX_DELTAS_PER_PACKET);

  if (deltas.length > MAX_DELTAS_PER_PACKET) {
    app.error(
      `v2 received ${deltas.length} deltas in one packet (limit ${MAX_DELTAS_PER_PACKET}), truncating`
    );
  }

  const onMissingBaseline = makeMissingBaselineHandler(ctx, session, secretKey);
  for (let i = 0; i < deltaCount; i++) {
    processDelta(
      ctx,
      deltas[i],
      i,
      session,
      decompressed.length,
      deltas.length,
      parsed.sequence >>> 0,
      onMissingBaseline
    );
  }

  app.debug(`v2 received: seq=${parsed.sequence}, ${deltaCount} deltas, ${packet.length} bytes`);
}

/**
 * Handle a DATA (0x05) packet. Mirrors the original `receivePacket` DATA branch
 * exactly. Caller has already validated version / authenticatedHeaders.
 */
export async function handleDataPacket(
  ctx: ServerContext,
  packet: Buffer,
  parsed: ParsedPacket,
  secretKey: string,
  rinfo?: { address: string; port: number }
): Promise<void> {
  const { metrics, stretchAsciiKey, clientSessions } = ctx;
  const peerKey = rinfo ? `${rinfo.address}:${rinfo.port}` : null;

  // DATA packet. AES-GCM payload decryption is the first hard authentication
  // boundary, so rate-limit and decrypt BEFORE allocating a session.
  const existingDataSession = peerKey ? (clientSessions.get(peerKey) ?? null) : null;
  if (udpPacketRateLimited(ctx, existingDataSession, rinfo, "DATA")) {
    return;
  }
  const epochAtReceipt = peerKey ? (ctx.replayGuards.get(peerKey)?.epoch ?? 0) : 0;

  // Decrypt (authenticates the payload via AES-GCM; throws on bad tag)
  const decrypted = decryptBinary(parsed.payload, secretKey, { stretchAsciiKey });

  // Decompress, capped at the parse limit: anything larger is refused anyway.
  // An over-limit payload is still sequence-tracked (and so ACKed) below.
  let decompressed: Buffer | null;
  try {
    decompressed = await decompressForParse(decrypted);
  } catch (err: unknown) {
    if (!(err instanceof PayloadTooLargeError)) {
      throw err;
    }
    decompressed = null;
  }

  // A HELLO raising this peer's epoch was handled while this packet was
  // decompressing, so it belongs to the previous epoch. Processing it now
  // would set the new epoch's replay window and tracker baseline from an
  // unrelated sequence space.
  if (peerKey && (ctx.replayGuards.get(peerKey)?.epoch ?? 0) !== epochAtReceipt) {
    ctx.app.debug(
      `v2 DATA seq=${parsed.sequence >>> 0} from ${peerKey} predates its epoch change; dropped`
    );
    return;
  }

  if (decompressed) {
    metrics.bandwidth.bytesInRaw += decompressed.length;
  }

  // Replay gate before any session is allocated: allocating first could evict
  // another session at the per-address cap for a packet about to be refused.
  const liveSession = peerKey ? (clientSessions.get(peerKey) ?? null) : null;
  if (await rejectReplayedDataPacket(ctx, liveSession, parsed, rinfo)) {
    return;
  }

  // Payload authenticated and fresh: only now allocate the session and touch
  // sequence/NAK/loss state.
  const session = rinfo ? getOrCreateSession(ctx, rinfo) : null;
  if (rinfo && !session) {
    // Over per-IP session cap: drop after auth without creating state.
    return;
  }
  // Seed the per-session rate limiter for a freshly-created session.
  if (session && !existingDataSession) {
    session.rateLimitCount = 1;
    session.rateLimitWindowStart = Date.now();
  }

  if (!(await trackDataSequence(ctx, session, parsed, secretKey, rinfo))) {
    return;
  }

  if (decompressed === null) {
    reportPayloadTooLarge(ctx, `more than ${MAX_PARSE_PAYLOAD_SIZE}`);
    return;
  }
  decodeAndDispatchPayload(ctx, decompressed, session, packet, parsed, secretKey);
}
