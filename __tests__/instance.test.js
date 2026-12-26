"use strict";

/**
 * Tests for app/connection – connection factory isolation and lifecycle.
 */

// Mock external packages not available in the test environment
const monitorInstances = [];
jest.mock("ping-monitor", () =>
  jest.fn().mockImplementation(() => {
    const handlers = new Map();
    const monitor = {
      on: jest.fn((event, cb) => {
        handlers.set(event, cb);
      }),
      emit: (event, payload) => {
        const cb = handlers.get(event);
        if (cb) {
          cb(payload);
        }
      },
      stop: jest.fn()
    };
    monitorInstances.push(monitor);
    return monitor;
  })
);

const { createConnection, slugify } = require("../lib/app/connection");
const path = require("path");
const EventEmitter = require("events");
const dgram = require("dgram");
const fs = require("fs");
const os = require("os");

// ── slugify ───────────────────────────────────────────────────────────────

describe("slugify", () => {
  test("lowercases and replaces spaces with dashes", () => {
    expect(slugify("Shore Server")).toBe("shore-server");
  });

  test("strips leading/trailing dashes", () => {
    expect(slugify("  my conn  ")).toBe("my-conn");
  });

  test("collapses consecutive non-alphanumeric chars", () => {
    expect(slugify("foo__bar!!baz")).toBe("foo-bar-baz");
  });

  test("falls back to 'connection' for empty string", () => {
    expect(slugify("")).toBe("connection");
  });

  test("handles numeric-only names", () => {
    expect(slugify("42")).toBe("42");
  });
});

// ── createConnection ──────────────────────────────────────────────────────

function makeMockApp() {
  const app = {
    debug: jest.fn(),
    error: jest.fn(),
    setPluginStatus: jest.fn(),
    setProviderStatus: jest.fn(),
    getSelfPath: jest.fn(() => "123456789"),
    handleMessage: jest.fn(),
    reportOutputMessages: jest.fn(),
    getDataDirPath: jest.fn(() =>
      path.join(
        process.cwd(),
        "__tests__",
        "temp",
        "test-instance-" + Math.random().toString(36).slice(2)
      )
    ),
    subscriptionmanager: {
      subscribe: jest.fn((_sub, unsubs, _onError, onDelta) => {
        app.__onDelta = onDelta;
        unsubs.push(() => {});
      })
    }
  };
  return app;
}

function makeClientOptions(overrides = {}) {
  return {
    name: "test-client",
    serverType: "client",
    udpPort: 14446,
    secretKey: "6162636465666768696a6b6c6d6e6f707172737475767778797a313233343536",
    protocolVersion: 1,
    udpAddress: "127.0.0.1",
    testAddress: "127.0.0.1",
    testPort: 80,
    pingIntervalTime: 1,
    helloMessageSender: 60,
    ...overrides
  };
}

function makeMockUdpSocket() {
  const emitter = new EventEmitter();
  const socket = {
    on: jest.fn((event, handler) => {
      emitter.on(event, handler);
      return socket;
    }),
    once: jest.fn((event, handler) => {
      emitter.once(event, handler);
      return socket;
    }),
    removeListener: jest.fn((event, handler) => {
      emitter.removeListener(event, handler);
      return socket;
    }),
    removeAllListeners: jest.fn((event) => {
      emitter.removeAllListeners(event);
      return socket;
    }),
    emit: (event, ...args) => emitter.emit(event, ...args),
    listenerCount: (event) => emitter.listenerCount(event),
    close: jest.fn(),
    bind: jest.fn(() => {
      setImmediate(() => emitter.emit("listening"));
      return socket;
    }),
    send: jest.fn((message, portOrCallback, hostOrCallback, maybeCallback) => {
      const callback =
        typeof portOrCallback === "function"
          ? portOrCallback
          : typeof hostOrCallback === "function"
            ? hostOrCallback
            : maybeCallback;
      if (typeof callback === "function") {
        callback(null, Buffer.isBuffer(message) ? message.length : 0);
      }
      return true;
    })
  };
  return socket;
}

function mockDgramSockets(sequence) {
  const created = [];
  let index = 0;
  jest.spyOn(dgram, "createSocket").mockImplementation(() => {
    const next = sequence && index < sequence.length ? sequence[index] : makeMockUdpSocket();
    index++;
    created.push(next);
    return next;
  });
  return created;
}

describe("createConnection", () => {
  beforeEach(() => {
    monitorInstances.length = 0;
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  test("returns expected API surface", () => {
    const app = makeMockApp();
    const inst = createConnection(app, makeClientOptions(), "test", "signalk-edge-link", jest.fn());
    expect(typeof inst.start).toBe("function");
    expect(typeof inst.stop).toBe("function");
    expect(typeof inst.getId).toBe("function");
    expect(typeof inst.getName).toBe("function");
    expect(typeof inst.getStatus).toBe("function");
    expect(typeof inst.getState).toBe("function");
    expect(typeof inst.getMetricsApi).toBe("function");
  });

  test("getId returns the instanceId passed in", () => {
    const inst = createConnection(makeMockApp(), makeClientOptions(), "my-id", "plugin", jest.fn());
    expect(inst.getId()).toBe("my-id");
  });

  test("getName returns the name from options", () => {
    const inst = createConnection(
      makeMockApp(),
      makeClientOptions({ name: "Shore Server" }),
      "shore-server",
      "plugin",
      jest.fn()
    );
    expect(inst.getName()).toBe("Shore Server");
  });

  test("getStatus returns { text, healthy } shape", () => {
    const inst = createConnection(makeMockApp(), makeClientOptions(), "x", "plugin", jest.fn());
    const status = inst.getStatus();
    expect(status).toHaveProperty("text");
    expect(status).toHaveProperty("healthy");
  });

  test("getState returns state object with instanceId", () => {
    const inst = createConnection(makeMockApp(), makeClientOptions(), "abc", "plugin", jest.fn());
    expect(inst.getState().instanceId).toBe("abc");
  });

  test("getMetricsApi returns metrics api with metrics object", () => {
    const inst = createConnection(makeMockApp(), makeClientOptions(), "x", "plugin", jest.fn());
    const api = inst.getMetricsApi();
    expect(api).toHaveProperty("metrics");
    expect(api.metrics).toHaveProperty("deltasSent");
  });

  test("two instances have independent state objects", () => {
    const inst1 = createConnection(makeMockApp(), makeClientOptions(), "a", "plugin", jest.fn());
    const inst2 = createConnection(makeMockApp(), makeClientOptions(), "b", "plugin", jest.fn());
    expect(inst1.getState()).not.toBe(inst2.getState());
  });

  test("two instances have independent metricsApi objects", () => {
    const inst1 = createConnection(makeMockApp(), makeClientOptions(), "a", "plugin", jest.fn());
    const inst2 = createConnection(makeMockApp(), makeClientOptions(), "b", "plugin", jest.fn());
    expect(inst1.getMetricsApi()).not.toBe(inst2.getMetricsApi());
  });

  test("two instances have independent metrics counters", () => {
    const inst1 = createConnection(makeMockApp(), makeClientOptions(), "a", "plugin", jest.fn());
    const inst2 = createConnection(makeMockApp(), makeClientOptions(), "b", "plugin", jest.fn());
    inst1.getMetricsApi().metrics.deltasSent = 42;
    expect(inst2.getMetricsApi().metrics.deltasSent).toBe(0);
  });

  test("stop marks state.stopped and state.isHealthy false", () => {
    const inst = createConnection(makeMockApp(), makeClientOptions(), "x", "plugin", jest.fn());
    const state = inst.getState();
    // Simulate minimal started state so stop() doesn't throw
    state.stopped = false;
    inst.stop();
    expect(state.stopped).toBe(true);
    expect(state.isHealthy).toBe(false);
  });

  test("onStatusChange callback is called when status changes", () => {
    const cb = jest.fn();
    const inst = createConnection(makeMockApp(), makeClientOptions(), "x", "plugin", cb);
    // Trigger a status update by calling stop (which sets "Stopped")
    inst.stop();
    expect(cb).toHaveBeenCalledWith("x", "Stopped");
  });

  test("state has correct initial defaults", () => {
    const inst = createConnection(
      makeMockApp(),
      makeClientOptions(),
      "defaults-test",
      "plugin",
      jest.fn()
    );
    const state = inst.getState();
    expect(state.stopped).toBe(false);
    expect(state.isServerMode).toBe(false);
    expect(state.deltas).toEqual([]);
    expect(state.excludedSentences).toEqual(["GSV"]);
    expect(state.readyToSend).toBe(false);
    expect(state.configWatcherObjects).toEqual([]);
  });

  test("processDelta drops deliveries during subscribe() (signalk-server cache replay)", () => {
    // Regression: signalk-server's subscriptionmanager.subscribe synchronously
    // calls latest.forEach(callback) AFTER registering the live listener,
    // bypassing the bufferWithTime+uniqBy dedupe on the live pipeline. For
    // every path that exists at subscribe time, the callback fires twice for
    // the cached value (once direct, once via the live listener). Without
    // gating, that produces a one-shot per-path duplicate at every restart —
    // which on a busy proxy averages out to ~2x rate over short uptimes.
    // The gate makes processDelta drop anything delivered while
    // state.subscribing is true; replayValuesSnapshot("initial subscribe")
    // is responsible for shipping the initial tree state explicitly.
    const inst = createConnection(
      makeMockApp(),
      makeClientOptions(),
      "subscribe-gate",
      "plugin",
      jest.fn()
    );
    const state = inst.getState();
    state.readyToSend = true;
    // Simulate signalk-server inside its synchronous subscribe() body
    state.subscribing = true;
    state.processDelta({
      context: "vessels.self",
      updates: [
        {
          source: { label: "SatHead", talker: "GN" },
          $source: "SatHead.GN",
          timestamp: "2026-01-01T00:00:00.000Z",
          values: [{ path: "navigation.position", value: { latitude: 60, longitude: 25 } }]
        }
      ]
    });
    expect(state.deltas).toHaveLength(0);
    // After subscribe() returns the gate lifts and live deliveries flow.
    state.subscribing = false;
    state.processDelta({
      context: "vessels.self",
      updates: [
        {
          source: { label: "SatHead", talker: "GN" },
          $source: "SatHead.GN",
          timestamp: "2026-01-01T00:00:01.000Z",
          values: [{ path: "navigation.position", value: { latitude: 60.1, longitude: 25.1 } }]
        }
      ]
    });
    expect(state.deltas).toHaveLength(1);
  });

  test("processDelta suppresses immediate duplicate outbound deltas", () => {
    jest.useFakeTimers().setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
    const app = makeMockApp();
    const inst = createConnection(app, makeClientOptions(), "outbound-dedupe", "plugin", jest.fn());
    const state = inst.getState();
    state.readyToSend = true;

    const delta = {
      context: "vessels.self",
      updates: [
        {
          source: { label: "SatHead", talker: "GN" },
          $source: "SatHead.GN",
          timestamp: "2026-01-01T00:00:00.000Z",
          values: [{ path: "navigation.speedOverGround", value: 4.2 }]
        }
      ]
    };

    state.processDelta(delta);
    state.processDelta(JSON.parse(JSON.stringify(delta)));

    expect(state.deltas).toHaveLength(1);
    expect(inst.getMetricsApi().metrics.suppressedOutboundDuplicates).toBe(1);
    expect(app.debug).toHaveBeenCalledWith(
      expect.stringContaining(
        "[outbound-dedupe] Suppressed duplicate outbound delta (context=vessels.self, path=navigation.speedOverGround, source=SatHead.GN"
      )
    );

    jest.advanceTimersByTime(1500);
    state.processDelta(JSON.parse(JSON.stringify(delta)));
    expect(state.deltas).toHaveLength(1);

    jest.advanceTimersByTime(1);
    state.processDelta(JSON.parse(JSON.stringify(delta)));

    expect(state.deltas).toHaveLength(2);

    // Also if the clock was set back: a server that asks for all values gets this one.
    jest.setSystemTime(Date.now() - 3600_000);
    jest.advanceTimersByTime(1501);
    state.processDelta(JSON.parse(JSON.stringify(delta)));
    expect(state.deltas).toHaveLength(3);
    jest.useRealTimers();
  });

  test("the cleanup of the duplicates forgets none too early", async () => {
    jest.useFakeTimers();
    const app = makeMockApp();
    app.subscriptionmanager.subscribe = jest.fn((_sub, unsubs) => unsubs.push(() => {}));
    const inst = createConnection(app, makeClientOptions(), "duplicates", "plugin", jest.fn());
    await inst.start();
    try {
      const state = inst.getState();
      const values = [{ path: "navigation.speedOverGround", value: 4.2 }];
      const timestamp = "2026-01-01T00:00:00.000Z";
      const send = () =>
        state.processDelta({ context: "vessels.self", updates: [{ timestamp, values }] });
      const { metrics } = inst.getMetricsApi();
      send();
      // It runs once a second.
      jest.advanceTimersByTime(1400);
      send();
      expect(metrics.suppressedOutboundDuplicates).toBe(1);
      jest.advanceTimersByTime(200);
      send();
      expect(metrics.suppressedOutboundDuplicates).toBe(1);
    } finally {
      inst.stop();
    }
  });

  test("stale subscription callbacks from a previous start cannot forward", async () => {
    const callbacks = [];
    const app = makeMockApp();
    app.subscriptionmanager.subscribe = jest.fn((_sub, unsubs, _onError, onDelta) => {
      callbacks.push(onDelta);
      unsubs.push(() => {});
    });

    const inst = createConnection(
      app,
      makeClientOptions(),
      "subscription-generation",
      "plugin",
      jest.fn()
    );
    const delta = {
      context: "vessels.self",
      updates: [
        {
          timestamp: "2026-01-01T00:00:00.000Z",
          values: [{ path: "navigation.speedOverGround", value: 4.2 }]
        }
      ]
    };

    await inst.start();
    inst.stop();
    await inst.start();
    try {
      expect(callbacks).toHaveLength(2);
      const state = inst.getState();

      callbacks[0](delta);
      expect(state.deltas).toHaveLength(0);

      callbacks[1](delta);
      expect(state.deltas).toHaveLength(1);
    } finally {
      inst.stop();
    }
  });

  test("subscription config collapses wildcard overlap before subscribing", async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "edge-link-subscription-"));
    const instanceDir = path.join(tempDir, "instances", "default");
    fs.mkdirSync(instanceDir, { recursive: true });
    fs.writeFileSync(
      path.join(instanceDir, "subscription.json"),
      JSON.stringify({
        context: "*",
        subscribe: [
          { path: "*" },
          { path: "navigation.position" },
          { path: "navigation.speedOverGround" }
        ]
      })
    );

    const app = makeMockApp();
    app.getDataDirPath = jest.fn(() => tempDir);
    const inst = createConnection(app, makeClientOptions(), "default", "plugin", jest.fn());

    await inst.start();
    try {
      const subscription = app.subscriptionmanager.subscribe.mock.calls[0][0];
      expect(subscription.subscribe).toEqual([{ path: "*" }]);
      expect(app.debug).toHaveBeenCalledWith(
        '[default] Subscription contains path="*"; ignoring 2 overlapping row(s)'
      );
    } finally {
      inst.stop();
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test("isServerMode() reflects options.serverType before start() runs", () => {
    // Regression: index.ts filters instances into server and client startup
    // groups via inst.isServerMode() BEFORE start() is called. If
    // state.isServerMode is initialised to false and only mutated inside
    // start(), the server group ends up empty and the "servers first, then
    // clients" sequencing collapses into one concurrent startGroup —
    // producing variable per-restart races (e.g. proxy-client subscribing
    // before the local server-mode instance has received any data).
    const serverInst = createConnection(
      makeMockApp(),
      makeClientOptions({ serverType: "server" }),
      "server-mode-id",
      "plugin",
      jest.fn()
    );
    const clientInst = createConnection(
      makeMockApp(),
      makeClientOptions({ serverType: "client" }),
      "client-mode-id",
      "plugin",
      jest.fn()
    );
    expect(serverInst.isServerMode()).toBe(true);
    expect(clientInst.isServerMode()).toBe(false);
  });

  test("validates secretKey and rejects invalid key without starting", async () => {
    const app = makeMockApp();
    const inst = createConnection(
      app,
      makeClientOptions({ secretKey: "tooshort" }),
      "x",
      "plugin",
      jest.fn()
    );
    // start() should throw so Promise.all in index.js can detect startup failure
    await expect(inst.start()).rejects.toThrow(/Secret key validation failed/);
    expect(app.error).toHaveBeenCalled();
    expect(inst.getState().socketUdp).toBeNull();
  });

  test("validates udpPort and rejects invalid port without starting", async () => {
    const app = makeMockApp();
    const inst = createConnection(
      app,
      makeClientOptions({ udpPort: 80 }), // below minimum 1024
      "x",
      "plugin",
      jest.fn()
    );
    await expect(inst.start()).rejects.toThrow(/UDP port must be between/);
    expect(app.error).toHaveBeenCalled();
    expect(inst.getState().socketUdp).toBeNull();
  });

  test("readyToSend is true immediately after start() for client mode (v1)", async () => {
    const app = makeMockApp();
    const inst = createConnection(app, makeClientOptions(), "x", "plugin", jest.fn());
    await inst.start();
    try {
      expect(inst.getState().readyToSend).toBe(true);
      expect(inst.getState().isHealthy).toBe(true);
    } finally {
      inst.stop();
    }
  });

  test("v1 ping-monitor events do not affect readyToSend or isHealthy", async () => {
    const app = makeMockApp();
    const inst = createConnection(app, makeClientOptions(), "x", "plugin", jest.fn());

    await inst.start();

    // v1 creates a ping-monitor (for RTT only)
    const monitor = monitorInstances[0];
    expect(monitor).toBeDefined();

    // Socket creation already set readyToSend and isHealthy
    expect(inst.getState().readyToSend).toBe(true);
    expect(inst.getState().isHealthy).toBe(true);

    // ping events no longer gate transmission or health
    monitor.emit("down");
    expect(inst.getState().readyToSend).toBe(true);
    expect(inst.getState().isHealthy).toBe(true);

    monitor.emit("error", { message: "simulated" });
    expect(inst.getState().readyToSend).toBe(true);
    expect(inst.getState().isHealthy).toBe(true);

    inst.stop();
  });

  test("v2/v3 instances do not create a ping-monitor", async () => {
    const app = makeMockApp();
    const inst = createConnection(
      app,
      makeClientOptions({ protocolVersion: 2 }),
      "x",
      "plugin",
      jest.fn()
    );
    await inst.start();
    try {
      expect(monitorInstances).toHaveLength(0);
      expect(inst.getState().readyToSend).toBe(true);
    } finally {
      inst.stop();
    }
  });

  test("a client leaves the epoch of a version before 5.0.0 as it is, for the way back", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "edge-link-epoch-"));
    const file = (name) => path.join(dir, "instances", "default", name);
    fs.mkdirSync(file(""), { recursive: true });
    const theirs = '{"epoch":1790000000000}';
    fs.writeFileSync(file("replay_epoch.json"), theirs);
    const app = makeMockApp();
    app.getDataDirPath = jest.fn(() => dir);
    const options = makeClientOptions({ protocolVersion: 3 });
    const inst = createConnection(app, options, "default", "plugin", jest.fn());

    await inst.start();
    try {
      expect(fs.readFileSync(file("replay_epoch.json"), "utf8")).toBe(theirs);
      const { epoch } = JSON.parse(fs.readFileSync(file("connection_epoch.json"), "utf8"));
      expect(epoch).toBe(inst.getState().connectionEpoch);
    } finally {
      inst.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("v2 startup replays the current values snapshot only once", async () => {
    const app = makeMockApp();
    app.signalk = {
      retrieve: jest.fn(() => ({
        vessels: {
          "urn:mrn:imo:mmsi:123456789": {
            navigation: {
              speedOverGround: {
                value: 4.2,
                timestamp: "2026-01-01T00:00:00.000Z",
                $source: "sensor.gps"
              }
            }
          }
        },
        sources: {
          sensor: {
            gps: { label: "sensor.gps", type: "NMEA0183" }
          }
        }
      }))
    };

    const inst = createConnection(
      app,
      makeClientOptions({ protocolVersion: 2 }),
      "single-startup-replay",
      "plugin",
      jest.fn()
    );

    await inst.start();
    try {
      const replayMessages = app.debug.mock.calls
        .map(([msg]) => String(msg))
        .filter((msg) => msg.includes("Replaying") && msg.includes("value-snapshot"));

      expect(replayMessages).toHaveLength(1);
      expect(replayMessages[0]).toContain("initial subscribe");
      expect(replayMessages[0]).not.toContain("initial connect");
    } finally {
      inst.stop();
    }
  });

  test("flushDeltaBatch caps each send at state.maxDeltasPerBatch (not full buffer)", async () => {
    const app = makeMockApp();
    const inst = createConnection(
      app,
      makeClientOptions({ protocolVersion: 2 }),
      "mtu-cap-test",
      "plugin",
      jest.fn()
    );

    await inst.start();
    try {
      const state = inst.getState();
      state.readyToSend = true;
      state.maxDeltasPerBatch = 3;

      const batchSizes = [];
      state.pipeline.sendDelta = jest.fn().mockImplementation((batch) => {
        batchSizes.push(batch.length);
        return Promise.resolve();
      });

      // Pre-fill buffer with 8 raw deltas (bypassing processDelta)
      const delta = {
        context: "vessels.self",
        updates: [{ values: [{ path: "navigation.speedOverGround", value: 1.0 }] }]
      };
      for (let i = 0; i < 8; i++) {
        state.deltas.push(delta);
      }

      // processDelta triggers flush: 8 + 1 = 9 buffered, batchReady since 9 >= 3
      state.processDelta(delta);

      // Drain microtasks + setImmediate for each of the 3 batches
      for (let round = 0; round < 3; round++) {
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
        await new Promise((r) => setImmediate(r));
      }
      // Final microtask drain for the last batch
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();

      expect(batchSizes.length).toBe(3); // 3 sends of 3 each
      expect(batchSizes.every((s) => s <= 3)).toBe(true); // each within maxDeltasPerBatch
      expect(batchSizes.reduce((a, b) => a + b, 0)).toBe(9); // all 9 deltas flushed
      expect(state.deltas.length).toBe(0);
    } finally {
      inst.stop();
    }
  });

  test("recursive setImmediate drain empties full buffer in MTU-safe chunks", async () => {
    const app = makeMockApp();
    const inst = createConnection(
      app,
      makeClientOptions({ protocolVersion: 2 }),
      "drain-loop-test",
      "plugin",
      jest.fn()
    );

    await inst.start();
    try {
      const state = inst.getState();
      state.readyToSend = true;
      state.maxDeltasPerBatch = 5;

      state.pipeline.sendDelta = jest.fn().mockResolvedValue(undefined);

      // Fill buffer with 20 deltas (4 full batches of 5)
      const delta = {
        context: "vessels.self",
        updates: [{ values: [{ path: "navigation.headingTrue", value: 1.57 }] }]
      };
      for (let i = 0; i < 20; i++) {
        state.deltas.push(delta);
      }

      // Trigger first flush manually via processDelta
      state.processDelta(delta);

      // Drain all 5 batches (20 pre-filled + 1 from processDelta = 21 → ceil(21/5) = 5 batches)
      for (let round = 0; round < 5; round++) {
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
        await new Promise((r) => setImmediate(r));
      }
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();

      expect(state.pipeline.sendDelta).toHaveBeenCalledTimes(5);
      const sentCounts = state.pipeline.sendDelta.mock.calls.map((c) => c[0].length);
      expect(sentCounts.every((n) => n <= 5)).toBe(true);
      expect(sentCounts.reduce((a, b) => a + b, 0)).toBe(21);
      expect(state.deltas.length).toBe(0);
    } finally {
      inst.stop();
    }
  });

  test("buffer overflow drops DELTA_BUFFER_DROP_RATIO oldest deltas and records metrics", async () => {
    const app = makeMockApp();
    const inst = createConnection(
      app,
      makeClientOptions({ protocolVersion: 2 }),
      "overflow-test",
      "plugin",
      jest.fn()
    );

    await inst.start();
    try {
      const state = inst.getState();
      const metrics = inst.getMetricsApi().metrics;
      state.readyToSend = true;
      // Block sending so the buffer doesn't drain during this test
      state.batchSendInFlight = true;

      // Fill buffer to the limit (MAX_DELTAS_BUFFER_SIZE = 1000)
      const stub = { context: "vessels.self", updates: [] };
      for (let i = 0; i < 1000; i++) {
        state.deltas.push(stub);
      }

      const delta = {
        context: "vessels.self",
        updates: [{ values: [{ path: "navigation.speedOverGround", value: 2.0 }] }]
      };

      // processDelta sees 1000 >= 1000, drops 500 oldest, then pushes new delta → 501 remaining
      state.processDelta(delta);

      // Overflow metrics are recorded synchronously before any flush
      expect(metrics.droppedDeltaCount).toBe(500);
      expect(metrics.droppedDeltaBatches).toBe(1);
      expect(state.deltas.length).toBe(501); // 1000 - 500 + 1
      expect(app.debug).toHaveBeenCalledWith(expect.stringContaining("Delta buffer overflow"));
    } finally {
      inst.stop();
    }
  });

  test("retries one failed batch then drops it with explicit metrics", async () => {
    jest.useFakeTimers();
    const app = makeMockApp();
    const inst = createConnection(
      app,
      makeClientOptions({ protocolVersion: 2 }),
      "retry-test",
      "plugin",
      jest.fn()
    );

    try {
      await inst.start();
      jest.advanceTimersByTime(500);
      await Promise.resolve();

      const state = inst.getState();
      const metrics = inst.getMetricsApi().metrics;
      state.readyToSend = true;
      state.maxDeltasPerBatch = 1;

      const sendError = new Error("forced UDP send failure");
      state.pipeline.sendDelta = jest
        .fn()
        .mockRejectedValueOnce(sendError)
        .mockRejectedValueOnce(sendError);

      state.processDelta({
        context: "vessels.self",
        updates: [{ values: [{ path: "navigation.speedOverGround", value: 1.2 }] }]
      });

      // Drain all pending microtask chains (sendDeltaBatch → flushDeltaBatch continuation)
      await Promise.resolve();
      await Promise.resolve();
      expect(state.pipeline.sendDelta).toHaveBeenCalledTimes(1);
      expect(state.deltas.length).toBe(1);

      await jest.advanceTimersByTimeAsync(100);

      expect(state.pipeline.sendDelta).toHaveBeenCalledTimes(2);
      expect(state.deltas.length).toBe(0);
      expect(metrics.droppedDeltaBatches).toBe(1);
      expect(metrics.droppedDeltaCount).toBe(1);
      // Dropped sends are recorded under the udpSend category so the
      // udpSendErrors Prometheus counter reflects them.
      expect(metrics.errorCounts.udpSend).toBeGreaterThan(0);
      expect(metrics.udpSendErrors).toBeGreaterThan(0);
      expect(app.error).toHaveBeenCalledWith(expect.stringContaining("Dropped delta batch"));
    } finally {
      inst.stop();
      jest.useRealTimers();
    }
  });

  test("pending batch retry blocks new deltas from bypassing backoff", async () => {
    jest.useFakeTimers();
    const app = makeMockApp();
    const inst = createConnection(
      app,
      makeClientOptions({ protocolVersion: 2 }),
      "retry-backoff-test",
      "plugin",
      jest.fn()
    );

    try {
      await inst.start();
      jest.advanceTimersByTime(500);
      await Promise.resolve();

      const state = inst.getState();
      state.readyToSend = true;
      state.maxDeltasPerBatch = 1;

      const firstDelta = {
        context: "vessels.self",
        updates: [{ values: [{ path: "navigation.speedOverGround", value: 1.2 }] }]
      };
      const secondDelta = {
        context: "vessels.self",
        updates: [{ values: [{ path: "navigation.headingTrue", value: 1.57 }] }]
      };

      state.pipeline.sendDelta = jest
        .fn()
        .mockRejectedValueOnce(new Error("forced UDP send failure"))
        .mockResolvedValue(undefined);

      state.processDelta(firstDelta);
      await Promise.resolve();
      await Promise.resolve();

      expect(state.pipeline.sendDelta).toHaveBeenCalledTimes(1);
      expect(state.pendingRetry).not.toBeNull();

      state.processDelta(secondDelta);
      await Promise.resolve();
      await Promise.resolve();

      expect(state.pipeline.sendDelta).toHaveBeenCalledTimes(1);
      expect(state.deltas.length).toBe(2);

      await jest.advanceTimersByTimeAsync(100);

      expect(state.pipeline.sendDelta).toHaveBeenCalledTimes(2);
      expect(state.pipeline.sendDelta.mock.calls[1][0][0].updates[0].values[0].path).toBe(
        "navigation.speedOverGround"
      );
    } finally {
      inst.stop();
      jest.useRealTimers();
    }
  });

  test("cancels pending socket recovery on stop", async () => {
    jest.useFakeTimers();
    const createdSockets = mockDgramSockets();
    const app = makeMockApp();
    const inst = createConnection(
      app,
      makeClientOptions({ protocolVersion: 2 }),
      "socket-recovery-stop",
      "plugin",
      jest.fn()
    );

    await inst.start();
    const state = inst.getState();
    const initialSocket = createdSockets[0];

    initialSocket.emit("error", Object.assign(new Error("forced socket failure"), { code: "EIO" }));

    expect(state.socketRecoveryTimer).not.toBeNull();
    expect(state.socketRecoveryInProgress).toBe(true);
    expect(state.socketUdp).toBeNull();

    inst.stop();
    expect(state.socketRecoveryTimer).toBeNull();
    expect(state.socketRecoveryInProgress).toBe(false);

    await jest.advanceTimersByTimeAsync(5000);

    expect(dgram.createSocket).toHaveBeenCalledTimes(1);
    expect(state.socketUdp).toBeNull();
    jest.useRealTimers();
  });

  test("does not duplicate control packet listeners after recovery", async () => {
    jest.useFakeTimers();
    const initialSocket = makeMockUdpSocket();
    const recoveredSocket = makeMockUdpSocket();
    mockDgramSockets([initialSocket, recoveredSocket, recoveredSocket]);
    const app = makeMockApp();
    const inst = createConnection(
      app,
      makeClientOptions({ protocolVersion: 2 }),
      "socket-recovery-listeners",
      "plugin",
      jest.fn()
    );

    await inst.start();
    initialSocket.emit("error", Object.assign(new Error("first failure"), { code: "EIO" }));
    await jest.advanceTimersByTimeAsync(5000);

    expect(recoveredSocket.listenerCount("message")).toBe(1);

    recoveredSocket.emit("error", Object.assign(new Error("second failure"), { code: "EIO" }));
    await jest.advanceTimersByTimeAsync(5000);

    expect(recoveredSocket.removeAllListeners).toHaveBeenCalledWith("message");
    expect(recoveredSocket.listenerCount("message")).toBe(1);

    inst.stop();
    jest.useRealTimers();
  });

  test("re-primes source and metadata snapshots after v3 socket recovery", async () => {
    jest.useFakeTimers();
    const initialSocket = makeMockUdpSocket();
    const recoveredSocket = makeMockUdpSocket();
    mockDgramSockets([initialSocket, recoveredSocket]);
    const app = makeMockApp();
    app.signalk = {
      retrieve: jest.fn(() => ({
        sources: {
          "edge.gnss": { label: "edge.gnss", type: "NMEA0183" }
        }
      }))
    };
    const inst = createConnection(
      app,
      makeClientOptions({
        protocolVersion: 3,
        congestionControl: { enabled: false }
      }),
      "socket-recovery-reprime",
      "plugin",
      jest.fn()
    );

    try {
      await inst.start();
      const state = inst.getState();
      const sendSourceSnapshot = jest.fn().mockResolvedValue(undefined);
      state.pipeline.sendSourceSnapshot = sendSourceSnapshot;
      state.metaConfig = { enabled: true, intervalSec: 30 };
      for (const timer of state.metaSnapshotTimers) {
        clearTimeout(timer);
      }
      state.metaSnapshotTimers = [];

      initialSocket.emit(
        "error",
        Object.assign(new Error("forced socket failure"), { code: "EIO" })
      );

      expect(state.socketRecoveryTimer).not.toBeNull();
      await jest.advanceTimersByTimeAsync(5000);
      await Promise.resolve();

      expect(state.socketRecoveryTimer).toBeNull();
      expect(state.socketRecoveryInProgress).toBe(false);
      expect(state.readyToSend).toBe(true);
      expect(sendSourceSnapshot).toHaveBeenCalledWith(
        { "edge.gnss": { label: "edge.gnss", type: "NMEA0183" } },
        state.options.secretKey,
        "127.0.0.1",
        14446
      );
      expect(state.metaSnapshotTimers).toHaveLength(1);
    } finally {
      inst.stop();
      jest.useRealTimers();
    }
  });

  test("stop cancels timers, workers, and heartbeat handle cleanup fields", () => {
    jest.useFakeTimers();
    const inst = createConnection(
      makeMockApp(),
      makeClientOptions({ protocolVersion: 2 }),
      "cleanup-fields",
      "plugin",
      jest.fn()
    );
    const state = inst.getState();
    const heartbeatStop = jest.fn();
    const watcherClose = jest.fn();
    const pipelineStop = jest.fn();
    const serverStop = jest.fn();

    state.stopped = false;
    state.subscriptionRetryTimer = setTimeout(jest.fn(), 1000);
    state.socketRecoveryTimer = setTimeout(jest.fn(), 1000);
    state.pendingRetry = setTimeout(jest.fn(), 1000);
    state.sourceSnapshotTimer = setInterval(jest.fn(), 1000);
    state.metaTimer = setInterval(jest.fn(), 1000);
    state.metaDiffFlushTimer = setTimeout(jest.fn(), 1000);
    state.metaSnapshotTimers = [setTimeout(jest.fn(), 1000)];
    state.configDebounceTimers = {
      subscriptionRetryTimer: setTimeout(jest.fn(), 1000),
      sentenceFilter: setTimeout(jest.fn(), 1000)
    };
    state.configContentHashes = { Subscription: "abc" };
    state.configWatcherObjects = [{ close: watcherClose }];
    state.heartbeatHandle = { stop: heartbeatStop };
    state.pipeline = { stop: pipelineStop };
    state.pipelineServer = { stop: serverStop };

    inst.stop();

    expect(state.subscriptionRetryTimer).toBeNull();
    expect(state.socketRecoveryTimer).toBeNull();
    expect(state.pendingRetry).toBeNull();
    expect(state.sourceSnapshotTimer).toBeNull();
    expect(state.metaTimer).toBeNull();
    expect(state.metaSnapshotTimers).toEqual([]);
    expect(state.configDebounceTimers).toEqual({});
    expect(heartbeatStop).toHaveBeenCalledTimes(1);
    expect(watcherClose).toHaveBeenCalledTimes(1);
    expect(pipelineStop).toHaveBeenCalledTimes(1);
    expect(serverStop).toHaveBeenCalledTimes(1);
    expect(state.pipeline).toBeNull();
    expect(state.pipelineServer).toBeNull();
    expect(jest.getTimerCount()).toBe(0);
    jest.useRealTimers();
  });

  test("a throwing client-pipeline stop does not skip heartbeat or server cleanup", () => {
    // Regression: one throwing stop() used to abort the rest of the pipeline
    // teardown, leaving the heartbeat sending and the server pipeline armed.
    const app = makeMockApp();
    const inst = createConnection(
      app,
      makeClientOptions({ protocolVersion: 2 }),
      "throwing-teardown",
      "plugin",
      jest.fn()
    );
    const state = inst.getState();
    const heartbeatStop = jest.fn();
    const serverStop = jest.fn();
    state.heartbeatHandle = { stop: heartbeatStop };
    state.pipeline = {
      stop: jest.fn(() => {
        throw new Error("pipeline stop failed");
      })
    };
    state.pipelineServer = { stop: serverStop };

    expect(() => inst.stop()).not.toThrow();

    expect(heartbeatStop).toHaveBeenCalledTimes(1);
    expect(serverStop).toHaveBeenCalledTimes(1);
    expect(state.pipeline).toBeNull();
    expect(state.pipelineServer).toBeNull();
    expect(state.heartbeatHandle).toBeNull();
    expect(app.error).toHaveBeenCalledWith(expect.stringContaining("client pipeline teardown"));
  });
});
