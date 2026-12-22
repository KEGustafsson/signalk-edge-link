"use strict";

const createMetrics = require("../lib/metrics");
const { buildLinkHealth, listLinkPeers } = require("../lib/routes/link-health");

const NOW = 1_800_000_000_000;
const QUALITY = { packetLoss: 0 };

function makeBundle({ state = {}, metrics = {}, paths = {} } = {}) {
  const metricsApi = createMetrics();
  Object.assign(metricsApi.metrics, { startTime: NOW - 600_000 }, metrics);
  for (const [path, ageMs] of Object.entries(paths)) {
    metricsApi.metrics.pathStats.set(path, { count: 1, bytes: 1, lastUpdate: NOW - ageMs });
  }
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

const connected = { linkStatus: { state: "connected", message: "Connected" } };
const codes = (bundle, quality = QUALITY) =>
  buildLinkHealth(bundle, quality, NOW).findings.map((f) => f.code);

function serverState(sessions) {
  return {
    isServerMode: true,
    instanceStatus: "Server listening on port 4446",
    pipelineServer: { getMetrics: () => ({ sessions }) }
  };
}

test("vessel data keeps a connected sender ok", () => {
  const bundle = makeBundle({ metrics: connected, paths: { "navigation.position": 500 } });
  expect(buildLinkHealth(bundle, QUALITY, NOW).level).toBe("ok");
});

test("this plugin's own telemetry does not count as vessel data", () => {
  const bundle = makeBundle({
    metrics: connected,
    paths: { "networking.edgeLink.c1.rtt": 500, "networking.modem.rtt": 500 }
  });
  expect(codes(bundle)).toEqual(["nothing-to-send"]);
});

test("an unhealthy link status is a link problem, not a stopped connection", () => {
  const message = "No response from server for 12s";
  const bundle = makeBundle({
    state: { isHealthy: false, instanceStatus: message },
    metrics: { linkStatus: { state: "silent", message }, ackAgeMs: 12_000 },
    paths: { "navigation.position": 500 }
  });
  expect(codes(bundle)).toEqual(["contact-lost"]);
});

test("an unhealthy status set by anything else stops the connection", () => {
  const bundle = makeBundle({
    state: {
      isHealthy: false,
      instanceStatus: "Subscription error - data transmission paused"
    },
    metrics: connected
  });
  const health = buildLinkHealth(bundle, QUALITY, NOW);
  expect(health.findings[0]).toMatchObject({
    code: "not-running",
    detail: "Subscription error - data transmission paused"
  });
});

test("only recent errors explain a silent receiver", () => {
  const errorsAt = (ageMs) =>
    Array.from({ length: 5 }, () => ({
      category: "encryption",
      message: "v2 authentication failed",
      timestamp: NOW - ageMs
    }));
  const at = (ageMs) =>
    makeBundle({ state: serverState([]), metrics: { recentErrors: errorsAt(ageMs) } });
  expect(codes(at(1000))).toEqual(["wrong-key"]);
  expect(codes(at(3_600_000))).toEqual(["never-heard"]);
});

test("a receiver is in contact while any of its senders is", () => {
  const bundle = makeBundle({
    state: serverState([{ lastPacketTime: NOW - 280_000 }, { lastPacketTime: NOW - 2000 }]),
    metrics: { deltasReceived: 9 },
    paths: { "navigation.position": 2000 }
  });
  expect(buildLinkHealth(bundle, QUALITY, NOW).level).toBe("ok");
});

test("a Basic receiver takes the sender's own telemetry as a sign of life", () => {
  const basic = (paths) =>
    makeBundle({
      state: { isServerMode: true, options: { protocolVersion: 1, udpPort: 4446 } },
      metrics: { deltasReceived: 9 },
      paths
    });
  expect(codes(basic({ "networking.modem.rtt": 2000 }))).toEqual(["data-stale"]);
  expect(codes(basic({ "navigation.position": 2000 }))).toEqual([]);
  expect(codes(basic({ "navigation.position": 600_000 }))).toEqual(["contact-lost"]);
});

test("peers carry the sender's connection id without its address", () => {
  const { state } = makeBundle({
    state: serverState([
      {
        instanceId: "home-via-lte@203.0.113.7:51000",
        lastPacketTime: NOW - 300,
        remoteTelemetry: { rtt: 42 }
      },
      { instanceId: "203.0.113.9:51000", lastPacketTime: NOW - 900, remoteTelemetry: null },
      { instanceId: null, lastPacketTime: NOW + 50, remoteTelemetry: {} }
    ])
  });
  const peers = listLinkPeers(state, NOW);
  expect(peers).toEqual([
    { name: "home-via-lte", lastSeenMs: 300, rtt: 42 },
    { name: null, lastSeenMs: 900 },
    { name: null, lastSeenMs: 0 }
  ]);
  expect(JSON.stringify(peers)).not.toContain("203.0.113");
});

test("a sender has no peers", () => {
  expect(listLinkPeers(makeBundle().state, NOW)).toEqual([]);
});
