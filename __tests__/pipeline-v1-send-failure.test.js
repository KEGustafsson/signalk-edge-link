"use strict";

/**
 * v1 packCrypt send failures (review items F12, F24).
 *
 * packCrypt used to catch every error and resolve, so the delta batcher counted
 * a failed send as delivered: no retry, no droppedDeltaBatches, bytes/packets
 * counted before the send, and the path throttle left holding values that never
 * left. Each UDP send error was also counted twice in udpSendErrors.
 */

const createMetrics = require("../lib/metrics");
const createPipeline = require("../lib/pipeline");
const { createDeltaBatcher } = require("../lib/domain/delta-batcher");

const SECRET = "12345678901234567890123456789012";

function makeApp() {
  return {
    debug: jest.fn(),
    error: jest.fn(),
    setPluginStatus: jest.fn(),
    setProviderStatus: jest.fn(),
    handleMessage: jest.fn()
  };
}

function failingSocket() {
  return {
    send: jest.fn((_msg, _port, _host, cb) =>
      cb(Object.assign(new Error("network unreachable"), { code: "ENETUNREACH" }))
    )
  };
}

function okSocket() {
  return { send: jest.fn((_msg, _port, _host, cb) => cb(null)) };
}

function makeState(options = {}) {
  return {
    options: { secretKey: SECRET, usePathDictionary: false, useMsgpack: false, ...options },
    socketUdp: failingSocket(),
    readyToSend: true,
    isServerMode: false,
    deltas: [],
    avgBytesPerDelta: 100,
    maxDeltasPerBatch: 50,
    lastPacketTime: 0
  };
}

const delta = {
  context: "vessels.self",
  updates: [{ values: [{ path: "propulsion.main.revolutions", value: 12 }] }]
};

describe("v1 packCrypt send failure", () => {
  test("rejects, counts nothing as sent and counts the UDP error once", async () => {
    const app = makeApp();
    const metricsApi = createMetrics();
    const state = makeState();
    const pipe = createPipeline(app, state, metricsApi);

    await expect(pipe.packCrypt([delta], SECRET, "127.0.0.1", 4446)).rejects.toMatchObject({
      code: "ENETUNREACH"
    });

    const { metrics } = metricsApi;
    expect(metrics.bandwidth.bytesOut).toBe(0);
    // Raw bytes and per-path stats too: counting them before the send made the
    // compression ratio read 100% after a failed first send.
    expect(metrics.bandwidth.bytesOutRaw).toBe(0);
    expect(metrics.pathStats.size).toBe(0);
    expect(metrics.bandwidth.packetsOut).toBe(0);
    expect(metrics.deltasSent).toBe(0);
    expect(state.lastPacketTime).toBe(0);
    expect(metrics.udpSendErrors).toBe(1);
  });

  test("a failed send does not leave the value throttled for the retry", async () => {
    const app = makeApp();
    const metricsApi = createMetrics();
    const state = makeState({
      pathThrottle: { "propulsion.main.revolutions": { minIntervalMs: 60000 } }
    });
    const pipe = createPipeline(app, state, metricsApi);

    await expect(pipe.packCrypt([delta], SECRET, "127.0.0.1", 4446)).rejects.toThrow();

    state.socketUdp = okSocket();
    await pipe.packCrypt([delta], SECRET, "127.0.0.1", 4446);

    expect(state.socketUdp.send).toHaveBeenCalledTimes(1);
    expect(metricsApi.metrics.bandwidth.packetsOut).toBe(1);
  });

  test("a retried batch counts its raw bytes once", async () => {
    const app = makeApp();
    const metricsApi = createMetrics();
    const state = makeState();
    const pipe = createPipeline(app, state, metricsApi);

    await expect(pipe.packCrypt([delta], SECRET, "127.0.0.1", 4446)).rejects.toThrow();
    state.socketUdp = okSocket();
    await pipe.packCrypt([delta], SECRET, "127.0.0.1", 4446);

    const sentOnce = createMetrics();
    const reference = makeState();
    reference.socketUdp = okSocket();
    await createPipeline(makeApp(), reference, sentOnce).packCrypt(
      [delta],
      SECRET,
      "127.0.0.1",
      4446
    );
    expect(metricsApi.metrics.bandwidth.bytesOutRaw).toBe(sentOnce.metrics.bandwidth.bytesOutRaw);
    expect(metricsApi.metrics.bandwidth.bytesOutRaw).toBeGreaterThan(0);
  });

  test("the batcher retries a failed v1 send instead of dropping the batch silently", async () => {
    const app = makeApp();
    const metricsApi = createMetrics();
    const state = makeState();
    const pipe = createPipeline(app, state, metricsApi);
    Object.assign(state, {
      deltas: [delta],
      timer: false,
      batchSendInFlight: false,
      pendingRetry: null,
      stopped: false,
      socketRecoveryInProgress: false,
      droppedDeltaBatches: 0,
      droppedDeltaCount: 0,
      pipeline: null
    });
    const batcher = createDeltaBatcher({
      state,
      metrics: metricsApi.metrics,
      app,
      options: state.options,
      instanceId: "t",
      recordError: metricsApi.recordError,
      getV1Pipeline: () => pipe
    });

    await batcher.flushDeltaBatch();

    // Still buffered with a retry armed; a resolved packCrypt spliced it out.
    expect(state.deltas).toHaveLength(1);
    expect(state.pendingRetry).not.toBeNull();
    clearTimeout(state.pendingRetry);
    state.stopped = true;
  });
});
