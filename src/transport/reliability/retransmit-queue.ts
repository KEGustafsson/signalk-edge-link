"use strict";

/**
 * Signal K Edge Link v2.0 - Retransmission Queue
 *
 * Stores recently sent packets for potential retransmission.
 * Implements bounded map with automatic expiration.
 *
 * @module transport/reliability/retransmit-queue
 */

import { serialAtOrAfter } from "../../foundation/serial";

/**
 * Min-heap node ordering queue entries by true send age.
 *
 * `at` mirrors the entry's immutable `originalTimestamp`; `order` is a
 * monotonic add counter that breaks same-millisecond ties in add order and
 * lets a stale node (whose entry was re-added) be told apart from a live one.
 */
interface AgeHeapNode {
  at: number;
  order: number;
  seq: number;
}

/** Min-heap ordering: older send time first, add order breaking ties. */
function heapNodeBefore(a: AgeHeapNode, b: AgeHeapNode): boolean {
  return a.at < b.at || (a.at === b.at && a.order < b.order);
}

interface QueueEntry {
  packet: Buffer;
  /**
   * Last (re)transmit time, `Date.now()` ms. Kept on the wall clock for
   * external readers (the fleet sender); the queue itself uses `lastSentAt`.
   */
  timestamp: number;
  /** Last (re)transmit time, `performance.now()` ms. */
  lastSentAt: number;
  /**
   * First send time, `performance.now()` ms. Ages are intervals, so they use
   * the monotonic clock: with `Date.now()` one NTP step forward expired the
   * whole queue at once.
   */
  originalTimestamp: number;
  /**
   * Send time for RTT sampling; same clock and value as `originalTimestamp`.
   * `Date.now()` has whole-millisecond resolution, so on a stable link every
   * sample came back as the same integer and jitter was reported as 0 ms.
   */
  sentAtHr: number;
  attempts: number;
  /** True once a send of this packet, first or retransmitted, has completed:
   *  the packet has left this host at least once. */
  transmitted: boolean;
  /** Add counter matching this entry's live node in the age heap. */
  heapOrder: number;
}

interface RetransmitQueueConfig {
  maxSize?: number;
  maxRetransmits?: number;
  /**
   * Called when a queued packet leaves the queue without having been
   * acknowledged — capacity eviction, abandonment after `maxRetransmits`, or
   * age expiry. The packet may never have reached the peer, so any sender
   * state that assumes delivery (value-dedup baselines) has to resync.
   *
   * Acknowledged removals never fire this.
   */
  onPacketDropped?: (sequence: number, reason: DropReason, attempts: number) => void;
  /**
   * Called for each packet an ACK removes, with the retransmits it took.
   * Together with `onPacketDropped` every queued packet reports exactly one
   * outcome.
   */
  onPacketAcknowledged?: (sequence: number, attempts: number) => void;
}

export type DropReason = "evicted" | "abandoned" | "expired";

export interface RetransmitPacket {
  sequence: number;
  packet: Buffer;
  attempt: number;
  /** Whether a send of this packet had completed before this retransmit. */
  transmitted: boolean;
}

interface QueueStats {
  size: number;
  totalAttempts: number;
  maxAttempts: number;
  avgAttempts: number;
}

export class RetransmitQueue {
  maxSize: number;
  maxRetransmits: number;
  queue: Map<number, QueueEntry>;
  /** Packets dropped after exhausting `maxRetransmits` — unrecoverable loss. */
  abandonedCount: number;
  /** Most recent abandoned sequence, for operator diagnostics. */
  lastAbandonedSeq: number | null;
  private onPacketDropped?: (sequence: number, reason: DropReason, attempts: number) => void;
  private onPacketAcknowledged?: (sequence: number, attempts: number) => void;
  /**
   * Lazy-deletion min-heap over `originalTimestamp`, so `_evictOldest` — which
   * runs on every `add()` once the queue is full, i.e. per outbound packet
   * during sustained loss — is O(log n) amortized instead of a full-queue
   * scan. Removals (ACK, abandon, expiry) leave stale nodes behind; they are
   * skipped when popped and bounded by `_compactHeapIfNeeded`.
   */
  private ageHeap: AgeHeapNode[];
  private addCounter: number;

  constructor(config: RetransmitQueueConfig = {}) {
    this.maxSize = config.maxSize ?? 5000;
    this.maxRetransmits = config.maxRetransmits ?? 3;
    this.queue = new Map(); // sequence -> {packet, timestamp, attempts}
    this.abandonedCount = 0;
    this.lastAbandonedSeq = null;
    this.onPacketDropped = config.onPacketDropped;
    this.onPacketAcknowledged = config.onPacketAcknowledged;
    this.ageHeap = [];
    this.addCounter = 0;
  }

  /**
   * Report an unacknowledged drop without letting a listener's throw unwind
   * the queue operation that triggered it.
   */
  private notifyDropped(sequence: number, reason: DropReason, attempts: number): void {
    if (!this.onPacketDropped) {
      return;
    }
    try {
      this.onPacketDropped(sequence >>> 0, reason, attempts);
    } catch {
      // A failing observer must not corrupt queue bookkeeping.
    }
  }

  /** Remove acknowledged entries and report each one; see onPacketAcknowledged. */
  private removeAcknowledged(sequences: number[]): void {
    for (const seq of sequences) {
      const entry = this.queue.get(seq);
      this.queue.delete(seq);
      if (entry && this.onPacketAcknowledged) {
        try {
          this.onPacketAcknowledged(seq >>> 0, entry.attempts);
        } catch {
          // A failing observer must not corrupt queue bookkeeping.
        }
      }
    }
  }

  /**
   * Add packet to queue
   *
   * @param sequence - Packet sequence number
   * @param packet - Complete packet data
   */
  add(sequence: number, packet: Buffer): void {
    // Remove oldest if at capacity
    if (this.queue.size >= this.maxSize) {
      this._evictOldest();
    }

    const now = performance.now();
    const order = ++this.addCounter;
    this.queue.set(sequence, {
      packet: packet,
      timestamp: Date.now(),
      lastSentAt: now,
      originalTimestamp: now,
      sentAtHr: now,
      attempts: 0,
      transmitted: false,
      heapOrder: order
    });
    // Store the raw sequence — it must match the Map key for the stale check.
    this._heapPush({ at: now, order, seq: sequence });
    this._compactHeapIfNeeded();
  }

  /**
   * Get packet entry by sequence
   *
   * @param sequence
   * @returns Queue entry or undefined
   */
  get(sequence: number): QueueEntry | undefined {
    return this.queue.get(sequence);
  }

  /**
   * Acknowledge packets up to sequence (inclusive).
   * Removes all acknowledged packets from the queue.
   *
   * @param cumulativeSeq - All packets <= this are acknowledged
   * @returns Number of packets removed
   */
  acknowledge(cumulativeSeq: number): number {
    cumulativeSeq = cumulativeSeq >>> 0;
    if (this.queue.size === 0) {
      return 0;
    }

    // Anchor on the numerically-oldest outstanding sequence, not the first
    // insertion. Entries are enqueued in send-completion order, which concurrent
    // sendDelta calls and UDP send retries can reorder relative to sequence
    // allocation — so Map insertion order is NOT sequence order.
    const oldestOutstanding = this.oldestOutstandingSeq();
    if (oldestOutstanding === null) {
      return 0;
    }
    // If ACK is "behind" the oldest outstanding packet in serial space,
    // treat it as stale and avoid deleting the queue.
    if (!serialAtOrAfter(cumulativeSeq, oldestOutstanding)) {
      return 0;
    }
    const distanceStartToEnd = (cumulativeSeq - oldestOutstanding) >>> 0;

    // Collect keys to delete first, then delete — avoids modifying the Map
    // during iteration, which can cause entries to be silently skipped in V8.
    const toDelete: number[] = [];
    for (const seq of this.queue.keys()) {
      const distanceStartToSeq = (seq - oldestOutstanding) >>> 0;
      if (distanceStartToSeq <= distanceStartToEnd) {
        toDelete.push(seq);
      }
    }
    this.removeAcknowledged(toDelete);
    return toDelete.length;
  }

  /**
   * Numerically-oldest outstanding sequence in uint32 serial space, or null when
   * the queue is empty. Uses pairwise serial comparison so wraparound is handled.
   */
  private oldestOutstandingSeq(): number | null {
    let oldest: number | null = null;
    for (const seq of this.queue.keys()) {
      const candidate = seq >>> 0;
      if (oldest === null) {
        oldest = candidate;
        continue;
      }
      // candidate is behind `oldest` when the forward distance from candidate
      // to oldest is in the near half of the sequence space.
      if (serialAtOrAfter(oldest, candidate)) {
        oldest = candidate;
      }
    }
    return oldest;
  }

  /**
   * Acknowledge packets in the circular range (previousAckSeq, cumulativeSeq].
   * Handles uint32 sequence wraparound correctly.
   *
   * @param previousAckSeq - Previously processed cumulative ACK
   * @param cumulativeSeq - New cumulative ACK
   * @returns Number of packets removed
   */
  acknowledgeRange(previousAckSeq: number | null | undefined, cumulativeSeq: number): number {
    cumulativeSeq = cumulativeSeq >>> 0;

    // Backward-compatible behavior for first ACK in a session.
    if (previousAckSeq === null || previousAckSeq === undefined) {
      return this.acknowledge(cumulativeSeq);
    }

    const prevSeq = previousAckSeq >>> 0;
    if (prevSeq === cumulativeSeq) {
      return 0;
    }

    // If cumulative ACK is behind the previous ACK in serial space,
    // it's stale/out-of-order and should not remove queued packets.
    if (!serialAtOrAfter(cumulativeSeq, prevSeq)) {
      return 0;
    }
    const distanceStartToEnd = (cumulativeSeq - prevSeq) >>> 0;
    // Collect keys to delete first, then delete — avoids modifying the Map
    // during iteration, which can cause entries to be silently skipped in V8.
    // Scan the whole queue: entries are enqueued in send-completion order, which
    // is not necessarily ascending sequence order, so an early `break` on the
    // first out-of-range key could stop before reaching acknowledged entries.
    const toDelete: number[] = [];
    for (const seq of this.queue.keys()) {
      const distanceStartToSeq = (seq - prevSeq) >>> 0;
      if (distanceStartToSeq > 0 && distanceStartToSeq <= distanceStartToEnd) {
        toDelete.push(seq);
      }
    }
    this.removeAcknowledged(toDelete);
    return toDelete.length;
  }

  /**
   * Get packets for retransmission.
   * Increments attempt counter and removes packets that exceed maxRetransmits.
   *
   * @param sequences - Sequences to retransmit
   * @param minSpacingMs - Skip, without spending an attempt, any entry
   *   retransmitted less than this many ms ago. A NAK repeats every nakTimeout
   *   and a recovery burst ticks every 200 ms; without spacing, all of
   *   `maxRetransmits` went inside one round trip and a packet still in flight
   *   on a slow link was abandoned.
   * @returns Array of retransmit packet descriptors
   */
  retransmit(sequences: number[], minSpacingMs = 0): RetransmitPacket[] {
    const packets: RetransmitPacket[] = [];
    const now = performance.now();

    for (const seq of sequences) {
      const entry = this.queue.get(seq);
      if (!entry) {
        continue;
      }
      if (minSpacingMs > 0 && entry.attempts > 0 && now - entry.lastSentAt < minSpacingMs) {
        continue;
      }

      // Check max attempts. Dropping here is unrecoverable data loss: the
      // receiver will keep NAKing a sequence we can no longer produce, so it
      // must be counted rather than discarded silently.
      if (entry.attempts >= this.maxRetransmits) {
        this.queue.delete(seq);
        this.abandonedCount++;
        this.lastAbandonedSeq = seq >>> 0;
        this.notifyDropped(seq, "abandoned", entry.attempts);
        continue;
      }

      // Increment attempts
      entry.attempts++;
      entry.timestamp = Date.now();
      entry.lastSentAt = now;

      packets.push({
        sequence: seq,
        packet: entry.packet,
        attempt: entry.attempts,
        transmitted: entry.transmitted
      });
    }

    return packets;
  }

  /** Record that a send of `sequence` completed. */
  markTransmitted(sequence: number): void {
    const entry = this.queue.get(sequence);
    if (entry) {
      entry.transmitted = true;
    }
  }

  /**
   * Restart the RTT and spacing clocks of a packet whose earlier sends all
   * failed locally, at the moment it is finally sent. Its age for expiry
   * still counts from when it was queued.
   */
  restartSendClock(sequence: number): void {
    const entry = this.queue.get(sequence);
    if (entry) {
      const now = performance.now();
      entry.sentAtHr = now;
      entry.lastSentAt = now;
      entry.timestamp = Date.now();
    }
  }

  /** True while any queued sequence is at or before `sequence` (serial order). */
  hasSequenceAtOrBefore(sequence: number): boolean {
    const limit = sequence >>> 0;
    for (const seq of this.queue.keys()) {
      if (serialAtOrAfter(limit, seq >>> 0)) {
        return true;
      }
    }
    return false;
  }

  /**
   * Get up to N oldest queued sequence numbers.
   * Map preserves insertion order, which reflects send order.
   *
   * @param limit - Max number of sequences to return
   * @param minRetransmitAge - Only include sequences whose last retransmit
   *   timestamp is at least this many ms ago (0 = no filter). Use this when
   *   a recovery burst and a NAK handler could both select the same sequences
   *   in rapid succession — passing the burst interval here prevents the burst
   *   from re-sending packets that were already retransmitted recently via NAK.
   * @param minSendAge - Skip never-retransmitted entries first sent less than
   *   this many ms ago: their ACK cannot have arrived yet (0 = no filter).
   * @returns Sequence numbers
   */
  getOldestSequences(limit = 100, minRetransmitAge = 0, minSendAge = 0): number[] {
    const now = performance.now();
    const eligible: Array<{ seq: number; at: number }> = [];
    for (const [seq, entry] of this.queue.entries()) {
      if (minRetransmitAge > 0 && entry.attempts > 0 && now - entry.lastSentAt < minRetransmitAge) {
        // This sequence was retransmitted too recently — skip it.
        continue;
      }
      if (minSendAge > 0 && entry.attempts === 0 && now - entry.originalTimestamp < minSendAge) {
        continue;
      }
      eligible.push({ seq, at: entry.originalTimestamp });
    }
    // Order by true age: Map insertion order tracks send completion, not
    // sequence allocation, so it can diverge under concurrent sends.
    eligible.sort((a, b) => a.at - b.at);
    return eligible.slice(0, limit).map((e) => e.seq);
  }

  /**
   * Get current queue size
   *
   * @returns Number of packets in queue
   */
  getSize(): number {
    return this.queue.size;
  }

  /**
   * Get queue statistics
   *
   * @returns Statistics
   */
  getStats(): QueueStats {
    let totalAttempts = 0;
    let maxAttempts = 0;

    for (const entry of this.queue.values()) {
      totalAttempts += entry.attempts;
      maxAttempts = Math.max(maxAttempts, entry.attempts);
    }

    return {
      size: this.queue.size,
      totalAttempts,
      maxAttempts,
      avgAttempts: this.queue.size > 0 ? totalAttempts / this.queue.size : 0
    };
  }

  /**
   * Clear all packets from queue
   */
  clear(): void {
    this.queue.clear();
    this.ageHeap.length = 0;
  }

  /**
   * Remove packets older than age (ms)
   *
   * @param maxAge - Maximum age in milliseconds
   * @returns Number of packets removed
   */
  expireOld(maxAge: number): number {
    // Walk the age heap instead of scanning the queue. This runs after every
    // DATA send, on every ACK and on the metrics tick, so under sustained loss
    // (thousands of outstanding packets) a full-queue scan per send was the
    // dominant per-packet cost. The heap is ordered by the immutable
    // originalTimestamp, so once its live root is young enough, so is every
    // other live entry; stale nodes are skipped exactly as in _evictOldest.
    const now = performance.now();
    let removed = 0;

    while (this.ageHeap.length > 0) {
      const top = this.ageHeap[0];
      const entry = this.queue.get(top.seq);
      if (!entry || entry.heapOrder !== top.order) {
        this._heapPop(); // stale — its entry left the queue by another path
        continue;
      }
      if (now - entry.originalTimestamp <= maxAge) {
        break;
      }
      this._heapPop();
      this.queue.delete(top.seq);
      this.notifyDropped(top.seq, "expired", entry.attempts);
      removed++;
    }

    if (this.ageHeap.length === 0 && this.queue.size > 0) {
      // Same degraded path as _evictOldest: a heap that ran dry with entries
      // still queued means the bookkeeping slipped, and the scan keeps expiry
      // correct at the old O(n) cost rather than leaving entries immortal.
      const toDelete: Array<[number, number]> = [];
      for (const [seq, entry] of this.queue.entries()) {
        if (now - entry.originalTimestamp > maxAge) {
          toDelete.push([seq, entry.attempts]);
        }
      }
      for (const [seq, attempts] of toDelete) {
        this.queue.delete(seq);
        this.notifyDropped(seq, "expired", attempts);
      }
      removed += toDelete.length;
    }

    return removed;
  }

  /**
   * Evict the oldest entry from the queue.
   *
   * Evicts by true age rather than Map insertion order: entries are enqueued
   * in send order, which concurrent sends and UDP retries can reorder. The
   * age heap makes this O(log n) amortized; stale nodes (entries already
   * removed by ACK/abandon/expiry) are popped and skipped here.
   * @private
   */
  private _evictOldest(): void {
    while (this.ageHeap.length > 0) {
      const top = this.ageHeap[0];
      const entry = this.queue.get(top.seq);
      if (!entry || entry.heapOrder !== top.order) {
        this._heapPop(); // stale — its entry left the queue by another path
        continue;
      }
      this._heapPop();
      this.queue.delete(top.seq);
      this.notifyDropped(top.seq, "evicted", entry.attempts);
      return;
    }

    // Heap exhausted with entries still queued should be unreachable; fall
    // back to the scan so a bookkeeping bug degrades to the old cost, not to
    // an unbounded queue.
    let oldestKey: number | null = null;
    let oldestAt = Infinity;
    for (const [seq, entry] of this.queue.entries()) {
      if (entry.originalTimestamp < oldestAt) {
        oldestAt = entry.originalTimestamp;
        oldestKey = seq;
      }
    }
    if (oldestKey !== null) {
      const attempts = this.queue.get(oldestKey)?.attempts ?? 0;
      this.queue.delete(oldestKey);
      this.notifyDropped(oldestKey, "evicted", attempts);
    }
  }

  // ── Age-heap plumbing ──────────────────────────────────────────────────────

  /**
   * Min-heap insert. Nodes are never removed when their entry leaves the
   * queue — a pushed node can outlive its entry, and `_evictOldest` detects
   * that lazily by comparing the node's `order` against the entry's live
   * `heapOrder`.
   */
  private _heapPush(node: AgeHeapNode): void {
    const heap = this.ageHeap;
    heap.push(node);
    let i = heap.length - 1;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (!heapNodeBefore(heap[i], heap[parent])) {
        break;
      }
      [heap[i], heap[parent]] = [heap[parent], heap[i]];
      i = parent;
    }
  }

  /**
   * Discard the heap root. Pops only the node — the caller decides whether
   * the root was live (evict its queue entry first) or stale (drop it and
   * keep looking), so this must not touch the queue.
   */
  private _heapPop(): void {
    const heap = this.ageHeap;
    const last = heap.pop();
    if (last === undefined || heap.length === 0) {
      return;
    }
    heap[0] = last;
    let i = 0;
    for (;;) {
      const left = 2 * i + 1;
      const right = left + 1;
      let smallest = i;
      if (left < heap.length && heapNodeBefore(heap[left], heap[smallest])) {
        smallest = left;
      }
      if (right < heap.length && heapNodeBefore(heap[right], heap[smallest])) {
        smallest = right;
      }
      if (smallest === i) {
        break;
      }
      [heap[i], heap[smallest]] = [heap[smallest], heap[i]];
      i = smallest;
    }
  }

  /**
   * Rebuild the heap from live entries once stale nodes dominate. ACKed
   * entries leave their nodes behind; without this bound a long healthy run
   * would grow the heap with every packet ever sent.
   * @private
   */
  private _compactHeapIfNeeded(): void {
    if (this.ageHeap.length <= this.queue.size * 2 + 64) {
      return;
    }
    const nodes: AgeHeapNode[] = [];
    for (const [seq, entry] of this.queue.entries()) {
      nodes.push({ at: entry.originalTimestamp, order: entry.heapOrder, seq });
    }
    // Nodes come out in Map insertion order, not age order — heapify.
    this.ageHeap = [];
    for (const node of nodes) {
      this._heapPush(node);
    }
  }
}
