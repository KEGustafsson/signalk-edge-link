"use strict";

/**
 * Signal K Edge Link - the DATA sequences that arrived in one run of a client
 *
 * Tells a copy of a packet from a new one. A window around the newest sequence
 * cannot: it takes everything behind it for old, so after one packet of another run,
 * further ahead, it refuses all that the client sends. This refuses only what has
 * arrived, and what the client can no longer send.
 *
 * @module transport/reliability/received-sequences
 */

import { serialDistance } from "../../foundation/serial";

/** No more are taken for sent before the first HELLO: 2^24 are 19 days at 10 a second. */
const MAX_SENT_BEFORE = 2 ** 24;
/** The gaps between them are what got lost for good, or what somebody else skipped. */
const MAX_RANGES = 16_384;
/** Half of all sequences: what is no more than this ahead of another one comes after it. */
const HALF = 2 ** 31;
/** A client that goes on for years gets to its first sequences again. */
const MAX_ARRIVED = HALF;

interface Range {
  first: number;
  last: number;
}

const lengthOf = ({ first, last }: Range): number => serialDistance(first, last) + 1;

export class ReceivedSequences {
  /** All that have arrived, in the order of their sequences, going round. */
  private readonly ranges: Range[] = [];
  private arrived = 0;
  /** Some that have not arrived seem to have, as there were too many gaps to keep. */
  hasClosedGaps = false;
  private start: number | null = null;
  private sentBefore = 0;
  private resent = 0;

  /**
   * The first HELLO of the run says where the client is.
   *
   * @param start - the sequence of its next packet
   * @param sentBefore - how many packets it can have sent before that one
   * @param resent - how many of those it can send once more
   */
  begin(start: number, sentBefore: number, resent: number): void {
    this.start = start;
    this.sentBefore = Math.min(sentBefore, MAX_SENT_BEFORE);
    this.resent = resent;
  }

  /**
   * Whether the client sent it before its first HELLO here. The server cannot know if it
   * has arrived: it may have been restarted since.
   */
  isOld(sequence: number): boolean {
    if (this.start === null) return false;
    const age = serialDistance(sequence, this.start);
    return age > this.resent && age <= this.sentBefore;
  }

  /** Whether it has arrived. */
  has(sequence: number): boolean {
    return this.ahead(sequence) === 0;
  }

  /** How far it is ahead of the nearest one that has arrived: 0 if it has itself. */
  ahead(sequence: number): number {
    const range = this.ranges[this.indexBefore(sequence)];
    if (!range) return Infinity;
    return Math.max(0, serialDistance(range.first, sequence) + 1 - lengthOf(range));
  }

  /** Record one that arrived. */
  add(sequence: number): void {
    this.addRange(sequence, sequence);
  }

  /**
   * Also what has arrived in another run of `count` sequences from the first one on.
   *
   * @returns whether some of them had not arrived in this one
   */
  takeOver(others: ReceivedSequences, first: number, count: number): boolean {
    const before = this.arrived;
    this.addRanges(others.part(first, count));
    return this.arrived > before;
  }

  /** Forget what has arrived from a sequence on. Then no gap is closed there. */
  forgetFrom(sequence: number): void {
    const before = this.part(sequence - HALF, HALF);
    this.ranges.length = 0;
    this.arrived = 0;
    this.hasClosedGaps = false;
    this.addRanges(before);
  }

  /** The ones that have arrived of `count` sequences from the first one on, in their order. */
  arrivedOf(first: number, count: number): number[] {
    return this.part(first, count).flatMap((range) =>
      Array.from({ length: lengthOf(range) }, (_, i) => (range.first + i) >>> 0)
    );
  }

  /** What has arrived of `count` sequences from the first one on, in their order. */
  private part(first: number, count: number): Range[] {
    const parts = this.ranges.flatMap((range) => {
      const before = serialDistance(range.first, first);
      const skipped = serialDistance(first, range.first) < count ? 0 : before;
      const start = (range.first + skipped) >>> 0;
      const length = Math.min(lengthOf(range) - skipped, count - serialDistance(first, start));
      return length > 0 ? [{ first: start, last: (start + length - 1) >>> 0 }] : [];
    });
    return parts.sort((a, b) => serialDistance(first, a.first) - serialDistance(first, b.first));
  }

  /** The index of the last range that starts at a sequence or before it, or -1. */
  private indexBefore(sequence: number): number {
    const { ranges } = this;
    const place = (seq: number) => serialDistance(ranges[0].first, seq);
    let low = 0;
    let high = ranges.length - 1;
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      if (place(ranges[middle].first) <= place(sequence)) low = middle;
      else high = middle - 1;
    }
    return high;
  }

  private addRanges(ranges: Range[]): void {
    ranges.forEach(({ first, last }) => this.addRange(first, last));
  }

  private addRange(first: number, last: number): void {
    const { ranges } = this;
    let at = this.indexBefore(first);
    let range = ranges[at];
    if (!range || serialDistance(range.first, first) > lengthOf(range)) {
      range = { first, last: first };
      ranges.splice(++at, 0, range);
      this.arrived++;
    }
    this.extend(range, last);
    // It is one with those that it reaches now.
    while (ranges.length > 1) {
      const next = ranges[(at + 1) % ranges.length];
      if (serialDistance(range.first, next.first) > lengthOf(range)) break;
      this.remove(next);
      this.extend(range, next.last);
      at = ranges.indexOf(range);
    }
    if (ranges.length > MAX_RANGES) this.closeSmallestGap(range);
    if (this.arrived > MAX_ARRIVED) this.forgetOldest(range);
  }

  private extend(range: Range, last: number): void {
    const more = serialDistance(range.first, last) + 1 - lengthOf(range);
    if (more <= 0) return;
    range.last = last;
    this.arrived += more;
  }

  private remove(range: Range): void {
    this.ranges.splice(this.ranges.indexOf(range), 1);
    this.arrived -= lengthOf(range);
  }

  /** From the one after the newest on, which arrived the longest ago. */
  private oldestFirst(newest: Range): Range[] {
    const next = this.ranges.indexOf(newest) + 1;
    return [...this.ranges.slice(next), ...this.ranges.slice(0, next)];
  }

  /** Give up what has not arrived in the smallest gap: the oldest one, if several are. */
  private closeSmallestGap(newest: Range): void {
    const ranges = this.oldestFirst(newest);
    const gapAfter = (i: number) => serialDistance(ranges[i].last, ranges[i + 1].first);
    let smallest = 0;
    for (let i = 1; i < ranges.length - 1; i++) {
      if (gapAfter(i) < gapAfter(smallest)) smallest = i;
    }
    this.remove(ranges[smallest + 1]);
    this.extend(ranges[smallest], ranges[smallest + 1].last);
    this.hasClosedGaps = true;
  }

  private forgetOldest(newest: Range): void {
    for (const range of this.oldestFirst(newest)) {
      const excess = this.arrived - MAX_ARRIVED;
      if (excess < lengthOf(range)) {
        range.first = (range.first + excess) >>> 0;
        this.arrived = MAX_ARRIVED;
        break;
      }
      this.remove(range);
    }
    this.start = null;
  }
}
