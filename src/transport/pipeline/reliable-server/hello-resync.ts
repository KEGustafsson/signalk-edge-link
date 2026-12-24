"use strict";

/**
 * Signal K Edge Link - reliable server: what a HELLO resets in the session of its run.
 *
 * After a bonding failover or failback the client re-handshakes on the new link with
 * `resync: true` (protocol-v3-spec §HELLO). It resends what the old link left
 * unacknowledged, and drops its value-dedup baseline. Its session goes on with the
 * sequences as they are, since what arrived over the old link is known, but a sentinel
 * must not expand to a value from before.
 *
 * @module transport/pipeline/reliable-server/hello-resync
 */

import { serialAhead, serialDistance } from "../../../foundation/serial";
import type { ClientRun, ClientSession, ServerContext } from "./context";
import { removeSession } from "./sessions";

/**
 * Drop the value-dedup cache of a session. The one-per-session full-status requests are
 * re-armed with it, as on a metadata sender restart: otherwise a sentinel whose absolute
 * value was lost after the reset would find no baseline and could not ask for one again.
 */
export function resetDedupBaseline(session: ClientSession): void {
  session.valueDedupState = null;
  session.statusRequested = false;
  session.dedupResyncRequestedAt = undefined;
}

/**
 * Take the next METADATA whatever its number. The envelopes are numbered from 0 in every
 * run, so a recorded one of a longer run makes all that this one sends look stale.
 */
export function resetMetadataOrder(session: ClientSession): void {
  session.lastMetaEnvSeq = null;
  session.metaChunkWindow.clear();
  session.lastSourceEnvSeq = null;
  session.sourceChunkWindow.clear();
}

/**
 * Go on with one session if a HELLO tells that a client's packets came from its new address
 * in a run without a name. What arrived there is not missing. The client has to send its
 * values again: nothing tells which of its last ones came to which session.
 */
export function joinSessions(ctx: ServerContext, run: ClientRun, unnamed: ClientRun): void {
  const session = ctx.clientSessions.get(run.key);
  const next = session?.sequenceTracker.expectedSeq ?? null;
  if (unnamed.statusWanted) run.statusWanted = true;
  const arrived = ctx.clientSessions.get(unnamed.key)?.sequenceTracker.arrived() ?? [];
  // The others are from before.
  const later = next === null ? [] : arrived.filter((seq) => !serialAhead(next, seq));
  if (session && later.length > 0) {
    // In their order, as if they came now: what is missing between them is asked for.
    later.sort((a, b) => serialDistance(next!, a) - serialDistance(next!, b));
    const results = later.map((seq) => session.sequenceTracker.processSequence(seq));
    // More than the window remembers. Those that it has forgotten did not get lost.
    if (results.some(({ resynced }) => resynced)) session.lossBaseSeq = null;
    session.hasReceivedData = true;
    resetDedupBaseline(session);
  }
  removeSession(ctx, unnamed.key);
}

/**
 * Put the window where the DATA after this HELLO goes on.
 *
 * Else the first DATA is taken as the baseline whatever its sequence. And packets of
 * somebody else can have moved the window past the client's next ones. Those that have
 * arrived already are its own, which have overtaken the HELLO.
 */
export function placeWindow(
  session: ClientSession,
  { received }: ClientRun,
  sequence: number
): void {
  const { sequenceTracker, hasReceivedData } = session;
  const { expectedSeq } = sequenceTracker;
  const isPast =
    expectedSeq !== null && serialAhead(expectedSeq, sequence) && !received.has(sequence);
  if (isPast) {
    session.valueDedupState = null;
    // Else nothing counts as lost until the client gets to where the window was.
    session.lossBaseSeq = null;
  }
  if (isPast || (expectedSeq === null && !hasReceivedData)) {
    sequenceTracker.goOnAt(sequence);
  }
}
