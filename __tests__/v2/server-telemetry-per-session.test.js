"use strict";

/**
 * I8: on a server with several clients each session keeps its own reported
 * telemetry; the single-slot fields describe the named owner.
 */

const zlib = require("zlib");
const { promisify } = require("util");
const { PacketBuilder } = require("../../lib/packet");
const { encryptBinary } = require("../../lib/crypto");
const createMetrics = require("../../lib/metrics");
const { createPipeline } = require("../../lib/pipeline-factory");

const SECRET_KEY = "12345678901234567890123456789012";
const brotliCompressAsync = promisify(zlib.brotliCompress);

async function report(pipeline, rinfo, name, rtt, extra = [], only = null) {
  const hello = new PacketBuilder({
    protocolVersion: 3,
    secretKey: SECRET_KEY,
    initialSequence: 100
  }).buildHelloPacket({ clientId: name, instanceId: name });
  await pipeline.receivePacket(hello, SECRET_KEY, rinfo);
  const delta = [
    {
      context: "vessels.self",
      updates: [
        {
          source: { label: "signalk-edge-link-client-telemetry", type: "plugin" },
          timestamp: new Date().toISOString(),
          values: only ?? [
            { path: "networking.edgeLink.rtt", value: rtt },
            { path: "networking.edgeLink.packetLoss", value: 0.01 },
            ...extra
          ]
        }
      ]
    }
  ];
  const compressed = await brotliCompressAsync(Buffer.from(JSON.stringify(delta)));
  const data = new PacketBuilder({
    protocolVersion: 3,
    secretKey: SECRET_KEY,
    initialSequence: 100
  }).buildDataPacket(encryptBinary(compressed, SECRET_KEY), { compressed: true, encrypted: true });
  await pipeline.receivePacket(data, SECRET_KEY, rinfo);
}

test("each session reports its own telemetry; the slot names its owner", async () => {
  const app = { debug: jest.fn(), error: jest.fn(), handleMessage: jest.fn() };
  const state = {
    options: {
      secretKey: SECRET_KEY,
      udpPort: 12345,
      protocolVersion: 3,
      authenticatedHeaders: false,
      reliability: {}
    },
    socketUdp: { send: (b, p, a, cb) => cb && cb(null) },
    instanceId: null
  };
  const metricsApi = createMetrics();
  const pipeline = createPipeline(2, "server", app, state, metricsApi);
  const a = { address: "10.0.0.1", port: 1000 };
  const b = { address: "10.0.0.2", port: 2000 };

  await report(pipeline, a, "alpha", 40);
  await report(pipeline, b, "bravo", 900);

  const m = pipeline.getMetrics();
  const byAddress = Object.fromEntries(m.sessions.map((s) => [s.address, s]));
  expect(byAddress["10.0.0.1:1000"].remoteTelemetry.rtt).toBe(40);
  expect(byAddress["10.0.0.2:2000"].remoteTelemetry.rtt).toBe(900);
  expect(byAddress["10.0.0.2:2000"].clientId).toBe("bravo");
  expect(m.telemetryOwner).toBe("10.0.0.1:1000");
  expect(metricsApi.metrics.remoteNetworkQuality.rtt).toBe(40);

  // The client's RTT spaces that session's NAK retries (first session = alpha).
  expect(pipeline.getSequenceTracker().rttEstimate).toBe(40);
  pipeline.stop();
});

test("a new owner's report does not keep the previous owner's fields", async () => {
  const app = { debug: jest.fn(), error: jest.fn(), handleMessage: jest.fn() };
  const state = {
    options: {
      secretKey: SECRET_KEY,
      udpPort: 12345,
      protocolVersion: 3,
      authenticatedHeaders: false,
      reliability: {}
    },
    socketUdp: { send: (b, p, a, cb) => cb && cb(null) },
    instanceId: null
  };
  const metricsApi = createMetrics();
  const pipeline = createPipeline(2, "server", app, state, metricsApi);
  const clock = jest.spyOn(Date, "now").mockReturnValue(1_000_000);
  try {
    await report(pipeline, { address: "10.0.0.1", port: 1000 }, "alpha", 40, [
      { path: "networking.edgeLink.jitter", value: 7 }
    ]);
    // Alpha goes quiet past the slot's TTL; bravo has not timed jitter yet.
    clock.mockReturnValue(1_060_000);
    await report(pipeline, { address: "10.0.0.2", port: 2000 }, "bravo", 900);

    expect(pipeline.getMetrics().telemetryOwner).toBe("10.0.0.2:2000");
    expect(metricsApi.metrics.remoteNetworkQuality.rtt).toBe(900);
    expect(metricsApi.metrics.remoteNetworkQuality.jitter).toBeUndefined();
    expect(metricsApi.metrics.jitter).toBeUndefined();
  } finally {
    clock.mockRestore();
    pipeline.stop();
  }
});

test("a report with no accepted value does not take or refresh the slot", async () => {
  const app = { debug: jest.fn(), error: jest.fn(), handleMessage: jest.fn() };
  const state = {
    options: {
      secretKey: SECRET_KEY,
      udpPort: 12345,
      protocolVersion: 3,
      authenticatedHeaders: false,
      reliability: {}
    },
    socketUdp: { send: (b, p, a, cb) => cb && cb(null) },
    instanceId: null
  };
  const metricsApi = createMetrics();
  const pipeline = createPipeline(2, "server", app, state, metricsApi);
  try {
    await report(
      pipeline,
      { address: "10.0.0.1", port: 1000 },
      "alpha",
      0,
      [],
      [{ path: "networking.edgeLink.rtt", value: -1 }]
    );
    expect(pipeline.getMetrics().telemetryOwner).toBeNull();
    expect(metricsApi.metrics.remoteNetworkQuality?.lastUpdate ?? 0).toBe(0);
  } finally {
    pipeline.stop();
  }
});

test("the next client at an address does not inherit the last one's telemetry", async () => {
  const app = { debug: jest.fn(), error: jest.fn(), handleMessage: jest.fn() };
  const state = {
    options: { secretKey: SECRET_KEY, udpPort: 12345, protocolVersion: 3, reliability: {} },
    socketUdp: { send: (b, p, a, cb) => cb && cb(null) },
    instanceId: null
  };
  state.options.authenticatedHeaders = false;
  const pipeline = createPipeline(3, "server", app, state, createMetrics());
  const rinfo = { address: "10.0.0.1", port: 1000 };
  const hello = (name) =>
    pipeline.receivePacket(
      new PacketBuilder({
        protocolVersion: 3,
        secretKey: SECRET_KEY,
        initialSequence: 200
      }).buildHelloPacket({ clientId: name, instanceId: name }),
      SECRET_KEY,
      rinfo
    );
  try {
    await report(pipeline, rinfo, "alpha", 42);
    await hello("alpha");
    expect(pipeline.getMetrics().senders).toMatchObject([
      { name: "alpha", remoteTelemetry: { rtt: 42 } }
    ]);
    await hello("bravo");
    expect(pipeline.getMetrics().senders).toMatchObject([{ name: "bravo", remoteTelemetry: null }]);
  } finally {
    pipeline.stop?.();
  }
});
