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

import { serialAhead } from "../../../foundation/serial";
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
  }
  if (isPast || (expectedSeq === null && !hasReceivedData)) {
    sequenceTracker.goOnAt(sequence);
  }
}
