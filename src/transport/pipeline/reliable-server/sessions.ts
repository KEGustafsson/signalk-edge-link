"use strict";

/**
 * Signal K Edge Link - Reliable Server Pipeline: session lifecycle + transport
 *
 * Session allocation/eviction/expiry, UDP send, and ACK/NAK emission helpers.
 *
 * @module transport/pipeline/reliable-server/sessions
 */

import { ClientWindow } from "../../reliability/client-window";
import { SequenceTracker } from "../../reliability/sequence";
import type { ServerContext, ClientSession } from "./context";
import { rememberDeparted } from "./senders";
import { forgetTelemetry } from "./telemetry";
import {
  bindBuilderEpochForPeer,
  isCurrent,
  isReplaced,
  isSamePlace,
  peerKeyOf,
  preAuthRateLimited,
  runsAt,
  type ClientRun,
  type Place
} from "./context";
import { serialAhead } from "../../../foundation/serial";

import {
  MAX_CLIENT_SESSIONS,
  MAX_NAK_SEQUENCES_PER_PACKET,
  UDP_RATE_LIMIT_WINDOW,
  UDP_RATE_LIMIT_MAX_PACKETS
} from "../../../foundation/constants";

/** A client that gets no ACK for 30 s says hello again, so it needs its session no more. */
const SILENT_MS = 60_000;

/** When the client of a session said hello: 0 if it has not, and -1 if it is silent. */
const helloOf = (ctx: ServerContext, { key, lastPacketTime }: ClientSession): number =>
  lastPacketTime < Date.now() - SILENT_MS ? -1 : (ctx.runs.get(key)?.lastHello?.ts ?? 0);

/**
 * The session that makes room for another one: one that is silent, else that of the
 * client that said hello the longest ago. Recorded packets are of runs that did so
 * before the client that is there.
 */
function leastNeeded(ctx: ServerContext, sessions: ClientSession[]): ClientSession {
  return sessions.reduce((a, b) =>
    (helloOf(ctx, b) - helloOf(ctx, a) || b.lastPacketTime - a.lastPacketTime) < 0 ? b : a
  );
}

/** Make room for a session when the table is at capacity. */
function evictSessionIfFull(ctx: ServerContext): void {
  const { app, clientSessions } = ctx;
  if (clientSessions.size < MAX_CLIENT_SESSIONS) {
    return;
  }
  const { key } = leastNeeded(ctx, [...clientSessions.values()]);
  removeSession(ctx, key);
  app.error(`[v2-server] Session evicted (at capacity ${MAX_CLIENT_SESSIONS}): ${key}`);
}

/** The client that is there, and one that was or that somebody sends recorded packets of. */
const MAX_SESSIONS_AT_PLACE = 2;

/**
 * Make room for a session at `place` when there are enough at that address and port, or
 * at that address.
 *
 * The cap for an address stops one spoofing source filling the global session table.
 * Evicting one of that address's sessions preserves the cap — the address still holds
 * at most `MAX_SESSIONS_PER_IP` slots — while letting a legitimate client through.
 * Refusing outright punished the ordinary case: a client that is restarted a few times
 * inside SESSION_IDLE_TTL_MS would be rejected, silently, until an old session aged out
 * up to five minutes later.
 *
 * @param moving - the session that is to come there, if it exists already. It gives way to
 *   those of clients that have said hello, since its own may not be there. If it is, its
 *   next packet starts a session like any other.
 */
function makeRoomAt(ctx: ServerContext, place: Place, moving?: ClientSession): void {
  const { app, clientSessions, MAX_SESSIONS_PER_IP } = ctx;
  const sessions = [...clientSessions.values()].filter(
    (s) => s.address === place.address && s !== moving
  );
  const there = sessions.filter((s) => isSamePlace(s, place));
  // Not of a client that is still there: a recorded packet can be why we make room.
  there.filter((s) => isReplaced(ctx, s)).forEach((s) => forgetTelemetry(ctx, s));
  const isPlaceFull = there.length >= MAX_SESSIONS_AT_PLACE;
  if (!isPlaceFull && sessions.length < MAX_SESSIONS_PER_IP) return;
  const least = leastNeeded(ctx, isPlaceFull ? there : sessions);
  const removed = moving && helloOf(ctx, least) > 0 ? moving : least;
  forgetTelemetry(ctx, removed);
  removeSession(ctx, removed.key);
  if (!isPlaceFull) {
    app.debug(
      `[v2-server] Per-IP session limit (${MAX_SESSIONS_PER_IP}) reached for ${place.address}: evicted session ${removed.key}`
    );
  }
}

/** Get or create the session of a client's run. */
export function sessionOf(ctx: ServerContext, run: ClientRun): ClientSession {
  const { app, clientSessions, nakTimeout } = ctx;
  const { key, address, port } = run;
  const existing = clientSessions.get(key);
  if (existing) {
    existing.lastPacketTime = Date.now();
    return existing;
  }

  // Per-IP first, then global. When this address is already at its own cap and
  // the table happens to be full, the per-IP eviction frees the slot this
  // session will occupy — so running the global eviction first would throw an
  // unrelated peer out for nothing.
  makeRoomAt(ctx, { address, port });
  evictSessionIfFull(ctx);

  const session: ClientSession = {
    key,
    sourceClientInstanceId: null,
    clientId: null,
    sender: null,
    ...run.identity,
    address,
    port,
    sequenceTracker: new ClientWindow({
      nakTimeout,
      maxNakRounds: ctx.maxNakRounds,
      // Re-NAK at growing intervals scaled by the client's reported RTT, so a
      // gap is not abandoned while the retransmit is still on its way.
      nakBackoff: true,
      onLossDetected: (missing: number[]) => {
        app.debug(`[v2-server] packet loss from ${key}: seqs ${missing.join(", ")}`);
        sendNAK(ctx, missing, session);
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
    heardAt: null,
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

/** The client of a run sends from another address now. */
export function moveSession(
  ctx: ServerContext,
  session: ClientSession,
  { address, port }: Place
): void {
  makeRoomAt(ctx, { address, port }, session);
  if (ctx.clientSessions.has(session.key)) {
    Object.assign(session, { address, port });
  }
}

/** Remove a session. */
export function removeSession(ctx: ServerContext, key: string): void {
  const session = ctx.clientSessions.get(key);
  if (!session) return;
  session.sequenceTracker.reset();
  // What is being sent to its client stops.
  session.fleet = null;
  ctx.clientSessions.delete(key);
  rememberDeparted(ctx, session);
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

/** Send to a client: to its address, and to where its last packet came from. */
async function sendToClient(
  ctx: ServerContext,
  packet: Buffer,
  { key, address, port }: Place & { key: string }
): Promise<void> {
  const from = ctx.runs.get(key)?.from;
  const places = [{ address, port }];
  if (from && !isSamePlace(from, places[0])) places.push(from);
  // All at once: one that cannot be reached does not keep it from the other.
  await Promise.all(places.map((place) => sendUDP(ctx, packet, place)));
}

/**
 * Send NAK for missing packets back to a specific client.
 */
export async function sendNAK(
  ctx: ServerContext,
  missingSeqs: number[],
  destination: Place & { key: string }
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
      bindBuilderEpochForPeer(ctx, destination.key);
      const nakPacket = packetBuilder.buildNAKPacket(chunk);
      await sendToClient(ctx, nakPacket, destination);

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
 * Send the cumulative ACK of a session now: to its client, or to another address that a
 * packet of it came from.
 */
export async function sendAck(
  ctx: ServerContext,
  session: ClientSession,
  { address, port }: Place = session
): Promise<void> {
  const { app, metrics } = ctx;
  const { expectedSeq } = session.sequenceTracker;
  if (expectedSeq === null) {
    return;
  }
  const ackSeq = (expectedSeq - 1) >>> 0;
  try {
    await sendUDP(ctx, buildSessionAck(ctx, session, ackSeq), { address, port });
    if (isSamePlace(session, { address, port })) {
      session.lastAckSeq = ackSeq;
      session.lastAckSentAt = Date.now();
    }
    metrics.acksSent = (metrics.acksSent ?? 0) + 1;
    app.debug(`Sent ACK to ${address}:${port}: seq=${ackSeq}`);
  } catch (err: unknown) {
    app.error(
      `Failed to send ACK to ${address}:${port}: ${err instanceof Error ? err.message : String(err)}`
    );
  }
}

/** Whether a session has something new to acknowledge, or its last ACK is to be repeated. */
function isAckDue(ctx: ServerContext, session: ClientSession): boolean {
  const { expectedSeq } = session.sequenceTracker;
  if (!session.hasReceivedData || expectedSeq === null) {
    return false;
  }
  if ((expectedSeq - 1) >>> 0 !== session.lastAckSeq) {
    return true;
  }
  // In case it got lost. Another client that is there by now would take it for the
  // answer to its own packets, and not notice that none of them arrive.
  return Date.now() - session.lastAckSentAt >= ctx.ackResendInterval && isCurrent(ctx, session);
}

/**
 * Send periodic ACK to all active client sessions.
 */
export async function sendPeriodicACKs(ctx: ServerContext): Promise<void> {
  const due = [...ctx.clientSessions.values()].filter((session) => isAckDue(ctx, session));
  await Promise.all(due.map((session) => sendAck(ctx, session)));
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
  await sendToClient(ctx, packet, session);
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
  await sendToClient(ctx, packet, session);
  ctx.app.debug(`[v2-server] META_REQUEST sent to ${session.key}`);
}

/**
 * Shared UDP rate limit for authenticated channels (DATA and METADATA).
 * An established session uses its own per-session window; a new peer, also one at an
 * address that a client may be moving to, falls back to the per-IP pre-auth limiter.
 * Returns true when the packet must be dropped (metrics already recorded).
 */
export function udpPacketRateLimited(
  ctx: ServerContext,
  rinfo: Place | undefined,
  channel: "DATA" | "META"
): boolean {
  const { app, metrics, clientSessions } = ctx;
  const run =
    rinfo && runsAt(ctx, rinfo).find((r) => isSamePlace(r, rinfo) && clientSessions.has(r.key));
  const session = run && clientSessions.get(run.key);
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
