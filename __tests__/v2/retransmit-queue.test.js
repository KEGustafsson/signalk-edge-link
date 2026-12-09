"use strict";

const { RetransmitQueue } = require("../../lib/retransmit-queue");

describe("RetransmitQueue", () => {
  describe("Basic Operations", () => {
    test("adds packets to queue", () => {
      const queue = new RetransmitQueue();
      const packet = Buffer.from("test");

      queue.add(0, packet);

      expect(queue.getSize()).toBe(1);
      expect(queue.get(0).packet).toEqual(packet);
    });

    test("stores packet with metadata", () => {
      const queue = new RetransmitQueue();
      const packet = Buffer.from("test");

      queue.add(42, packet);
      const entry = queue.get(42);

      expect(entry.packet).toEqual(packet);
      expect(entry.timestamp).toBeDefined();
      expect(entry.timestamp).toBeGreaterThan(0);
      expect(entry.attempts).toBe(0);
    });

    test("adds multiple packets", () => {
      const queue = new RetransmitQueue();

      for (let i = 0; i < 10; i++) {
        queue.add(i, Buffer.from(`packet ${i}`));
      }

      expect(queue.getSize()).toBe(10);
      for (let i = 0; i < 10; i++) {
        expect(queue.get(i)).toBeDefined();
      }
    });

    test("returns undefined for non-existent sequence", () => {
      const queue = new RetransmitQueue();
      expect(queue.get(999)).toBeUndefined();
    });

    test("overwrites packet with same sequence", () => {
      const queue = new RetransmitQueue();

      queue.add(5, Buffer.from("original"));
      queue.add(5, Buffer.from("updated"));

      expect(queue.getSize()).toBe(1);
      expect(queue.get(5).packet.toString()).toBe("updated");
    });
  });

  describe("Cumulative Acknowledgment", () => {
    test("acknowledges packets cumulatively", () => {
      const queue = new RetransmitQueue();

      for (let i = 0; i < 5; i++) {
        queue.add(i, Buffer.from(`packet ${i}`));
      }

      const removed = queue.acknowledge(2); // ACK 0, 1, 2

      expect(removed).toBe(3);
      expect(queue.getSize()).toBe(2);
      expect(queue.get(0)).toBeUndefined();
      expect(queue.get(1)).toBeUndefined();
      expect(queue.get(2)).toBeUndefined();
      expect(queue.get(3)).toBeDefined();
      expect(queue.get(4)).toBeDefined();
    });

    test("acknowledges all packets", () => {
      const queue = new RetransmitQueue();

      for (let i = 0; i < 5; i++) {
        queue.add(i, Buffer.from(`packet ${i}`));
      }

      const removed = queue.acknowledge(4);

      expect(removed).toBe(5);
      expect(queue.getSize()).toBe(0);
    });

    test("acknowledges no packets when seq below all", () => {
      const queue = new RetransmitQueue();

      queue.add(5, Buffer.from("p5"));
      queue.add(6, Buffer.from("p6"));

      const removed = queue.acknowledge(3);

      expect(removed).toBe(0);
      expect(queue.getSize()).toBe(2);
    });

    test("acknowledges partial range with gaps", () => {
      const queue = new RetransmitQueue();

      queue.add(1, Buffer.from("p1"));
      queue.add(3, Buffer.from("p3"));
      queue.add(5, Buffer.from("p5"));
      queue.add(7, Buffer.from("p7"));

      const removed = queue.acknowledge(4); // Should remove 1, 3

      expect(removed).toBe(2);
      expect(queue.getSize()).toBe(2);
      expect(queue.get(1)).toBeUndefined();
      expect(queue.get(3)).toBeUndefined();
      expect(queue.get(5)).toBeDefined();
      expect(queue.get(7)).toBeDefined();
    });

    test("repeated acknowledge is idempotent", () => {
      const queue = new RetransmitQueue();

      for (let i = 0; i < 5; i++) {
        queue.add(i, Buffer.from(`p${i}`));
      }

      queue.acknowledge(2);
      const removed = queue.acknowledge(2);

      expect(removed).toBe(0);
      expect(queue.getSize()).toBe(2);
    });

    test("stale ACK below the oldest outstanding packet does not drain queue", () => {
      const queue = new RetransmitQueue();

      queue.add(10, Buffer.from("p10"));
      queue.add(11, Buffer.from("p11"));
      queue.add(12, Buffer.from("p12"));

      const removed = queue.acknowledge(9);

      expect(removed).toBe(0);
      expect(queue.getSize()).toBe(3);
      expect(queue.get(10)).toBeDefined();
      expect(queue.get(11)).toBeDefined();
      expect(queue.get(12)).toBeDefined();
    });
  });

  describe("Wraparound Acknowledgment", () => {
    test("acknowledges circular ACK range across uint32 wrap", () => {
      const queue = new RetransmitQueue();

      queue.add(0xfffffffe, Buffer.from("p-max-1"));
      queue.add(0xffffffff, Buffer.from("p-max"));
      queue.add(0, Buffer.from("p0"));
      queue.add(1, Buffer.from("p1"));

      const removed = queue.acknowledgeRange(0xfffffffe, 0);

      // (0xfffffffe, 0] => 0xffffffff and 0
      expect(removed).toBe(2);
      expect(queue.get(0xfffffffe)).toBeDefined();
      expect(queue.get(0xffffffff)).toBeUndefined();
      expect(queue.get(0)).toBeUndefined();
      expect(queue.get(1)).toBeDefined();
    });

    test("acknowledges non-wrap ACK range", () => {
      const queue = new RetransmitQueue();

      queue.add(2, Buffer.from("p2"));
      queue.add(3, Buffer.from("p3"));
      queue.add(4, Buffer.from("p4"));
      queue.add(5, Buffer.from("p5"));

      const removed = queue.acknowledgeRange(2, 4);

      // (2, 4] => 3, 4
      expect(removed).toBe(2);
      expect(queue.get(2)).toBeDefined();
      expect(queue.get(3)).toBeUndefined();
      expect(queue.get(4)).toBeUndefined();
      expect(queue.get(5)).toBeDefined();
    });
  });

  describe("Retransmission", () => {
    test("retransmits requested packets", () => {
      const queue = new RetransmitQueue();

      queue.add(0, Buffer.from("p0"));
      queue.add(1, Buffer.from("p1"));
      queue.add(2, Buffer.from("p2"));

      const retransmits = queue.retransmit([1, 2]);

      expect(retransmits).toHaveLength(2);
      expect(retransmits[0].sequence).toBe(1);
      expect(retransmits[0].packet.toString()).toBe("p1");
      expect(retransmits[0].attempt).toBe(1);
      expect(retransmits[1].sequence).toBe(2);
      expect(retransmits[1].attempt).toBe(1);
    });

    test("increments attempt count on each retransmit", () => {
      const queue = new RetransmitQueue();
      queue.add(0, Buffer.from("test"));

      queue.retransmit([0]);
      expect(queue.get(0).attempts).toBe(1);

      queue.retransmit([0]);
      expect(queue.get(0).attempts).toBe(2);

      queue.retransmit([0]);
      expect(queue.get(0).attempts).toBe(3);
    });

    test("enforces max retransmit attempts", () => {
      const queue = new RetransmitQueue({ maxRetransmits: 2 });

      queue.add(0, Buffer.from("test"));

      queue.retransmit([0]); // Attempt 1
      queue.retransmit([0]); // Attempt 2
      const result = queue.retransmit([0]); // Attempt 3 - exceeds max

      expect(result).toHaveLength(0);
      expect(queue.get(0)).toBeUndefined();
    });

    test("skips non-existent sequences", () => {
      const queue = new RetransmitQueue();

      queue.add(0, Buffer.from("p0"));

      const retransmits = queue.retransmit([0, 99, 100]);

      expect(retransmits).toHaveLength(1);
      expect(retransmits[0].sequence).toBe(0);
    });

    test("returns empty array for all non-existent sequences", () => {
      const queue = new RetransmitQueue();
      const retransmits = queue.retransmit([1, 2, 3]);
      expect(retransmits).toHaveLength(0);
    });

    test("updates timestamp on retransmit", () => {
      jest.useFakeTimers();
      const queue = new RetransmitQueue();

      queue.add(0, Buffer.from("test"));
      const originalTs = queue.get(0).timestamp;

      jest.advanceTimersByTime(500);
      queue.retransmit([0]);

      expect(queue.get(0).timestamp).toBeGreaterThan(originalTs);

      jest.useRealTimers();
    });

    test("retransmits single packet from large queue", () => {
      const queue = new RetransmitQueue();

      for (let i = 0; i < 100; i++) {
        queue.add(i, Buffer.from(`packet ${i}`));
      }

      const retransmits = queue.retransmit([50]);

      expect(retransmits).toHaveLength(1);
      expect(retransmits[0].sequence).toBe(50);
      expect(retransmits[0].packet.toString()).toBe("packet 50");
    });

    test("getOldestSequences respects minRetransmitAge after retransmit", () => {
      jest.useFakeTimers();
      const queue = new RetransmitQueue();

      queue.add(0, Buffer.from("p0"));
      queue.add(1, Buffer.from("p1"));
      queue.retransmit([0]);

      expect(queue.getOldestSequences(10, 1000)).toEqual([1]);

      jest.advanceTimersByTime(1000);

      expect(queue.getOldestSequences(10, 1000)).toEqual([0, 1]);
      jest.useRealTimers();
    });
  });

  describe("Queue Size Limits", () => {
    test("enforces max queue size", () => {
      const queue = new RetransmitQueue({ maxSize: 3 });

      for (let i = 0; i < 5; i++) {
        queue.add(i, Buffer.from(`p${i}`));
      }

      expect(queue.getSize()).toBe(3);
      expect(queue.get(0)).toBeUndefined(); // Oldest removed
      expect(queue.get(1)).toBeUndefined(); // Second oldest removed
      expect(queue.get(2)).toBeDefined(); // Kept
      expect(queue.get(3)).toBeDefined(); // Kept
      expect(queue.get(4)).toBeDefined(); // Newest kept
    });

    test("evicts oldest when at capacity", () => {
      const queue = new RetransmitQueue({ maxSize: 2 });

      queue.add(10, Buffer.from("p10"));
      queue.add(20, Buffer.from("p20"));
      queue.add(30, Buffer.from("p30"));

      expect(queue.getSize()).toBe(2);
      expect(queue.get(10)).toBeUndefined();
      expect(queue.get(20)).toBeDefined();
      expect(queue.get(30)).toBeDefined();
    });

    test("handles maxSize of 1", () => {
      const queue = new RetransmitQueue({ maxSize: 1 });

      queue.add(0, Buffer.from("first"));
      queue.add(1, Buffer.from("second"));

      expect(queue.getSize()).toBe(1);
      expect(queue.get(0)).toBeUndefined();
      expect(queue.get(1)).toBeDefined();
    });

    test("eviction stays correct after ACKs leave stale heap nodes behind", () => {
      // The age heap deletes lazily: ACKed entries leave nodes behind that
      // eviction must skip rather than double-drop or evict the wrong entry.
      const dropped = [];
      const queue = new RetransmitQueue({
        maxSize: 4,
        onPacketDropped: (seq, reason) => dropped.push([seq, reason])
      });

      for (let i = 0; i < 4; i++) {
        queue.add(i, Buffer.from(`p${i}`));
      }
      // ACK the two oldest — their heap nodes go stale.
      queue.acknowledge(1);
      expect(queue.getSize()).toBe(2);

      queue.add(4, Buffer.from("p4"));
      queue.add(5, Buffer.from("p5"));
      expect(queue.getSize()).toBe(4);
      expect(dropped).toEqual([]); // room came from the ACKs, not eviction

      // Next add is over capacity: the stale nodes for 0 and 1 must be
      // skipped and the true oldest live entry (2) evicted.
      queue.add(6, Buffer.from("p6"));
      expect(queue.getSize()).toBe(4);
      expect(queue.get(2)).toBeUndefined();
      expect(dropped).toEqual([[2, "evicted"]]);
    });

    test("sustained churn far past capacity keeps size, order, and memory bounded", () => {
      const queue = new RetransmitQueue({ maxSize: 50 });
      for (let i = 0; i < 5000; i++) {
        queue.add(i, Buffer.from([i & 0xff]));
        if (i % 7 === 0 && i > 100) {
          queue.acknowledge(i - 20);
        }
      }
      expect(queue.getSize()).toBeLessThanOrEqual(50);
      // Only the newest entries survive.
      expect(queue.get(4999)).toBeDefined();
      expect(queue.get(4000)).toBeUndefined();
      // Compaction bounds the heap despite every ACK leaving stale nodes.
      expect(queue.ageHeap.length).toBeLessThanOrEqual(50 * 2 + 64);
    });
  });

  describe("Expiration", () => {
    test("expires old packets", () => {
      jest.useFakeTimers();
      const queue = new RetransmitQueue();

      queue.add(0, Buffer.from("old"));

      jest.advanceTimersByTime(6000);

      queue.add(1, Buffer.from("new"));

      const removed = queue.expireOld(5000);

      expect(removed).toBe(1);
      expect(queue.get(0)).toBeUndefined();
      expect(queue.get(1)).toBeDefined();

      jest.useRealTimers();
    });

    test("does not expire recent packets", () => {
      const queue = new RetransmitQueue();

      queue.add(0, Buffer.from("recent"));

      const removed = queue.expireOld(5000);

      expect(removed).toBe(0);
      expect(queue.get(0)).toBeDefined();
    });

    test("expires all packets when all old", () => {
      jest.useFakeTimers();
      const queue = new RetransmitQueue();

      queue.add(0, Buffer.from("p0"));
      queue.add(1, Buffer.from("p1"));
      queue.add(2, Buffer.from("p2"));

      jest.advanceTimersByTime(10000);

      const removed = queue.expireOld(5000);

      expect(removed).toBe(3);
      expect(queue.getSize()).toBe(0);

      jest.useRealTimers();
    });

    test("expires nothing from empty queue", () => {
      const queue = new RetransmitQueue();
      const removed = queue.expireOld(5000);
      expect(removed).toBe(0);
    });

    test("expireOld uses originalTimestamp, not retransmit timestamp", () => {
      jest.useFakeTimers();
      const queue = new RetransmitQueue();

      queue.add(0, Buffer.from("p0"));
      queue.add(1, Buffer.from("p1"));

      jest.advanceTimersByTime(4000);

      // Retransmit seq 0 (updates entry.timestamp but not originalTimestamp)
      queue.retransmit([0]);

      jest.advanceTimersByTime(2000);

      // Now 6s since add for both; expireOld uses originalTimestamp so both expire
      const removed = queue.expireOld(5000);

      expect(removed).toBe(2);
      expect(queue.get(0)).toBeUndefined();
      expect(queue.get(1)).toBeUndefined();

      jest.useRealTimers();
    });
  });

  // expireOld walks the age heap (ordered by originalTimestamp) instead of
  // scanning the queue. These pin the contract of that walk: stale heap nodes
  // left behind by ACKs are skipped, the boundary is strict (`> maxAge`), the
  // walk stops at the first live entry that is young enough, every removal
  // is reported as "expired", and an empty heap degrades to the full scan.
  describe("Expiration (age heap)", () => {
    afterEach(() => {
      jest.useRealTimers();
    });

    test("skips heap nodes whose entries were already acknowledged", () => {
      jest.useFakeTimers();
      const dropped = [];
      const queue = new RetransmitQueue({
        onPacketDropped: (seq, reason) => dropped.push([seq, reason])
      });
      queue.add(0, Buffer.from("p0"));
      queue.add(1, Buffer.from("p1"));
      queue.add(2, Buffer.from("p2"));

      // Removes 0 and 1 from the queue but leaves their heap nodes in place.
      expect(queue.acknowledgeRange(null, 1)).toBe(2);
      jest.advanceTimersByTime(6000);

      expect(queue.expireOld(5000)).toBe(1);
      expect(queue.getSize()).toBe(0);
      expect(dropped).toEqual([[2, "expired"]]);
    });

    test("keeps an entry that is exactly maxAge old", () => {
      jest.useFakeTimers();
      const queue = new RetransmitQueue();
      queue.add(0, Buffer.from("p0"));

      jest.advanceTimersByTime(5000);
      expect(queue.expireOld(5000)).toBe(0);
      expect(queue.get(0)).toBeDefined();

      jest.advanceTimersByTime(1);
      expect(queue.expireOld(5000)).toBe(1);
      expect(queue.get(0)).toBeUndefined();
    });

    test("stops at the first live entry that is young enough", () => {
      jest.useFakeTimers();
      const dropped = [];
      const queue = new RetransmitQueue({
        onPacketDropped: (seq, reason) => dropped.push([seq, reason])
      });
      queue.add(0, Buffer.from("p0"));
      jest.advanceTimersByTime(3000);
      queue.add(1, Buffer.from("p1"));
      jest.advanceTimersByTime(3000);

      expect(queue.expireOld(5000)).toBe(1);
      expect(queue.get(0)).toBeUndefined();
      expect(queue.get(1)).toBeDefined();
      expect(dropped).toEqual([[0, "expired"]]);

      // Nothing else has aged out yet; the walk is a no-op.
      expect(queue.expireOld(5000)).toBe(0);
    });

    test("falls back to a full scan when the age heap is empty", () => {
      jest.useFakeTimers();
      const dropped = [];
      const queue = new RetransmitQueue({
        onPacketDropped: (seq, reason) => dropped.push([seq, reason])
      });
      queue.add(0, Buffer.from("p0"));
      queue.add(1, Buffer.from("p1"));
      // Simulate lost heap bookkeeping.
      queue.ageHeap = [];
      jest.advanceTimersByTime(6000);

      expect(queue.expireOld(5000)).toBe(2);
      expect(queue.getSize()).toBe(0);
      expect(dropped.sort()).toEqual([
        [0, "expired"],
        [1, "expired"]
      ]);
    });
  });

  describe("Clear", () => {
    test("clears all packets", () => {
      const queue = new RetransmitQueue();

      for (let i = 0; i < 10; i++) {
        queue.add(i, Buffer.from(`p${i}`));
      }

      queue.clear();

      expect(queue.getSize()).toBe(0);
      expect(queue.get(0)).toBeUndefined();
    });

    test("clear on empty queue is safe", () => {
      const queue = new RetransmitQueue();
      queue.clear();
      expect(queue.getSize()).toBe(0);
    });
  });

  describe("Statistics", () => {
    test("tracks statistics correctly", () => {
      const queue = new RetransmitQueue();

      queue.add(0, Buffer.from("p0"));
      queue.add(1, Buffer.from("p1"));
      queue.add(2, Buffer.from("p2"));

      queue.retransmit([0]); // 1 attempt
      queue.retransmit([0, 1]); // 2 attempts on 0, 1 on 1

      const stats = queue.getStats();

      expect(stats.size).toBe(3);
      expect(stats.totalAttempts).toBe(3);
      expect(stats.maxAttempts).toBe(2);
      expect(stats.avgAttempts).toBeCloseTo(1.0);
    });

    test("reports empty statistics", () => {
      const queue = new RetransmitQueue();
      const stats = queue.getStats();

      expect(stats.size).toBe(0);
      expect(stats.totalAttempts).toBe(0);
      expect(stats.maxAttempts).toBe(0);
      expect(stats.avgAttempts).toBe(0);
    });

    test("statistics reflect acknowledgments", () => {
      const queue = new RetransmitQueue();

      queue.add(0, Buffer.from("p0"));
      queue.add(1, Buffer.from("p1"));
      queue.retransmit([0]); // 1 attempt on seq 0

      queue.acknowledge(0); // Remove seq 0

      const stats = queue.getStats();
      expect(stats.size).toBe(1);
      expect(stats.totalAttempts).toBe(0); // Only seq 1 remains with 0 attempts
    });
  });

  describe("Edge Cases", () => {
    test("handles large sequence numbers", () => {
      const queue = new RetransmitQueue();
      const largeSeq = 0xffffffff;

      queue.add(largeSeq, Buffer.from("max seq"));

      expect(queue.get(largeSeq)).toBeDefined();
      expect(queue.get(largeSeq).packet.toString()).toBe("max seq");
    });

    test("handles sequence 0", () => {
      const queue = new RetransmitQueue();

      queue.add(0, Buffer.from("zero"));

      expect(queue.get(0)).toBeDefined();

      const removed = queue.acknowledge(0);
      expect(removed).toBe(1);
    });

    test("handles non-contiguous sequences", () => {
      const queue = new RetransmitQueue();

      queue.add(100, Buffer.from("p100"));
      queue.add(200, Buffer.from("p200"));
      queue.add(300, Buffer.from("p300"));

      expect(queue.getSize()).toBe(3);

      const retransmits = queue.retransmit([100, 300]);
      expect(retransmits).toHaveLength(2);
    });

    test("default config values", () => {
      const queue = new RetransmitQueue();

      // Add more than default maxSize to verify default
      for (let i = 0; i < 5001; i++) {
        queue.add(i, Buffer.from("x"));
      }

      expect(queue.getSize()).toBe(5000);
    });

    test("custom maxRetransmits config", () => {
      const queue = new RetransmitQueue({ maxRetransmits: 1 });

      queue.add(0, Buffer.from("test"));

      const first = queue.retransmit([0]); // Attempt 1 (== max)
      expect(first).toHaveLength(1);

      const second = queue.retransmit([0]); // Exceeds max
      expect(second).toHaveLength(0);
      expect(queue.get(0)).toBeUndefined();
    });

    test("acknowledge removes exactly the acknowledged packets and no others", () => {
      // Regression test: deleting Map entries during iteration can cause V8 to
      // skip adjacent entries. Verify acknowledge(4) on a 10-packet queue
      // removes exactly packets 0-4 and leaves 5-9 intact.
      const queue = new RetransmitQueue();
      for (let i = 0; i < 10; i++) {
        queue.add(i, Buffer.from(`p${i}`));
      }

      const removed = queue.acknowledge(4);

      expect(removed).toBe(5);
      expect(queue.getSize()).toBe(5);
      for (let i = 0; i < 5; i++) {
        expect(queue.get(i)).toBeUndefined();
      }
      for (let i = 5; i < 10; i++) {
        expect(queue.get(i)).toBeDefined();
      }
    });

    test("acknowledgeRange removes exactly the range and no others", () => {
      // Regression test: deleting Map entries during iteration can cause V8 to
      // skip adjacent entries. Verify acknowledgeRange removes only in-range packets.
      //
      // acknowledgeRange(prevSeq, cumSeq) removes entries where the sequence is
      // AFTER prevSeq and AT OR BEFORE cumSeq. The queue must not contain entries
      // before prevSeq (they would be treated as "past the end" and cause an early
      // break due to uint32 serial arithmetic).
      const queue = new RetransmitQueue();

      // Add packets 2-9 (simulating state after acknowledge(1) already ran)
      for (let i = 2; i < 10; i++) {
        queue.add(i, Buffer.from(`p${i}`));
      }

      // Acknowledge packets 2-6 (range from prev=1 to cumulative=6)
      const removed = queue.acknowledgeRange(1, 6);

      expect(removed).toBe(5);
      expect(queue.getSize()).toBe(3);
      // 2-6 removed
      for (let i = 2; i <= 6; i++) {
        expect(queue.get(i)).toBeUndefined();
      }
      // 7-9 remain
      for (let i = 7; i < 10; i++) {
        expect(queue.get(i)).toBeDefined();
      }
    });

    test("mixed operations sequence", () => {
      const queue = new RetransmitQueue({ maxSize: 10 });

      // Add 5 packets
      for (let i = 0; i < 5; i++) {
        queue.add(i, Buffer.from(`p${i}`));
      }
      expect(queue.getSize()).toBe(5);

      // Acknowledge first 2
      queue.acknowledge(1);
      expect(queue.getSize()).toBe(3);

      // Retransmit one
      const retransmits = queue.retransmit([3]);
      expect(retransmits).toHaveLength(1);

      // Add more
      queue.add(5, Buffer.from("p5"));
      queue.add(6, Buffer.from("p6"));
      expect(queue.getSize()).toBe(5);

      // Acknowledge up to 4
      queue.acknowledge(4);
      expect(queue.getSize()).toBe(2);
      expect(queue.get(5)).toBeDefined();
      expect(queue.get(6)).toBeDefined();
    });
  });

  // RTT sampling reads sentAtHr, not originalTimestamp, and the difference is
  // the whole point: Date.now() has whole-millisecond resolution, so on a
  // stable link every RTT sample is the same integer, the variance across them
  // is exactly 0, and jitter is reported as a hard 0 ms however it is rounded
  // afterwards. That is what a server ingesting client telemetry was showing.
  describe("RTT clock resolution", () => {
    test("sentAtHr distinguishes sends inside a single millisecond", () => {
      // The shared millisecond is CONSTRUCTED, not raced for.
      //
      // This first enqueued in a tight loop and asserted that several entries
      // happened to share a wall-clock millisecond. That premise is a property
      // of the machine, not of the code: on a slower runner every iteration
      // lands in its own millisecond and the guard fires — which is what
      // happened on emulated arm64. Freezing Date.now() makes the condition
      // hold everywhere, and it is a truer statement of the property anyway:
      // when the wall clock cannot separate two sends, the high-resolution
      // clock still must.
      const frozen = Date.now();
      const realNow = Date.now;
      Date.now = () => frozen;
      try {
        const queue = new RetransmitQueue();
        const entries = [];
        for (let i = 0; i < 50; i++) {
          queue.add(i, Buffer.from([i & 0xff]));
          entries.push(queue.get(i));
        }

        // Every entry is in the same wall-clock millisecond by construction,
        // so the premise cannot silently stop holding.
        const stamps = new Set(entries.map((e) => e.timestamp));
        expect(stamps.size).toBe(1);

        // performance.now() is deliberately NOT frozen: it is the clock under
        // test, and it has to resolve what Date.now() cannot.
        const distinctHr = new Set(entries.map((e) => e.sentAtHr));
        expect(distinctHr.size).toBeGreaterThan(1);
      } finally {
        Date.now = realNow;
      }
    });

    test("sentAtHr is monotonic across sends", () => {
      const queue = new RetransmitQueue();
      for (let i = 0; i < 50; i++) {
        queue.add(i, Buffer.from([i & 0xff]));
      }
      // Unlike Date.now(), this clock cannot step backwards under an NTP
      // correction — which would otherwise yield a negative or absurd RTT.
      for (let i = 1; i < 50; i++) {
        expect(queue.get(i).sentAtHr).toBeGreaterThanOrEqual(queue.get(i - 1).sentAtHr);
      }
    });
  });

  describe("per-packet outcomes and send state", () => {
    test("reports each acknowledged packet once, with its retransmit count", () => {
      const acked = [];
      const queue = new RetransmitQueue({
        onPacketAcknowledged: (seq, attempts) => acked.push([seq, attempts])
      });
      for (let i = 0; i < 4; i++) {
        queue.add(i, Buffer.from(`p${i}`));
      }
      queue.retransmit([1]);
      queue.acknowledge(1);
      queue.acknowledgeRange(1, 3);
      queue.acknowledgeRange(1, 3);
      expect(acked.sort((a, b) => a[0] - b[0])).toEqual([
        [0, 0],
        [1, 1],
        [2, 0],
        [3, 0]
      ]);
    });

    test("a throwing acknowledgement observer does not stop the removal", () => {
      const queue = new RetransmitQueue({
        onPacketAcknowledged: () => {
          throw new Error("observer");
        }
      });
      queue.add(0, Buffer.from("a"));
      queue.add(1, Buffer.from("b"));
      expect(queue.acknowledge(1)).toBe(2);
      expect(queue.getSize()).toBe(0);
    });

    test("retransmit reports whether the packet had been sent before", () => {
      const queue = new RetransmitQueue();
      queue.add(0, Buffer.from("a"));
      queue.add(1, Buffer.from("b"));
      queue.markTransmitted(1);
      const out = queue.retransmit([0, 1]);
      expect(out.map((p) => [p.sequence, p.transmitted])).toEqual([
        [0, false],
        [1, true]
      ]);
    });

    test("hasSequenceAtOrBefore follows serial order across the wrap", () => {
      const queue = new RetransmitQueue();
      queue.add(0xfffffffe, Buffer.from("a"));
      expect(queue.hasSequenceAtOrBefore(1)).toBe(true);
      expect(queue.hasSequenceAtOrBefore(0xfffffffd)).toBe(false);
      queue.acknowledge(0xfffffffe);
      expect(queue.hasSequenceAtOrBefore(1)).toBe(false);
    });
  });
});
