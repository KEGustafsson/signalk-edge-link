"use strict";

const { REMOTE_TELEMETRY_TTL_MS } = require("../lib/foundation/constants");
const createMetrics = require("../lib/metrics");
const {
  noteLinkEvent,
  recentLinkEvent,
  LINK_EVENTS_KEPT
} = require("../lib/foundation/link-events");
const { formatPrometheusMetrics } = require("../lib/prometheus");
const { buildLinkHealth, listLinkPeers } = require("../lib/routes/link-health");

const NOW = 5_000_000;
const QUALITY = { packetLoss: 0 };

let mono;
beforeEach(() => {
  mono = NOW;
  jest.spyOn(performance, "now").mockImplementation(() => mono);
});
afterEach(() => jest.restoreAllMocks());

/** `paths` maps each path to how long ago its value passed. */
function makeBundle({ state = {}, metrics = {}, paths = {} } = {}) {
  const metricsApi = createMetrics();
  Object.assign(metricsApi.metrics, { startedAt: performance.now() - 600_000 }, metrics);
  for (const [path, ageMs] of Object.entries(paths)) {
    mono = NOW - ageMs;
    metricsApi.trackPathStats({ updates: [{ values: [{ path, value: 1 }] }] });
  }
  mono = NOW;
  return {
    id: "c1",
    name: "c1",
    metricsApi,
    state: {
      isServerMode: false,
      isHealthy: true,
      instanceStatus: "Connected",
      options: { protocolVersion: 3, udpPort: 4446, udpAddress: "shore" },
      pipelineServer: null,
      ...state
    }
  };
}

test("a clock that is set after the start changes neither the grace time nor the uptime", () => {
  const bundle = makeBundle({ metrics: { startedAt: NOW } });
  const level = () => buildLinkHealth(bundle, QUALITY).level;
  const { metricsApi, state } = bundle;
  const uptime = () =>
    /uptime_seconds\S* (\d+)/.exec(formatPrometheusMetrics(metricsApi.metrics, state))[1];
  mono = NOW + 5000;
  expect(level()).toBe("idle");
  const week = 7 * 86_400_000;
  jest.spyOn(Date, "now").mockReturnValue(Date.now() + week);
  expect(level()).toBe("idle");
  expect(uptime()).toBe("5");
  jest.spyOn(Date, "now").mockReturnValue(Date.now() - 2 * week);
  mono = NOW + 60_000;
  expect(level()).toBe("down");
  expect(uptime()).toBe("60");
});

const connected = { linkStatus: { state: "connected", message: "Connected" } };
const codes = (bundle, quality = QUALITY) =>
  buildLinkHealth(bundle, quality).findings.map((f) => f.code);

function serverState(senders) {
  return {
    isServerMode: true,
    instanceStatus: "Server listening on port 4446",
    pipelineServer: { getMetrics: () => ({ senders }) }
  };
}
const session = (name, ageMs, readings, reportedMs = 0) => {
  const { rtt, packetLoss } = readings ?? {};
  const reading = (value) => ({ value, at: NOW - reportedMs });
  return {
    name,
    heardAt: NOW - ageMs,
    ...(rtt !== undefined && { rtt: reading(rtt) }),
    ...(packetLoss !== undefined && { packetLoss: reading(packetLoss) })
  };
};

describe("link events", () => {
  test("a fault counts while it repeats within the window", () => {
    const { metrics } = createMetrics();
    noteLinkEvent(metrics, "send-failed", "first");
    noteLinkEvent(metrics, "send-failed", "second");
    expect(recentLinkEvent(metrics, "send-failed", 1000)).toBeNull();
    noteLinkEvent(metrics, "send-failed", "third");
    mono += 400;
    expect(recentLinkEvent(metrics, "send-failed", 1000)).toEqual({
      sinceMs: 400,
      detail: "third"
    });
    mono += 600;
    expect(recentLinkEvent(metrics, "send-failed", 1000)).toBeNull();
    expect(recentLinkEvent(metrics, "refused-key", 1000)).toBeNull();
  });

  test("keeps only the latest occurrences, and a reset clears them", () => {
    const metricsApi = createMetrics();
    for (let i = 0; i < 100; i++) {
      metricsApi.recordError("udpSend", `error ${i}`);
    }
    expect(metricsApi.metrics.linkEvents["send-failed"].times).toHaveLength(LINK_EVENTS_KEPT);
    metricsApi.resetMetrics();
    expect(recentLinkEvent(metricsApi.metrics, "send-failed", 1000)).toBeNull();
  });
});

test("vessel data keeps a connected sender ok", () => {
  const bundle = makeBundle({ metrics: connected, paths: { "navigation.position": 500 } });
  expect(buildLinkHealth(bundle, QUALITY).level).toBe("ok");
});

test("this plugin's own telemetry does not count as vessel data, a modem's does", () => {
  const own = { "networking.edgeLink.c1.packetLoss": 500, "networking.modem.c1.rtt": 500 };
  expect(codes(makeBundle({ metrics: connected, paths: own }))).toEqual(["nothing-to-send"]);
  const modem = { "networking.modem.signalStrength": 500 };
  expect(codes(makeBundle({ metrics: connected, paths: modem }))).toEqual([]);
});

test("setting the system clock back does not make old data new", () => {
  const bundle = makeBundle({ metrics: connected, paths: { "navigation.position": 600_000 } });
  jest.spyOn(Date, "now").mockReturnValue(1000);
  expect(codes(bundle)).toEqual(["data-stale"]);
});

test("an unhealthy link status is a link problem, not a stopped connection", () => {
  const message = "No response from server for 12s";
  const bundle = makeBundle({
    state: { isHealthy: false, instanceStatus: message },
    metrics: { linkStatus: { state: "silent", message }, lastAckedAt: NOW - 12_000 },
    paths: { "navigation.position": 500 }
  });
  expect(codes(bundle)).toEqual(["contact-lost"]);
});

test("an unhealthy status set by anything else stops the connection", () => {
  const bundle = makeBundle({
    state: { isHealthy: false, instanceStatus: "Subscription error - data transmission paused" },
    metrics: connected
  });
  expect(buildLinkHealth(bundle, QUALITY).findings[0]).toMatchObject({
    code: "not-running",
    detail: "Subscription error - data transmission paused"
  });
});

test("a share of lost packets needs enough packets to mean anything", () => {
  const bundle = makeBundle({ metrics: connected, paths: { "navigation.position": 500 } });
  bundle.metricsApi.metrics.bandwidth.packetsOut = 5;
  expect(codes(bundle, { packetLoss: 0.4 })).toEqual([]);
  bundle.metricsApi.metrics.bandwidth.packetsOut = 500;
  expect(codes(bundle, { packetLoss: 0.4 })).toEqual(["packet-loss"]);
});

test("the bonding manager's links reach the diagnosis", () => {
  const getState = () => ({
    activeLink: "primary",
    links: { primary: { status: "active" }, backup: { status: "down" } }
  });
  const bundle = makeBundle({
    state: { pipeline: { getBondingManager: () => ({ getState }) } },
    metrics: connected,
    paths: { "navigation.position": 500 }
  });
  expect(buildLinkHealth(bundle, QUALITY).headline).toBe("The backup link is down");
});

test("send errors after an ACK count at once, not from the next metrics tick", () => {
  const bundle = makeBundle({
    // The age published by the last tick, when the ACK had just arrived.
    metrics: { ...connected, lastAckedAt: NOW, ackAgeMs: 0 },
    paths: { "navigation.position": 500 }
  });
  for (let i = 0; i < 3; i++) {
    mono += 100;
    noteLinkEvent(bundle.metricsApi.metrics, "send-failed", "send ENETUNREACH (ENETUNREACH)");
  }
  mono += 100;
  expect(codes(bundle)).toEqual(["cannot-send"]);
  bundle.metricsApi.metrics.lastAckedAt = mono;
  expect(codes(bundle)).toEqual([]);
});

describe("listLinkPeers", () => {
  test("lists every sender by the time it was last heard, whatever its name", () => {
    const { state } = makeBundle({
      state: serverState([
        session("aurora", 200_000),
        // The clock has fractions of a millisecond.
        session("cumulus", 300.2, null),
        session("aurora", 299.7, { rtt: 42, packetLoss: 0.01 }),
        session(null, 900, null),
        session(null, 700, {}),
        session("borealis", 3_600_000, null)
      ])
    });
    expect(listLinkPeers(state)).toEqual([
      { name: "aurora", lastSeenMs: 300, rtt: 42, packetLoss: 0.01 },
      { name: "cumulus", lastSeenMs: 300 },
      { name: null, lastSeenMs: 700 },
      { name: null, lastSeenMs: 900 },
      { name: "aurora", lastSeenMs: 200_000 },
      { name: "borealis", lastSeenMs: 3_600_000 }
    ]);
  });

  test("a sender's figures are left out once it stops reporting them", () => {
    const { state } = makeBundle({
      state: serverState([
        session("aurora", 300, { rtt: 42, packetLoss: 0.5 }, REMOTE_TELEMETRY_TTL_MS + 1)
      ])
    });
    expect(listLinkPeers(state)).toEqual([{ name: "aurora", lastSeenMs: 300 }]);
  });

  test("a client has none", () => {
    expect(listLinkPeers(makeBundle().state)).toEqual([]);
  });
});
