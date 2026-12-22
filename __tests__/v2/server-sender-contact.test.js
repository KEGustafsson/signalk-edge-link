"use strict";

/**
 * When a server last heard each sender: heartbeats count, and a sender stays
 * known after its session expires.
 */

const createMetrics = require("../../lib/metrics");
const { PacketBuilder } = require("../../lib/packet");
const { createPipeline } = require("../../lib/pipeline-factory");
const { listLinkPeers } = require("../../lib/routes/link-health");

const SECRET_KEY = "12345678901234567890123456789012";
const MINUTE = 60_000;
const alpha = { address: "10.0.0.1", port: 1000 };

let elapsed;
let pipeline;
let metrics;

const builder = () =>
  new PacketBuilder({ protocolVersion: 3, secretKey: SECRET_KEY, initialSequence: 100 });
const hello = (rinfo, name) =>
  pipeline.receivePacket(
    builder().buildHelloPacket({ clientId: name, instanceId: name }),
    SECRET_KEY,
    rinfo
  );
const peers = () => listLinkPeers({ pipelineServer: pipeline });

/** Let time pass, running the server's periodic session clean-up in between. */
function wait(ms) {
  elapsed += ms;
  jest.advanceTimersByTime(1000);
}

beforeEach(() => {
  jest.useFakeTimers({ doNotFake: ["performance"] });
  elapsed = 0;
  jest.spyOn(performance, "now").mockImplementation(() => 1_000_000 + elapsed);
  jest.spyOn(Date, "now").mockImplementation(() => 1_800_000_000_000 + elapsed);
  const app = { debug: jest.fn(), error: jest.fn(), handleMessage: jest.fn() };
  const state = {
    options: { secretKey: SECRET_KEY, udpPort: 12345, protocolVersion: 3, reliability: {} },
    socketUdp: { send: (_buffer, _port, _address, done) => done && done(null) },
    instanceId: null
  };
  const metricsApi = createMetrics();
  metrics = metricsApi.metrics;
  pipeline = createPipeline(3, "server", app, state, metricsApi);
  pipeline.startACKTimer();
});

afterEach(() => {
  pipeline.stop();
  jest.useRealTimers();
  jest.restoreAllMocks();
});

test("a heartbeat refreshes the contact with an idle sender", async () => {
  await hello(alpha, "alpha");
  wait(MINUTE);
  expect(peers()).toEqual([{ name: "alpha", lastSeenMs: MINUTE }]);
  await pipeline.receivePacket(builder().buildHeartbeatPacket(), SECRET_KEY, alpha);
  expect(peers()).toEqual([{ name: "alpha", lastSeenMs: 0 }]);
  expect(metrics.lastHeardAt).toBe(performance.now());
});

test("a sender stays known after its session expired, with the time it was last heard", async () => {
  await hello(alpha, "alpha");
  await hello({ address: "10.0.0.2", port: 2000 }, "bravo");
  wait(6 * MINUTE);
  await hello({ address: "10.0.0.2", port: 2000 }, "bravo");
  expect(pipeline.getMetrics().sessions).toHaveLength(1);
  expect(peers()).toEqual([
    { name: "bravo", lastSeenMs: 0 },
    { name: "alpha", lastSeenMs: 6 * MINUTE }
  ]);

  // Back from another port, as after a network change.
  await hello({ ...alpha, port: 1001 }, "alpha");
  expect(peers()).toContainEqual({ name: "alpha", lastSeenMs: 0 });
  expect(peers()).toHaveLength(2);
});
