"use strict";

/**
 * Signal K Edge Link - Reliable Server Pipeline: the gate for DATA
 *
 * It alone decides whether a packet is new, before that gets a session. A session's
 * window does not: packets of somebody else can move it.
 *
 * @module transport/pipeline/reliable-server/data-gate
 */

import { ParsedPacket } from "../../../codec/packet-codec";
import { requestStatusIfDue, sendAck } from "./sessions";
import { isSamePlace, peerKeyOf, runsAt } from "./context";
import type { ServerContext, ClientRun, Place } from "./context";
import { labelOf, noteData, noteSign, runOfData } from "./runs";

/**
 * The run that a copy is of. Its content tells, if nobody has changed its sequence. Without
 * that, only the runs at its address count: other clients can have the same sequence.
 */
function runOfCopy(
  ctx: ServerContext,
  { sequence, payload }: ParsedPacket,
  place: Place,
  verified?: ClientRun
): ClientRun | undefined {
  const label = ctx.recent.data.labelOf(payload);
  if (label !== undefined) {
    return [...ctx.runs.values()].find((run) => labelOf(run, sequence) === label);
  }
  return verified ?? runsAt(ctx, place).find(({ received }) => received.has(sequence));
}

/** Refuse DATA that has arrived before, or whose client has to say hello first. */
function refuse(
  ctx: ServerContext,
  parsed: ParsedPacket,
  place: Place,
  verified?: ClientRun
): void {
  const { app, metrics } = ctx;
  const { sequence } = parsed;
  const run = runOfCopy(ctx, parsed, place, verified);
  const session = run && ctx.clientSessions.get(run.key);
  // Classify before counting: this runs ahead of processSequence, so an ordinary
  // duplicate (a retransmit crossing an ACK, still in the live session's seen-set) is
  // a duplicate, not a suspected replay. Only a sequence the session has no record of
  // counts against replayedPackets.
  if (run && session?.sequenceTracker.receivedSeqs.has(sequence)) {
    app.debug(`v2 duplicate DATA rejected: seq=${sequence}`);
    metrics.duplicatePackets = (metrics.duplicatePackets ?? 0) + 1;
    noteSign(ctx, run, place);
    // The client sends it again, so it has not got the ACK. If that comes from the address of
    // its last HELLO, it is there, even if somebody was faster with a copy from elsewhere.
    const heardFrom = isSamePlace(session, place) ? place : undefined;
    void sendAck(ctx, session, heardFrom);
    requestStatusIfDue(ctx, session, ctx.state.options?.secretKey ?? "", heardFrom);
    return;
  }
  app.debug(`v2 replayed DATA rejected from ${peerKeyOf(place)}: seq=${sequence}`);
  metrics.replayedPackets = (metrics.replayedPackets ?? 0) + 1;
}

/**
 * Persistent anti-replay gate (H3): count a DATA packet for its run, once. Unlike the
 * per-session SequenceTracker, the record of what arrived survives session idle expiry
 * and eviction, so a captured DATA datagram cannot be replayed after the live session
 * is gone. The last packets are remembered as such, and those of a run by their
 * sequences.
 *
 * Of a client that it knows, it refuses only what has arrived, or may have. A window
 * that follows the newest sequence could be led away from the client.
 *
 * @param verified - the run whose epoch the tag of the packet is bound to
 * @returns the run, or null when the packet is refused.
 */
export function admitData(
  ctx: ServerContext,
  parsed: ParsedPacket,
  place: Place,
  verified?: ClientRun
): ClientRun | null {
  const { sequence, payload } = parsed;
  const { received } = verified ?? {};
  // By its content first of all: without authenticated headers, a copy can have any sequence.
  const isCopy =
    ctx.recent.data.has(payload) || received?.has(sequence) || received?.isOld(sequence);
  const run = isCopy ? null : (verified ?? runOfData(ctx, place, sequence));
  if (!run) {
    refuse(ctx, parsed, place, verified);
    return null;
  }
  noteData(ctx, run, sequence, place);
  ctx.recent.data.add(payload, labelOf(run, sequence));
  return run;
}
