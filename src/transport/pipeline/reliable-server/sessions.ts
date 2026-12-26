"use strict";

/**
 * Signal K Edge Link - Reliable Server Pipeline: session lifecycle + transport
 *
 * Session allocation/eviction/expiry, UDP send, and ACK/NAK emission helpers.
 *
 * @module transport/pipeline/reliable-server/sessions
 */

import { SequenceTracker } from "../../reliability/sequence";
import type { ServerContext, ClientRun, ClientSession, Place } from "./context";
import { endStream, leaveFleet } from "./fleet";
import { rememberDeparted } from "./senders";
import { releaseSlot } from "./telemetry";
import { serialAhead } from "../../../foundation/serial";

import {
  MAX_CLIENT_SESSIONS,
  MAX_NAK_SEQUENCES_PER_PACKET,
  UDP_RATE_LIMIT_WINDOW,
  UDP_RATE_LIMIT_MAX_PACKETS
} from "../../../foundation/constants";

/**
 * If there are too many sessions, the most silent one goes. But if one IP address has more than
 * half of them, it is one of those. So clients at one address cannot push out all the others.
 *
 * If its client is still there, its next DATA, METADATA or HELLO starts a new one.
 *
 * To be called after a packet, which can have started a session.
 */
export function evictIfTooMany(ctx: ServerContext): void {
  const { app, clientSessions } = ctx;
  if (clientSessions.size <= MAX_CLIENT_SESSIONS) return;
  const all = [...clientSessions.values()];
  const counts = new Map<string, number>();
  for (const { run } of all) counts.set(run.address, (counts.get(run.address) ?? 0) + 1);
  const crowd = all.filter(({ run }) => counts.get(run.address)! > MAX_CLIENT_SESSIONS / 2);
  const { key } = (crowd.length > 0 ? crowd : all).reduce((a, b) =>
    b.run.heardAt < a.run.heardAt ? b : a
  );
  removeSession(ctx, key, { keepsVessel: true });
  app.error(`[v2-server] Session evicted (at capacity ${MAX_CLIENT_SESSIONS}): ${key}`);
}

/** A client never goes back in its sequence: that only happens with another run. */
const NEVER = 0x7fffffff;

/**
 * The session of a client that is there: something has just come from it. If it has none, a new one.
 * A copy must not bring back a client that is gone. So do not call this for a packet that can be
 * one, unless there is a session.
 */
export function sessionOf(ctx: ServerContext, run: ClientRun): ClientSession {
  const session = ctx.clientSessions.get(run.key) ?? createSession(ctx, run);
  run.heardAt = ctx.metrics.lastHeardAt = performance.now();
  session.lastPacketTime = Date.now();
  return session;
}

function createSession(ctx: ServerContext, run: ClientRun): ClientSession {
  const { app, clientSessions, nakTimeout } = ctx;
  const { key } = run;
  const session: ClientSession = {
    key,
    run,
    sequenceTracker: new SequenceTracker({
      nakTimeout,
      behindResyncThreshold: NEVER,
      maxNakRounds: ctx.maxNakRounds,
      // Re-NAK at growing intervals scaled by the client's reported RTT, so a
      // gap is not abandoned while the retransmit is still on its way.
      nakBackoff: true,
      heardWithin: (ms) => performance.now() - run.heardAt <= ms,
      onLossDetected: (missing: number[]) => {
        app.debug(`[v2-server] packet loss from ${key}: seqs ${missing.join(", ")}`);
        void sendNAK(ctx, missing, run);
      },
      onGapAbandoned: (sequence: number) => {
        // No NAK has brought this packet, or the client says that it is gone.
        // Advancing past it keeps the cumulative ACK moving; record it so the
        // gap is visible rather than looking like a clean stream.
        ctx.metrics.abandonedSequences = (ctx.metrics.abandonedSequences ?? 0) + 1;
        // debug, not error: on a lossy link this fires once per unrecoverable
        // gap, which would bury genuine operator-actionable errors under a
        // steady stream of per-packet lines. The `abandonedSequences` counter
        // above is the durable signal and is published in the status metrics.
        app.debug(`[v2-server] gave up on seq ${sequence} from ${key}; advancing window`);
        requestResyncAfterGap(ctx, session);
      }
    }),
    lastAckSeq: null,
    lastAckSentAt: 0,
    hasReceivedData: false,
    lastPacketTime: 0,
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
    // Same-as-last value dedup expansion (created lazily when needed)
    valueDedupState: null,
    lastSourceRefRequestAt: 0,
    gapResyncPending: false,
    // Fleet sharing: set when a fleet HELLO is accepted
    fleet: null
  };
  // It has to know what the last session was still missing.
  session.sequenceTracker.begin(run.data);
  clientSessions.set(key, session);
  app.debug(`[v2-server] new client session: ${key}`);
  return session;
}

/** Remove a session. The client gives up its vessel, unless only its session has to go. */
export function removeSession(ctx: ServerContext, key: string, { keepsVessel = false } = {}): void {
  const session = ctx.clientSessions.get(key);
  if (!session) return;
  session.sequenceTracker.reset();
  if (keepsVessel) endStream(ctx, session);
  else leaveFleet(ctx, session);
  releaseSlot(ctx, session);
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
export function sendUDP(ctx: ServerContext, packet: Buffer, destination: Place): Promise<void> {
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
  run: ClientRun
): Promise<void> {
  const { app, metrics } = ctx;

  // Split large (coalesced) loss batches into MTU-safe NAK datagrams so a big
  // burst loss does not build one oversized, fragmenting packet. Each chunk is
  // sent independently: a failure on one chunk must not suppress the rest, since
  // the coalesced batch is cleared after this single callback (no retry path).
  for (let i = 0; i < missingSeqs.length; i += MAX_NAK_SEQUENCES_PER_PACKET) {
    const chunk = missingSeqs.slice(i, i + MAX_NAK_SEQUENCES_PER_PACKET);
    try {
      await sendUDP(ctx, run.packetBuilder.buildNAKPacket(chunk), run);

      metrics.naksSent = (metrics.naksSent ?? 0) + 1;
      app.debug(`Sent NAK to ${run.key}: missing=${chunk.join(", ")}`);
    } catch (err: unknown) {
      app.error(
        `Failed to send NAK chunk to ${run.key}: ${err instanceof Error ? err.message : String(err)}`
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
 * is known the payload carries receiveWindow and ackDelayMs (bytes 4..9).
 */
export function buildSessionAck(session: ClientSession, ackSeq: number): Buffer {
  const { run, sequenceTracker } = session;
  const ackDelayMs = ackDelayFor(session, ackSeq, Date.now());
  if (ackDelayMs === undefined) {
    return run.packetBuilder.buildACKPacket(ackSeq);
  }
  return run.packetBuilder.buildACKPacket(ackSeq, {
    receiveWindow: sequenceTracker.maxGapTracking,
    ackDelayMs
  });
}

/** Send the cumulative ACK of a session now. */
export async function sendAck(ctx: ServerContext, session: ClientSession): Promise<void> {
  const { app, metrics } = ctx;
  const { expectedSeq } = session.sequenceTracker;
  if (expectedSeq === null) {
    return;
  }
  const ackSeq = (expectedSeq - 1) >>> 0;
  try {
    await sendUDP(ctx, buildSessionAck(session, ackSeq), session.run);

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

/** Whether a session has something new to acknowledge, or its last ACK is to be repeated. */
function isAckDue(ctx: ServerContext, session: ClientSession): boolean {
  const { expectedSeq } = session.sequenceTracker;
  if (!session.hasReceivedData || expectedSeq === null) {
    return false;
  }
  const isNew = (expectedSeq - 1) >>> 0 !== session.lastAckSeq;
  return isNew || Date.now() - session.lastAckSentAt >= ctx.ackResendInterval;
}

/**
 * Send periodic ACK to all active client sessions.
 */
export async function sendPeriodicACKs(ctx: ServerContext): Promise<void> {
  for (const session of ctx.clientSessions.values()) {
    if (isAckDue(ctx, session)) {
      await sendAck(ctx, session);
    }
  }
}

/** Send a request to a client. One that does not leave this host is due again at its next HELLO. */
async function sendRequest(
  ctx: ServerContext,
  session: ClientSession,
  packet: Buffer,
  made: "metaRequested" | "statusRequested"
): Promise<void> {
  try {
    await sendUDP(ctx, packet, session.run);
  } catch (err: unknown) {
    session[made] = false;
    throw err;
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
  const packet = session.run.packetBuilder.buildFullStatusRequestPacket({ secretKey });
  await sendRequest(ctx, session, packet, "statusRequested");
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
  const packet = session.run.packetBuilder.buildMetaRequestPacket({ secretKey });
  await sendRequest(ctx, session, packet, "metaRequested");
  ctx.app.debug(`[v2-server] META_REQUEST sent to ${session.key}`);
}

/**
 * Rate limit of a client for its DATA and METADATA. Returns true when the
 * packet must be dropped (metrics already recorded).
 */
export function isRateLimited(
  ctx: ServerContext,
  session: ClientSession,
  channel: "DATA" | "META"
): boolean {
  const { app, metrics } = ctx;
  const now = Date.now();
  if (now - session.rateLimitWindowStart >= UDP_RATE_LIMIT_WINDOW) {
    session.rateLimitCount = 0;
    session.rateLimitWindowStart = now;
  }
  session.rateLimitCount++;
  if (session.rateLimitCount <= UDP_RATE_LIMIT_MAX_PACKETS) {
    return false;
  }
  app.debug(
    `[v2-server] rate limited ${channel} from ${session.key}: ${session.rateLimitCount} packets in window`
  );
  metrics.rateLimitedPackets = (metrics.rateLimitedPackets || 0) + 1;
  if (channel === "META") {
    metrics.bandwidth.metaRateLimitedPackets = (metrics.bandwidth.metaRateLimitedPackets || 0) + 1;
  }
  return true;
}
