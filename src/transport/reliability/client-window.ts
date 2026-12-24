"use strict";

/**
 * Signal K Edge Link - the server's window on the DATA of one client
 *
 * It says what to acknowledge and what to ask for. Only new packets get here, but they
 * can be of somebody else and move the window to where the client is not. Then it goes
 * back when the client goes on.
 *
 * @module transport/reliability/client-window
 */

import { serialAhead, serialDistance } from "../../foundation/serial";
import { SequenceTracker } from "./sequence";

export class ClientWindow extends SequenceTracker {
  /** The last packet, if it was from behind the window. */
  private behind: number | null = null;

  reset(): void {
    super.reset();
    this.behind = null;
  }

  processSequence(sequence: number): ReturnType<SequenceTracker["processSequence"]> {
    const isBehind = this.expectedSeq !== null && serialAhead(this.expectedSeq, sequence);
    const result = super.processSequence(sequence);
    if (result.resynced || !isBehind) {
      this.behind = null;
      return result;
    }
    // One can be a late one, two in a row tell. RTP decides alike when a source jumps
    // (RFC 3550, A.1).
    if (this.behind !== null && serialDistance(this.behind, sequence) === 1) {
      // Who had these sequences has sent what arrived after them as well.
      this.goOnAt(sequence, result.duplicate ? [sequence] : undefined);
      result.resynced = true;
    }
    this.behind = sequence;
    return result;
  }

  /** What was given up after it can still arrive, and what has arrived is not missing. */
  goOnAt(sequence: number, received = [...this.receivedSeqs]): void {
    const ahead = new Set(
      received.filter(
        (seq) => this.isDelivered(seq) && serialDistance(sequence, seq) <= this.maxGapTracking
      )
    );
    let next = sequence;
    while (ahead.has(next)) next = (next + 1) >>> 0;
    this.seed(next);
    ahead.forEach((seq) => this.receivedSeqs.add(seq));
  }
}
