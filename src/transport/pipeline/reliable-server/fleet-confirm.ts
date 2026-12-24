"use strict";

/**
 * Signal K Edge Link - Reliable Server Pipeline: whether the client of a fleet stream
 * receives at its address (protocol-v3-spec §15.1, rule 4).
 *
 * Anybody can have sent the packet that the address is from. Until a FLEET_ACK or FLEET_NAK
 * shows that the client gets what is sent there, only one FLEET_DATA at a time goes to it,
 * without values if the stream has had another address before.
 *
 * @module transport/pipeline/reliable-server/fleet-confirm
 */

import { FLEET_KEEPALIVE_MS, FLEET_STREAM_SKIP } from "../../../foundation/constants";
import { serialAtOrAfter, serialDistance } from "../../../foundation/serial";
import { isSamePlace, type ClientSession, type Place, type ServerContext } from "./context";
import type { FleetSessionState } from "./fleet";

/** A FLEET_ACK reports up to this many packets after its cumulative sequence (§15.5). */
const REPORTED_AHEAD = 32;

/** A new packet was sent. Its client should report that one, or a later one. */
export function awaitReport(fleetSession: FleetSessionState, sequence: number): void {
  fleetSession.awaiting ??= { sequence, since: performance.now() };
}

/**
 * The client reports that a packet arrived. If it was sent to the client's address, the
 * client is there. A copy of an earlier report cannot be about a packet sent since.
 */
export function noteArrival(ctx: ServerContext, session: ClientSession, arrived: number): void {
  const fleetSession = session.fleet!;
  const { awaiting, confirmed } = fleetSession;
  if (!confirmed && wasSentThere(fleetSession, arrived)) {
    fleetSession.confirmed = true;
    fleetSession.unconfirmedSentAt = 0;
  }
  if (awaiting && serialAtOrAfter(arrived, awaiting.sequence)) fleetSession.awaiting = undefined;
  // It is still there if it was sent after the client was heard elsewhere.
  const run = ctx.runs.get(session.key);
  if (!run?.visit) return;
  const { stream, nextSeq = 0 } = run.visit;
  // All packets of a stream that has started since then were.
  if (serialAtOrAfter(arrived, stream === fleetSession.stream ? nextSeq : 0)) {
    run.visit = undefined;
  }
}

/**
 * The client of a session has come from another address. It has to confirm the new one. Where
 * it did so last, it is asked at once, and at the first new one if it has confirmed none.
 */
export function confirmAnew(session: ClientSession, { address, port }: Place): void {
  const fleetSession = session.fleet!;
  const { sack, nextSeq } = fleetSession;
  if (fleetSession.confirmed) fleetSession.confirmedAt = { address, port };
  const { confirmedAt } = fleetSession;
  fleetSession.awaiting = undefined;
  fleetSession.confirmed = false;
  if (confirmedAt ? isSamePlace(confirmedAt, session) : fleetSession.confirmFrom === null) {
    fleetSession.unconfirmedSentAt = 0;
  }
  // A stream starts at 0, so without a FLEET_ACK its client waits for that.
  if (serialDistance(sack?.base ?? 0xffffffff, nextSeq) > REPORTED_AHEAD) {
    // It could miss so many that it cannot report the next one. One much further ahead is
    // a new start for it. The queue drops the others, whatever their age. That makes a
    // snapshot due, as it did for those that it has dropped before.
    fleetSession.nextSeq = (nextSeq + FLEET_STREAM_SKIP) >>> 0;
    fleetSession.retransmitQueue.expireOld(-1);
  }
  fleetSession.confirmFrom = fleetSession.nextSeq;
  // What went to the old address does not say that the new one loses packets.
  fleetSession.highestLost = (fleetSession.nextSeq - 1) >>> 0;
}

/** Whether a packet was sent since the client has its address. */
function wasSentThere({ confirmFrom }: FleetSessionState, sequence: number): boolean {
  return confirmFrom === null || serialAtOrAfter(sequence, confirmFrom);
}

/** Whether a packet may go to the client's address again. */
export function mayRepeat(fleetSession: FleetSessionState, sequence: number): boolean {
  return fleetSession.confirmed || wasSentThere(fleetSession, sequence);
}

/**
 * Whether a packet has to wait: an unconfirmed stream has one in flight, and a new one every
 * 20 s. Values wait for a new address to be confirmed.
 */
export function isHeld(fleetSession: FleetSessionState, hasValues = true): boolean {
  const { confirmed, nextSeq, confirmFrom, retransmitQueue, unconfirmedSentAt } = fleetSession;
  if (confirmed) return false;
  if (hasValues && confirmFrom !== null) return true;
  const isInFlight = nextSeq !== confirmFrom && !!retransmitQueue.get((nextSeq - 1) >>> 0);
  return isInFlight || Date.now() - unconfirmedSentAt < FLEET_KEEPALIVE_MS;
}

/** Whether the client is to get a packet without values, to confirm its new address. */
export function isConfirmationDue(fleetSession: FleetSessionState): boolean {
  const { confirmed, confirmFrom } = fleetSession;
  return !confirmed && confirmFrom !== null && !isHeld(fleetSession, false);
}
