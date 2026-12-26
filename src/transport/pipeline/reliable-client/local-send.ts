"use strict";

/**
 * Signal K Edge Link - reliable client first sends of DATA, in order.
 *
 * Every DATA packet is queued for retransmission under its sequence and then
 * goes out from here, in sequence order: a packet's first send starts only
 * after every earlier packet's first send has completed. A packet whose send
 * fails on this host (socket error, ENOBUFS after the send retries) keeps its
 * place and is sent again before any later DATA. Order matters: in a fresh
 * session the first DATA the server receives sets its sequence baseline, so a
 * later packet arriving first would make an earlier one invisible as a gap,
 * and the ACK for the later packet would then remove the earlier one from the
 * queue undelivered. Waiting for a NAK or a recovery burst cannot help in that
 * case, and a retransmit must not send a later packet first either (see
 * {@link retransmitAllowed}).
 *
 * Also owns the byte/packet accounting for DATA: a packet counts once in
 * `bandwidth.bytesOut` / `packetsOut`, when it first leaves this host, by
 * its own send, a local retry, or a retransmit.
 *
 * @module transport/pipeline/reliable-client/local-send
 */

import type { ClientContext } from "./context";
import { udpSendAsync } from "./lifecycle";
import { serialAhead } from "../../../foundation/serial";

/** Delay before retrying a failed first send when no later send triggers it. */
export const LOCAL_SEND_RETRY_MS = 1000;

/** A packet whose first send has not completed, oldest first. */
interface HeldPacket {
  seq: number;
  sentCount: number;
  /** Waited behind an earlier packet or failed once: restart its send clock. */
  delayed: boolean;
  /** A send of it failed on this host (logged as an error once). */
  failed: boolean;
}

/** Called once per packet whose first send completes from here. */
export type HeldSentHandler = (seq: number, packet: Buffer, sentCount: number) => void;

/** Per-pipeline state for first sends. */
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

/** The part of a retransmit-queue entry that records a completed send. */
export interface TransmitRecord {
  transmitted: boolean;
}

/**
 * Count a DATA packet in the outbound traffic counters the first time a send
 * of it completes. `entry` is the queue entry taken before the send started:
 * overlapping sends of one packet (a first send and a NAK retransmit) share
 * it, so the packet counts once, and it stays valid after the entry leaves
 * the queue (ACK, expiry) while a send is in flight, so a send that completes
 * then still counts.
 */
export function countFirstTransmission(
  ctx: ClientContext,
  entry: TransmitRecord | undefined,
  packet: Buffer
): void {
  if (!entry || entry.transmitted) {
    return;
  }
  entry.transmitted = true;
  const { bandwidth } = ctx.metricsApi.metrics;
  bandwidth.bytesOut += packet.length;
  bandwidth.packetsOut++;
}

/**
 * Oldest sequence whose first send has not completed and that is still
 * queued, or null. Entries that left the queue or were sent by a retransmit
 * are skipped here and dropped by the next flush.
 */
function oldestUnsent(ctx: ClientContext): number | null {
  for (const { seq } of localSendState(ctx).held) {
    const entry = ctx.retransmitQueue.get(seq);
    if (entry && !entry.transmitted) {
      return seq;
    }
  }
  return null;
}

/**
 * True when a retransmit of `seq` keeps sequence order: no earlier packet is
 * still waiting for its first send. The oldest such packet itself may be
 * retransmitted; that completes its first send.
 */
export function retransmitAllowed(ctx: ClientContext, seq: number): boolean {
  const oldest = oldestUnsent(ctx);
  return oldest === null || !serialAhead(seq >>> 0, oldest >>> 0);
}

/**
 * Queue `seq` for its first send after every earlier one and run the flush.
 * Resolves when this flush pass ends, sent or not; a failure leaves the rest
 * waiting and schedules a retry.
 */
export function sendInOrder(
  ctx: ClientContext,
  seq: number,
  sentCount: number,
  target: { address: string; port: number },
  onSent: HeldSentHandler
): Promise<void> {
  const local = localSendState(ctx);
  local.held.push({ seq, sentCount, delayed: local.held.length > 0, failed: false });
  local.target = target;
  local.onSent = onSent;
  return flushHeld(ctx);
}

/**
 * Resume first sends after a retransmit completed the oldest waiting one, so
 * later packets do not wait for the retry timer.
 */
export function resumeFirstSends(ctx: ClientContext): void {
  if (localSendState(ctx).held.length > 0 && !ctx.mut.pipelineStopped) {
    void flushHeld(ctx);
  }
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

/** Log a failed first send: an error the first time, then at debug. */
function reportFailure(ctx: ClientContext, head: HeldPacket, error: unknown): void {
  const msg = error instanceof Error ? error.message : String(error);
  const waiting = localSendState(ctx).held.length;
  if (!head.failed) {
    head.failed = true;
    ctx.app.error(`v2 DATA seq=${head.seq} send failed, retrying before later DATA: ${msg}`);
  } else {
    ctx.app.debug(`v2 DATA seq=${head.seq} still not sent (${waiting} waiting): ${msg}`);
  }
  head.delayed = true;
}

/**
 * Send waiting packets in order. The head stays first while its send is in
 * flight, so a packet queued meanwhile waits behind it. A packet that left the
 * queue (ACK, expiry, eviction) or whose send has completed meanwhile, for
 * example by a NAK retransmit, needs nothing more from here. A retransmit
 * counts as an attempt before its send completes, so a failed one keeps the
 * packet waiting and ahead of later DATA. Reads the live list, so packets
 * queued while a send is awaited are sent in the same pass.
 */
async function drainHeld(ctx: ClientContext): Promise<void> {
  const { retransmitQueue } = ctx;
  const local = localSendState(ctx);
  while (local.held.length > 0 && !ctx.mut.pipelineStopped) {
    const head = local.held[0];
    const entry = retransmitQueue.get(head.seq);
    if (!entry || entry.transmitted || !local.target) {
      local.held.shift();
      continue;
    }
    try {
      await udpSendAsync(ctx, entry.packet, local.target.address, local.target.port);
    } catch (error: unknown) {
      reportFailure(ctx, head, error);
      scheduleRetry(ctx);
      return;
    }
    local.held.shift();
    if (head.delayed) {
      retransmitQueue.restartSendClock(head.seq);
    }
    countFirstTransmission(ctx, entry, entry.packet);
    local.onSent?.(head.seq, entry.packet, head.sentCount);
  }
}

/** Drop waiting packets and cancel the retry; pipeline stop. */
export function stopLocalSend(ctx: ClientContext): void {
  const local = localSendState(ctx);
  if (local.timer) {
    clearTimeout(local.timer);
    local.timer = null;
  }
  local.held.length = 0;
}
