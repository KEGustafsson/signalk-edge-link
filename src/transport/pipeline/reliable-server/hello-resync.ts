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
import { helloNewer, type HelloOrder } from "./fleet-replay";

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

/** Clients remembered for an `address:port`; the one heard longest ago is forgotten. */
const HELLO_CLIENTS_MAX = 8;

/** Tells the clients at one address apart. */
export interface HelloClient {
  /** The context of the vessel, when the client says which one it is on. */
  vessel: string | undefined;
  /** Its connection id. Different vessels can use the same one. */
  name: string;
}

const clientKey = ({ vessel, name }: HelloClient): string => vessel ?? name;

/**
 * Whether this client sent a HELLO at least as new from this `address:port`
 * before, by epoch and then timestamp. It is then a copied or a late one, which
 * does not show who is there now.
 *
 * Only HELLOs of one client are compared: epochs and clocks of two say nothing
 * about which came later. Clients before 3.0 send no epoch, so only the
 * timestamp counts. A HELLO without either cannot be judged, and passes.
 */
export function isOldHello(
  ctx: ServerContext,
  peerKey: string,
  client: HelloClient,
  order: HelloOrder
): boolean {
  const last = ctx.replayGuards.get(peerKey)?.hellos.get(clientKey(client));
  if (!last || (!order.epoch && !order.ts)) return false;
  return order.epoch && last.epoch ? !helloNewer(order, last) : order.ts <= last.ts;
}

/**
 * Remember an accepted HELLO, and report whether it is newer than every earlier
 * one from its `address:port`. Only then is its `resync` request honoured.
 */
export function recordHello(
  ctx: ServerContext,
  peerKey: string,
  client: HelloClient,
  order: HelloOrder
): boolean {
  const { hellos } = getReplayGuard(ctx, peerKey);
  const newest = [...hellos.values()].every((last) => helloNewer(order, last));
  // One that cannot be judged must not replace what the others are judged by.
  if (!order.epoch && !order.ts) return newest;
  const remember = (key: string) => {
    hellos.delete(key);
    hellos.set(key, order);
  };
  // The same run sent HELLOs before it knew its vessel. A late one of those is
  // outdated as well.
  const unnamed = hellos.get(client.name);
  if (client.vessel && unnamed && unnamed.epoch === order.epoch) remember(client.name);
  remember(clientKey(client));
  if (hellos.size > HELLO_CLIENTS_MAX) hellos.delete(hellos.keys().next().value!);
  return newest;
}
