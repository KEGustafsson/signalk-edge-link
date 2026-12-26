"use strict";

/**
 * Signal K Edge Link v2.0 - Sequence Tracker
 *
 * Tracks received sequence numbers to detect packet loss
 * and handle out-of-order delivery.
 *
 * @module transport/reliability/sequence
 */

import { serialAhead, serialDistance } from "../../foundation/serial";
import type { ReplayWindow } from "./replay-window";

interface SequenceTrackerConfig {
  maxOutOfOrder?: number;
  nakTimeout?: number;
  maxGapTracking?: number;
  behindResyncThreshold?: number;
  onLossDetected?: (sequences: number[]) => void;
  /** NAK rounds per missing sequence before it is declared permanently lost. */
  maxNakRounds?: number;
  /** Called when a sequence is given up on and the window advances past it. */
  onGapAbandoned?: (sequence: number) => void;
  /**
   * Whether anything has come from the sender in the last `ms`. If not, the link can be down, and
   * then no NAK arrives. Default: always true.
   */
  heardWithin?: (ms: number) => boolean;
  /**
   * Double the NAK re-arm interval after each round, starting from
   * max(nakTimeout, RTT estimate) and capped at `maxNakInterval`. Off by
   * default. Without it a gap is given up after a fixed
   * nakTimeout × (maxNakRounds + 1), ~600 ms with the defaults, whatever the
   * link's RTT.
   */
  nakBackoff?: boolean;
  /** Cap on one backed-off NAK re-arm interval, ms. */
  maxNakInterval?: number;
}

interface ProcessSequenceResult {
  inOrder: boolean;
  missing: number[];
  duplicate: boolean;
  resynced: boolean;
  /**
   * True when the sequence arrived behind the window after aging out of
   * `receivedSeqs`. Not a duplicate as far as the tracker knows, but its
   * payload must not be dispatched again.
   */
  lateArrival: boolean;
  /**
   * True when the sequence had been abandoned (NAK rounds exhausted) and now
   * arrived after all. It was never delivered, so its payload is new data.
   */
  recovered: boolean;
}

/** Default cap on one backed-off NAK re-arm interval. */
const DEFAULT_MAX_NAK_INTERVAL_MS = 2000;

export class SequenceTracker {
  expectedSeq: number | null;
  /** First sequence of the baseline: the first packet seen, or the seed. */
  private _firstSeq: number | null;
  /**
   * Abandoned sequences, never delivered. They stay in `receivedSeqs` so the
   * window can advance, and are listed here so a late arrival is recognised
   * as new data and {@link latestUndeliveredBefore} can report them.
   * Insertion order is abandonment order.
   */
  private _abandoned: Set<number>;
  /**
   * Up to this sequence, nothing counts as delivered here: it was abandoned and is not listed any
   * more, or it has arrived at an earlier receiver.
   */
  private _lostBarrier: number | null;
  nakBackoff: boolean;
  maxNakInterval: number;
  /** Peer RTT in ms (0 = unknown); raises the backed-off re-arm interval. */
  rttEstimate: number;
  receivedSeqs: Set<number>;
  maxOutOfOrder: number;
  nakTimeout: number;
  maxGapTracking: number;
  behindResyncThreshold: number;
  nakTimers: Map<number, ReturnType<typeof setTimeout>>;
  onLossDetected: (sequences: number[]) => void;
  /**
   * Maximum NAK rounds per missing sequence before it is declared permanently
   * lost and the window advances past it. Without this bound, a sequence the
   * sender can no longer produce (its retransmit budget is spent) pins
   * `expectedSeq` for up to `maxGapTracking` packets: the cumulative ACK
   * freezes, the peer re-NAKs it every `nakTimeout` forever, and no RTT sample
   * can ever be taken again because the acked sequence has left the queue.
   */
  maxNakRounds: number;
  /** Sequences permanently given up on, for operator diagnostics. */
  abandonedCount: number;
  onGapAbandoned: (sequence: number) => void;
  heardWithin: (ms: number) => boolean;
  private _nakAttempts: Map<number, number>;
  // Sequences whose NAK timer has fired and are still missing, awaiting the
  // next coalesced flush. Insertion order is ascending (timers are scheduled
  // in gap order), so the emitted batch stays ordered.
  private _pendingNAKs: Set<number>;
  private _nakFlushTimer: ReturnType<typeof setTimeout> | null;

  constructor(config: SequenceTrackerConfig = {}) {
    this.expectedSeq = null;
    this._firstSeq = null;
    this._abandoned = new Set();
    this._lostBarrier = null;
    this.nakBackoff = config.nakBackoff === true;
    this.maxNakInterval = config.maxNakInterval ?? DEFAULT_MAX_NAK_INTERVAL_MS;
    this.rttEstimate = 0;
    this.receivedSeqs = new Set();
    this.maxOutOfOrder = config.maxOutOfOrder ?? 100;
    this.nakTimeout = config.nakTimeout ?? 100;
    this.maxGapTracking = config.maxGapTracking ?? Math.max(this.maxOutOfOrder * 4, 1024);
    this.behindResyncThreshold = config.behindResyncThreshold ?? this.maxGapTracking * 2;
    this.nakTimers = new Map();
    this.onLossDetected = config.onLossDetected || (() => {});
    this.maxNakRounds = config.maxNakRounds ?? 5;
    this.abandonedCount = 0;
    this.onGapAbandoned = config.onGapAbandoned || (() => {});
    this.heardWithin = config.heardWithin || (() => true);
    this._nakAttempts = new Map();
    this._pendingNAKs = new Set();
    this._nakFlushTimer = null;
  }

  /**
   * Drop every piece of per-sequence NAK state: the pending timer, the retry
   * counter, and any queued flush entry.
   *
   * Retry counters MUST be dropped here and not only on abandonment. A sequence
   * that is successfully retransmitted cancels its timer and leaves the window,
   * but its `_nakAttempts` entry has no other reader — on a lossy link that is
   * one permanently retained Map entry per recovered packet, unbounded for the
   * lifetime of the session.
   * @private
   */
  private _cancelNAK(sequence: number): void {
    const timer = this.nakTimers.get(sequence);
    if (timer) {
      clearTimeout(timer);
      this.nakTimers.delete(sequence);
    }
    this._nakAttempts.delete(sequence);
    this._pendingNAKs.delete(sequence);
  }

  /**
   * Give up on a sequence that has exhausted its NAK rounds: record it as
   * "seen" so the contiguous-advance walk can move past it, drop its timer
   * state, and advance `expectedSeq` when it sits at the head of the window.
   * @private
   */
  private _abandonSequence(sequence: number): void {
    this._cancelNAK(sequence);
    this.receivedSeqs.add(sequence);
    this._abandoned.add(sequence);
    if (this._abandoned.size > this.maxGapTracking) {
      this._forgetAbandoned(this._abandoned.values().next().value as number);
    }
    this.abandonedCount++;

    if (this.expectedSeq !== null && sequence === this.expectedSeq) {
      this.expectedSeq = (this.expectedSeq + 1) >>> 0;
      while (this.receivedSeqs.has(this.expectedSeq)) {
        this._cancelNAK(this.expectedSeq);
        this.expectedSeq = (this.expectedSeq + 1) >>> 0;
      }
      this._cleanupOldSequences();
    }

    this.onGapAbandoned(sequence);
  }

  /**
   * Go on where the last receiver of this sender has ended. This one does not have the values
   * that have arrived there, so nothing that comes can build on them.
   */
  begin(arrived: ReplayWindow): void {
    if (arrived.expected === null) return;
    this.resume(arrived);
    this._lostBarrier = (arrived.expected - 1) >>> 0;
  }

  /**
   * Go on with a sender that still has everything from the oldest one on that has not arrived,
   * and nothing from before. So what was given up too early is missed again.
   * `wasElsewhere`: what is missing before may have arrived at another receiver.
   */
  resume(arrived: ReplayWindow, wasElsewhere = false): void {
    const { oldest, expected } = arrived;
    const next = expected ?? oldest;
    const max = this.maxGapTracking;
    const first = serialDistance(oldest, next) > max ? (next - max) >>> 0 : oldest;
    if (wasElsewhere && this.expectedSeq !== null && serialAhead(first, this.expectedSeq)) {
      this.seed(first);
      this._lostBarrier = (first - 1) >>> 0;
    }
    while (this.expectedSeq !== null && serialAhead(first, this.expectedSeq)) {
      // Of more than can be tracked, only the last one is listed as lost.
      if (serialDistance(this.expectedSeq, first) > max) this.seed(first - 1);
      this._abandonSequence(this.expectedSeq);
    }
    const lost = this.latestUndeliveredBefore(first);
    const barrier = this._lostBarrier;
    const missing = arrived.missing(first);
    this.seed(missing[0] ?? next);
    this._lostBarrier =
      barrier !== null && (lost === null || serialAhead(barrier, lost)) ? barrier : lost;
    for (let s = first; s !== next; s = (s + 1) >>> 0) this.receivedSeqs.add(s);
    for (const s of missing) {
      this.receivedSeqs.delete(s);
      this._scheduleNAK(s);
    }
  }

  /**
   * Stop listing an abandoned sequence individually. It stays undelivered, so
   * it becomes the barrier {@link latestUndeliveredBefore} reports.
   * @private
   */
  private _forgetAbandoned(sequence: number): void {
    this._abandoned.delete(sequence);
    if (this._lostBarrier === null || serialAhead(sequence, this._lostBarrier)) {
      this._lostBarrier = sequence;
    }
  }

  /** Whether more is missing before a sequence than can be tracked. */
  isTooFarAhead(sequence: number): boolean {
    if (this.expectedSeq === null || !serialAhead(sequence >>> 0, this.expectedSeq)) return false;
    return serialDistance(this.expectedSeq, sequence >>> 0) > this.maxGapTracking;
  }

  /**
   * Process a received sequence number
   * @param sequence - The received sequence number
   * @returns Result with inOrder, missing, and duplicate flags
   */
  processSequence(sequence: number): ProcessSequenceResult {
    sequence = sequence >>> 0;

    const result: ProcessSequenceResult = {
      inOrder: false,
      missing: [],
      duplicate: false,
      resynced: false,
      lateArrival: false,
      recovered: false
    };

    // Initialize baseline from the first packet we actually receive.
    if (this.expectedSeq === null) {
      this.receivedSeqs.add(sequence);
      this.expectedSeq = (sequence + 1) >>> 0;
      this._firstSeq = sequence;
      result.inOrder = true;
      return result;
    }

    // Checked before the duplicate test: an abandoned sequence sits in
    // `receivedSeqs` only so the window could move past it.
    if (this._abandoned.has(sequence)) {
      this._abandoned.delete(sequence);
      this.receivedSeqs.add(sequence);
      result.recovered = true;
      return result;
    }

    // Check for duplicate
    if (this.receivedSeqs.has(sequence)) {
      result.duplicate = true;
      return result;
    }

    // Packet is behind the expected window — treat as late arrival or resync trigger
    if (serialAhead(this.expectedSeq, sequence)) {
      this._processBehind(sequence, result);
      return result;
    }

    this.receivedSeqs.add(sequence);
    // The arrival satisfies any NAK outstanding for this very sequence — the
    // common case for a successful retransmit. Its timer would otherwise stay
    // armed until it fired and found the sequence already received, leaving the
    // retry counter behind for good.
    this._cancelNAK(sequence);

    // Proactively clean up if the set grows too large
    if (this.receivedSeqs.size > this.maxGapTracking * 2) {
      this._cleanupOldSequences();
    }

    if (sequence === this.expectedSeq) {
      this._processInOrder(result);
    } else if (serialAhead(sequence, this.expectedSeq)) {
      this._processAhead(sequence, result);
    }

    return result;
  }

  /**
   * Handle a packet whose sequence is behind the expected window: either trigger
   * a resync (very old) or accept it as a late arrival and cancel any NAK timer.
   * @private
   */
  private _processBehind(sequence: number, result: ProcessSequenceResult): void {
    const behindDistance = serialDistance(sequence, this.expectedSeq!);
    if (behindDistance > this.behindResyncThreshold) {
      this._resync(sequence);
      result.inOrder = true;
      result.resynced = true;
      return;
    }

    // A sequence just behind the baseline was never seen: the baseline is
    // whichever packet arrived first, or a seed announced after this packet was
    // sent. Accept it as new while it is inside the tracked range, so a repeat
    // is caught as a duplicate.
    if (
      this._firstSeq !== null &&
      serialAhead(this._firstSeq, sequence) &&
      behindDistance <= this.maxOutOfOrder
    ) {
      this.receivedSeqs.add(sequence);
      this._cancelNAK(sequence);
      return;
    }

    // Late arrival that was already passed over — accept it for bookkeeping.
    //
    // `duplicate` stays false (the tracker genuinely has no record of it: the
    // sequence aged out of `receivedSeqs`), but callers must NOT treat this as
    // new data. The window already advanced past this sequence, so its payload
    // was either delivered earlier or declared lost; dispatching it again would
    // re-inject a stale delta into Signal K. `lateArrival` makes that
    // distinction explicit rather than leaving it to the caller to infer.
    result.lateArrival = true;
    this.receivedSeqs.add(sequence);

    // Cancel NAK timer if one was scheduled
    this._cancelNAK(sequence);
  }

  /**
   * Handle a packet that matches the expected sequence: advance past it and any
   * contiguous buffered sequences, cancelling their NAK timers.
   * @private
   */
  private _processInOrder(result: ProcessSequenceResult): void {
    result.inOrder = true;
    this.expectedSeq = (this.expectedSeq! + 1) >>> 0;

    // Advance past contiguous buffered sequences
    while (this.receivedSeqs.has(this.expectedSeq)) {
      // Cancel NAK timer for this sequence since it arrived
      this._cancelNAK(this.expectedSeq);
      this.expectedSeq = (this.expectedSeq + 1) >>> 0;
    }

    this._cleanupOldSequences();
  }

  /**
   * Handle a packet ahead of the expected sequence: resync on a huge gap, or
   * record the missing sequences in the gap and schedule NAKs for them.
   * @private
   */
  private _processAhead(sequence: number, result: ProcessSequenceResult): void {
    if (this.isTooFarAhead(sequence)) {
      this._resync(sequence);
      result.inOrder = true;
      result.resynced = true;
      return;
    }

    // Gap detected - record missing sequences
    const gapSize = serialDistance(this.expectedSeq!, sequence);
    let candidate = this.expectedSeq!;
    for (let i = 0; i < gapSize; i++) {
      if (!this.receivedSeqs.has(candidate)) {
        result.missing.push(candidate);
        this._scheduleNAK(candidate);
      }
      candidate = (candidate + 1) >>> 0;
    }

    this._cleanupOldSequences();
  }

  /**
   * Reset all state and cancel pending timers
   */
  reset(): void {
    this.expectedSeq = null;
    this._firstSeq = null;
    this.receivedSeqs.clear();
    this._abandoned.clear();
    this._lostBarrier = null;
    this._clearNAKTimers();
  }

  /**
   * Reset and take the baseline from the sender's announced next sequence
   * instead of the first DATA that happens to arrive. A lost or reordered first
   * packet is then NAKed, and a packet of an unrelated sequence space cannot
   * become the baseline.
   */
  seed(nextSequence: number): void {
    this.reset();
    this.expectedSeq = nextSequence >>> 0;
    this._firstSeq = this.expectedSeq;
  }

  /** Feed the peer's RTT (ms) into the backed-off NAK re-arm interval. */
  setRttEstimate(rttMs: number): void {
    this.rttEstimate = Number.isFinite(rttMs) && rttMs > 0 ? rttMs : 0;
  }

  /** True when `sequence` was received (not merely abandoned) and is still tracked. */
  isDelivered(sequence: number): boolean {
    const seq = sequence >>> 0;
    return this.receivedSeqs.has(seq) && !this._abandoned.has(seq);
  }

  /**
   * Bit i set when `expectedSeq + i` (i = 0..31) was received. Bit 0 is always
   * clear: `expectedSeq` is the first sequence not yet received.
   */
  selectiveAckBitmap(): number {
    if (this.expectedSeq === null) {
      return 0;
    }
    let bits = 0;
    for (let i = 1; i < 32; i++) {
      if (this.isDelivered((this.expectedSeq + i) >>> 0)) {
        bits |= 1 << i;
      }
    }
    return bits >>> 0;
  }

  /**
   * The newest sequence before `sequence` that was not delivered: still
   * missing in the forward window, abandoned, or not after the barrier. Null
   * when every earlier sequence the tracker knows of was delivered.
   */
  latestUndeliveredBefore(sequence: number): number | null {
    const seq = sequence >>> 0;
    const barrier = this._lostBarrier;
    if (barrier !== null && !serialAhead(seq, barrier)) {
      return (seq - 1) >>> 0;
    }
    if (this.expectedSeq !== null && serialAhead(seq, this.expectedSeq)) {
      const span = Math.min(serialDistance(this.expectedSeq, seq), this.maxGapTracking);
      for (let i = 1; i <= span; i++) {
        const candidate = (seq - i) >>> 0;
        if (candidate === barrier || !this.isDelivered(candidate)) {
          return candidate;
        }
      }
    }
    let latest: number | null = null;
    for (const a of this._abandoned) {
      if (serialAhead(seq, a) && (latest === null || serialAhead(a, latest))) {
        latest = a;
      }
    }
    if (barrier !== null && (latest === null || serialAhead(barrier, latest))) {
      latest = barrier;
    }
    return latest;
  }

  /**
   * Re-baseline tracking to a newly observed sequence after major discontinuity.
   * @private
   */
  private _resync(sequence: number): void {
    this._clearNAKTimers();
    this.receivedSeqs.clear();
    this.receivedSeqs.add(sequence);
    this._abandoned.clear();
    this._lostBarrier = null;
    this.expectedSeq = (sequence + 1) >>> 0;
    this._firstSeq = sequence;
  }

  /**
   * Cancel and clear all outstanding NAK timers.
   * @private
   */
  private _clearNAKTimers(): void {
    for (const timer of this.nakTimers.values()) {
      clearTimeout(timer);
    }
    this.nakTimers.clear();
    if (this._nakFlushTimer !== null) {
      clearTimeout(this._nakFlushTimer);
      this._nakFlushTimer = null;
    }
    this._pendingNAKs.clear();
    this._nakAttempts.clear();
  }

  /**
   * Schedule a NAK callback for a missing sequence
   * @private
   */
  private _scheduleNAK(sequence: number, delay: number = this.nakTimeout, round = 1): void {
    if (this.nakTimers.has(sequence)) {
      return;
    }

    // If the tracker is full, evict the numerically-lowest tracked sequence
    // (i.e. the oldest gap relative to the current window) rather than silently
    // dropping the new NAK request.  Silently dropping would cause unbounded
    // growth of un-tracked gaps on a persistently lossy link.
    if (this.nakTimers.size >= this.maxGapTracking) {
      let oldestSeq: number | null = null;
      for (const s of this.nakTimers.keys()) {
        if (oldestSeq === null || serialAhead(oldestSeq, s)) {
          oldestSeq = s;
        }
      }
      if (oldestSeq !== null) {
        this._cancelNAK(oldestSeq);
      }
    }

    const timer = setTimeout(() => {
      this.nakTimers.delete(sequence);
      // Coalesce: instead of emitting one NAK datagram per missing sequence
      // (a NAK storm on a lossy link — a single burst loss could otherwise
      // produce hundreds of datagrams), queue the sequence and flush all
      // sequences whose timers expired in the same tick as one batched NAK.
      if (!this.receivedSeqs.has(sequence)) {
        // `attempts` counts the round this firing is about to emit, so the
        // bound is `>` and not `>=`: at `>=` the maxNakRounds'th NAK was
        // abandoned instead of sent, giving the sender only maxNakRounds - 1
        // chances.
        // While the sender is silent, the rounds begin anew.
        const isSilent = !this.heardWithin(Math.max(delay, this.maxNakInterval));
        const attempts = isSilent ? 0 : (this._nakAttempts.get(sequence) ?? 0) + 1;
        if (attempts > this.maxNakRounds && this.heardWithin(delay)) {
          // The sender has had maxNakRounds chances; assume the packet is gone
          // for good rather than pinning the window on it indefinitely.
          this._abandonSequence(sequence);
          return;
        }
        this._nakAttempts.set(sequence, attempts);
        this._pendingNAKs.add(sequence);
        this._scheduleNAKFlush();
        // Re-arm so the retry cadence does not depend on another ahead-packet
        // arriving to reschedule it.
        this._scheduleNAK(sequence, this._retryDelay(round), round + 1);
      }
    }, delay);

    this.nakTimers.set(sequence, timer);
  }

  /**
   * Delay after a NAK round. With backoff the rounds are spaced base × 1, 2,
   * 4, 8 … (base = max(nakTimeout, RTT estimate)), so the give-up time grows
   * with the peer's RTT.
   * @private
   */
  private _retryDelay(round: number): number {
    if (!this.nakBackoff) {
      return this.nakTimeout;
    }
    const base = Math.max(this.nakTimeout, this.rttEstimate);
    return Math.min(base * 2 ** Math.min(round - 1, 16), this.maxNakInterval);
  }

  /**
   * Schedule a single coalescing flush of all pending NAK sequences. The flush
   * runs on the next tick so all per-sequence timers that fire together (they
   * share the same nakTimeout and are scheduled in one gap-walk) are emitted as
   * one NAK list rather than one datagram each.
   * @private
   */
  private _scheduleNAKFlush(): void {
    if (this._nakFlushTimer !== null) {
      return;
    }
    this._nakFlushTimer = setTimeout(() => {
      this._nakFlushTimer = null;
      this._flushNAKs();
    }, 0);
  }

  /**
   * Emit all still-missing pending NAK sequences as a single batched callback.
   * @private
   */
  private _flushNAKs(): void {
    if (this._pendingNAKs.size === 0) {
      return;
    }
    const batch: number[] = [];
    for (const seq of this._pendingNAKs) {
      // A sequence may have arrived between its timer firing and this flush.
      if (!this.receivedSeqs.has(seq)) {
        batch.push(seq);
      }
    }
    this._pendingNAKs.clear();
    if (batch.length > 0) {
      this.onLossDetected(batch);
    }
  }

  /**
   * Remove old sequences from the tracking set to prevent memory growth.
   * @private
   */
  private _cleanupOldSequences(): void {
    const cutoff = (this.expectedSeq! - this.maxOutOfOrder) >>> 0;
    // Collect sequences to delete first, then delete — avoids modifying the Set
    // during iteration, which can cause entries to be silently skipped in V8.
    const toDelete: number[] = [];
    for (const seq of this.receivedSeqs) {
      if (serialAhead(cutoff, seq)) {
        toDelete.push(seq);
      }
    }
    for (const seq of toDelete) {
      this.receivedSeqs.delete(seq);
    }
    // An abandoned sequence this far behind can no longer be accepted (it
    // would trigger a resync), so only the newest one is kept, as the barrier.
    if (this._abandoned.size > 0) {
      const oldest = (this.expectedSeq! - this.behindResyncThreshold) >>> 0;
      for (const a of [...this._abandoned]) {
        if (serialAhead(oldest, a)) {
          this._forgetAbandoned(a);
        }
      }
    }
  }
}
