"use strict";

/**
 * Signal K Edge Link - reliable server handling of the HELLO `resync` field.
 *
 * After a bonding failover or failback the client re-handshakes on the new
 * link with `resync: true` (protocol-v3-spec §HELLO). The session behind that
 * link may still expect a sequence from before the last switch, while the
 * packets in between were delivered and acknowledged on the other link; left
 * alone, it NAKs them, counts them lost and finally gives up on them. On an
 * honoured resync the session drops its expected sequence, its loss window and
 * its value-dedup cache, so the next DATA starts a new baseline.
 *
 * Only the session's own tracking is reset: the per-peer replay window that
 * rejects copied DATA packets is untouched, so a resync cannot reopen it.
 *
 * @module transport/pipeline/reliable-server/hello-resync
 */

import { getReplayGuard } from "./context";
import type { ServerContext, ClientSession } from "./context";
import { helloNewer, helloOrder } from "./fleet-replay";

/** Drop a session's expected sequence and packet-loss window. */
export function resetSessionSequence(session: ClientSession): void {
  session.sequenceTracker.reset();
  session.lossBaseSeq = null;
  session.lossHighestSeq = null;
  session.lossReceivedCount = 0;
  session.lastLossExpected = 0;
  session.lastLossReceived = 0;
  session.lastAckSeq = null;
}

/**
 * Drop everything a session holds about the sender's previous baseline, after
 * an accepted restart (higher epoch) or resync HELLO: the expected sequence,
 * the loss window, the ACK timing and the value-dedup cache. The
 * one-per-session full-status requests are re-armed with them, as on a
 * metadata sender restart: otherwise a sentinel whose absolute value was lost
 * after the reset would find no baseline and could not ask for one again.
 *
 * With `nextSequence` (the HELLO header sequence of a restarted peer) the
 * tracker is seeded there instead of waiting for the first DATA, and the
 * session counts as having had no DATA until the new stream's first arrives.
 */
export function resetSessionBaselines(session: ClientSession, nextSequence?: number): void {
  resetSessionSequence(session);
  if (nextSequence !== undefined) {
    session.sequenceTracker.seed(nextSequence);
    session.hasReceivedData = false;
  }
  session.ackRecvTimes?.clear();
  session.valueDedupState = null;
  session.statusRequested = false;
  session.dedupResyncRequestedAt = undefined;
}

/**
 * Record this HELLO's order for the peer and report whether it is a resync
 * request to honour: `resync: true` on a HELLO strictly newer, by epoch and
 * then timestamp, than every earlier HELLO from this `address:port`. A copied
 * or reordered HELLO is not newer, so replaying a captured resync HELLO does
 * nothing. The client's HELLO timestamps strictly increase, so each retry of
 * a resync HELLO is honoured, matching the client, which resets its own
 * baselines on every retry.
 */
export function takeHelloResync(
  ctx: ServerContext,
  peerKey: string,
  info: Record<string, unknown>
): boolean {
  const guard = getReplayGuard(ctx, peerKey);
  const order = helloOrder(info);
  if (!helloNewer(order, guard.lastHello)) {
    return false;
  }
  guard.lastHello = order;
  return info.resync === true;
}
