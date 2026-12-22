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

import { decryptBinary } from "../../../codec/crypto";
import { decodeSenderIdentity } from "../../../codec/sender-identity";
import { DecryptError } from "../../../foundation/result";
import { PacketType, ParsedPacket } from "../../../codec/packet-codec";
import {
  getOrCreateSession,
  sendUDP,
  sendMetaRequest,
  sendFullStatusRequest,
  udpPacketRateLimited
} from "./sessions";
import { handleMetadataPacket } from "./metadata";
import { handleDataPacket } from "./data-handler";
import { handleFleetHello } from "./fleet-hello";
import { handleFleetAck, handleFleetNak } from "./fleet-recovery";
import { preAuthRateLimited, verifyHbProbe, applyHelloEpoch, markPeerHandshaked } from "./context";
import { resetSessionBaselines, takeHelloResync } from "./hello-resync";
import type { ServerContext, ClientSession } from "./context";

import { HELLO_PAYLOAD_MAX_BYTES } from "../../../foundation/constants";
import { noteLinkEvent } from "../../../foundation/link-events";
import { PATH_DICTIONARY_ID } from "../../../codec/path-dictionary";
import { serialDistance } from "../../../foundation/serial";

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
function isPacketAccepted(ctx: ServerContext, parsed: ParsedPacket): boolean {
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
    noteLinkEvent(metrics, "refused-headers");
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

/** Apply HELLO identity to the session (clientId / sourceClientInstanceId). */
function applyHelloIdentity(session: ClientSession, info: Record<string, unknown>): void {
  const helloClientId =
    typeof info.clientId === "string" && info.clientId.trim() ? info.clientId.trim() : null;
  const helloInstanceId =
    typeof info.instanceId === "string" && info.instanceId.trim() ? info.instanceId.trim() : null;
  session.clientId = helloClientId;
  // Bind sourceClientInstanceId to a verified address so a peer cannot claim
  // another peer's instance bucket in the source registry by faking instanceId.
  const peerSuffix = `${session.address}:${session.port}`;
  session.sourceClientInstanceId = helloInstanceId
    ? `${helloInstanceId}@${peerSuffix}`
    : helloClientId
      ? `${helloClientId}@${peerSuffix}`
      : peerSuffix;
}

/**
 * True when the tracker already follows the stream this HELLO announces: the
 * peer's DATA reached the server before its first HELLO did.
 */
function trackerFollowsStream(session: ClientSession, helloSequence: number): boolean {
  const expected = session.sequenceTracker.expectedSeq;
  if (expected === null) {
    return false;
  }
  const limit = session.sequenceTracker.maxGapTracking;
  return (
    serialDistance(expected, helloSequence) <= limit ||
    serialDistance(helloSequence, expected) <= limit
  );
}

/**
 * Apply the HELLO to the session's sequence state.
 *
 * - Epoch increase: the peer restarted with a brand-new, randomized sequence
 *   space and no dedup baseline, so the session's baselines are reset and the
 *   tracker is seeded from the HELLO sequence. Otherwise the new stream looks
 *   like a flood of late arrivals whenever its first sequence lands below the
 *   previous one, and a sentinel arriving before its absolute value would
 *   expand to a value from the previous run. The exception is a peer's first
 *   handshake when its DATA already established the same stream.
 * - Honoured `resync` (after a bonding link switch), checked first: the
 *   packets since this session's last DATA went over the other link and were
 *   acknowledged there. The baselines are reset but the tracker is not seeded,
 *   also when this is the first HELLO the session behind the new link sees:
 *   the client's recovery burst resends what the old link left
 *   unacknowledged, all below this HELLO's sequence and possibly far more
 *   than a seeded tracker accepts behind its seed, so the first DATA after it
 *   starts the new baseline.
 * - Otherwise, on a session that has had no DATA yet: seed the tracker, so the
 *   first DATA is not taken as the baseline whatever its sequence.
 */
function applyHelloSequence(
  ctx: ServerContext,
  session: ClientSession,
  helloSequence: number,
  hello: { restarted: boolean; resync: boolean; previousEpoch: number }
): void {
  if (hello.resync) {
    resetSessionBaselines(session);
    ctx.app.debug(`v2 resync HELLO from ${session.key}; sequence and dedup state reset`);
    return;
  }
  if (hello.restarted) {
    if (hello.previousEpoch === 0 && trackerFollowsStream(session, helloSequence)) {
      return;
    }
    resetSessionBaselines(session, helloSequence);
    ctx.app.debug(`v2 peer restart detected for ${session.key}; sequence and dedup state reset`);
    return;
  }
  if (session.sequenceTracker.expectedSeq === null && !session.hasReceivedData) {
    session.sequenceTracker.seed(helloSequence);
  }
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

/** Parse a HELLO payload and, on success, bind the session identity. */
function parseHelloInfo(
  ctx: ServerContext,
  parsed: ParsedPacket,
  session: ClientSession | null
): { info: Record<string, unknown>; restarted: boolean } | null {
  const { app } = ctx;
  try {
    const info = JSON.parse(parsed.payload.toString());
    app.debug(`v2 hello from client: ${JSON.stringify(info)}`);
    if (session && info && typeof info === "object") {
      applyHelloIdentity(session, info);
      const { secretKey = "", stretchAsciiKey } = ctx.state.options ?? {};
      session.vessel = decodeSenderIdentity(info.vessel, secretKey, {
        stretchAsciiKey: !!stretchAsciiKey
      });
      // The guard key matches the DATA path: session address/port come from rinfo.
      const peerKey = `${session.address}:${session.port}`;
      // Mark the handshake first and unconditionally — a pre-H3 peer sends no
      // epoch, and its DATA must still be distinguishable from a rotated-port
      // replay when another peer shares its NAT address.
      markPeerHandshaked(ctx, peerKey, session.address);
      // Advance the per-peer anti-replay epoch (seeds the window from the HELLO
      // sequence on a strictly higher epoch = legitimate restart; ignores
      // replayed/stale HELLOs). An honoured resync does not seed it: the
      // recovery burst that follows resends packets below the HELLO sequence,
      // possibly more than the window reaches behind a seed.
      const previousEpoch = ctx.replayGuards.get(peerKey)?.epoch ?? 0;
      const helloSequence = parsed.sequence >>> 0;
      const resync = takeHelloResync(ctx, peerKey, info);
      const restarted = applyHelloEpoch(
        ctx,
        peerKey,
        info.epoch,
        resync ? undefined : helloSequence
      );
      applyHelloSequence(ctx, session, helloSequence, { restarted, resync, previousEpoch });
      // A client also repeats its HELLO now and then; that announces nothing.
      if (session.announcedAt === null || restarted || resync) {
        session.announcedAt = performance.now();
      }
      checkPathDictionary(ctx, session, info);
      return { info: info as Record<string, unknown>, restarted };
    }
    return null;
  } catch (parseErr: unknown) {
    const parseMsg = parseErr instanceof Error ? parseErr.message : String(parseErr);
    // Truncate so an attacker-controlled JSON parse error can't bloat the log.
    const truncated = parseMsg.length > 256 ? parseMsg.slice(0, 256) + "…" : parseMsg;
    app.error(`v2 failed to parse HELLO payload: ${truncated}`);
    return null;
  }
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
  rinfo?: { address: string; port: number }
): void {
  const { app, metrics } = ctx;
  // HELLO is HMAC-authenticated by parseHeader, so it is safe to allocate a
  // long-lived session here (the handshake is the intended trigger).
  const session = rinfo ? getOrCreateSession(ctx, rinfo) : null;
  if (rinfo && !session) {
    // Over per-IP cap: drop without creating state.
    return;
  }
  if (parsed.payload.length > HELLO_PAYLOAD_MAX_BYTES) {
    app.debug(
      `[v2-server] HELLO payload ${parsed.payload.length}B exceeds cap ${HELLO_PAYLOAD_MAX_BYTES}B — rejecting`
    );
    metrics.malformedPackets = (metrics.malformedPackets || 0) + 1;
    return;
  }
  const hello = parseHelloInfo(ctx, parsed, session);
  if (session) {
    primeSessionRequests(ctx, session, secretKey);
    if (hello) {
      handleFleetHello(ctx, session, hello.info, hello.restarted);
    }
  }
}

/** Handle a METADATA (0x06) packet: rate-limit then decode/dispatch. */
async function handleMetadataDispatch(
  ctx: ServerContext,
  parsed: ParsedPacket,
  secretKey: string,
  rinfo?: { address: string; port: number }
): Promise<void> {
  const { clientSessions } = ctx;
  // METADATA is decrypted+authenticated inside handleMetadataPacket before any
  // envelope/session state is mutated, so only ever look up an EXISTING session.
  const session = rinfo ? (clientSessions.get(`${rinfo.address}:${rinfo.port}`) ?? null) : null;
  // Apply the same rate limit used for DATA. Per-session limiter when a session
  // exists, otherwise a per-IP pre-auth limiter.
  if (udpPacketRateLimited(ctx, session, rinfo, "META")) {
    return;
  }
  await handleMetadataPacket(ctx, parsed, secretKey, session, rinfo);
}

/**
 * Report the two ways epoch-bound authentication refuses a packet, which have
 * the same symptom and completely different remedies.
 *
 * Reporting them with one message was worse than reporting neither: it told
 * operators "the sender is not using it" while the sender was using it, which
 * points at the wrong machine and at a setting that is already correct.
 *
 * @returns true when the error was one of these, so the caller stops.
 */
function reportEpochAuthError(ctx: ServerContext, msg: string): boolean {
  const { app, metrics, recordError } = ctx;

  if (msg.includes("EPOCH_BOUND_AUTH flag not set")) {
    // The sender genuinely is not binding: a configuration mismatch, NOT an
    // attack and NOT a key problem. The generic auth branch reported it as
    // "packet tampered or wrong key", sending operators after a key mismatch
    // that does not exist.
    metrics.epochAuthMismatches = (metrics.epochAuthMismatches || 0) + 1;
    noteLinkEvent(metrics, "refused-epoch");
    app.error(
      "v2 epoch-bound authentication mismatch: this receiver requires " +
        "epochBoundAuth and the sender is not using it. Set the same " +
        "epochBoundAuth value on both ends of this hop."
    );
    recordError("encryption", "v2 epoch-bound authentication mismatch (peer configuration)");
    return true;
  }

  if (msg.includes("requires an established peer epoch")) {
    // The sender IS binding, but no HELLO has established its epoch yet, so
    // there is nothing to verify against. That is the ordinary startup window:
    // a client whose first DATA overtakes its own HELLO produces a short burst
    // and then works. Reported as transient, at debug, because an error-level
    // line here reads as a fault on a link that is about to come up.
    metrics.epochAuthPending = (metrics.epochAuthPending || 0) + 1;
    app.debug(
      "v2 epoch-bound authentication: no established epoch for this peer yet; " +
        "packet refused until its HELLO completes. A brief burst at startup is " +
        "expected. Persisting means the HELLO is not arriving — check that this " +
        "peer's DATA and HELLO leave from the same address and port."
    );
    return true;
  }

  return false;
}

/** Map a caught receivePacket error to the right log + recordError category. */
function reportReceiveError(ctx: ServerContext, error: unknown): void {
  const { app, metrics, recordError } = ctx;
  const msg = error instanceof Error ? error.message : String(error);
  if (reportEpochAuthError(ctx, msg)) {
    return;
  }
  if (error instanceof DecryptError) {
    const hint = error.keyMismatchHint
      ? " (possible stretchAsciiKey or key-format mismatch between peers)"
      : "";
    app.error(`v2 decryption/authentication failed${hint}: ${msg}`);
    recordError("encryption", `v2 decryption/authentication failed${hint}`);
  } else if (msg.includes("Unsupported state") || msg.includes("auth")) {
    app.error("v2 authentication failed: packet tampered or wrong key");
    recordError("encryption", "v2 authentication failed");
  } else if (msg.includes("decrypt")) {
    app.error(`v2 decryption error: ${msg}`);
    recordError("encryption", `v2 decryption error: ${msg}`);
  } else if (msg.includes("decompress")) {
    app.error(`v2 decompression error: ${msg}`);
    recordError("compression", `v2 decompression error: ${msg}`);
  } else if (msg.includes("CRC") || msg.includes("magic") || msg.includes("Packet")) {
    metrics.malformedPackets = (metrics.malformedPackets || 0) + 1;
    noteLinkEvent(metrics, "refused-format");
    app.error(`v2 packet error: ${msg}`);
    recordError("general", `v2 packet error: ${msg}`);
  } else {
    if (msg.includes("AUTHENTICATED_HEADER flag not set")) {
      noteLinkEvent(metrics, "refused-headers");
    }
    app.error(`v2 receivePacket error: ${msg}`);
    recordError("general", `v2 receivePacket error: ${msg}`);
  }
}

/**
 * The epoch an incoming packet's auth tag must be bound to.
 *
 * Strictly a read-only lookup. This runs on EVERY inbound datagram, before any
 * authentication has happened, so it must not allocate: `getReplayGuard` inserts
 * a guard and LRU-evicts to stay under the cap, which would let a spoofed source
 * port flood churn out the guards of established peers. An evicted peer reverts
 * to epoch 0 and its DATA is then rejected as a replay by the fail-closed rule
 * in `data-handler.ts` until it re-handshakes — a remote DoS.
 *
 * A missing guard yields 0, which is the right answer anyway: a source we have
 * never completed a handshake with is precisely the replayed/spoofed case, and
 * under epoch-bound auth the parser rejects epoch 0 rather than falling back to
 * the epoch-independent tag.
 */
function peerAuthEpoch(ctx: ServerContext, rinfo?: { address: string; port: number }): number {
  if (!rinfo) return 0;
  return ctx.replayGuards.get(`${rinfo.address}:${rinfo.port}`)?.epoch ?? 0;
}

/** An authenticated packet arrived: its sender is there, whatever happens to its data. */
function noteHeard(ctx: ServerContext, rinfo?: { address: string; port: number }): void {
  const now = performance.now();
  ctx.metrics.lastHeardAt = now;
  const session = rinfo && ctx.clientSessions.get(`${rinfo.address}:${rinfo.port}`);
  if (!session) return;
  session.heardAt = now;
  // An idle client sends nothing but heartbeats. It is still there, so its
  // session must not expire.
  session.lastPacketTime = Date.now();
}

/**
 * Whether a packet without this protocol's header comes from a client with this
 * key in Basic (v1) mode. Its packets have no header, but they authenticate.
 * One packet a second is tried: the rest of a flood tells nothing new.
 */
function isBasicPacket(ctx: ServerContext, packet: Buffer, secretKey: string): boolean {
  const now = performance.now();
  if (now - ctx.mut.lastBasicPacketTryAt < 1000) return false;
  ctx.mut.lastBasicPacketTryAt = now;
  try {
    decryptBinary(packet, secretKey, { stretchAsciiKey: !!ctx.state.options?.stretchAsciiKey });
    return true;
  } catch {
    return false;
  }
}

/** Route an accepted, authenticated packet to its type's handler. */
async function dispatchByType(
  ctx: ServerContext,
  packet: Buffer,
  parsed: ParsedPacket,
  secretKey: string,
  rinfo?: { address: string; port: number }
): Promise<void> {
  switch (parsed.type) {
    case PacketType.HEARTBEAT:
      ctx.app.debug("v2 heartbeat received");
      noteHeard(ctx, rinfo);
      return;
    case PacketType.HELLO:
      noteHeard(ctx, rinfo);
      await handleHelloPacket(ctx, parsed, secretKey, rinfo);
      return;
    case PacketType.METADATA:
      await handleMetadataDispatch(ctx, parsed, secretKey, rinfo);
      return;
    case PacketType.FLEET_ACK:
      handleFleetAck(ctx, parsed, rinfo);
      return;
    case PacketType.FLEET_NAK:
      await handleFleetNak(ctx, parsed, rinfo);
      return;
    case PacketType.DATA:
      await handleDataPacket(ctx, packet, parsed, secretKey, rinfo);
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
      noteLinkEvent(
        metrics,
        isBasicPacket(ctx, packet, secretKey) ? "refused-mode" : "refused-format"
      );
      app.debug("Received non-v2 packet, ignoring");
      return;
    }

    const parsed = packetParser.parseHeader(packet, {
      secretKey,
      epoch: peerAuthEpoch(ctx, rinfo)
    });

    if (!isPacketAccepted(ctx, parsed)) {
      return;
    }

    await dispatchByType(ctx, packet, parsed, secretKey, rinfo);
  } catch (error: unknown) {
    reportReceiveError(ctx, error);
  }
}
