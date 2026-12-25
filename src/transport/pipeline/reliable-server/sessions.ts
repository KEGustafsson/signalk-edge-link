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
  isAt,
  isReplaced,
  isSamePlace,
  lastPlaceOf,
  placesOf,
  preAuthRateLimited,
  runsAt,
  SILENT_MS,
  type ClientRun,
  type Place,
  type StatusRequest
} from "./context";
import { serialAhead } from "../../../foundation/serial";

import {
  MANY_SESSIONS_AT_ADDRESS,
  MAX_CLIENT_SESSIONS,
  MAX_NAK_SEQUENCES_PER_PACKET,
  UDP_RATE_LIMIT_WINDOW,
  UDP_RATE_LIMIT_MAX_PACKETS
} from "../../../foundation/constants";

/**
 * How much a session is needed: 1, but -1 if its client is gone. And 0 without an epoch or
 * without DATA so far: a single recorded packet can have started it.
 */
function needOf(ctx: ServerContext, session: ClientSession): number {
  const isSilent = session.lastPacketTime < Date.now() - SILENT_MS;
  const isGone = isSilent || placesOf(ctx, session).length === 0;
  return isGone ? -1 : Number(session.hasReceivedData && !!ctx.runs.get(session.key)?.epoch);
}

/** Remove the session that is needed least. Of several, the one silent for the longest. */
function removeLeastNeeded(ctx: ServerContext, sessions: ClientSession[]): string {
  const least = sessions.reduce((a, b) =>
    (needOf(ctx, b) - needOf(ctx, a) || b.lastPacketTime - a.lastPacketTime) < 0 ? b : a
  );
  // Else those of others would not count until its last readings are too old.
  forgetTelemetry(ctx, least);
  removeSession(ctx, least.key);
  return least.key;
}

/**
 * Make room at an IP address for the session of a run, if that has no epoch.
 *
 * With an epoch, a run is one start of a client and has one session, wherever its packets
 * come from. So clients behind one router do not limit each other. Without one, there is a
 * session for each address and port, and anybody can start those with recorded packets. So
 * there are only a few of them for each IP address.
 */
function makeRoomFor(ctx: ServerContext, { epoch, address }: ClientRun): void {
  if (epoch) return;
  const { app, clientSessions, runs, MAX_SESSIONS_PER_IP } = ctx;
  const others = [...clientSessions.values()].filter(
    (other) => other.address === address && !runs.get(other.key)?.epoch
  );
  if (others.length < MAX_SESSIONS_PER_IP) return;
  const removed = removeLeastNeeded(ctx, others);
  app.debug(
    `[v2-server] Per-IP session limit (${MAX_SESSIONS_PER_IP}) reached for ${address}: evicted session ${removed}`
  );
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

  makeRoomFor(ctx, run);
  if (clientSessions.size >= MAX_CLIENT_SESSIONS) {
    const all = [...clientSessions.values()];
    const isThere = (other: ClientSession) => other.address === address;
    const isFree = (other: ClientSession) =>
      isThere(other) || !other.hasReceivedData || needOf(ctx, other) < 0;
    // Nobody can take the sessions of all others from one address.
    const isMany = all.filter(isThere).length >= MANY_SESSIONS_AT_ADDRESS;
    const removed = removeLeastNeeded(ctx, isMany ? all.filter(isFree) : all);
    app.error(`[v2-server] Session evicted (at capacity ${MAX_CLIENT_SESSIONS}): ${removed}`);
  }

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
        // While another client has its address, only its next HELLO tells where to ask it.
        if (placesOf(ctx, session).length === 0) return false;
        app.debug(`[v2-server] packet loss from ${key}: seqs ${missing.join(", ")}`);
        void sendNAK(ctx, missing, session);
        return true;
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
    isAckKeptBack: false,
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

/** Remove a session. */
export function removeSession(ctx: ServerContext, key: string): void {
  const session = ctx.clientSessions.get(key);
  if (!session) return;
  session.sequenceTracker.reset();
  // What is being encoded or sent again checks this before it goes out.
  session.fleet = null;
  ctx.clientSessions.delete(key);
  rememberDeparted(ctx, session);
}

/**
 * Keep a session whose client sends nothing new, for example an idle one's heartbeats. Not that
 * of a fleet member whose address another client has by now: the packet can be late or recorded,
 * and the member's claim to its vessel ends with its session. If the member is still there, it
 * gets nothing from the fleet, and says hello again.
 */
export function keepSession(ctx: ServerContext, session: ClientSession): void {
  if (!session.fleet || !isReplaced(ctx, session)) session.lastPacketTime = Date.now();
}

/** An authenticated packet arrived: its sender is there, whatever happens to its data. */
export function noteHeard(ctx: ServerContext, session: ClientSession | null | undefined): void {
  const now = performance.now();
  ctx.metrics.lastHeardAt = now;
  if (!session) return;
  session.heardAt = now;
  keepSession(ctx, session);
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
 * Send a packet to each place where a client can be. It is enough if one can be sent.
 *
 * @returns false if there is none
 */
async function sendToEach(ctx: ServerContext, places: Place[], packet: Buffer): Promise<boolean> {
  const sending = places.map((place) => sendUDP(ctx, packet, place));
  const results = await Promise.allSettled(sending);
  const isSent = results.some(({ status }) => status === "fulfilled");
  const [failure] = results as PromiseRejectedResult[];
  if (failure && !isSent) throw failure.reason;
  return isSent;
}

/**
 * Send NAK for missing packets back to a specific client.
 */
export async function sendNAK(
  ctx: ServerContext,
  missingSeqs: number[],
  session: ClientSession
): Promise<void> {
  const { app, metrics, packetBuilder } = ctx;
  const { key } = session;

  // Split large (coalesced) loss batches into MTU-safe NAK datagrams so a big
  // burst loss does not build one oversized, fragmenting packet.
  const chunks: number[][] = [];
  for (let i = 0; i < missingSeqs.length; i += MAX_NAK_SEQUENCES_PER_PACKET) {
    chunks.push(missingSeqs.slice(i, i + MAX_NAK_SEQUENCES_PER_PACKET));
  }
  // One that fails does not keep back the others. And none waits for the one before it:
  // meanwhile, another client could get the address.
  const sending = chunks.map(async (chunk) => {
    try {
      bindBuilderEpochForPeer(ctx, key);
      const packet = packetBuilder.buildNAKPacket(chunk);
      if (!(await sendToEach(ctx, placesOf(ctx, session), packet))) return;

      metrics.naksSent = (metrics.naksSent ?? 0) + 1;
      app.debug(`Sent NAK for client ${key}: missing=${chunk.join(", ")}`);
    } catch (err: unknown) {
      app.error(`Failed to send NAK chunk: ${err instanceof Error ? err.message : String(err)}`);
    }
  });
  await Promise.all(sending);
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

/** Send the cumulative ACK of a session now, to where the client was heard last. */
export async function sendAck(ctx: ServerContext, session: ClientSession): Promise<void> {
  const { app, metrics } = ctx;
  const { key, sequenceTracker } = session;
  const { expectedSeq } = sequenceTracker;
  if (expectedSeq === null) {
    return;
  }
  const ackSeq = (expectedSeq - 1) >>> 0;
  const sign = ctx.runs.get(key)?.signs[0];
  const place = sign ?? session;
  // What comes from there can be of another client that has nearly the same numbers. An ACK that
  // is ahead of it could do harm there.
  session.isAckKeptBack =
    (!!sign && serialAhead(ackSeq, sign.sequence)) || !isAt(ctx, session, place);
  session.lastAckSeq = ackSeq;
  session.lastAckSentAt = Date.now();
  if (session.isAckKeptBack) return;
  try {
    await sendUDP(ctx, buildSessionAck(ctx, session, ackSeq), place);
    metrics.acksSent = (metrics.acksSent ?? 0) + 1;
    app.debug(`Sent ACK for client ${key}: seq=${ackSeq}`);
  } catch (err: unknown) {
    // It is due again.
    session.lastAckSeq = null;
    app.error(`Failed to send ACK to ${key}: ${err instanceof Error ? err.message : String(err)}`);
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
  // In case it got lost.
  return Date.now() - session.lastAckSentAt >= ctx.ackResendInterval;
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
  const run = ctx.runs.get(session.key);
  if (!run) return;
  const place = lastPlaceOf(run);
  const request: StatusRequest = { state: "due" };
  run.statusRequests = [request];
  if (!isAt(ctx, session, place)) return;
  bindBuilderEpochForPeer(ctx, session.key);
  const packet = ctx.packetBuilder.buildFullStatusRequestPacket({ secretKey });
  // Its last sign can be a copy from elsewhere, or late: then the client is at the other place.
  const other = isSamePlace(run.from, place) ? session : run.from;
  const isAlsoThere = !isSamePlace(other, place) && isAt(ctx, session, other);
  request.state = "sending";
  try {
    const sending = sendUDP(ctx, packet, place);
    // Whether this one can be sent does not matter.
    if (isAlsoThere) sendUDP(ctx, packet, other).catch(() => {});
    await sending;
    request.state = "sent";
  } catch (err: unknown) {
    request.state = "due";
    throw err;
  }
  ctx.app.debug(`[v2-server] FULL_STATUS_REQUEST sent for client ${session.key}`);
}

/**
 * Ask a client that has just been heard for its full state: once in a session, if the
 * operator enabled full-status-on-restart, and if an earlier request was kept back.
 */
export function requestStatusIfDue(
  ctx: ServerContext,
  session: ClientSession,
  secretKey: string
): void {
  const isFirst = !session.statusRequested && ctx.state.options?.requestFullStatusOnRestart;
  const isDue = ctx.runs.get(session.key)?.statusRequests.some(({ state }) => state === "due");
  if (!isFirst && !isDue) return;
  session.statusRequested = true;
  sendFullStatusRequest(ctx, session, secretKey).catch((err: unknown) => {
    ctx.app.debug(
      `[v2-server] FULL_STATUS_REQUEST send failed: ${err instanceof Error ? err.message : String(err)}`
    );
  });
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
  const run = ctx.runs.get(session.key);
  const secretKey = ctx.state.options?.secretKey;
  if (session.gapResyncPending || !secretKey || !run) return;
  session.gapResyncPending = true;
  // A packet of the client can come before that turn ends. Then it is sent with that one.
  run.statusRequests = [{ state: "due" }];
  setImmediate(() => {
    session.gapResyncPending = false;
    if (ctx.clientSessions.get(session.key) !== session) return;
    requestStatusIfDue(ctx, session, secretKey);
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
  if (await sendToEach(ctx, placesOf(ctx, session), packet)) {
    ctx.app.debug(`[v2-server] META_REQUEST sent for client ${session.key}`);
  }
}

/**
 * Shared UDP rate limit for authenticated channels (DATA and METADATA).
 * An established session uses its own per-session window; a new peer falls back to
 * the per-IP pre-auth limiter.
 * Returns true when the packet must be dropped (metrics already recorded).
 */
export function udpPacketRateLimited(
  ctx: ServerContext,
  rinfo: Place | undefined,
  channel: "DATA" | "META"
): boolean {
  const { app, metrics, clientSessions } = ctx;
  const run = rinfo && runsAt(ctx, rinfo).find((r) => clientSessions.has(r.key));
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
