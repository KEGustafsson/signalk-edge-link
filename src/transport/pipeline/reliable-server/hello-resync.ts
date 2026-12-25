"use strict";

/**
 * Signal K Edge Link - reliable server: what a HELLO resets in the session of its run.
 *
 * After a bonding failover or failback the client re-handshakes on the new link with
 * `resync: true` (protocol-v3-spec §HELLO). It resends what the old link left
 * unacknowledged, and drops its value-dedup baseline. Its session goes on with the
 * sequences as they are, since what arrived over the old link is known. Only if more got
 * lost than the window holds, that starts anew. But a sentinel must not expand to a value
 * from before.
 *
 * @module transport/pipeline/reliable-server/hello-resync
 */

import { REPLAY_WINDOW_SIZE } from "../../../foundation/constants";
import { serialAhead, serialDistance } from "../../../foundation/serial";
import type { ClientRun, ClientSession } from "./context";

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
 * Let the window start anew if a HELLO with `resync` is further from it than it reaches.
 *
 * Else the first of the packets that the client sends again could still fit into it, and
 * the others would move it past those that are missing.
 */
export function restartFarWindow(session: ClientSession, sequence: number): void {
  const { sequenceTracker } = session;
  const { expectedSeq } = sequenceTracker;
  if (expectedSeq === null) return;
  const ahead = serialDistance(expectedSeq, sequence);
  if (Math.min(ahead, serialDistance(sequence, expectedSeq)) <= REPLAY_WINDOW_SIZE) return;
  sequenceTracker.reset();
  // As whenever the window jumps.
  session.lossBaseSeq = null;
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
    sequenceTracker.goOnAt(sequence, received.arrivedOf(sequence, REPLAY_WINDOW_SIZE));
  }
}
