"use strict";

/**
 * Signal K Edge Link - reliable client ARQ reliability.
 *
 * Extracted from the v2 client factory: retransmit-queue pruning, recovery
 * burst draining, ACK/NAK handling, and packet-loss calculation.
 *
 * @module transport/pipeline/reliable-client/reliability
 */

import type { ParsedPacket } from "../../../codec/packet-codec";
import type * as dgram from "dgram";
import type { ClientContext } from "./context";
import { isAnswerToHello, udpSendAsync } from "./lifecycle";
import type { RetransmitPacket } from "../../reliability/retransmit-queue";

import { serialAhead } from "../../../foundation/serial";
import { resetValueDedupState } from "../../../codec/value-dedup";
import { resetPathThrottleState } from "../../../codec/delta-sanitizer";
import { resetSourceElision } from "../../../codec/source-elision";
import { countFirstTransmission, resumeFirstSends, retransmitAllowed } from "./local-send";
import type { TransmitRecord } from "./local-send";

/** Returns true when seq is strictly ahead of reference in uint32 sequence space. */
export const isSeqAhead = serialAhead;

/**
 * Recent loss ratio over the last LOSS_WINDOW_SIZE DATA packets to leave the
 * retransmit queue. Each packet adds exactly one sample, when it leaves:
 * `false` when an ACK covers it without a retransmit, `true` when an ACK
 * covers it after a retransmit or it is dropped unacknowledged (expired,
 * evicted, abandoned, force-drained). Losses and deliveries share one window
 * and arrive together, so a burst of NAKs cannot push out the deliveries it
 * should be weighed against, and a packet NAKed repeatedly counts once.
 */
export function calculatePacketLoss(ctx: ClientContext): number {
  const { lossWindow } = ctx;
  if (lossWindow.length === 0) {
    return 0;
  }
  const samples = lossWindow.toArray();
  return samples.filter(Boolean).length / samples.length;
}

/**
 * Minimum gap between two retransmits of one sequence. The server repeats a
 * NAK every nakTimeout and the copy just sent needs a round trip to be
 * acknowledged, so a shorter gap spends attempts on a packet still in flight.
 */
export function retransmitSpacingMs(ctx: ClientContext): number {
  return Math.max(ctx.reliability.nakTimeout, ctx.congestionControl.getAvgRTT());
}

/**
 * Take `sequences` from the queue for retransmission (spaced per
 * {@link retransmitSpacingMs}) and count abandoned packets. Shared by the NAK
 * and recovery-burst paths. A sequence after one whose first send has not
 * completed is left alone, so a retransmit never sends a later packet first
 * (see local-send); it spends no attempt.
 */
/** A packet taken for retransmission, with its queue entry as it was when
 *  the batch was selected: a later packet of the batch can be acknowledged
 *  or abandoned while an earlier one is sending, and its send must still
 *  count once. */
type SelectedRetransmit = RetransmitPacket & { entry: TransmitRecord | undefined };

function takeRetransmits(ctx: ClientContext, sequences: number[]): SelectedRetransmit[] {
  const { metricsApi, retransmitQueue } = ctx;
  const { metrics, recordError } = metricsApi;
  const inOrder = sequences.filter((seq) => retransmitAllowed(ctx, seq));
  const abandonedBefore = retransmitQueue.abandonedCount;
  const toRetransmit = retransmitQueue.retransmit(inOrder, retransmitSpacingMs(ctx));
  const abandoned = retransmitQueue.abandonedCount - abandonedBefore;
  if (abandoned > 0) {
    // Unrecoverable: the receiver asked for packets we can no longer produce.
    // Surface it — a retransmit pass that sends nothing is otherwise
    // indistinguishable from a healthy no-op in the logs.
    metrics.packetsAbandoned = (metrics.packetsAbandoned ?? 0) + abandoned;
    recordError(
      "sendFailure",
      `Dropped ${abandoned} packet(s) after ${retransmitQueue.maxRetransmits} retransmit attempts (last seq=${retransmitQueue.lastAbandonedSeq})`
    );
  }
  return toRetransmit.map((rp) => ({ ...rp, entry: retransmitQueue.get(rp.sequence) }));
}

/**
 * How long the client has been waiting for an ACK: since the last ACK that
 * proved the active link delivers, or since the first DATA sent while
 * nothing was unanswered (`unansweredSince`), whichever is later; 0 while
 * everything sent has been acknowledged. A quiet period with nothing in
 * flight is not ACK silence: measured from `lastAckAt` alone, the first
 * packet after it looked unanswered for the whole quiet period. Packets
 * expiring from the queue do not restart the wait.
 */
export function ackWaitMs(ctx: ClientContext): number {
  const { unansweredSince, lastAckAt } = ctx.mut;
  if (unansweredSince === null || unansweredSince === undefined) {
    return 0;
  }
  return Math.max(0, performance.now() - Math.max(lastAckAt, unansweredSince));
}

function effectiveRetransmitAge(ctx: ClientContext): number {
  const { congestionControl, reliability } = ctx;
  let maxAge = reliability.retransmitMaxAge;

  // Use the congestion controller's smoothed RTT (EMA) instead of the raw
  // latest sample to avoid volatile timeout swings from single RTT spikes.
  const smoothedRtt = congestionControl.getAvgRTT();
  if (smoothedRtt > 0) {
    const rttBasedAge = Math.round(smoothedRtt * reliability.retransmitRttMultiplier);
    maxAge = Math.min(maxAge, Math.max(reliability.retransmitMinAge, rttBasedAge));
  }

  if (ackWaitMs(ctx) >= reliability.ackIdleDrainAge) {
    maxAge = Math.min(maxAge, reliability.ackIdleDrainAge);
  }

  return Math.max(reliability.retransmitMinAge, maxAge);
}

export function pruneRetransmitQueue(ctx: ClientContext, reason: string): void {
  const { app, metricsApi, retransmitQueue, reliability } = ctx;
  const { metrics } = metricsApi;
  const ackIdleMs = Math.round(ackWaitMs(ctx));
  if (
    reliability.forceDrainAfterAckIdle &&
    ackIdleMs >= reliability.forceDrainAfterMs &&
    retransmitQueue.getSize() > 0
  ) {
    const dropped = retransmitQueue.getSize();
    // Each drained packet leaves unacknowledged: one loss outcome apiece, as
    // for a single drop (onPacketDropped).
    for (let i = 0; i < dropped; i++) {
      ctx.lossWindow.push(true);
    }
    retransmitQueue.clear();
    metrics.queueDepth = 0;
    // The drained packets were never acknowledged, as for a single drop
    // (onPacketDropped): resend absolute values and structured sources.
    resetValueDedupState(ctx.dedupState);
    resetPathThrottleState(ctx.throttleState);
    resetSourceElision(ctx.state);
    app.debug(
      `Force-drained retransmit queue: dropped=${dropped} (${reason}, ackIdle=${ackIdleMs}ms)`
    );
    return;
  }

  const maxAge = effectiveRetransmitAge(ctx);
  const expired = retransmitQueue.expireOld(maxAge);
  if (expired > 0) {
    metrics.queueDepth = retransmitQueue.getSize();
    app.debug(
      `Pruned ${expired} retransmit entries (${reason}, maxAge=${maxAge}ms, queueDepth=${metrics.queueDepth})`
    );
  }
}

export function stopRecoveryBurst(ctx: ClientContext, reason?: string): void {
  const { app, mut } = ctx;
  mut.recoveryHorizonSeq = null;
  if (mut.recoveryDrainTimer) {
    clearInterval(mut.recoveryDrainTimer);
    mut.recoveryDrainTimer = null;
    if (reason) {
      app.debug(`Recovery burst stopped: ${reason}`);
    }
  }
}

/**
 * Send one retransmit (NAK reply or recovery burst) and do its bookkeeping.
 * A packet whose earlier sends all failed locally counts in the outbound
 * traffic counters now, when it first leaves this host, and the first sends
 * waiting behind it resume.
 */
async function sendRetransmit(
  ctx: ClientContext,
  rp: Pick<SelectedRetransmit, "sequence" | "packet" | "entry">,
  target: { address: string; port: number }
): Promise<void> {
  const { metricsApi, mut } = ctx;
  const { metrics } = metricsApi;
  // Taken when the batch was selected: it stays valid if an ACK, expiry or
  // abandonment removes the entry before or during this send.
  const { entry } = rp;
  const firstSend = entry !== undefined && !entry.transmitted;
  await udpSendAsync(ctx, rp.packet, target.address, target.port);
  countFirstTransmission(ctx, entry, rp.packet);
  if (firstSend) {
    resumeFirstSends(ctx);
  }
  mut.monitoringHooks?.packetCapture?.capture(rp.packet, "send", target);
  metrics.retransmissions = (metrics.retransmissions ?? 0) + 1;
  if (mut.monitoringHooks && mut.monitoringHooks.packetLossTracker) {
    mut.monitoringHooks.packetLossTracker.record(true);
  }
}

async function runRecoveryBurst(ctx: ClientContext): Promise<void> {
  const { app, state, metricsApi, retransmitQueue, reliability, mut } = ctx;
  const { metrics } = metricsApi;
  if (mut.recoveryDrainInFlight || !mut.lastAckRinfo) {
    return;
  }
  mut.recoveryDrainInFlight = true;
  try {
    // Skip sequences retransmitted (by a NAK or an earlier tick) within the
    // retransmit spacing, and fresh ones sent within it: neither can have
    // been acknowledged yet. A burst sends each one once. If it gets lost
    // again, the server asks for it. If it has arrived, its ACK can still wait
    // for an earlier one. What was sent after the burst began only waits for its ACK.
    const spacing = Math.max(reliability.recoveryBurstIntervalMs, retransmitSpacingMs(ctx));
    const sinceRequest = performance.now() - mut.recoveryRequestedAt;
    const horizon = mut.recoveryHorizonSeq;
    const pendingSeqs = retransmitQueue
      .getOldestSequences(
        reliability.recoveryBurstSize,
        Math.max(spacing, sinceRequest + 1),
        spacing
      )
      .filter((seq) => horizon !== null && !isSeqAhead(seq, horizon));
    if (pendingSeqs.length === 0) {
      // Nothing old enough to retransmit this tick. Keep the timer while a
      // packet the burst was started for is still queued: one too recent to
      // retransmit now becomes eligible once its spacing has passed.
      if (!recoveryBacklogQueued(ctx)) {
        stopRecoveryBurst(ctx);
      }
      return;
    }

    if (!state.socketUdp) {
      stopRecoveryBurst(ctx, "UDP socket unavailable");
      return;
    }

    const toRetransmit = takeRetransmits(ctx, pendingSeqs);
    for (const rp of toRetransmit) {
      // Check socket liveness before each async send. The socket may have been
      // closed between the previous await and this iteration.
      if (!state.socketUdp) {
        stopRecoveryBurst(ctx, "UDP socket unavailable");
        break;
      }
      await sendRetransmit(ctx, rp, mut.lastAckRinfo);
    }
    metrics.queueDepth = retransmitQueue.getSize();
    app.debug(
      `Recovery burst: retransmitted ${toRetransmit.length}, queueDepth=${metrics.queueDepth}`
    );
  } catch (err: unknown) {
    app.debug(`Recovery burst error: ${err instanceof Error ? err.message : String(err)}`);
    // Stop the interval timer on error so it doesn't keep firing against a
    // broken socket. A fresh burst will be re-scheduled by the next ACK.
    stopRecoveryBurst(ctx);
  } finally {
    mut.recoveryDrainInFlight = false;
  }
}

/** True while a packet sent up to the burst's horizon is still queued. */
function recoveryBacklogQueued(ctx: ClientContext): boolean {
  const horizon = ctx.mut.recoveryHorizonSeq;
  return horizon !== null && ctx.retransmitQueue.hasSequenceAtOrBefore(horizon);
}

function startRecoveryBurstIfNeeded(
  ctx: ClientContext,
  backlogMs: number,
  rinfo: { address: string; port: number } | null
): void {
  const { reliability, retransmitQueue, mut } = ctx;
  // A stopped pipeline starts nothing, even if a restart of the connection
  // cleared the shared state.stopped while one of its sends was in flight.
  if (!reliability.recoveryBurstEnabled || !rinfo || mut.pipelineStopped) {
    return;
  }
  if (backlogMs < reliability.recoveryAckGapMs) {
    return;
  }
  if (retransmitQueue.getSize() === 0) {
    return;
  }

  mut.lastAckRinfo = { address: rinfo.address, port: rinfo.port };
  // Everything sent so far belongs to this burst's backlog.
  mut.recoveryHorizonSeq = (ctx.packetBuilder.getCurrentSequence() - 1) >>> 0;
  mut.recoveryRequestedAt = performance.now();
  if (!mut.recoveryDrainTimer) {
    mut.recoveryDrainTimer = setInterval(() => {
      runRecoveryBurst(ctx);
    }, reliability.recoveryBurstIntervalMs);
  }
  runRecoveryBurst(ctx);
}

/** Update RTT + jitter metrics from a fresh (non-retransmitted) ACK sample, if there is one. */
function recordRttSample(ctx: ClientContext, rttSample: number | null): void {
  if (rttSample === null) return;
  const { metricsApi, rttSamples } = ctx;
  const { metrics } = metricsApi;
  // Reported to one decimal; the buffer keeps full precision because that is
  // what the jitter calculation below needs.
  metrics.rtt = Math.round(rttSample * 10) / 10;
  // Counted so consumers can tell a measured 0 ms from a link that has never
  // been timed at all.
  metrics.rttSamples = (metrics.rttSamples ?? 0) + 1;
  rttSamples.push(rttSample);

  if (rttSamples.length >= 2) {
    const samples = rttSamples.toArray();
    const avg = samples.reduce((a: number, b: number) => a + b, 0) / samples.length;
    const variance =
      samples.reduce((sum: number, s: number) => sum + Math.pow(s - avg, 2), 0) / samples.length;
    // One decimal, not a whole millisecond. Jitter on a healthy link is
    // routinely sub-millisecond, and Math.round collapsed every such value to
    // exactly 0 — indistinguishable from "not measured" and reported as a
    // hard 0 ms by any server ingesting this telemetry. Matches the precision
    // MetricsPublisher already uses when it emits the value.
    metrics.jitter = Math.round(Math.sqrt(variance) * 10) / 10;
  }
}

/**
 * RTT sample for an ACK, or null when the acked packet was retransmitted
 * (Karn's algorithm: the ACK may answer either copy) or is no longer queued.
 * `ackDelayMs` is how long the server held the ACK; it is not network time.
 */
function sampleRtt(ctx: ClientContext, ackedSeq: number, ackDelayMs: number): number | null {
  const entry = ctx.retransmitQueue.get(ackedSeq);
  if (!entry || entry.attempts !== 0) {
    return null;
  }
  // Monotonic, sub-millisecond clock — see sentAtHr in retransmit-queue.ts.
  return Math.max(0, performance.now() - entry.sentAtHr - ackDelayMs);
}

/**
 * ACK bookkeeping for the wait and liveness. An ACK covering everything sent
 * ends the wait on any link: nothing is left to wait for, so idle time after
 * it is not silence. Liveness (`lastAckAt`) needs an ACK on the active link
 * that acknowledges DATA, or covers everything sent after one that did: the
 * server re-sends its last ACK on a timer, and the session behind a standby
 * link keeps ACKing after a failover; neither shows the active link
 * delivering. Nor does the answer to a HELLO, which also covers what the
 * client does not have any more, whether it has arrived or not.
 */
function recordAck(
  ctx: ClientContext,
  now: number,
  acknowledged: number,
  coversAllSent: boolean,
  fromActiveLink: boolean
): void {
  if (coversAllSent) {
    ctx.mut.unansweredSince = null;
  }
  if (acknowledged > 0) {
    ctx.mut.hasDelivered = true;
  }
  const isUpToDate = coversAllSent && ctx.mut.hasDelivered;
  if (fromActiveLink && (acknowledged > 0 || isUpToDate)) {
    ctx.metricsApi.metrics.lastAckedAt = now;
    ctx.mut.lastAckAt = now;
  }
}

/**
 * Handle incoming ACK packet from server. Removes acknowledged packets from
 * the retransmit queue and updates RTT / congestion / recovery state.
 *
 * `fromActiveLink` is false for an ACK that arrived on a bonding link other
 * than the active one: it still acknowledges packets, but does not count as
 * proof that the active link delivers.
 */
export function receiveACK(
  ctx: ClientContext,
  parsed: ParsedPacket,
  rinfo: dgram.RemoteInfo,
  fromActiveLink = true
): void {
  const { app, metricsApi, packetParser, packetBuilder, retransmitQueue, congestionControl, mut } =
    ctx;
  const { metrics, recordError } = metricsApi;
  try {
    const ack = packetParser.parseACKPayloadFull(parsed.payload);
    const ackedSeq = ack.sequence >>> 0;

    // A cumulative ACK beyond the last sequence this client built (a replayed
    // ACK from an earlier session, or a confused peer) would empty the queue
    // and pin lastAckedSeq ahead of the stream, so every genuine ACK after it
    // reads as stale until restart.
    const lastSentSeq = (packetBuilder.getCurrentSequence() - 1) >>> 0;
    if (isSeqAhead(ackedSeq, lastSentSeq)) {
      metrics.outOfRangeAcks = (metrics.outOfRangeAcks ?? 0) + 1;
      app.debug(`Ignored ACK seq=${ackedSeq}: ahead of last sent seq=${lastSentSeq}`);
      return;
    }

    const now = performance.now();
    const rttSample = sampleRtt(ctx, ackedSeq, ack.ackDelayMs ?? 0);
    recordRttSample(ctx, rttSample);

    // How long DATA has waited for an ACK. What went over the last bonding link is sent again in
    // any case.
    const backlogMs = mut.hasSwitchedLink ? Infinity : ackWaitMs(ctx);
    const isAnswer = isAnswerToHello(ctx, parsed.sequence);

    const removed = retransmitQueue.acknowledgeRange(mut.lastAckedSeq, ackedSeq);
    if (mut.lastAckedSeq === null || isSeqAhead(ackedSeq, mut.lastAckedSeq)) {
      mut.lastAckedSeq = ackedSeq;
    }
    recordAck(ctx, now, removed, ackedSeq === lastSentSeq, fromActiveLink);
    mut.lastAckRinfo = rinfo ? { address: rinfo.address, port: rinfo.port } : mut.lastAckRinfo;

    // Update congestion control. Only feed RTT when we have a fresh sample;
    // passing -1 makes the controller's >= 0 guard skip the RTT EMA update.
    congestionControl.updateMetrics({
      rtt: rttSample ?? -1,
      packetLoss: Math.min(1, Math.max(0, calculatePacketLoss(ctx)))
    });

    app.debug(
      `ACK received: seq=${ackedSeq}, removed=${removed}, queueDepth=${retransmitQueue.getSize()}, rtt=${metrics.rtt}ms`
    );

    metrics.queueDepth = retransmitQueue.getSize();
    pruneRetransmitQueue(ctx, "ack");
    // Now the server takes DATA from here. Before, it can have refused all of it.
    if (isAnswer) {
      startRecoveryBurstIfNeeded(ctx, backlogMs, rinfo);
    }
  } catch (err: unknown) {
    const errMsg = err instanceof Error ? err.message : String(err);
    app.error(`Failed to process ACK: ${errMsg}`);
    recordError("general", `ACK processing error: ${errMsg}`);
  }
}

/**
 * Handle incoming NAK packet from server. Retransmits the requested missing
 * packets.
 */
export async function receiveNAK(
  ctx: ClientContext,
  parsed: ParsedPacket,
  udpAddress: string,
  udpPort: number
): Promise<void> {
  const { app, metricsApi, packetParser, retransmitQueue, mut } = ctx;
  const { metrics, recordError } = metricsApi;
  try {
    const missingSeqs = packetParser.parseNAKPayload(parsed.payload);

    app.debug(`NAK received: missing=${missingSeqs.join(", ")}`);

    const toRetransmit = takeRetransmits(ctx, missingSeqs);

    for (const rp of toRetransmit) {
      app.debug(`Retransmitting seq=${rp.sequence}, attempt=${rp.attempt}`);
      await sendRetransmit(ctx, rp, { address: udpAddress, port: udpPort });
    }

    app.debug(`Retransmitted ${toRetransmit.length} packets`);
    metrics.queueDepth = retransmitQueue.getSize();
  } catch (err: unknown) {
    const errMsg = err instanceof Error ? err.message : String(err);
    app.error(`Failed to process NAK: ${errMsg}`);
    recordError("general", `NAK processing error: ${errMsg}`);
  }
}
