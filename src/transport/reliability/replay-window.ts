"use strict";

/**
 * Signal K Edge Link - Anti-Replay Window
 *
 * Which packets of one sender have arrived, by their uint32 sequence numbers, so that each
 * counts once. Like the windows of IPsec and DTLS, it goes along with the newest one: what is
 * further behind than its size is refused, because nothing tells if it has arrived.
 *
 * Only packets that are verified as this sender's may get here. One of somebody else could
 * move the window away from it.
 *
 * @module transport/reliability/replay-window
 */

import { REPLAY_WINDOW_SIZE } from "../../foundation/constants";
import { serialAhead, serialAtOrAfter, serialDistance } from "../../foundation/serial";

export class ReplayWindow {
  readonly size: number;
  /** A bit for each sequence in the window. A power of two of them, for the wrap at 2^32. */
  private readonly arrived: Uint32Array;
  private first = 0;
  /** The one after the newest that has arrived. Null before the first packet. */
  private next: number | null = null;

  constructor(size: number = REPLAY_WINDOW_SIZE) {
    this.size = size > 0 ? size : REPLAY_WINDOW_SIZE;
    this.arrived = new Uint32Array(2 ** Math.ceil(Math.log2(Math.max(this.size, 32))) / 32);
  }

  /** The oldest sequence that can still be taken. */
  get oldest(): number {
    return this.first;
  }

  /** The sequence that is expected next. Null before the first packet. */
  get expected(): number | null {
    return this.next;
  }

  /** What has not arrived from a sequence on, up to the newest. */
  missing(from: number): number[] {
    const missing: number[] = [];
    if (this.next === null) return missing;
    for (let seq = from; seq !== this.next; seq = (seq + 1) >>> 0) {
      if (!this.has(seq)) missing.push(seq);
    }
    return missing;
  }

  /** Clear all state, for another stream. */
  reset(): void {
    this.arrived.fill(0);
    this.next = null;
  }

  /**
   * Refuse from now on what comes before `sequence`: the sender does not send that again.
   * Without this, the first packet that arrives says where the window is.
   */
  startAt(sequence: number): void {
    const seq = sequence >>> 0;
    if (this.next === null || serialAhead(seq, this.next)) this.moveTo(seq);
    if (serialAhead(seq, this.first)) this.first = seq;
  }

  /**
   * Whether {@link accept} would accept, without recording anything. Lets a
   * receiver skip work (rate accounting, decryption) for a replay.
   */
  wouldAccept(sequence: number): boolean {
    const seq = sequence >>> 0;
    if (this.next === null || serialAtOrAfter(seq, this.next)) return true;
    return serialAtOrAfter(seq, this.first) && !this.has(seq);
  }

  /**
   * Check-and-record a received sequence.
   * @returns false if it has arrived before, or may have
   */
  accept(sequence: number): boolean {
    const seq = sequence >>> 0;
    if (!this.wouldAccept(seq)) return false;
    if (this.next === null || serialAtOrAfter(seq, this.next)) this.moveTo((seq + 1) >>> 0);
    this.arrived[this.wordOf(seq)] |= 1 << (seq % 32);
    return true;
  }

  private has(seq: number): boolean {
    return (this.arrived[this.wordOf(seq)] & (1 << (seq % 32))) !== 0;
  }

  private wordOf(seq: number): number {
    return Math.floor(seq / 32) % this.arrived.length;
  }

  /** Go on to where `next` is expected. Nothing from the last one up to there has arrived. */
  private moveTo(next: number): void {
    const previous = this.next ?? next;
    const count = Math.min(serialDistance(previous, next), this.arrived.length * 32);
    for (let i = 1; i <= count; i++) {
      const seq = (next - i) >>> 0;
      this.arrived[this.wordOf(seq)] &= ~(1 << (seq % 32));
    }
    const oldest = (next - this.size) >>> 0;
    if (this.next === null || serialAhead(oldest, this.first)) this.first = oldest;
    this.next = next;
  }
}
