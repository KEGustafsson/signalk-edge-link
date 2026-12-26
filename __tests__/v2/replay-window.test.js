"use strict";

const { ReplayWindow } = require("../../lib/transport/reliability/replay-window");
const { createSeededRandom, iters, logSeed } = require("../helpers/seeded-random");

describe("ReplayWindow", () => {
  test("accepts the first sequence (establishes the baseline)", () => {
    const w = new ReplayWindow();
    expect(w.accept(100)).toBe(true);
  });

  test("accepts strictly increasing sequences", () => {
    const w = new ReplayWindow();
    expect(w.accept(1)).toBe(true);
    expect(w.accept(2)).toBe(true);
    expect(w.accept(3)).toBe(true);
  });

  test("rejects an exact replay of the high-water mark", () => {
    const w = new ReplayWindow();
    w.accept(5);
    expect(w.accept(5)).toBe(false);
  });

  test("accepts an in-window reorder once, then rejects its replay", () => {
    const w = new ReplayWindow();
    w.accept(10);
    w.accept(12); // gap at 11
    expect(w.accept(11)).toBe(true); // legitimate late arrival within the window
    expect(w.accept(11)).toBe(false); // replay of an already-accepted sequence
  });

  test("rejects sequences older than the window", () => {
    const w = new ReplayWindow(8);
    w.accept(100);
    expect(w.accept(92)).toBe(false); // exactly `size` behind → too old
    expect(w.accept(50)).toBe(false); // far too old
    expect(w.accept(95)).toBe(true); // within the window, unseen → accept
  });

  test("reset re-accepts a previously seen sequence (another stream)", () => {
    const w = new ReplayWindow();
    w.accept(7);
    expect(w.accept(7)).toBe(false);
    w.reset();
    expect(w.accept(7)).toBe(true);
  });

  test("handles uint32 serial-number wraparound", () => {
    const w = new ReplayWindow();
    expect(w.accept(0xfffffffe)).toBe(true);
    expect(w.accept(0xffffffff)).toBe(true);
    expect(w.accept(0)).toBe(true); // wraps forward past 2^32-1
    expect(w.accept(1)).toBe(true);
    expect(w.accept(0xffffffff)).toBe(false); // already seen within the wraparound window
  });

  test("bounds memory under sustained sequential advance and still catches replays", () => {
    const w = new ReplayWindow(64);
    for (let i = 0; i < 10000; i++) {
      expect(w.accept(i)).toBe(true);
    }
    expect(w.accept(9999)).toBe(false); // replay of the high-water mark
    expect(w.accept(9990)).toBe(false); // replay within the window
    expect(w.accept(1)).toBe(false); // far behind → too old
  });

  describe("startAt", () => {
    test("refuses what comes before it, however close", () => {
      const w = new ReplayWindow();
      w.startAt(1000);
      expect(w.expected).toBe(1000);
      expect(w.accept(999)).toBe(false);
      expect(w.accept(1001)).toBe(true);
      expect(w.accept(1000)).toBe(true);
      expect(w.accept(999)).toBe(false);
    });

    test("moves on, but not back, and keeps what has arrived", () => {
      const w = new ReplayWindow();
      w.startAt(1000);
      w.accept(1005);
      w.startAt(1003);
      expect(w.expected).toBe(1006);
      expect([1002, 1003, 1005].map((seq) => w.accept(seq))).toEqual([false, true, false]);
      w.startAt(900);
      expect(w.accept(1001)).toBe(false);
      w.startAt(2000);
      expect(w.expected).toBe(2000);
      expect([1999, 2001, 2000].map((seq) => w.accept(seq))).toEqual([false, true, true]);
    });

    test("works across the wrap of the sequence numbers", () => {
      const w = new ReplayWindow();
      w.startAt(0xfffffffe);
      expect([0xfffffffd, 0xfffffffe, 0, 0xffffffff, 0].map((seq) => w.accept(seq))).toEqual([
        false,
        true,
        true,
        true,
        false
      ]);
      expect(w.expected).toBe(1);
    });
  });

  test("decides like a list of everything that has arrived", () => {
    const rng = createSeededRandom();
    logSeed("replay-window", rng.seed);
    const random = (n) => Math.floor(rng.random() * n);
    for (let round = 0; round < iters(50); round++) {
      const size = [1, 5, 32, 64, 100][random(5)];
      const w = new ReplayWindow(size);
      const arrived = new Set();
      // Counted on past 2^32, where the sequences start over.
      const start = 2 ** 32 - random(300);
      let first = -Infinity;
      let next = null;
      for (let i = 0; i < 500; i++) {
        const seq = (next ?? start) + (random(20) === 0 ? random(3 * size) : random(10) - 6);
        if (random(50) === 0) {
          w.startAt(seq);
          first = Math.max(first, seq);
          next = Math.max(next ?? seq, seq);
        } else {
          const isNew = next === null || (seq >= first && !arrived.has(seq));
          expect(w.wouldAccept(seq)).toBe(isNew);
          expect(w.accept(seq)).toBe(isNew);
          if (isNew) {
            arrived.add(seq);
            next = Math.max(next ?? seq + 1, seq + 1);
          }
        }
        if (next !== null) {
          first = Math.max(first, next - size);
        }
        expect(w.expected).toBe(next === null ? null : next % 2 ** 32);
      }
    }
  });
});
