"use strict";

/**
 * Signal K Edge Link - reliable client local send failures.
 *
 * A DATA packet whose send fails on this host (socket error, ENOBUFS after the
 * send retries) is already in the retransmit queue under its sequence. It is
 * sent again from here, in sequence order, before any later DATA goes out.
 * Order matters: in a fresh session the first DATA the server receives sets
 * its sequence baseline, so a later packet arriving first would make the
 * failed one invisible as a gap, and the ACK for the later packet would then
 * remove the failed one from the queue undelivered. Waiting for a NAK or a
 * recovery burst cannot help in that case.
 *
 * Also owns the byte/packet accounting for DATA: a packet counts once in
 * `bandwidth.bytesOut` / `packetsOut`, when it first leaves this host, by
 * its own send, a local retry, or a retransmit.
 *
 * @module transport/pipeline/reliable-client/local-send
 */

import type { ClientContext } from "./context";
import { udpSendAsync } from "./lifecycle";

/** Delay before retrying held packets when no later send triggers it. */
export const LOCAL_SEND_RETRY_MS = 1000;

/** Packets waiting for a successful first send, oldest first. */
interface HeldPacket {
  seq: number;
  sentCount: number;
}

/** Called once per held packet that finally leaves this host. */
export type HeldSentHandler = (seq: number, packet: Buffer, sentCount: number) => void;

/** Per-pipeline state for held packets. */
interface LocalSendState {
  held: HeldPacket[];
  timer: ReturnType<typeof setTimeout> | null;
  flushing: Promise<void> | null;
  target: { address: string; port: number } | null;
  onSent: HeldSentHandler | null;
}

/** One state per pipeline context, created on first use. */
const STATES = new WeakMap<ClientContext, LocalSendState>();

function localSendState(ctx: ClientContext): LocalSendState {
  let local = STATES.get(ctx);
  if (!local) {
    local = { held: [], timer: null, flushing: null, target: null, onSent: null };
    STATES.set(ctx, local);
  }
  return local;
}

/**
 * Count a DATA packet in the outbound traffic counters the first time a send
 * of it completes, and mark it transmitted so later sends do not count it
 * again. The queue entry is read when the send completes, not before it
 * started, so a local retry and a NAK retransmit that overlap count the
 * packet once. A packet already gone from the queue was acknowledged after
 * an earlier completed send, which counted it.
 */
export function countFirstTransmission(ctx: ClientContext, seq: number, packet: Buffer): void {
  const entry = ctx.retransmitQueue.get(seq);
  if (!entry || entry.transmitted) {
    return;
  }
  const { bandwidth } = ctx.metricsApi.metrics;
  bandwidth.bytesOut += packet.length;
  bandwidth.packetsOut++;
  ctx.retransmitQueue.markTransmitted(seq);
}

/** True while an earlier DATA packet is still waiting for its first send. */
export function hasHeldPackets(ctx: ClientContext): boolean {
  return localSendState(ctx).held.length > 0;
}

/**
 * Hold `seq` until every earlier held packet has left, then send it. Resolves
 * when this flush pass ends, sent or not; a failure leaves the rest held and
 * schedules a retry.
 */
export function holdAndFlush(
  ctx: ClientContext,
  seq: number,
  sentCount: number,
  target: { address: string; port: number },
  onSent: HeldSentHandler
): Promise<void> {
  const local = localSendState(ctx);
  local.held.push({ seq, sentCount });
  local.target = target;
  local.onSent = onSent;
  return flushHeld(ctx);
}

/** Hold `seq` after its own send failed, and schedule a retry. */
export function holdAfterFailure(
  ctx: ClientContext,
  seq: number,
  sentCount: number,
  target: { address: string; port: number },
  onSent: HeldSentHandler
): void {
  const local = localSendState(ctx);
  local.held.push({ seq, sentCount });
  local.target = target;
  local.onSent = onSent;
  scheduleRetry(ctx);
}

function scheduleRetry(ctx: ClientContext): void {
  const local = localSendState(ctx);
  if (local.timer || ctx.mut.pipelineStopped) {
    return;
  }
  local.timer = setTimeout(() => {
    local.timer = null;
    void flushHeld(ctx);
  }, LOCAL_SEND_RETRY_MS);
  if (typeof local.timer.unref === "function") {
    local.timer.unref();
  }
}

/** Run one flush pass, or join the one in progress. */
function flushHeld(ctx: ClientContext): Promise<void> {
  const local = localSendState(ctx);
  if (!local.flushing) {
    local.flushing = drainHeld(ctx).finally(() => {
      local.flushing = null;
    });
  }
  return local.flushing;
}

/**
 * Send held packets in order. A packet that left the queue (ACK, expiry,
 * eviction) or whose send has completed meanwhile, for example by a NAK
 * retransmit, needs nothing more from here. A retransmit counts as an
 * attempt before its send completes, so a failed one keeps the packet held
 * and ahead of later DATA.
 * Reads the live list, so packets held while a send is awaited are sent in
 * the same pass.
 */
async function drainHeld(ctx: ClientContext): Promise<void> {
  const { app, retransmitQueue } = ctx;
  const local = localSendState(ctx);
  while (local.held.length > 0 && !ctx.mut.pipelineStopped) {
    const { seq, sentCount } = local.held[0];
    const entry = retransmitQueue.get(seq);
    if (!entry || entry.transmitted || !local.target) {
      local.held.shift();
      continue;
    }
    try {
      await udpSendAsync(ctx, entry.packet, local.target.address, local.target.port);
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      app.debug(`v2 DATA seq=${seq} still not sent (${local.held.length} held): ${msg}`);
      scheduleRetry(ctx);
      return;
    }
    local.held.shift();
    retransmitQueue.restartSendClock(seq);
    local.onSent?.(seq, entry.packet, sentCount);
  }
}

/** Drop held packets and cancel the retry; pipeline stop. */
export function stopLocalSend(ctx: ClientContext): void {
  const local = localSendState(ctx);
  if (local.timer) {
    clearTimeout(local.timer);
    local.timer = null;
  }
  local.held.length = 0;
}
