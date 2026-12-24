"use strict";

/**
 * Signal K Edge Link - Reliable Server Pipeline: packet dispatcher
 *
 * Thin entry point for inbound UDP packets: heartbeat-probe reflection,
 * version/auth gating, and per-packet-type dispatch (HELLO / METADATA / DATA /
 * control). Each packet type's logic lives in a focused handler.
 *
 * @module transport/pipeline/reliable-server/receive
 */

import { isFromBasicPeer, noteOptionMismatch } from "../peer-mode";
import { keyOptions, reportReceiveError } from "./receive-errors";
import { helloOrder } from "./fleet-replay";
import { identifySender } from "./senders";
import { releaseSlotAt } from "./telemetry";
import { decodeSenderIdentity } from "../../../codec/sender-identity";
import { PacketFlags, PacketType, ParsedPacket } from "../../../codec/packet-codec";
import {
  sendAck,
  sendUDP,
  sendMetaRequest,
  sendFullStatusRequest,
  sessionOf,
  udpPacketRateLimited
} from "./sessions";
import { handleMetadataPacket } from "./metadata";
import { handleDataPacket } from "./data-handler";
import { handleFleetHello } from "./fleet-hello";
import { ensureFleetMetrics } from "../../fleet/common";
import { handleFleetAck, handleFleetNak } from "./fleet-recovery";
import { isSamePlace, peerKeyOf, preAuthRateLimited, runsAt, verifyHbProbe } from "./context";
import { placeWindow, resetDedupBaseline, resetMetadataOrder } from "./hello-resync";
import { likelyRuns, runOfHello } from "./runs";
import type { ServerContext, ClientRun, ClientSession, Place } from "./context";

import { HELLO_PAYLOAD_MAX_BYTES } from "../../../foundation/constants";
import { noteLinkEvent } from "../../../foundation/link-events";
import { PATH_DICTIONARY_ID } from "../../../codec/path-dictionary";

/**
 * Handle a verified bonding heartbeat probe (HBPROBE). Returns true when the
 * packet was a probe (and was handled/dropped), so the dispatcher can stop.
 */
async function handleHeartbeatProbe(
  ctx: ServerContext,
  packet: Buffer,
  rinfo?: { address: string; port: number }
): Promise<boolean> {
  const { app, metrics } = ctx;
  if (!(packet.length >= 12 && packet.toString("ascii", 0, 7) === "HBPROBE")) {
    return false;
  }
  if (rinfo) {
    if (preAuthRateLimited(ctx, rinfo.address)) {
      metrics.rateLimitedPackets = (metrics.rateLimitedPackets || 0) + 1;
      return true;
    }
    if (!verifyHbProbe(ctx, packet)) {
      metrics.malformedPackets = (metrics.malformedPackets || 0) + 1;
      app.debug(`[v2-server] dropping unverified HBPROBE from ${rinfo.address}:${rinfo.port}`);
      return true;
    }
    await sendUDP(ctx, packet, { address: rinfo.address, port: rinfo.port });
  }
  return true;
}

/**
 * Validate protocol version and authenticatedHeaders for a parsed packet.
 * Returns false (after recording the metric/warning) when the packet must be
 * dropped.
 */
function isPacketAccepted(
  ctx: ServerContext,
  parsed: ParsedPacket,
  packet: Buffer,
  secretKey: string,
  rinfo?: { address: string }
): boolean {
  const { app, metrics, protocolVersion, authenticatedHeaders, mut } = ctx;
  const { PROTOCOL_VERSION_MISMATCH_WARN_INTERVAL_MS } = ctx;

  // Pin protocol version per server so a MITM cannot inject forged v2 control
  // frames that lack HMAC authentication.
  if (parsed.version !== protocolVersion) {
    metrics.malformedPackets = (metrics.malformedPackets || 0) + 1;
    noteLinkEvent(metrics, "refused-format");
    app.debug(
      `v2 rejecting packet with mismatched protocol version: got=${parsed.version} expected=${protocolVersion}`
    );
    const now = Date.now();
    if (now - mut.lastProtocolVersionMismatchWarnAt >= PROTOCOL_VERSION_MISMATCH_WARN_INTERVAL_MS) {
      mut.lastProtocolVersionMismatchWarnAt = now;
      app.error(
        `v2 protocol version mismatch: got=${parsed.version} expected=${protocolVersion} (malformedPackets=${metrics.malformedPackets}); check peer configuration`
      );
    }
    return false;
  }

  // Diagnose an authenticatedHeaders mismatch early with the real cause.
  if (
    !authenticatedHeaders &&
    parsed.flags.authenticatedHeader &&
    (parsed.type === PacketType.DATA || parsed.type === PacketType.METADATA)
  ) {
    metrics.malformedPackets = (metrics.malformedPackets || 0) + 1;
    noteOptionMismatch(metrics, "refused-headers", packet, secretKey, keyOptions(ctx, rinfo));
    const now = Date.now();
    if (now - mut.lastAuthHeaderMismatchWarnAt >= PROTOCOL_VERSION_MISMATCH_WARN_INTERVAL_MS) {
      mut.lastAuthHeaderMismatchWarnAt = now;
      app.error(
        "v2 authenticatedHeaders mismatch: peer is sending authenticated packet headers but " +
          "this connection has authenticatedHeaders disabled. Enable it on both ends (or disable on both)."
      );
    }
    return false;
  }
  return true;
}

/**
 * Apply HELLO identity to the session (clientId / sourceClientInstanceId).
 * Returns the connection's id, or null when the HELLO has none.
 */
function applyHelloIdentity(session: ClientSession, info: Record<string, unknown>): string | null {
  const helloClientId =
    typeof info.clientId === "string" && info.clientId.trim() ? info.clientId.trim() : null;
  const helloInstanceId =
    typeof info.instanceId === "string" && info.instanceId.trim() ? info.instanceId.trim() : null;
  session.clientId = helloClientId;
  // Bind sourceClientInstanceId to the run, whose key is the address it was first heard
  // from, so a peer cannot claim another peer's instance bucket in the source registry
  // by faking instanceId.
  const name = helloInstanceId ?? helloClientId;
  session.sourceClientInstanceId = name ? `${name}@${session.key}` : session.key;
  return name;
}

/** Log once per session when the client's path dictionary differs from ours. */
function checkPathDictionary(
  ctx: ServerContext,
  session: ClientSession,
  info: Record<string, unknown>
): void {
  const theirs = info.pathDictionary;
  if (typeof theirs !== "string" || theirs === PATH_DICTIONARY_ID || session.pathDictionaryWarned) {
    return;
  }
  session.pathDictionaryWarned = true;
  ctx.app.error(
    `v2 path dictionary mismatch with ${session.key}: peer ${theirs.slice(0, 16)}, local ${PATH_DICTIONARY_ID}. ` +
      "Values with dictionary IDs this side does not know are dropped (unknownPathIdValues); " +
      "run the same plugin version on both ends or disable usePathDictionary."
  );
}

/** Parse a HELLO payload; null when it is not an object. */
function parseHelloInfo(ctx: ServerContext, parsed: ParsedPacket): Record<string, unknown> | null {
  const { app } = ctx;
  try {
    const info = JSON.parse(parsed.payload.toString());
    app.debug(`v2 hello from client: ${JSON.stringify(info)}`);
    return info && typeof info === "object" ? info : null;
  } catch (parseErr: unknown) {
    const parseMsg = parseErr instanceof Error ? parseErr.message : String(parseErr);
    // Truncate so an attacker-controlled JSON parse error can't bloat the log.
    const truncated = parseMsg.length > 256 ? parseMsg.slice(0, 256) + "…" : parseMsg;
    app.error(`v2 failed to parse HELLO payload: ${truncated}`);
    return null;
  }
}

/**
 * Bind the client that a HELLO names to the session of its run.
 *
 * A HELLO shows contact like a heartbeat does, also one that somebody recorded where it
 * got lost: docs/security.md says what a replay can do.
 */
function applyHello(
  ctx: ServerContext,
  session: ClientSession,
  info: Record<string, unknown>,
  run: ClientRun,
  helloSequence: number
): void {
  const { secretKey = "" } = ctx.state.options ?? {};
  const name = applyHelloIdentity(session, info);
  identifySender(ctx, session, {
    name,
    vessel: decodeSenderIdentity(info.vessel, secretKey, keyOptions(ctx)),
    epoch: helloOrder(info).epoch
  });
  noteHeard(ctx, session);
  // Bound to an epoch, METADATA is of this run, so nothing else has moved its order.
  if (!ctx.epochBoundAuth) resetMetadataOrder(session);
  if (info.resync === true) {
    resetDedupBaseline(session);
    ctx.app.debug(`v2 resync HELLO from ${session.key}; dedup state reset`);
  } else {
    // After a `resync` the client resends what is unacknowledged, from before this sequence.
    placeWindow(session, run, helloSequence);
  }
  // Until now, there may have been nowhere to ask for what is missing.
  session.sequenceTracker.askForMissing();
  checkPathDictionary(ctx, session, info);
}

/**
 * Prime the one-per-session control requests off the back of a HELLO: demand a
 * fresh metadata snapshot, and (when enabled) a full values snapshot.
 */
function primeSessionRequests(ctx: ServerContext, session: ClientSession, secretKey: string): void {
  const { app, state } = ctx;
  // HELLO is the earliest reliable indication of a live peer, so use it to
  // demand a fresh metadata snapshot. Capped at one per session.
  if (!session.metaRequested) {
    session.metaRequested = true;
    sendMetaRequest(ctx, session, secretKey).catch((err: unknown) => {
      app.debug(
        `[v2-server] META_REQUEST send failed: ${err instanceof Error ? err.message : String(err)}`
      );
    });
  }
  // If the operator enabled full-status-on-restart, also request a values
  // snapshot. Capped at one per session.
  if (!session.statusRequested && state.options?.requestFullStatusOnRestart) {
    session.statusRequested = true;
    sendFullStatusRequest(ctx, session, secretKey).catch((err: unknown) => {
      app.debug(
        `[v2-server] FULL_STATUS_REQUEST send failed: ${err instanceof Error ? err.message : String(err)}`
      );
    });
  }
}

/** Handle a HELLO (0x04) packet: bind identity and prime meta/status requests. */
function handleHelloPacket(
  ctx: ServerContext,
  parsed: ParsedPacket,
  secretKey: string,
  rinfo?: Place
): void {
  const { app, metrics } = ctx;
  if (parsed.payload.length > HELLO_PAYLOAD_MAX_BYTES) {
    app.debug(
      `[v2-server] HELLO payload ${parsed.payload.length}B exceeds cap ${HELLO_PAYLOAD_MAX_BYTES}B — rejecting`
    );
    metrics.malformedPackets = (metrics.malformedPackets || 0) + 1;
    return;
  }
  const info = parseHelloInfo(ctx, parsed);
  if (!info || !rinfo) {
    return;
  }
  const { sequence } = parsed;
  const run = runOfHello(ctx, rinfo, {
    order: helloOrder(info),
    sequence,
    resync: info.resync === true
  });
  if (!run) {
    app.debug(`v2 replayed or late HELLO ignored from ${peerKeyOf(rinfo)}`);
    metrics.replayedPackets = (metrics.replayedPackets ?? 0) + 1;
    if (ctx.fleet && info.fleet !== undefined) {
      ensureFleetMetrics(metrics).replayedHellos++;
    }
    return;
  }
  // HELLO is HMAC-authenticated by parseHeader, so it is safe to allocate a
  // long-lived session here (the handshake is the intended trigger).
  const session = sessionOf(ctx, run);
  applyHello(ctx, session, info, run, sequence);
  const { clientId, sourceClientInstanceId, sender } = session;
  run.identity = { clientId, sourceClientInstanceId, sender };
  releaseSlotAt(ctx, rinfo);
  primeSessionRequests(ctx, session, secretKey);
  handleFleetHello(ctx, session, info);
  if (!isSamePlace(session, rinfo)) {
    // The client repeats its HELLO until it gets an answer where it is now.
    void sendAck(ctx, session, rinfo);
  }
}

/**
 * Parse a packet and verify it. `run` is the one whose epoch its tag is bound to.
 *
 * This runs on EVERY inbound datagram, before any authentication has happened, so it
 * looks up runs but must not add one: a flood from spoofed addresses would push out
 * those of the clients.
 */
function parsePacket(
  ctx: ServerContext,
  packet: Buffer,
  secretKey: string,
  rinfo?: Place
): { parsed: ParsedPacket; run?: ClientRun } {
  const parse = (epoch: number) => ctx.packetParser.parseHeader(packet, { secretKey, epoch });
  const [type, flags] = packet.subarray(3, 5);
  const isData = type === PacketType.DATA;
  // The flag of a header that is not authenticated says nothing.
  const isAuthenticated = ctx.authenticatedHeaders || !(isData || type === PacketType.METADATA);
  if (!rinfo || !isAuthenticated || !(flags & PacketFlags.EPOCH_BOUND_AUTH)) {
    return { parsed: parse(0) };
  }
  const sequence = isData ? packet.readUInt32BE(5) : undefined;
  let failure: unknown;
  for (const run of likelyRuns(ctx, rinfo, sequence)) {
    try {
      return { parsed: parse(run.epoch), run };
    } catch (error: unknown) {
      failure ??= error;
    }
  }
  if (failure) {
    throw failure;
  }
  // Refused as well: there has been no HELLO, so no epoch to verify it with.
  return { parsed: parse(0) };
}

/** An authenticated packet arrived: its sender is there, whatever happens to its data. */
function noteHeard(ctx: ServerContext, session: ClientSession | null | undefined): void {
  const now = performance.now();
  ctx.metrics.lastHeardAt = now;
  if (!session) return;
  session.heardAt = now;
  // An idle client sends nothing but heartbeats. It is still there, so its
  // session must not expire.
  session.lastPacketTime = Date.now();
}

/** Route an accepted, authenticated packet to its type's handler. */
async function dispatchByType(
  ctx: ServerContext,
  packet: Buffer,
  parsed: ParsedPacket,
  secretKey: string,
  rinfo?: Place,
  verified?: ClientRun
): Promise<void> {
  switch (parsed.type) {
    case PacketType.HEARTBEAT: {
      ctx.app.debug("v2 heartbeat received");
      const run = verified ?? (rinfo && runsAt(ctx, rinfo)[0]);
      noteHeard(ctx, run && ctx.clientSessions.get(run.key));
      return;
    }
    case PacketType.HELLO:
      handleHelloPacket(ctx, parsed, secretKey, rinfo);
      return;
    case PacketType.METADATA:
      if (!udpPacketRateLimited(ctx, rinfo, "META")) {
        handleMetadataPacket(ctx, parsed, secretKey, rinfo, verified);
      }
      return;
    case PacketType.FLEET_ACK:
      handleFleetAck(ctx, parsed, rinfo, verified);
      return;
    case PacketType.FLEET_NAK:
      await handleFleetNak(ctx, parsed, rinfo, verified);
      return;
    case PacketType.DATA:
      handleDataPacket(ctx, packet, parsed, secretKey, rinfo, verified);
      return;
    default:
      ctx.app.debug(`v2 unhandled packet type: ${parsed.typeName}`);
  }
}

/**
 * Receive and process a v2 packet.
 * Pipeline: PacketParse → SequenceTrack → Decrypt → Decompress → Parse → handleMessage
 */
export async function receivePacket(
  ctx: ServerContext,
  packet: Buffer,
  secretKey: string,
  rinfo?: { address: string; port: number }
): Promise<void> {
  const { app, metrics, packetParser } = ctx;
  try {
    if (!ctx.state.options) {
      app.debug("receivePacket called but plugin is stopped, ignoring");
      return;
    }

    // Bonding health probes: verify (HMAC) + rate-limit BEFORE reflecting.
    if (await handleHeartbeatProbe(ctx, packet, rinfo)) {
      return;
    }

    // Track incoming bandwidth (all inbound UDP, counted before authentication).
    metrics.bandwidth.bytesIn += packet.length;
    metrics.bandwidth.packetsIn++;

    // Check if this is a v2 packet
    if (!packetParser.isV2Packet(packet)) {
      metrics.malformedPackets = (metrics.malformedPackets || 0) + 1;
      // A client in Basic mode sends no header, but its packets authenticate.
      const isBasic = isFromBasicPeer(metrics, packet, secretKey, keyOptions(ctx, rinfo));
      noteLinkEvent(metrics, isBasic ? "refused-mode" : "refused-format");
      app.debug("Received non-v2 packet, ignoring");
      return;
    }

    const { parsed, run } = parsePacket(ctx, packet, secretKey, rinfo);
    if (!isPacketAccepted(ctx, parsed, packet, secretKey, rinfo)) {
      return;
    }

    await dispatchByType(ctx, packet, parsed, secretKey, rinfo, run);
  } catch (error: unknown) {
    reportReceiveError(ctx, error, packet, secretKey, rinfo);
  }
}
