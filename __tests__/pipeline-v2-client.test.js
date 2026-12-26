"use strict";

/**
 * Unit tests for src/pipeline-v2-client.ts
 * Covers the exported API surface and key internal paths.
 */

const { createPipeline } = require("../lib/pipeline-factory");
const createMetrics = require("../lib/metrics");
const { PacketBuilder } = require("../lib/packet");
const { HELLO_RETRY_BASE_MS } = require("../lib/constants");

const SECRET_KEY = "12345678901234567890123456789012";

function makeApp() {
  return {
    debug: jest.fn(),
    error: jest.fn(),
    handleMessage: jest.fn(),
    setPluginStatus: jest.fn(),
    setProviderStatus: jest.fn()
  };
}

function makeState(overrides = {}) {
  return {
    options: {
      secretKey: SECRET_KEY,
      udpAddress: "127.0.0.1",
      udpPort: 12345,
      protocolVersion: 3,
      useMsgpack: false,
      usePathDictionary: false,
      reliability: {},
      congestionControl: {}
    },
    deltaTimerTime: 1000,
    instanceId: null,
    socketUdp: {
      send: jest.fn((buf, port, addr, cb) => cb && cb(null))
    },
    ...overrides
  };
}

function makeClient(stateOverrides = {}) {
  const app = makeApp();
  const state = makeState(stateOverrides);
  const metricsApi = createMetrics();
  const pipeline = createPipeline(2, "client", app, state, metricsApi);
  return { app, state, metricsApi, pipeline };
}

// ── API surface ───────────────────────────────────────────────────────────────

describe("createPipelineV2Client – API surface", () => {
  test("returns all expected methods", () => {
    const { pipeline } = makeClient();
    expect(typeof pipeline.sendDelta).toBe("function");
    expect(typeof pipeline.getPacketBuilder).toBe("function");
    expect(typeof pipeline.getRetransmitQueue).toBe("function");
    expect(typeof pipeline.getMetricsPublisher).toBe("function");
    expect(typeof pipeline.getCongestionControl).toBe("function");
    expect(typeof pipeline.getBondingManager).toBe("function");
    expect(typeof pipeline.receiveACK).toBe("function");
    expect(typeof pipeline.receiveNAK).toBe("function");
    expect(typeof pipeline.handleControlPacket).toBe("function");
    expect(typeof pipeline.startMetricsPublishing).toBe("function");
    expect(typeof pipeline.stopMetricsPublishing).toBe("function");
    expect(typeof pipeline.startCongestionControl).toBe("function");
    expect(typeof pipeline.stopCongestionControl).toBe("function");
    expect(typeof pipeline.startHeartbeat).toBe("function");
    expect(typeof pipeline.initBonding).toBe("function");
    expect(typeof pipeline.stopBonding).toBe("function");
    expect(typeof pipeline.setMonitoring).toBe("function");
  });
});

// ── getCongestionControl ──────────────────────────────────────────────────────

describe("getCongestionControl", () => {
  test("returns a congestion control object with getState", () => {
    const { pipeline } = makeClient();
    const cc = pipeline.getCongestionControl();
    expect(cc).not.toBeNull();
    expect(typeof cc.getState).toBe("function");
    expect(typeof cc.adjust).toBe("function");
    expect(typeof cc.getCurrentDeltaTimer).toBe("function");
  });
});

// ── getRetransmitQueue ────────────────────────────────────────────────────────

describe("getRetransmitQueue", () => {
  test("returns a retransmit queue with expected interface", () => {
    const { pipeline } = makeClient();
    const q = pipeline.getRetransmitQueue();
    expect(q).not.toBeNull();
    expect(typeof q.getSize).toBe("function");
    expect(q.getSize()).toBe(0);
  });
});

// ── getPacketBuilder ──────────────────────────────────────────────────────────

describe("getPacketBuilder", () => {
  test("returns a PacketBuilder with getCurrentSequence", () => {
    const { pipeline } = makeClient();
    const pb = pipeline.getPacketBuilder();
    expect(pb).not.toBeNull();
    expect(typeof pb.getCurrentSequence).toBe("function");
    expect(typeof pb.buildDataPacket).toBe("function");
  });
});

// ── startCongestionControl / stopCongestionControl ───────────────────────────

describe("startCongestionControl / stopCongestionControl", () => {
  afterEach(() => jest.useRealTimers());

  test("start arms the interval and stop clears it", () => {
    jest.useFakeTimers();
    const startCount = jest.getTimerCount();
    const { pipeline } = makeClient();
    pipeline.startCongestionControl();
    expect(jest.getTimerCount()).toBe(startCount + 1);
    pipeline.startCongestionControl();
    expect(jest.getTimerCount()).toBe(startCount + 1);
    pipeline.stopCongestionControl();
    expect(jest.getTimerCount()).toBe(startCount);
    pipeline.stopCongestionControl();
    expect(jest.getTimerCount()).toBe(startCount);
  });
});

// ── startMetricsPublishing / stopMetricsPublishing ───────────────────────────

describe("startMetricsPublishing / stopMetricsPublishing", () => {
  afterEach(() => jest.useRealTimers());

  test("start and stop are idempotent and leave no leaked timers", () => {
    jest.useFakeTimers();
    const baseline = jest.getTimerCount();
    const { pipeline } = makeClient();
    pipeline.startMetricsPublishing();
    expect(jest.getTimerCount()).toBe(baseline + 1);
    pipeline.startMetricsPublishing();
    expect(jest.getTimerCount()).toBe(baseline + 1);
    pipeline.stopMetricsPublishing();
    expect(jest.getTimerCount()).toBe(baseline);
    pipeline.stopMetricsPublishing();
    expect(jest.getTimerCount()).toBe(baseline);
  });
});

// ── startHeartbeat ────────────────────────────────────────────────────────────

describe("startHeartbeat", () => {
  afterEach(() => {
    jest.clearAllTimers();
    jest.useRealTimers();
  });

  test("returns an object with a stop() method", () => {
    const { pipeline } = makeClient();
    const hb = pipeline.startHeartbeat("127.0.0.1", 12345, { heartbeatInterval: 100 });
    expect(typeof hb.stop).toBe("function");
    hb.stop();
  });

  // A `typeof hb.stop === "function"` check alone passes even if the interval is
  // never armed, or if stop() never clears it — i.e. a dead NAT keepalive (the
  // link silently goes one-way once the UDP mapping expires) or a timer leak on
  // every socket recovery. Assert on the timer itself.
  test("arms an interval and clears it on stop", () => {
    jest.useFakeTimers();
    const { pipeline } = makeClient();
    const before = jest.getTimerCount();

    const hb = pipeline.startHeartbeat("127.0.0.1", 12345, { heartbeatInterval: 100 });
    expect(jest.getTimerCount()).toBe(before + 1);

    hb.stop();
    expect(jest.getTimerCount()).toBe(before);
  });

  test("stop is idempotent and does not clear unrelated timers", () => {
    jest.useFakeTimers();
    const { pipeline } = makeClient();
    const hb = pipeline.startHeartbeat("127.0.0.1", 12345);
    const other = setInterval(() => {}, 1000);

    hb.stop();
    const afterFirst = jest.getTimerCount();
    expect(() => hb.stop()).not.toThrow();
    expect(jest.getTimerCount()).toBe(afterFirst);

    clearInterval(other);
  });

  test("actually sends a HEARTBEAT packet on each tick", async () => {
    jest.useFakeTimers();
    const { pipeline, state } = makeClient();
    const hb = pipeline.startHeartbeat("127.0.0.1", 12345, { heartbeatInterval: 100 });

    state.socketUdp.send.mockClear();
    jest.advanceTimersByTime(100);
    // Let the async interval body settle.
    await Promise.resolve();
    await Promise.resolve();

    expect(state.socketUdp.send).toHaveBeenCalled();
    const sent = state.socketUdp.send.mock.calls[0][0];
    // HEARTBEAT = 0x04 at header offset 3 (magic[0..1], version[2], type[3]).
    expect(sent[3]).toBe(0x04);

    hb.stop();
  });
});

// ── getBondingManager ─────────────────────────────────────────────────────────

describe("getBondingManager", () => {
  test("returns null before initBonding is called", () => {
    const { pipeline } = makeClient();
    expect(pipeline.getBondingManager()).toBeNull();
  });
});

// ── stopBonding ───────────────────────────────────────────────────────────────

describe("stopBonding", () => {
  test("does not throw when bonding manager is null", () => {
    const { pipeline } = makeClient();
    expect(() => pipeline.stopBonding()).not.toThrow();
  });
});

// ── setMonitoring ─────────────────────────────────────────────────────────────

describe("setMonitoring", () => {
  test("accepts a hooks object without throwing", () => {
    const { pipeline } = makeClient();
    expect(() =>
      pipeline.setMonitoring({
        pathLatencyTracker: { record: jest.fn() },
        packetLossTracker: { record: jest.fn() }
      })
    ).not.toThrow();
  });
});

// ── receiveACK ────────────────────────────────────────────────────────────────

describe("receiveACK", () => {
  test("handles an ACK packet built by PacketBuilder", () => {
    const { pipeline } = makeClient();
    const builder = new PacketBuilder({ protocolVersion: 3, secretKey: SECRET_KEY });
    const ackPacket = builder.buildACKPacket(0);
    expect(() =>
      pipeline.receiveACK(ackPacket, { address: "127.0.0.1", port: 12345 })
    ).not.toThrow();
  });

  test("does not throw on short/invalid buffer", () => {
    const { pipeline } = makeClient();
    expect(() => pipeline.receiveACK(Buffer.alloc(0), {})).not.toThrow();
  });
});

// ── receiveNAK ────────────────────────────────────────────────────────────────

describe("receiveNAK", () => {
  test("does not throw on short/invalid buffer", () => {
    const { pipeline } = makeClient();
    expect(() => pipeline.receiveNAK(Buffer.alloc(4), {})).not.toThrow();
  });
});

// ── sendDelta – plugin stopped ────────────────────────────────────────────────

describe("sendDelta – plugin stopped", () => {
  test("returns early without throwing when state.options is null", async () => {
    const { pipeline, state } = makeClient();
    state.options = null;
    await expect(
      pipeline.sendDelta({ context: "vessels.self", updates: [] }, SECRET_KEY, "127.0.0.1", 12345)
    ).resolves.toBeUndefined();
  });
});

// ── v3 protocol ───────────────────────────────────────────────────────────────

describe("v3 protocol variant", () => {
  test("creates a v3 client pipeline with the same API surface", () => {
    const app = makeApp();
    const state = makeState();
    state.options.protocolVersion = 3;
    const metricsApi = createMetrics();
    const pipeline = createPipeline(3, "client", app, state, metricsApi);
    expect(typeof pipeline.sendDelta).toBe("function");
    expect(typeof pipeline.getCongestionControl).toBe("function");
  });
});

// ── heartbeat ownership + periodic HELLO refresh ─────────────────────────────

describe("pipeline.stop() owns the heartbeat timer", () => {
  afterEach(() => {
    jest.clearAllTimers();
    jest.useRealTimers();
  });

  // Regression: the heartbeat interval was tracked only in the returned
  // handle, so a caller that discarded it and called pipeline.stop() leaked a
  // 25s UDP-sending interval against a possibly-recreated socket.
  test("clears the heartbeat even when the returned handle is discarded", () => {
    jest.useFakeTimers();
    const { pipeline } = makeClient();
    const before = jest.getTimerCount();

    pipeline.startHeartbeat("127.0.0.1", 12345, { heartbeatInterval: 100 });
    expect(jest.getTimerCount()).toBe(before + 1);

    pipeline.stop();
    expect(jest.getTimerCount()).toBe(before);
  });

  test("a repeated startHeartbeat does not stack a second interval", () => {
    jest.useFakeTimers();
    const { pipeline } = makeClient();
    const before = jest.getTimerCount();

    const first = pipeline.startHeartbeat("127.0.0.1", 12345, { heartbeatInterval: 100 });
    pipeline.startHeartbeat("127.0.0.1", 12345, { heartbeatInterval: 100 });
    expect(jest.getTimerCount()).toBe(before + 1);

    first.stop();
    expect(jest.getTimerCount()).toBe(before);
  });
});

// The keepalive waits from then on.
test("the time of the last packet is that of performance.now(), whatever was sent", async () => {
  jest.useFakeTimers({ doNotFake: ["nextTick", "setImmediate", "queueMicrotask"] });
  try {
    const { pipeline, state } = makeClient();
    const to = ["127.0.0.1", 12345];
    const sentAgo = () => performance.now() - state.lastPacketTime;
    await pipeline.sendHello(...to);
    expect(sentAgo()).toBe(0);
    await jest.advanceTimersByTimeAsync(HELLO_RETRY_BASE_MS); // sent again
    expect(sentAgo()).toBe(0);
    pipeline.startHeartbeat(...to, { heartbeatInterval: 100 });
    await jest.advanceTimersByTimeAsync(150);
    expect(sentAgo()).toBe(50);
    const delta = { context: "vessels.self", updates: [{ values: [{ path: "a.b", value: 1 }] }] };
    await pipeline.sendDelta([delta], SECRET_KEY, ...to);
    expect(sentAgo()).toBe(0);
    pipeline.stop();
  } finally {
    jest.useRealTimers();
  }
});

describe("periodic HELLO refresh", () => {
  afterEach(() => {
    jest.clearAllTimers();
    jest.useRealTimers();
  });

  const HELLO = 0x05;
  const sentTypes = (state) => state.socketUdp.send.mock.calls.map((c) => c[0][3]);

  // Regression: a server restarting faster than the ACK-idle threshold under
  // continuous traffic re-mints the session from DATA — no client identity,
  // epoch 0 — and resumes ACKing, so the idle-based rehandshake never fires.
  // The heartbeat tick now re-sends HELLO once the refresh cadence elapses.
  test("a heartbeat tick re-sends HELLO once the refresh cadence has elapsed", async () => {
    jest.useFakeTimers();
    const { pipeline, state } = makeClient();
    await pipeline.sendHello("127.0.0.1", 12345);
    // Confirm the handshake with a real ACK so the HELLO retry chain is
    // cancelled — otherwise its retries would also send HELLOs while the fake
    // clock advances and this test would pass without the cadence refresh.
    const ack = new PacketBuilder({ protocolVersion: 3, secretKey: SECRET_KEY }).buildACKPacket(0);
    await pipeline.handleControlPacket(ack, { address: "127.0.0.1", port: 12345 });
    pipeline.startHeartbeat("127.0.0.1", 12345, { heartbeatInterval: 100 });
    state.socketUdp.send.mockClear();

    // Within the cadence: heartbeat only, no HELLO.
    jest.advanceTimersByTime(100);
    await Promise.resolve();
    await Promise.resolve();
    expect(sentTypes(state)).toContain(0x04);
    expect(sentTypes(state)).not.toContain(HELLO);

    // Past the cadence (fake timers advance Date.now too): HELLO re-sent. The
    // refresh runs after the tick's awaited heartbeat send, so flush a few
    // microtask turns for it to reach the socket.
    jest.advanceTimersByTime(300000);
    for (let i = 0; i < 10; i++) {
      await Promise.resolve();
    }
    expect(sentTypes(state)).toContain(HELLO);

    pipeline.stop();
  });
});
