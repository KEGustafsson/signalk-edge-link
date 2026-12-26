"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
  nextEpoch,
  resolveMonotonicEpoch
} = require("../../lib/transport/reliability/connection-epoch");

/** The time in an epoch, in seconds. */
const secondsOf = (epoch) => Math.floor(epoch / 2 ** 21);
const now = () => Math.floor(Date.now() / 1000);

describe("resolveMonotonicEpoch", () => {
  let dir;
  let file;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "edge-epoch-"));
    file = path.join(dir, "replay_epoch.json");
  });
  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("starts with the time and persists on the first call", async () => {
    const before = now();
    const e = await resolveMonotonicEpoch(file);
    expect(secondsOf(e)).toBeGreaterThanOrEqual(before);
    const persisted = JSON.parse(fs.readFileSync(file, "utf8"));
    expect(persisted.epoch).toBe(e);
  });

  test("advances strictly on each (re)start, also within a second", async () => {
    const epochs = [];
    for (let i = 0; i < 5; i++) {
      epochs.push(await resolveMonotonicEpoch(file));
    }
    expect(epochs).toEqual([...new Set(epochs)].sort((a, b) => a - b));
  });

  test("stays monotonic when the clock goes backwards (RTC-less reboot)", async () => {
    // A previously-persisted epoch far ahead of the current clock models a
    // device whose wall clock has since stepped backwards across a reboot.
    const future = nextEpoch() + 1_000_000 * 2 ** 21;
    fs.writeFileSync(file, JSON.stringify({ epoch: future }));
    const e = await resolveMonotonicEpoch(file);
    expect(e).toBeGreaterThan(future);
    expect(secondsOf(e)).toBe(secondsOf(future) + 1);
  });

  test("goes up from the epoch of a version before 5.0.0, which was in milliseconds", async () => {
    fs.writeFileSync(file, JSON.stringify({ epoch: Date.now() }));
    const before = now();
    expect(secondsOf(await resolveMonotonicEpoch(file))).toBeGreaterThanOrEqual(before);
  });

  test("two devices that are copies of each other get different ones, by chance", async () => {
    const future = nextEpoch() + 1_000_000 * 2 ** 21;
    const draw = jest.spyOn(crypto, "randomInt").mockReturnValueOnce(7).mockReturnValueOnce(9);
    const epochs = [];
    for (let i = 0; i < 2; i++) {
      fs.writeFileSync(file, JSON.stringify({ epoch: future }));
      epochs.push(await resolveMonotonicEpoch(file));
    }
    expect(epochs[1] - epochs[0]).toBe(2);
    expect(draw.mock.calls).toEqual([[2 ** 21], [2 ** 21]]);
  });

  test("is one that a number holds exactly, whatever the clock says", async () => {
    // The seconds of the year 2100, and the last ones for which there is one.
    const last = 2 ** 32 - 1;
    for (const seconds of [4_102_444_800, last - 1]) {
      const epoch = nextEpoch(seconds * 2 ** 21);
      expect(Number.isSafeInteger(epoch)).toBe(true);
      expect(secondsOf(epoch)).toBe(seconds + 1);
    }
    jest.spyOn(Date, "now").mockReturnValueOnce(9e12);
    expect(Number.isSafeInteger(await resolveMonotonicEpoch(file))).toBe(true);
    // Nothing is above that one. As soon as the clock is right again, the epochs are, too.
    const before = now();
    const epoch = await resolveMonotonicEpoch(file);
    expect(secondsOf(epoch)).toBeGreaterThanOrEqual(before);
    expect(secondsOf(epoch)).toBeLessThan(before + 60);
    expect(await resolveMonotonicEpoch(file)).toBeGreaterThan(epoch);
  });

  test("falls back to the time when no persistence path is given", async () => {
    const before = now();
    expect(secondsOf(await resolveMonotonicEpoch(null))).toBeGreaterThanOrEqual(before);
  });

  test("ignores a corrupt store and still advances", async () => {
    fs.writeFileSync(file, "{ not valid json");
    const before = now();
    expect(secondsOf(await resolveMonotonicEpoch(file))).toBeGreaterThanOrEqual(before);
  });
});
