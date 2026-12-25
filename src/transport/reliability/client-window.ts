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

import { REPLAY_WINDOW_SIZE } from "../../foundation/constants";
import { serialAhead, serialDistance } from "../../foundation/serial";
import { SequenceTracker } from "./sequence";

export class ClientWindow extends SequenceTracker {
  /** The last packet, if it was from behind the window. */
  private behind: number | null = null;

  constructor(config: ConstructorParameters<typeof SequenceTracker>[0]) {
    // It remembers as many behind it as a client sends again, if that has not changed its link.
    super({ maxOutOfOrder: REPLAY_WINDOW_SIZE, maxGapTracking: REPLAY_WINDOW_SIZE, ...config });
  }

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
    const isInRow = this.behind !== null && serialDistance(this.behind, sequence) === 1;
    this.behind = sequence;
    // One can be a late one, two in a row tell. RTP decides alike when a source jumps
    // (RFC 3550, A.1). If nothing is missing after them, there is nothing to go back for.
    if (isInRow && (result.duplicate || !this.isCompleteAfter(sequence))) {
      // Who had these sequences has sent what arrived after them as well.
      this.goOnAt(sequence, result.duplicate ? [sequence] : this.arrived());
      result.resynced = true;
    }
    return result;
  }

  /** Whether all has arrived between a sequence and the window. */
  private isCompleteAfter(sequence: number): boolean {
    const count = serialDistance(sequence, this.expectedSeq!) - 1;
    return this.arrivedBetween(sequence, this.expectedSeq!) === count;
  }

  /** How many have arrived between two sequences. */
  arrivedBetween(after: number, before: number): number {
    // It remembers no more than that.
    const count = Math.min(serialDistance(after, before) - 1, 2 * this.maxGapTracking);
    let arrived = 0;
    for (let i = 1; i <= count; i++) {
      if (this.isDelivered((after + i) >>> 0)) arrived++;
    }
    return arrived;
  }

  /** The last sequences that have arrived. */
  private arrived(): number[] {
    return [...this.receivedSeqs].filter((seq) => this.isDelivered(seq));
  }

  /** What was given up after it can still arrive, and what has arrived is not missing. */
  goOnAt(sequence: number, arrived: number[]): void {
    const ahead = new Set(
      arrived.filter((seq) => serialDistance(sequence, seq) <= this.maxGapTracking)
    );
    let next = sequence;
    while (ahead.has(next)) next = (next + 1) >>> 0;
    this.seed(next);
    ahead.forEach((seq) => this.receivedSeqs.add(seq));
  }
}
