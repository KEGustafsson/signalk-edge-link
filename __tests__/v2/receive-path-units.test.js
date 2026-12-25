"use strict";

/**
 * Unit regressions for the receive path: NAK backoff and abandoned-sequence
 * recovery (F1), seeding (F2/F3), dedup gap guard (F5).
 */

const { SequenceTracker } = require("../../lib/sequence");
const { ClientWindow } = require("../../lib/transport/reliability/client-window");
const { ReceivedSequences } = require("../../lib/transport/reliability/received-sequences");
const { RecentPackets } = require("../../lib/transport/reliability/recent-packets");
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

  test("a round does not count while nobody can be asked, and is not tried all the time", () => {
    jest.useFakeTimers();
    let isThere = false;
    const onLossDetected = jest.fn(() => isThere);
    const t = new SequenceTracker({ nakTimeout: 100, maxNakRounds: 2, onLossDetected });
    t.processSequence(1);
    t.processSequence(3);
    jest.advanceTimersByTime(60_000);
    expect(onLossDetected.mock.calls.length).toBeLessThanOrEqual(31);
    expect(t.abandonedCount).toBe(0);
    onLossDetected.mockClear();
    isThere = true;
    jest.advanceTimersByTime(2500);
    expect(onLossDetected.mock.calls).toEqual([[[2]], [[2]]]);
    expect(t.abandonedCount).toBe(1);
  });

  test("a round that does not count leaves those before it as they are", () => {
    jest.useFakeTimers();
    const onLossDetected = jest
      .fn(() => true)
      .mockReturnValueOnce(true)
      .mockReturnValueOnce(false);
    const t = new SequenceTracker({ nakTimeout: 100, maxNakRounds: 2, onLossDetected });
    t.processSequence(1);
    t.processSequence(3);
    jest.advanceTimersByTime(60_000);
    // The first one, the one that does not count, and the second one.
    expect(onLossDetected).toHaveBeenCalledTimes(3);
    expect(t.abandonedCount).toBe(1);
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

describe("ReceivedSequences", () => {
  const range = (from, count) => Array.from({ length: count }, (_, i) => (from + i) >>> 0);
  const add = (received, sequences) => sequences.forEach((seq) => received.add(seq));
  const arrived = (received, sequences) => sequences.filter((seq) => received.has(seq));

  test("knows what has arrived, however long ago", () => {
    const received = new ReceivedSequences();
    add(received, range(5000, 3000));
    expect(arrived(received, range(4999, 3002))).toEqual(range(5000, 3000));
  });

  test("a packet of another run takes nothing away from this one", () => {
    const received = new ReceivedSequences();
    add(received, range(100, 10));
    add(received, [50_000, 3_000_000_000, 111]);
    expect(arrived(received, range(110, 2000))).toEqual([111]);
    expect(received.ahead(112)).toBe(1);
  });

  test("keeps open what has not arrived, however many came after it", () => {
    const received = new ReceivedSequences();
    add(received, [10, 12, ...range(15, 5000)]);
    expect(arrived(received, range(9, 7))).toEqual([10, 12, 15]);
    expect([received.ahead(11), received.ahead(14)]).toEqual([1, 2]);
    add(received, [13, 11]);
    expect(arrived(received, range(9, 7))).toEqual([10, 11, 12, 13, 15]);
  });

  test("keeps open what an outage of any length left", () => {
    const received = new ReceivedSequences();
    add(received, range(0, 10));
    add(received, range(20_000, 5000));
    expect(arrived(received, range(10, 19_990))).toEqual([]);
    add(received, range(10, 19_990));
    expect(arrived(received, range(0, 25_001))).toHaveLength(25_000);
  });

  test("tells how far ahead a sequence is of the nearest that arrived", () => {
    const received = new ReceivedSequences();
    expect(received.ahead(5)).toBe(Infinity);
    add(received, range(5000, 10));
    add(received, range(9000, 10));
    expect([5005, 5010, 8999, 9010].map((seq) => received.ahead(seq))).toEqual([0, 1, 3990, 1]);
    expect(received.ahead(4999)).toBeGreaterThan(2 ** 31);
  });

  test("tells what the client can have sent before its first HELLO, except the last ones", () => {
    const start = 2 ** 25;
    const old = (sentBefore, resent) => {
      const received = new ReceivedSequences();
      received.begin(start, sentBefore, resent);
      return [1024, 1025, 5000, 5001, 70_000, 2 ** 24, 2 ** 24 + 1].filter((before) =>
        received.isOld(start - before)
      );
    };
    expect(old(5000, 1024)).toEqual([1025, 5000]);
    expect(old(Infinity, 1024)).toEqual([1025, 5000, 5001, 70_000, 2 ** 24]);
    // After a change of its link it sends more of them again.
    expect(old(Infinity, 65_536)).toEqual([70_000, 2 ** 24]);
    // It has just started, or its clock was set back since.
    expect([...old(3, 1024), ...old(-3, 1024)]).toEqual([]);
    expect(new ReceivedSequences().isOld(5)).toBe(false);
  });

  test("works across the wrap of the sequence numbers", () => {
    const received = new ReceivedSequences();
    add(
      received,
      range(2 ** 32 - 5, 10).filter((seq) => seq !== 0)
    );
    expect(arrived(received, [2 ** 32 - 1, 0, 1])).toEqual([2 ** 32 - 1, 1]);
    expect([received.ahead(0), received.ahead(5)]).toEqual([1, 1]);
  });

  test("forgets the oldest of a run that lasts for years, which gets there again", () => {
    const received = new ReceivedSequences();
    received.begin(10, Infinity, 1024);
    const before = 2 ** 32 - 2000;
    expect(received.isOld(before)).toBe(true);
    received.takeOver({ part: () => [{ first: 10, last: 19 }] });
    received.takeOver({ part: () => [{ first: 30, last: 2 ** 31 + 100 }] });
    // Of 2 ** 31 + 81, so 81 are too many.
    expect(arrived(received, [10, 19, 30, 100, 101])).toEqual([101]);
    received.add(2 ** 31 + 101);
    expect(arrived(received, [101, 102, 2 ** 31 + 101])).toEqual([102, 2 ** 31 + 101]);
    expect(received.isOld(before)).toBe(false);
  });

  describe("with more gaps than it keeps", () => {
    const LAST = 100_000 + 3 * 16_382;
    let received;

    beforeEach(() => {
      received = new ReceivedSequences();
      add(received, [50, 60]);
      for (let seq = 100_000; seq <= LAST; seq += 3) {
        received.add(seq);
      }
    });

    test("gives up the smallest one, and the oldest of several", () => {
      expect(arrived(received, [55, 1000, 100_001, 100_004, LAST - 1])).toEqual([100_001]);
      received.add(LAST + 3);
      expect(arrived(received, [55, 1000, 100_001, 100_004, LAST - 1])).toEqual([100_001, 100_004]);
    });

    test("says that some seem to have arrived, until it forgets what is from there on", () => {
      expect([received, new ReceivedSequences()].map((r) => r.hasClosedGaps)).toEqual([
        true,
        false
      ]);
      received.forgetFrom(100_000);
      expect(received.hasClosedGaps).toBe(false);
      expect(arrived(received, [50, 55, 60, 100_000, 100_001, LAST])).toEqual([50, 60]);
    });
  });

  describe("a part of it", () => {
    // The sequences go round, so any of them can be the first one.
    test.each([[0], [2 ** 32 - 15], [2 ** 32 - 25], [2 ** 32 - 35]])("from %i on", (from) => {
      const at = (sequences) => sequences.map((seq) => (from + seq) >>> 0);
      const all = at([...range(10, 10), ...range(30, 10)]);
      const received = new ReceivedSequences();
      add(received, all);

      const other = new ReceivedSequences();
      const part = at([...range(15, 5), ...range(30, 5)]);
      expect(received.arrivedOf((from + 15) >>> 0, 20)).toEqual(part);
      expect(other.takeOver(received, (from + 15) >>> 0, 20)).toBe(true);
      expect(arrived(other, all)).toEqual(part);
      expect(arrived(received, all)).toEqual(all);
      // There is nothing new in these.
      expect(other.takeOver(received, (from + 14) >>> 0, 0)).toBe(false);
      expect(other.takeOver(received, (from + 16) >>> 0, 19)).toBe(false);
      expect(other.takeOver(received, (from + 50) >>> 0, 9)).toBe(false);

      received.forgetFrom((from + 32) >>> 0);
      expect(arrived(received, all)).toEqual(at([...range(10, 10), 30, 31]));
    });
  });
});

describe("ClientWindow", () => {
  let missing;
  let window;
  const arrive = (...sequences) => sequences.map((seq) => window.processSequence(seq)).pop();

  beforeEach(() => {
    jest.useFakeTimers();
    missing = [];
    window = new ClientWindow({
      nakTimeout: 10,
      maxNakRounds: 1,
      onLossDetected: (sequences) => missing.push(...sequences)
    });
  });

  afterEach(() => {
    window.reset();
    jest.useRealTimers();
  });

  test("goes back when two packets in a row come from behind it", () => {
    arrive(1, 2, 3, 2000);
    expect(window.expectedSeq).toBe(2001);
    expect(arrive(4).resynced).toBe(false);
    expect(window.expectedSeq).toBe(2001);
    expect(arrive(5).resynced).toBe(true);
    expect(arrive(6).inOrder).toBe(true);
    expect(window.expectedSeq).toBe(7);
    // What is that far ahead is of no use to it.
    expect(window.receivedSeqs.has(2000)).toBe(false);
  });

  test("stays for one, for two that are not in a row, and for two with a later one between", () => {
    arrive(1, 2, 3, 2000);
    for (const sequences of [[4], [7], [10, 12]]) {
      arrive(...sequences);
      expect(window.expectedSeq).toBe(2001);
    }
    arrive(20, 2001, 21);
    expect(window.expectedSeq).toBe(2002);
  });

  test("goes back to what it has given up, and does not ask for what has arrived", () => {
    arrive(1, 2, 7, 8);
    jest.advanceTimersByTime(100);
    expect([missing, window.expectedSeq]).toEqual([[3, 4, 5, 6], 9]);
    arrive(3, 4);
    expect(window.expectedSeq).toBe(5);
    expect(arrive(9).missing).toEqual([5, 6]);
    arrive(5, 6);
    expect(window.expectedSeq).toBe(10);
  });

  // Up to 1024 back it knows what has arrived.
  test.each([
    ["stays when two in a row were late and nothing else is missing", [3, 4], false, 901],
    ["goes back if another one is missing, however much has come after it", [3, 4, 5], true, 5]
  ])("%s", (_, lost, resynced, expected) => {
    const all = Array.from({ length: 900 }, (_, i) => 1 + i);
    arrive(...all.filter((seq) => !lost.includes(seq)));
    jest.advanceTimersByTime(100);
    expect([missing, window.expectedSeq]).toEqual([lost, 901]);
    expect(arrive(3, 4)).toMatchObject({ recovered: true, resynced });
    expect(window.expectedSeq).toBe(expected);
    arrive(...lost.slice(2));
    expect(window.expectedSeq).toBe(901);
  });

  test("stays for the two right before it", () => {
    window.seed(100);
    expect(arrive(98, 99).resynced).toBe(false);
    expect(window.expectedSeq).toBe(100);
  });

  test("takes one from before it was placed and one from after for two, not for a row", () => {
    window.seed(2001);
    arrive(50);
    window.seed(100);
    expect(arrive(51).resynced).toBe(false);
    expect(window.expectedSeq).toBe(100);
  });

  test("goes on right after the last one if what follows has arrived", () => {
    arrive(1, 2, 5);
    jest.advanceTimersByTime(100);
    arrive(3, 4);
    expect(window.expectedSeq).toBe(6);
  });

  test("stays at a missing one, though somebody else had the sequences after it", () => {
    arrive(1, 2, 4, 5, 6);
    arrive(4, 5);
    expect(window.expectedSeq).toBe(3);
  });

  test("starts again where somebody else had the sequences", () => {
    arrive(1, 2, 3, 4, 5, 6);
    expect(arrive(2)).toMatchObject({ duplicate: true, resynced: false });
    expect(arrive(3)).toMatchObject({ duplicate: true, resynced: true });
    expect(window.expectedSeq).toBe(4);
    // Nothing is known of these any more.
    expect(arrive(4)).toMatchObject({ duplicate: false, inOrder: true });
  });
});

describe("RecentPackets", () => {
  const packet = (i) => Buffer.from(`{"timestamp":${i},"clientId":"shore"}`);

  test("recognises a copy among the last 10000 packets", () => {
    const recent = new RecentPackets();
    expect(recent.has(packet(0))).toBe(false);
    expect(recent.add(packet(0))).toBe(true);
    expect(recent.has(packet(0))).toBe(true);
    expect(recent.add(packet(0))).toBe(false);
    for (let i = 1; i < 10_000; i++) {
      recent.add(packet(i));
    }
    expect(recent.add(packet(0))).toBe(false);
    expect(recent.add(packet(10_000))).toBe(true);
    expect(recent.add(packet(0))).toBe(true);
  });

  test("knows the labels of the same ones", () => {
    const recent = new RecentPackets();
    const known = (...labels) => labels.filter((label) => recent.hasLabel(label));
    for (let i = 0; i < 10_000; i++) {
      recent.add(packet(i), `label ${i}`);
    }
    recent.forget(packet(5));
    expect(known("label 0", "label 5", "label 9999", "other")).toEqual(["label 0", "label 9999"]);
    recent.add(packet(10_000), "label 10000");
    recent.add(packet(10_001), "label 10001");
    expect(known("label 0", "label 1", "label 10001")).toEqual(["label 1", "label 10001"]);
  });
});

test("RecentPackets knows a label until the last packet with it is gone", () => {
  const recent = new RecentPackets();
  const [first, second] = ["first", "second"].map((text) => Buffer.from(text));
  recent.add(first, "label");
  recent.add(second, "label");
  recent.forget(first);
  expect(recent.hasLabel("label")).toBe(true);
  recent.forget(second);
  expect(recent.hasLabel("label")).toBe(false);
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
