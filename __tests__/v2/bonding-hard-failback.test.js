"use strict";

/**
 * Review item F26(a): with traffic on the backup and the backup DOWN,
 * shouldFailback waited for failbackDelay and the primary's RTT/loss
 * hysteresis, keeping traffic on a dead link.
 */

const { BondingManager, LinkStatus } = require("../../lib/bonding");
const { shouldFailback } = require("../../src/transport/bonding-health");
const { BONDING_RTT_THRESHOLD, BONDING_LOSS_THRESHOLD } = require("../../lib/constants");

jest.mock("dgram", () => ({
  createSocket: jest.fn(() => ({
    send: jest.fn((_m, _p, _a, cb) => cb && cb(null)),
    bind: jest.fn((_o, cb) => cb && cb(null)),
    close: jest.fn(),
    on: jest.fn()
  }))
}));

const thresholds = {
  rttThreshold: BONDING_RTT_THRESHOLD,
  lossThreshold: BONDING_LOSS_THRESHOLD,
  healthCheckInterval: 1000,
  failbackDelay: 30000,
  heartbeatTimeout: 5000
};

function input(primary, backup, sinceFailover) {
  return {
    activeLink: "backup",
    primary: { rtt: 0, loss: 0, quality: 100, ...primary },
    backup: { rtt: 0, loss: 0, quality: 100, ...backup },
    thresholds,
    lastFailbackTime: 0,
    lastFailoverTime: 1000,
    now: 1000 + sinceFailover,
    downStatus: LinkStatus.DOWN
  };
}

describe("shouldFailback with the backup down", () => {
  test("fails back at once to a degraded primary that is not down", () => {
    const degraded = { status: LinkStatus.STANDBY, rtt: BONDING_RTT_THRESHOLD * 2, loss: 0.5 };
    expect(shouldFailback(input(degraded, { status: LinkStatus.DOWN }, 100))).toBe(true);
  });

  test("stays put when both links are down", () => {
    expect(
      shouldFailback(input({ status: LinkStatus.DOWN }, { status: LinkStatus.DOWN }, 60000))
    ).toBe(false);
  });

  test("a working backup still waits for the failback delay", () => {
    expect(
      shouldFailback(input({ status: LinkStatus.STANDBY }, { status: LinkStatus.ACTIVE }, 100))
    ).toBe(false);
  });

  test("the manager moves traffic off a dead backup on the next health check", async () => {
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
    bm.failover();
    bm.links.primary.health.status = LinkStatus.STANDBY;
    bm.links.primary.health.rtt = BONDING_RTT_THRESHOLD * 2;
    bm.links.backup.health.status = LinkStatus.DOWN;

    bm._checkHealth();

    expect(bm.getActiveLinkName()).toBe("primary");
    // Moving traffic off the backup does not mean it recovered: it stays DOWN
    // until a heartbeat response says otherwise, as failover() keeps a DOWN
    // primary.
    expect(bm.links.backup.health.status).toBe(LinkStatus.DOWN);
    expect(bm.getLinkHealth().backup.status).toBe(LinkStatus.DOWN);
    bm.stop();
  });

  test("a backup that is not down becomes standby on failback", async () => {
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
    bm.failover();

    bm.failback();

    expect(bm.links.primary.health.status).toBe(LinkStatus.ACTIVE);
    expect(bm.links.backup.health.status).toBe(LinkStatus.STANDBY);
    bm.stop();
  });
});
