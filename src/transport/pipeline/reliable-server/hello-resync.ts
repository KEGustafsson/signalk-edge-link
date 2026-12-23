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

import type { ClientSession, ReplayGuard, ServerContext } from "./context";
import type { HelloOrder } from "./fleet-replay";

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
 * Whether a HELLO is outdated: a copy of one that this `address:port` sent, or
 * one that was overtaken on the way. It then does not show who is there now.
 *
 * A higher epoch than before is a restart, also when the clock was set back. In
 * the run with the highest epoch the timestamps rise. Another client at the same
 * address can have a lower epoch, but sends later than all before it. A HELLO
 * with neither, from a client before 2.8, cannot be judged and passes.
 */
export function isOldHello(
  ctx: ServerContext,
  peerKey: string,
  { epoch, ts }: HelloOrder
): boolean {
  const guard = ctx.replayGuards.get(peerKey);
  if (!guard || (!epoch && !ts) || epoch > guard.epoch) return false;
  return ts <= (epoch === guard.epoch ? guard.epochHelloTs : guard.helloTs);
}

/** Remember when an accepted HELLO was sent. Call it before the HELLO raises the guard's epoch. */
export function noteHelloOrder(guard: ReplayGuard, { epoch, ts }: HelloOrder): void {
  if (epoch > guard.epoch) guard.epochHelloTs = ts;
  else if (epoch === guard.epoch) guard.epochHelloTs = Math.max(guard.epochHelloTs, ts);
  guard.helloTs = Math.max(guard.helloTs, ts);
}
