"use strict";

/**
 * Signal K Edge Link - Reliable Server Pipeline: session lifecycle + transport
 *
 * Session allocation/eviction/expiry, UDP send, and ACK/NAK emission helpers.
 *
 * @module transport/pipeline/reliable-server/sessions
 */

import { SequenceTracker } from "../../reliability/sequence";
import type { ServerContext, ClientSession } from "./context";
import { bindBuilderEpochForPeer, preAuthRateLimited } from "./context";
import { serialAhead } from "../../../foundation/serial";

import {
  MAX_CLIENT_SESSIONS,
  MAX_NAK_SEQUENCES_PER_PACKET,
  UDP_RATE_LIMIT_WINDOW,
  UDP_RATE_LIMIT_MAX_PACKETS
} from "../../../foundation/constants";

/** Senders remembered after their session was removed; the oldest are forgotten. */
const DEPARTED_SENDERS_MAX = 100;
/** Packets of a sender that changed its address can still arrive from the old one for this long. */
const HANDOVER_MS = 10_000;

/**
 * Get or create a session object for the given rinfo.
 */
/** Evict the oldest session (by last-packet time) when the table is at capacity. */
function evictOldestSessionIfFull(ctx: ServerContext): void {
  const { app, clientSessions } = ctx;
  if (clientSessions.size < MAX_CLIENT_SESSIONS) {
    return;
  }
  let oldestKey: string | null = null;
  let oldestTime = Infinity;
  for (const [k, s] of clientSessions) {
    if (s.lastPacketTime < oldestTime) {
      oldestTime = s.lastPacketTime;
      oldestKey = k;
    }
  }
  if (oldestKey) {
    removeSession(ctx, oldestKey);
    app.error(`[v2-server] Session evicted (at capacity ${MAX_CLIENT_SESSIONS}): ${oldestKey}`);
  }
}

/**
 * Make room for a new session from `address` when that address is already at
 * its per-IP cap.
 *
 * The cap stops one spoofing source filling the global session table. Evicting
 * that address's least-recently-used session preserves the cap — the address
 * still holds at most `MAX_SESSIONS_PER_IP` slots — while letting a legitimate
 * client through. Refusing outright punished the ordinary case: one client
 * behind a NAT address that changes source port a few times inside
 * SESSION_IDLE_TTL_MS (socket recovery, a CGNAT rebind) had its new port
 * rejected, HELLO included, so it could not even handshake its way back, and
 * stayed locked out until a dead session aged out minutes later.
 *
 * Counts in place rather than allocating: under a spoofed-port flood this runs
 * on every new-key packet.
 *
 * @returns true when the caller may create the session.
 */
function makeRoomForAddress(ctx: ServerContext, address: string): boolean {
  const { app, metrics, clientSessions, MAX_SESSIONS_PER_IP } = ctx;

  let ipSessionCount = 0;
  let staleKey: string | null = null;
  let staleTime = Infinity;
  for (const s of clientSessions.values()) {
    if (s.address !== address) {
      continue;
    }
    ipSessionCount++;
    if (s.lastPacketTime < staleTime) {
      staleTime = s.lastPacketTime;
      staleKey = s.key;
    }
  }

  if (ipSessionCount < MAX_SESSIONS_PER_IP) {
    return true;
  }

  if (staleKey === null) {
    // Unreachable in practice (the count only rises when a session for this
    // address was seen), but never process a packet under an unstored session.
    metrics.rateLimitedPackets = (metrics.rateLimitedPackets || 0) + 1;
    return false;
  }

  removeSession(ctx, staleKey);
  app.debug(
    `[v2-server] Per-IP session limit (${MAX_SESSIONS_PER_IP}) reached for ${address}: evicted LRU session ${staleKey}`
  );
  return true;
}

export function getOrCreateSession(
  ctx: ServerContext,
  rinfo: { address: string; port: number }
): ClientSession | null {
  const { app, metrics, clientSessions, nakTimeout, MAX_SESSIONS_PER_IP } = ctx;
  const key = `${rinfo.address}:${rinfo.port}`;

  // Fast path: session already exists (most common case).
  const existing = clientSessions.get(key);
  if (existing) {
    existing.lastPacketTime = Date.now();
    existing.heardAt = performance.now();
    return existing;
  }

  // Per-IP first, then global. When this address is already at its own cap and
  // the table happens to be full, the per-IP eviction frees the slot this
  // session will occupy — so running the global eviction first would throw an
  // unrelated peer out for nothing.
  if (!makeRoomForAddress(ctx, rinfo.address)) {
    return null;
  }

  // Evict the oldest idle session if we are still at capacity.
  evictOldestSessionIfFull(ctx);

  // Guard against a re-entrant creation that may have added the session during
  // either eviction scan above.
  if (clientSessions.has(key)) {
    const session = clientSessions.get(key)!;
    session.lastPacketTime = Date.now();
    session.heardAt = performance.now();
    return session;
  }

  const session: ClientSession = {
    key,
    sourceClientInstanceId: null,
    clientId: null,
    address: rinfo.address,
    port: rinfo.port,
    sequenceTracker: new SequenceTracker({
      nakTimeout,
      maxNakRounds: ctx.maxNakRounds,
      // Re-NAK at growing intervals scaled by the client's reported RTT, so a
      // gap is not abandoned while the retransmit is still on its way.
      nakBackoff: true,
      onLossDetected: (missing: number[]) => {
        app.debug(`[v2-server] packet loss from ${key}: seqs ${missing.join(", ")}`);
        sendNAK(ctx, missing, { address: rinfo.address, port: rinfo.port });
      },
      onGapAbandoned: (sequence: number) => {
        // The sender never produced this packet within its retransmit budget.
        // Advancing past it keeps the cumulative ACK moving; record it so the
        // gap is visible rather than looking like a clean stream.
        ctx.metrics.abandonedSequences = (ctx.metrics.abandonedSequences ?? 0) + 1;
        // debug, not error: on a lossy link this fires once per unrecoverable
        // gap, which would bury genuine operator-actionable errors under a
        // steady stream of per-packet lines. The `abandonedSequences` counter
        // above is the durable signal and is published in the status metrics.
        app.debug(
          `[v2-server] gave up on seq ${sequence} from ${key} after ${ctx.maxNakRounds} NAK rounds; advancing window`
        );
        requestResyncAfterGap(ctx, session);
      }
    }),
    lastAckSeq: null,
    lastAckSentAt: 0,
    hasReceivedData: false,
    lastPacketTime: Date.now(),
    heardAt: performance.now(),
    announcedAt: null,
    // per-session loss window counters
    lossBaseSeq: null,
    lossHighestSeq: null,
    lossReceivedCount: 0,
    lastLossExpected: 0,
    lastLossReceived: 0,
    // per-session UDP rate limiting
    rateLimitCount: 0,
    rateLimitWindowStart: Date.now(),
    // META_REQUEST bookkeeping
    metaRequested: false,
    // FULL_STATUS_REQUEST bookkeeping
    statusRequested: false,
    // Stale-envelope rejection for METADATA packets
    lastMetaEnvSeq: null,
    metaChunkWindow: new Map<number, Set<number>>(),
    lastSourceEnvSeq: null,
    sourceChunkWindow: new Map<number, Set<number>>(),
    // Same-as-last value dedup expansion (created lazily when needed)
    valueDedupState: null,
    lastSourceRefRequestAt: 0,
    gapResyncPending: false,
    // Fleet sharing: set when a fleet HELLO is accepted
    fleet: null
  };
  clientSessions.set(key, session);
  app.debug(`[v2-server] new client session: ${key}`);
  return session;
}

/** The connection id a sender announced, without the address its session id carries. */
export function senderName(session: Pick<ClientSession, "sourceClientInstanceId">): string | null {
  const [name, address] = (session.sourceClientInstanceId ?? "").split("@");
  return name && address ? name : null;
}

/**
 * Whether `session` belongs to a sender that is now heard from another address,
 * as after a restart, a network change or a switch of bonding links.
 *
 * The announced name alone does not tell: several boats may use the same one.
 * A sender that moved announces itself at the new address and is silent at the
 * old one from then on; a second boat keeps talking.
 */
export function hasMoved(ctx: ServerContext, session: ClientSession): boolean {
  const name = senderName(session);
  const announcedAt = session.announcedAt ?? -Infinity;
  if (!name) return false;
  for (const other of ctx.clientSessions.values()) {
    if (
      other.announcedAt !== null &&
      other.announcedAt > announcedAt &&
      other.announcedAt >= session.heardAt - HANDOVER_MS &&
      senderName(other) === name
    ) {
      return true;
    }
  }
  return false;
}

/** A sender starts to talk from this address. If it was gone, it is back. */
export function noteAnnounced(ctx: ServerContext, session: ClientSession): void {
  session.announcedAt = performance.now();
  const name = senderName(session);
  for (const [key, departed] of ctx.departedSenders) {
    if (departed.name === name) ctx.departedSenders.delete(key);
  }
}

/** Remove a session. Who left and when stays known, so the operator can still see it. */
function removeSession(ctx: ServerContext, key: string): void {
  const session = ctx.clientSessions.get(key);
  if (!session) return;
  session.sequenceTracker.reset();
  ctx.clientSessions.delete(key);
  const name = senderName(session);
  if (!name || hasMoved(ctx, session)) return;
  // Deleting first moves the entry to the end, so the oldest one is forgotten.
  ctx.departedSenders.delete(key);
  ctx.departedSenders.set(key, { name, heardAt: session.heardAt });
  if (ctx.departedSenders.size > DEPARTED_SENDERS_MAX) {
    ctx.departedSenders.delete(ctx.departedSenders.keys().next().value!);
  }
}

/**
 * Remove sessions that have been idle longer than SESSION_IDLE_TTL_MS.
 */
export function expireIdleSessions(ctx: ServerContext): void {
  const { app, clientSessions, SESSION_IDLE_TTL_MS } = ctx;
  const now = Date.now();
  // Collect keys to evict first, then delete — avoids modifying the Map
  // during iteration, which can cause entries to be silently skipped in V8.
  const toEvict: string[] = [];
  for (const [key, session] of clientSessions) {
    if (now - session.lastPacketTime > SESSION_IDLE_TTL_MS) {
      toEvict.push(key);
    }
  }
  for (const key of toEvict) {
    removeSession(ctx, key);
    app.debug(`[v2-server] session expired (idle): ${key}`);
  }
}

// sequenceTracker is now per-session; kept for backward-compat test access
export function getFirstSessionTracker(ctx: ServerContext): SequenceTracker {
  const first = ctx.clientSessions.values().next().value;
  return first
    ? first.sequenceTracker
    : new SequenceTracker({ nakTimeout: ctx.nakTimeout, maxNakRounds: ctx.maxNakRounds });
}

/**
 * Send UDP packet to a destination.
 */
export function sendUDP(
  ctx: ServerContext,
  packet: Buffer,
  destination: { address: string; port: number }
): Promise<void> {
  if (!destination) {
    throw new Error("No client address known");
  }
  if (!ctx.state.socketUdp) {
    throw new Error("UDP socket not initialized");
  }

  return new Promise<void>((resolve, reject) => {
    ctx.state.socketUdp!.send(
      packet,
      destination.port,
      destination.address,
      (err: Error | null) => {
        if (err) {
          reject(err);
        } else {
          resolve();
        }
      }
    );
  });
}

/**
 * Send NAK for missing packets back to a specific client.
 */
export async function sendNAK(
  ctx: ServerContext,
  missingSeqs: number[],
  destination: { address: string; port: number }
): Promise<void> {
  const { app, metrics, packetBuilder } = ctx;
  if (missingSeqs.length === 0) {
    return;
  }
  if (!destination) {
    return;
  }

  // Split large (coalesced) loss batches into MTU-safe NAK datagrams so a big
  // burst loss does not build one oversized, fragmenting packet. Each chunk is
  // sent independently: a failure on one chunk must not suppress the rest, since
  // the coalesced batch is cleared after this single callback (no retry path).
  for (let i = 0; i < missingSeqs.length; i += MAX_NAK_SEQUENCES_PER_PACKET) {
    const chunk = missingSeqs.slice(i, i + MAX_NAK_SEQUENCES_PER_PACKET);
    try {
      bindBuilderEpochForPeer(ctx, `${destination.address}:${destination.port}`);
      const nakPacket = packetBuilder.buildNAKPacket(chunk);
      await sendUDP(ctx, nakPacket, destination);

      metrics.naksSent = (metrics.naksSent ?? 0) + 1;
      app.debug(
        `Sent NAK to ${destination.address}:${destination.port}: missing=${chunk.join(", ")}`
      );
    } catch (err: unknown) {
      app.error(
        `Failed to send NAK chunk to ${destination.address}:${destination.port}: ${
          err instanceof Error ? err.message : String(err)
        }`
      );
    }
  }
}

/** Remember when an accepted DATA sequence arrived, for {@link ackDelayFor}. */
export function recordDataReceipt(session: ClientSession, sequence: number, now: number): void {
  const times = (session.ackRecvTimes ??= new Map<number, number>());
  times.set(sequence >>> 0, now);
  const expected = session.sequenceTracker.expectedSeq;
  if (expected === null || times.size < 2) {
    return;
  }
  // Only the cumulative ACK point and the buffered sequences ahead of it can
  // still be the subject of an ACK.
  const ackPoint = (expected - 1) >>> 0;
  for (const seq of times.keys()) {
    if (serialAhead(ackPoint, seq) || times.size > ACK_RECV_TIMES_MAX) {
      times.delete(seq);
    }
  }
}

/** Upper bound on remembered DATA receipt times per session. */
const ACK_RECV_TIMES_MAX = 4096;

/**
 * Milliseconds between receipt of DATA `ackSeq` and now, clamped to uint16, or
 * undefined when its receipt time is not known (e.g. it was abandoned).
 */
export function ackDelayFor(
  session: ClientSession,
  ackSeq: number,
  now: number
): number | undefined {
  const at = session.ackRecvTimes?.get(ackSeq >>> 0);
  return at === undefined ? undefined : Math.min(0xffff, Math.max(0, now - at));
}

/**
 * Build the cumulative ACK for `session`. When the receipt time of `ackSeq`
 * is known the payload carries receiveWindow and ackDelayMs (bytes 4..9); a
 * client that reads only the first 4 bytes is unaffected.
 */
export function buildSessionAck(
  ctx: ServerContext,
  session: ClientSession,
  ackSeq: number
): Buffer {
  bindBuilderEpochForPeer(ctx, session.key);
  const ackDelayMs = ackDelayFor(session, ackSeq, Date.now());
  if (ackDelayMs === undefined) {
    return ctx.packetBuilder.buildACKPacket(ackSeq);
  }
  return ctx.packetBuilder.buildACKPacket(ackSeq, {
    receiveWindow: session.sequenceTracker.maxGapTracking,
    ackDelayMs
  });
}

/**
 * Send periodic ACK to all active client sessions.
 */
export async function sendPeriodicACKs(ctx: ServerContext): Promise<void> {
  const { app, metrics, clientSessions, ackResendInterval } = ctx;
  for (const session of clientSessions.values()) {
    if (!session.hasReceivedData) {
      continue;
    }
    if (session.sequenceTracker.expectedSeq === null) {
      continue;
    }
    // Its DATA is being refused: re-sending the old cumulative ACK would keep
    // the client from noticing (its rehandshake trigger is ACK silence).
    if (session.dataRefusedAt) {
      continue;
    }

    const currentExpected = session.sequenceTracker.expectedSeq >>> 0;
    const ackSeq = (currentExpected - 1) >>> 0;

    const isDuplicateAck = session.lastAckSeq !== null && ackSeq === session.lastAckSeq;
    const timeSinceLastAck = Date.now() - session.lastAckSentAt;
    if (isDuplicateAck && timeSinceLastAck < ackResendInterval) {
      continue;
    }

    try {
      const ackPacket = buildSessionAck(ctx, session, ackSeq);
      await sendUDP(ctx, ackPacket, { address: session.address, port: session.port });

      session.lastAckSeq = ackSeq;
      session.lastAckSentAt = Date.now();
      metrics.acksSent = (metrics.acksSent ?? 0) + 1;
      app.debug(`Sent ACK to ${session.key}: seq=${ackSeq}`);
    } catch (err: unknown) {
      app.error(
        `Failed to send ACK to ${session.key}: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }
}

/**
 * Build and send a FULL_STATUS_REQUEST (0x08) control packet to a client.
 */
export async function sendFullStatusRequest(
  ctx: ServerContext,
  session: ClientSession,
  secretKey: string
): Promise<void> {
  bindBuilderEpochForPeer(ctx, session.key);
  const packet = ctx.packetBuilder.buildFullStatusRequestPacket({ secretKey });
  await sendUDP(ctx, packet, { address: session.address, port: session.port });
  ctx.app.debug(`[v2-server] FULL_STATUS_REQUEST sent to ${session.key}`);
}

/**
 * Ask the client to resend its state after a packet was given up on.
 *
 * The cumulative ACK moves past the lost packet, so the client cannot tell it
 * from a delivered one when every NAK for it was lost. The values it carried
 * are missing here, and a later value-dedup sentinel would expand to the
 * value before them. A FULL_STATUS_REQUEST makes the client clear its dedup
 * baseline and replay its values (rate-limited on the client). Structured
 * sources need no help here: a reference to one this server does not hold is
 * detected and requested on its own (data-handler.ts).
 *
 * The sequences of one loss burst share their NAK timers, so they are given
 * up on in the same turn of the event loop. One request, sent once that turn
 * ends, covers all of them; a later gap gets its own.
 */
function requestResyncAfterGap(ctx: ServerContext, session: ClientSession): void {
  if (session.gapResyncPending || !ctx.state.options?.secretKey) {
    return;
  }
  session.gapResyncPending = true;
  setImmediate(() => {
    session.gapResyncPending = false;
    const secretKey = ctx.state.options?.secretKey;
    if (!secretKey || ctx.clientSessions.get(session.key) !== session) {
      return;
    }
    sendFullStatusRequest(ctx, session, secretKey).catch((err: unknown) => {
      ctx.app.debug(
        `[v2-server] FULL_STATUS_REQUEST (gap trigger) send failed: ${err instanceof Error ? err.message : String(err)}`
      );
    });
  });
}

/**
 * Build and send a META_REQUEST (0x07) control packet to a client.
 */
export async function sendMetaRequest(
  ctx: ServerContext,
  session: ClientSession,
  secretKey: string
): Promise<void> {
  // Errors propagate to the caller's .catch() so they are recorded once.
  bindBuilderEpochForPeer(ctx, session.key);
  const packet = ctx.packetBuilder.buildMetaRequestPacket({ secretKey });
  await sendUDP(ctx, packet, { address: session.address, port: session.port });
  ctx.app.debug(`[v2-server] META_REQUEST sent to ${session.key}`);
}

/**
 * Shared UDP rate limit for authenticated channels (DATA and METADATA).
 * An established session uses its own per-session window; a new peer falls
 * back to the per-IP pre-auth limiter. Returns true when the packet must be
 * dropped (metrics already recorded).
 */
export function udpPacketRateLimited(
  ctx: ServerContext,
  session: ClientSession | null,
  rinfo: { address: string; port: number } | undefined,
  channel: "DATA" | "META"
): boolean {
  const { app, metrics } = ctx;
  const recordLimited = (): true => {
    metrics.rateLimitedPackets = (metrics.rateLimitedPackets || 0) + 1;
    if (channel === "META") {
      metrics.bandwidth.metaRateLimitedPackets =
        (metrics.bandwidth.metaRateLimitedPackets || 0) + 1;
    }
    return true;
  };

  if (session) {
    const now = Date.now();
    if (now - session.rateLimitWindowStart >= UDP_RATE_LIMIT_WINDOW) {
      session.rateLimitCount = 0;
      session.rateLimitWindowStart = now;
    }
    session.rateLimitCount++;
    if (session.rateLimitCount > UDP_RATE_LIMIT_MAX_PACKETS) {
      app.debug(
        channel === "META"
          ? `[v2-server] rate limited META from ${session.key}`
          : `[v2-server] rate limited ${session.key}: ${session.rateLimitCount} packets in window`
      );
      return recordLimited();
    }
    return false;
  }
  if (rinfo && preAuthRateLimited(ctx, rinfo.address)) {
    return recordLimited();
  }
  return false;
}
