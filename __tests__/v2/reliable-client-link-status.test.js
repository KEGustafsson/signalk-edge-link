"use strict";

/**
 * Reliable client link status (PR 209 review):
 * - silence is measured from the first send still waiting for an ACK, not
 *   from the last ACK, so idle time before a packet is not reported as
 *   "No response";
 * - a status another component owns (a subscription error, a
 *   subscription.json that never loaded) is not replaced by the link status.
 *
 * performance.now() is driven by hand; the 1 s metrics tick runs on Jest's
 * fake setInterval.
 */

const createMetrics = require("../../lib/metrics");
const { createPipelineV2Client } = require("../../lib/pipeline-v2-client");
const { PacketBuilder } = require("../../lib/packet");
const { SUBSCRIPTION_LOAD_FAILED_STATUS } = require("../../lib/domain/subscription-manager");

const SECRET = "12345678901234567890123456789012";
const PEER = { address: "127.0.0.1", port: 4446 };
const FIRST_SEQ = 100;

let mono;

beforeEach(() => {
  mono = 100000;
  jest.spyOn(performance, "now").mockImplementation(() => mono);
  jest.useFakeTimers({
    doNotFake: ["performance", "nextTick", "setImmediate", "queueMicrotask"]
  });
});

afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

function makeClient({ congestionControl = {} } = {}) {
  const app = {
    debug: jest.fn(),
    error: jest.fn(),
    handleMessage: jest.fn(),
    setPluginStatus: jest.fn(),
    setProviderStatus: jest.fn()
  };
  const state = {
    instanceId: "client-link-status",
    // The PacketBuilders here have the same, as a server has it from the HELLO.
    connectionEpoch: 0,
    deltaTimerTime: 1000,
    avgBytesPerDelta: 200,
    maxDeltasPerBatch: 50,
    lastPacketTime: 0,
    readyToSend: false,
    stopped: false,
    options: {
      secretKey: SECRET,
      udpAddress: PEER.address,
      udpPort: PEER.port,
      protocolVersion: 3,
      initialSequence: FIRST_SEQ,
      congestionControl
    },
    socketUdp: {
      send: jest.fn((_buf, _port, _addr, cb) => {
        if (cb) {
          cb(null);
        }
      })
    }
  };
  const metricsApi = createMetrics();
  const pipeline = createPipelineV2Client(app, state, metricsApi);
  return { app, state, metrics: metricsApi.metrics, pipeline };
}

async function sendDeltas(pipeline, count) {
  for (let i = 0; i < count; i++) {
    await pipeline.sendDelta(
      [{ context: "vessels.self", updates: [{ values: [{ path: "a.b", value: i }] }] }],
      SECRET,
      PEER.address,
      PEER.port
    );
  }
}

const server = new PacketBuilder({ protocolVersion: 3, secretKey: SECRET, initialSequence: 1 });

async function deliverAck(pipeline, seq) {
  const packet = server.buildACKPacket(seq);
  await pipeline.handleControlPacket(packet, { ...PEER, family: "IPv4", size: packet.length });
}

/** Run one 1 s metrics tick. */
function tick(pipeline) {
  pipeline.startMetricsPublishing();
  jest.advanceTimersByTime(1000);
  pipeline.stopMetricsPublishing();
}

function lastStatus(app) {
  const calls = app.setPluginStatus.mock.calls;
  return calls.length > 0 ? calls[calls.length - 1][0] : undefined;
}

describe("silence is measured from the first unacknowledged send", () => {
  test("idle time before the first packet is not reported as no response", async () => {
    const { pipeline, app, metrics } = makeClient({ congestionControl: { enabled: true } });
    // A quiet start: the server sends no ACK before it receives DATA.
    mono += 20000;
    await sendDeltas(pipeline, 1);
    mono += 500;
    tick(pipeline);

    expect(lastStatus(app)).toBe("Waiting for server");
    expect(pipeline.getCongestionControl().getAvgLoss()).toBe(0);
    // The ACK age stays the plain diagnostic.
    expect(metrics.ackAgeMs).toBe(20500);

    // Silence is still reported once that packet waits long enough.
    mono += 10500;
    tick(pipeline);
    expect(lastStatus(app)).toBe("No response from server for 11s");
  });

  test("the wait keeps counting after the outstanding packets expire", async () => {
    const { pipeline, app } = makeClient();
    await sendDeltas(pipeline, 1);
    mono += 1000;
    tick(pipeline);
    pipeline.getRetransmitQueue().expireOld(1);

    mono += 9000;
    await sendDeltas(pipeline, 1);
    mono += 1000;
    tick(pipeline);
    expect(lastStatus(app)).toBe("No response from server for 11s");
  });

  test("an ACK covering everything sent ends the wait", async () => {
    const { pipeline, app } = makeClient();
    await sendDeltas(pipeline, 1);
    mono += 1000;
    tick(pipeline);
    await deliverAck(pipeline, FIRST_SEQ);

    mono += 30000;
    await sendDeltas(pipeline, 1);
    mono += 500;
    tick(pipeline);
    expect(lastStatus(app)).toBe("Connected");
  });
});

describe("a status another component owns is kept", () => {
  async function connected() {
    const client = makeClient();
    await sendDeltas(client.pipeline, 1);
    await deliverAck(client.pipeline, FIRST_SEQ);
    tick(client.pipeline);
    expect(lastStatus(client.app)).toBe("Connected");
    return client;
  }

  test("a subscription error is not replaced while transmission is paused", async () => {
    const { pipeline, app, state } = await connected();
    // What the subscription manager does on an error callback.
    state.readyToSend = false;
    state.instanceStatus = "Subscription error - data transmission paused";
    state.isHealthy = false;
    const calls = app.setPluginStatus.mock.calls.length;

    tick(pipeline);
    tick(pipeline);
    expect(app.setPluginStatus.mock.calls.length).toBe(calls);

    // Recovery sets a healthy status; the link status takes over again.
    state.readyToSend = true;
    state.instanceStatus = "Subscription restored";
    state.isHealthy = true;
    tick(pipeline);
    expect(lastStatus(app)).toBe("Connected");
  });

  test("a subscription.json that never loaded is not replaced by Connected", async () => {
    const { pipeline, app, state } = await connected();
    state.instanceStatus = SUBSCRIPTION_LOAD_FAILED_STATUS;
    state.isHealthy = false;
    const calls = app.setPluginStatus.mock.calls.length;

    tick(pipeline);
    expect(app.setPluginStatus.mock.calls.length).toBe(calls);
  });

  test("the link status still replaces its own unhealthy status", async () => {
    const { pipeline, app, state } = makeClient();
    await sendDeltas(pipeline, 1);
    mono += 11000;
    tick(pipeline);
    expect(lastStatus(app)).toBe("No response from server for 11s");
    // What the connection's setStatus records for that call.
    state.instanceStatus = lastStatus(app);
    state.isHealthy = false;

    await deliverAck(pipeline, FIRST_SEQ);
    tick(pipeline);
    expect(lastStatus(app)).toBe("Connected");
  });
});
