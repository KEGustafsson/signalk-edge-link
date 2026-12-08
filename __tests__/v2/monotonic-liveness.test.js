"use strict";

/**
 * Review item I6: liveness intervals measured with Date.now(). One NTP step
 * forward expired the whole retransmit queue and marked bonding links down;
 * a step back froze congestion adjustment. These intervals now use
 * performance.now(), which a wall-clock step does not move.
 */

const { RetransmitQueue } = require("../../lib/retransmit-queue");
const { CongestionControl } = require("../../lib/congestion");
const { BondingManager, LinkStatus } = require("../../lib/bonding");

jest.mock("dgram", () => ({
  createSocket: jest.fn(() => ({
    send: jest.fn((_m, _p, _a, cb) => cb && cb(null)),
    bind: jest.fn((_o, cb) => cb && cb(null)),
    close: jest.fn(),
    on: jest.fn()
  }))
}));

const HOUR = 60 * 60 * 1000;

function withWallClockOffset(offsetMs, fn) {
  const realNow = Date.now;
  Date.now = () => realNow() + offsetMs;
  try {
    return fn();
  } finally {
    Date.now = realNow;
  }
}

describe("wall-clock steps do not move liveness intervals", () => {
  test("a forward step does not expire the retransmit queue", () => {
    const queue = new RetransmitQueue();
    for (let i = 0; i < 5; i++) {
      queue.add(i, Buffer.from([i]));
    }
    const expired = withWallClockOffset(HOUR, () => queue.expireOld(120000));
    expect(expired).toBe(0);
    expect(queue.getSize()).toBe(5);
  });

  test("a backward step does not stall congestion adjustment", () => {
    let mono = 1000;
    const spy = jest.spyOn(performance, "now").mockImplementation(() => mono);
    try {
      const cc = new CongestionControl({ enabled: true, adjustInterval: 1000 });
      cc.updateMetrics({ rtt: 50, packetLoss: 0 });
      mono += 1001;
      withWallClockOffset(-HOUR, () => {
        expect(cc.shouldAdjust()).toBe(true);
      });
    } finally {
      spy.mockRestore();
    }
  });

  test("a forward step does not mark a responsive bonding link down", async () => {
    const bm = new BondingManager(
      {
        mode: "main-backup",
        primary: { address: "10.0.0.1", port: 4446 },
        backup: { address: "10.0.0.2", port: 4447 }
      },
      { debug: jest.fn(), error: jest.fn(), handleMessage: jest.fn() }
    );
    await bm.initialize();
    bm.stopHealthMonitoring();
    const link = bm.links.primary;
    // Four answered probes: the link has history and has just replied.
    for (let i = 0; i < 4; i++) {
      bm._measureLinkHealth("primary", link);
      const seq = link.heartbeatSeq - 1;
      bm._recordHeartbeatRtt("primary", link, seq, 20);
    }
    expect(link.health.status).toBe(LinkStatus.ACTIVE);

    withWallClockOffset(HOUR, () => bm._measureLinkHealth("primary", link));

    expect(link.health.status).toBe(LinkStatus.ACTIVE);
    expect(link.lossSamples.toArray().filter((ok) => !ok)).toHaveLength(0);
    bm.stop();
  });
});
