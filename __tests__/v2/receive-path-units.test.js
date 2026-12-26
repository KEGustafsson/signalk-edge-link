"use strict";

/**
 * Unit regressions for the receive path: NAK backoff and abandoned-sequence
 * recovery (F1), seeding (F3), dedup gap guard (F5).
 */

const { SequenceTracker } = require("../../lib/sequence");
const { createValueDedupState, undedupDelta } = require("../../lib/value-dedup");

const delta = (value) => ({
  context: "vessels.a",
  updates: [{ values: [{ path: "p", value }] }]
});

describe("SequenceTracker NAK backoff (F1)", () => {
  afterEach(() => {
    jest.clearAllTimers();
    jest.useRealTimers();
  });

  test("without backoff a gap is abandoned after nakTimeout x (rounds + 1)", () => {
    jest.useFakeTimers();
    const t = new SequenceTracker({ nakTimeout: 100, maxNakRounds: 5 });
    t.processSequence(1);
    t.processSequence(3);
    jest.advanceTimersByTime(600);
    expect(t.abandonedCount).toBe(1);
  });

  test("with backoff the re-arm interval doubles, so the gap outlives 600 ms", () => {
    jest.useFakeTimers();
    const naks = [];
    const t = new SequenceTracker({
      nakTimeout: 100,
      maxNakRounds: 5,
      nakBackoff: true,
      onLossDetected: (m) => naks.push([Date.now(), ...m])
    });
    t.processSequence(1);
    t.processSequence(3);
    jest.advanceTimersByTime(600);
    expect(t.abandonedCount).toBe(0);
    jest.advanceTimersByTime(1050);
    // Rounds at 100, 200, 400, 800, 1600 ms.
    expect(naks.length).toBe(5);
    expect(t.abandonedCount).toBe(0);
    jest.advanceTimersByTime(1600);
    expect(t.abandonedCount).toBe(1);
  });

  test("the reported RTT raises the backed-off interval", () => {
    jest.useFakeTimers();
    let naks = 0;
    const t = new SequenceTracker({
      nakTimeout: 100,
      maxNakRounds: 5,
      nakBackoff: true,
      onLossDetected: () => naks++
    });
    t.setRttEstimate(800);
    t.processSequence(1);
    t.processSequence(3);
    jest.advanceTimersByTime(850);
    expect(naks).toBe(1); // second round waits max(100, 800) ms
    jest.advanceTimersByTime(100);
    expect(naks).toBe(2);
  });

  test("an abandoned sequence that arrives later is recovered, not late", () => {
    jest.useFakeTimers();
    const t = new SequenceTracker({ nakTimeout: 10, maxNakRounds: 1 });
    t.processSequence(10);
    t.processSequence(12);
    jest.advanceTimersByTime(100);
    expect(t.abandonedCount).toBe(1);
    expect(t.latestUndeliveredBefore(13)).toBe(11);
    const r = t.processSequence(11);
    expect(r.recovered).toBe(true);
    expect(r.lateArrival).toBe(false);
    expect(t.latestUndeliveredBefore(13)).toBe(null);
  });
});

describe("SequenceTracker baseline (F3)", () => {
  test("a never-seen sequence just behind the first packet is new data", () => {
    const t = new SequenceTracker();
    t.processSequence(100);
    const r = t.processSequence(98);
    expect(r.lateArrival).toBe(false);
    expect(r.duplicate).toBe(false);
    expect(t.processSequence(98).duplicate).toBe(true);
  });

  test("a sequence behind the first packet beyond maxOutOfOrder stays late", () => {
    const t = new SequenceTracker({ maxOutOfOrder: 10 });
    t.processSequence(100);
    expect(t.processSequence(80).lateArrival).toBe(true);
  });

  test("a seeded tracker NAKs a missing first packet", () => {
    jest.useFakeTimers();
    try {
      const missing = [];
      const t = new SequenceTracker({ nakTimeout: 10, onLossDetected: (m) => missing.push(...m) });
      t.seed(500);
      t.processSequence(501);
      jest.advanceTimersByTime(20);
      expect(missing).toEqual([500]);
      expect(t.expectedSeq).toBe(500);
    } finally {
      jest.clearAllTimers();
      jest.useRealTimers();
    }
  });

  test("selectiveAckBitmap reports received sequences after the gap", () => {
    const t = new SequenceTracker();
    t.seed(0);
    t.processSequence(2);
    t.processSequence(5);
    expect(t.selectiveAckBitmap()).toBe((1 << 2) | (1 << 5));
  });
});

describe("undedupDelta gap guard (F5)", () => {
  test("a sentinel is not expanded while a packet after its baseline is missing", () => {
    const state = createValueDedupState();
    undedupDelta(delta("B"), state, 5);
    let missing = 0;
    const gaps = { latestUndeliveredBefore: () => 10 };
    const out = undedupDelta(delta({ $$: "dup" }), state, 11, () => missing++, gaps);
    expect(out.updates[0].values).toEqual([]);
    expect(missing).toBe(1);
  });

  test("a gap before the baseline does not block expansion", () => {
    const state = createValueDedupState();
    undedupDelta(delta("B"), state, 5);
    const gaps = { latestUndeliveredBefore: () => 3 };
    const out = undedupDelta(delta({ $$: "dup" }), state, 11, undefined, gaps);
    expect(out.updates[0].values[0].value).toBe("B");
  });
});
