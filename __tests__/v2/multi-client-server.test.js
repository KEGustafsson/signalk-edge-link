"use strict";

/**
 * Tests for multi-client session support in pipeline-v2-server.js
 *
 * Verifies that:
 * - Each unique client address:port gets its own isolated session
 * - ACK/NAK replies are sent to the correct client
 * - Idle sessions are expired after TTL
 * - Backward-compat: getSequenceTracker() returns first session's tracker
 */

const { createPipelineV2Server } = require("../../lib/pipeline-v2-server");
const { greet } = require("../helpers/greet");
const { PacketBuilder } = require("../../lib/packet");
const createMetrics = require("../../lib/metrics");

function makeMockApp() {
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
    instanceId: null,
    options: {
      secretKey: "6162636465666768696a6b6c6d6e6f707172737475767778797a313233343536",
      protocolVersion: 2,
      reliability: {
        ackInterval: 100,
        ackResendInterval: 1000,
        nakTimeout: 50
      }
    },
    socketUdp: null,
    ...overrides
  };
}

/** Build a valid DATA packet (empty payload for simplicity) */
function makeSentPacket(builder) {
  const { promisify } = require("util");
  const zlib = require("zlib");
  const { encryptBinary } = require("../../lib/crypto");

  const payload = JSON.stringify([]);
  const brotliCompress = promisify(zlib.brotliCompress);
  return brotliCompress(Buffer.from(payload)).then((compressed) => {
    const encrypted = encryptBinary(compressed, builder._secretKey);
    return builder.buildDataPacket(encrypted, { compressed: true, encrypted: true });
  });
}

describe("pipeline-v2-server multi-client sessions", () => {
  let app;
  let state;
  let metricsApi;
  let server;
  const SECRET = "6162636465666768696a6b6c6d6e6f707172737475767778797a313233343536";

  const clientA = { address: "10.0.0.1", port: 12345 };
  const clientB = { address: "10.0.0.2", port: 12346 };

  beforeEach(() => {
    app = makeMockApp();
    metricsApi = createMetrics();
    state = makeState();
    server = createPipelineV2Server(app, state, metricsApi);
  });

  afterEach(() => {
    server.stopACKTimer();
    server.stopMetricsPublishing();
  });

  test("getMetrics returns sessions array with totalSessions count", () => {
    const m = server.getMetrics();
    expect(Array.isArray(m.sessions)).toBe(true);
    expect(m.totalSessions).toBe(0);
    expect(m.acksSent).toBe(0);
    expect(m.naksSent).toBe(0);
  });

  test("getSequenceTracker returns a SequenceTracker (backward compat)", () => {
    const tracker = server.getSequenceTracker();
    // Should have the expected SequenceTracker API
    expect(typeof tracker.processSequence).toBe("function");
    expect(typeof tracker.reset).toBe("function");
  });

  test("two different client addresses get independent sessions after packets arrive", async () => {
    // Set up a minimal mock socket so receivePacket can try to send ACK
    const udpSends = [];
    state.socketUdp = {
      send: jest.fn((data, port, address, cb) => {
        udpSends.push({ port, address });
        cb(null);
      })
    };

    const clients = [
      [clientA, 1],
      [clientB, 2]
    ];
    for (const [rinfo, connectionEpoch] of clients) {
      const builder = new PacketBuilder({ secretKey: SECRET, connectionEpoch });
      await greet(server, builder, rinfo);
      await server.receivePacket(await makeSentPacket(builder), SECRET, rinfo);
    }

    const m = server.getMetrics();
    expect(m.totalSessions).toBe(2);
    const addrs = m.sessions.map((s) => s.address);
    expect(addrs).toContain(`${clientA.address}:${clientA.port}`);
    expect(addrs).toContain(`${clientB.address}:${clientB.port}`);
  });

  test("same client address reuses existing session", async () => {
    const builder = new PacketBuilder({ secretKey: SECRET });

    state.socketUdp = {
      send: jest.fn((data, port, address, cb) => cb(null))
    };

    await greet(server, builder, clientA);
    await server.receivePacket(await makeSentPacket(builder), SECRET, clientA);
    await server.receivePacket(await makeSentPacket(builder), SECRET, clientA);

    const m = server.getMetrics();
    // Only one session for clientA
    expect(m.totalSessions).toBe(1);
  });

  function makeHbProbe(secretHex, { withTag = true } = {}) {
    const crypto = require("crypto");
    const header = Buffer.alloc(12);
    header.write("HBPROBE", 0, "ascii");
    header.writeUInt32BE(7, 7); // arbitrary seq
    if (!withTag) {
      return header;
    }
    const tag = crypto
      .createHmac("sha256", Buffer.from(secretHex, "hex"))
      .update(header)
      .digest()
      .subarray(0, 8);
    return Buffer.concat([header, tag]);
  }

  test("authenticated bonding heartbeat probe is echoed back without creating a session", async () => {
    const probe = makeHbProbe(SECRET);

    let echoed = false;
    state.socketUdp = {
      send: jest.fn((data, port, address, cb) => {
        if (port === clientA.port && address === clientA.address) {
          echoed = true;
        }
        cb(null);
      })
    };

    await server.receivePacket(probe, SECRET, clientA);

    expect(echoed).toBe(true);
    // No session created for probe
    expect(server.getMetrics().totalSessions).toBe(0);
  });

  test("200 heartbeat probes a second are answered, whatever the clock says", async () => {
    const probe = makeHbProbe(SECRET);
    state.socketUdp = { send: jest.fn((data, port, address, cb) => cb(null)) };
    const elapsed = jest.spyOn(performance, "now");
    const clock = jest.spyOn(Date, "now");
    try {
      for (const [second, hours] of [
        [1, 2],
        [2, 1],
        [3, 4]
      ]) {
        elapsed.mockReturnValue(second * 1000);
        for (let i = 0; i < 250; i++) {
          // It is set back, or forward, in the middle of each second.
          clock.mockReturnValue((hours - (i > 100 ? 1 : 0)) * 3600_000);
          await server.receivePacket(probe, SECRET, clientA);
        }
      }
    } finally {
      elapsed.mockRestore();
      clock.mockRestore();
    }
    expect(state.socketUdp.send).toHaveBeenCalledTimes(600);
  });

  test("unauthenticated/forged bonding heartbeat probe is dropped (not reflected)", async () => {
    // A probe with no HMAC tag, while a secret is configured, must not be
    // echoed — otherwise the server is an unauthenticated UDP reflector and a
    // spoofed probe could mislead a peer's link health.
    const probe = makeHbProbe(SECRET, { withTag: false });

    let echoed = false;
    state.socketUdp = {
      send: jest.fn((data, port, address, cb) => {
        echoed = true;
        cb(null);
      })
    };

    await server.receivePacket(probe, SECRET, clientA);

    expect(echoed).toBe(false);
    expect(server.getMetrics().totalSessions).toBe(0);
  });

  test("startACKTimer / stopACKTimer control the interval", () => {
    jest.useFakeTimers();
    server.startACKTimer();
    // Calling startACKTimer again should not create a second timer
    server.startACKTimer();
    server.stopACKTimer();
    jest.useRealTimers();
  });
});

describe("pipeline-v2-server MetricsPublisher pathPrefix", () => {
  test("uses instance-namespaced path when state.instanceId is set", () => {
    const app = makeMockApp();
    const metricsApi = createMetrics();
    const state = makeState({ instanceId: "my-server" });
    const server = createPipelineV2Server(app, state, metricsApi);
    const publisher = server.getMetricsPublisher();
    expect(publisher.pathPrefix).toBe("networking.edgeLink.my-server");
    server.stopACKTimer();
    server.stopMetricsPublishing();
  });

  test("uses default path when state.instanceId is null", () => {
    const app = makeMockApp();
    const metricsApi = createMetrics();
    const state = makeState({ instanceId: null });
    const server = createPipelineV2Server(app, state, metricsApi);
    const publisher = server.getMetricsPublisher();
    expect(publisher.pathPrefix).toBe("networking.edgeLink");
    server.stopACKTimer();
    server.stopMetricsPublishing();
  });
});
