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
  getOrCreateSession,
  recordDataReceipt,
  sendFullStatusRequest,
  udpPacketRateLimited
} from "./sessions";
import { rejectAlreadySeenPacket, rejectReplayedDataPacket } from "./data-gate";
import { ingestRemoteTelemetry } from "./telemetry";
import { fleetOriginRejected } from "./fleet";
import {
  makeUnknownSourceRefHandler,
  restoreSessionSources,
  upsertSourceRegistry,
  type DeltaReceiveHooks
} from "./source-refs";
import { noteUplink } from "./fleet-relay";
import type { ServerContext, ClientSession } from "./context";
import type { Delta } from "../../../foundation/types";

import { MAX_PARSE_PAYLOAD_SIZE, MAX_DELTAS_PER_PACKET } from "../../../foundation/constants";

import { serialAhead as isAhead } from "../../../foundation/serial";

/** Minimum spacing of FULL_STATUS_REQUESTs caused by an unusable dedup baseline. */
const DEDUP_RESYNC_REQUEST_INTERVAL_MS = 30_000;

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

/** Expand same-as-last sentinels using the per-session cache. */
function expandDedupSentinels(
  delta: Delta,
  session: ClientSession | null,
  dataSeq: number,
  onMissingBaseline: (() => void) | undefined
): Delta {
  if (!session) {
    return delta;
  }
  if (!session.valueDedupState) {
    session.valueDedupState = createValueDedupState();
  }
  // Pass the DATA sequence so a reordered older packet cannot roll the
  // receive cache backwards: payloads are dispatched in arrival order, and a
  // cache left holding a superseded value expands every later sentinel to it.
  // The tracker lets a sentinel be refused when a packet between the cached
  // value and this one is missing: that packet may have changed the value.
  return undedupDelta(
    delta,
    session.valueDedupState,
    dataSeq,
    onMissingBaseline,
    session.sequenceTracker
  );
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

/** Process a single decoded delta: restore sources, dedup-expand, sanitize,
 *  ingest, dispatch. */
function processDelta(
  ctx: ServerContext,
  rawDelta: Delta,
  index: number,
  session: ClientSession | null,
  decompressedLength: number,
  totalDeltas: number,
  dataSeq: number,
  hooks: DeltaReceiveHooks = {}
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

  // Replace source references with the source objects they name, before
  // anything reads the sources.
  const { delta: restoredDelta } = restoreSessionSources(
    ctx,
    deltaMessage,
    session,
    hooks.onUnknownSourceRef
  );
  deltaMessage = expandDedupSentinels(restoredDelta, session, dataSeq, hooks.onMissingBaseline);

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
  metrics.lastHeardAt = performance.now();
  if (session) {
    session.hasReceivedData = true;
    session.heardAt = metrics.lastHeardAt;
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
 * Full-status trigger for a receiver whose dedup baseline is missing or
 * unusable.
 *
 * A sentinel with no cached baseline means the sender is deduping against a
 * cache this (new) session does not have — a server restart or session
 * expiry/eviction — and every affected path stays silently absent until its
 * value actually changes. A sentinel refused because a packet before it was
 * lost has the same effect. Request a full replay, independent of
 * `requestFullStatusOnRestart` and of the eager request that option sends, at
 * most once per DEDUP_RESYNC_REQUEST_INTERVAL_MS; a reset of the session's
 * baselines re-arms it at once. The client clears its dedup cache on every
 * request and rate-limits the replay itself to one per 10s.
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
    // Rate-limited rather than once per baseline: a sentinel refused because
    // an earlier packet was lost for good stays unusable until the sender
    // re-baselines, which only a full-status replay makes it do.
    const now = Date.now();
    if (now - (session.dedupResyncRequestedAt ?? 0) < DEDUP_RESYNC_REQUEST_INTERVAL_MS) {
      return;
    }
    session.dedupResyncRequestedAt = now;
    // The eager request has nothing left to add once this one is out.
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

  const receivedBefore = ctx.metrics.deltasReceived;
  const hooks: DeltaReceiveHooks = {
    onMissingBaseline: makeMissingBaselineHandler(ctx, session, secretKey),
    onUnknownSourceRef: makeUnknownSourceRefHandler(ctx, session, secretKey)
  };
  for (let i = 0; i < deltaCount; i++) {
    processDelta(
      ctx,
      deltas[i],
      i,
      session,
      decompressed.length,
      deltas.length,
      parsed.sequence >>> 0,
      hooks
    );
  }

  if (ctx.metrics.deltasReceived > receivedBefore) {
    ctx.metrics.lastAcceptedAt = performance.now();
  }
  app.debug(`v2 received: seq=${parsed.sequence}, ${deltaCount} deltas, ${packet.length} bytes`);
}

/** Get or create the DATA sender's session; a new one starts its rate window. */
function allocateDataSession(
  ctx: ServerContext,
  rinfo: { address: string; port: number },
  existing: ClientSession | null
): ClientSession | null {
  const session = getOrCreateSession(ctx, rinfo);
  if (session && !existing) {
    session.rateLimitCount = 1;
    session.rateLimitWindowStart = Date.now();
  }
  return session;
}

/** Who sends from an address: the client's epoch (0 without one) and its session's sender. */
function clientAt({ replayGuards, clientSessions }: ServerContext, peerKey: string | null) {
  const key = peerKey ?? "";
  return {
    epoch: replayGuards.get(key)?.epoch ?? 0,
    sender: clientSessions.get(key)?.sender
  };
}

type Client = ReturnType<typeof clientAt>;

/**
 * Whether a HELLO raised the epoch or named another client in the meantime. One
 * that names the client for the first time does not count: a client before 3.0
 * that introduces itself while its packet is read looks the same as another one
 * taking over its address, and the first is what happens.
 */
function clientChanged(before: Client, now: Client): boolean {
  if (before.epoch !== now.epoch) return true;
  return !!before.sender && !!now.sender && before.sender !== now.sender;
}

/**
 * Decompress, capped at the parse limit: anything larger is refused anyway.
 * Null for an over-limit payload, which is still sequence-tracked (and so
 * ACKed) before being dropped.
 */
async function decompressOrNull(decrypted: Buffer): Promise<Buffer | null> {
  try {
    return await decompressForParse(decrypted);
  } catch (err: unknown) {
    if (err instanceof PayloadTooLargeError) {
      return null;
    }
    throw err;
  }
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
  const clientAtReceipt = clientAt(ctx, peerKey);

  // Decrypt (authenticates the payload via AES-GCM; throws on bad tag)
  const decrypted = decryptBinary(parsed.payload, secretKey, { stretchAsciiKey });
  const decompressed = await decompressOrNull(decrypted);

  // This packet is from before a HELLO that was handled while it was
  // decompressing. Processing it now would set the new epoch's replay window
  // and tracker baseline from an unrelated sequence space, and count the last
  // client's link telemetry for the new one.
  if (clientChanged(clientAtReceipt, clientAt(ctx, peerKey))) {
    ctx.app.debug(
      `v2 DATA seq=${parsed.sequence >>> 0} from ${peerKey} predates its last HELLO; dropped`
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
  const session = rinfo ? allocateDataSession(ctx, rinfo, existingDataSession) : null;
  if (rinfo && !session) {
    // Over per-IP session cap: drop after auth without creating state.
    return;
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
