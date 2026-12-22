"use strict";

/**
 * What a refused packet says about the other end: only one that was made with
 * the connection's key tells its mode and security options.
 */

const createMetrics = require("../../lib/metrics");
const { encryptBinary } = require("../../lib/crypto");
const { PacketBuilder } = require("../../lib/packet");
const { recentLinkEvent } = require("../../lib/foundation/link-events");
const { createPipeline } = require("../../lib/pipeline-factory");
const { unpackDecrypt } = require("../../lib/transport/pipeline/v1-helpers");
const { brotliCompressSync } = require("node:zlib");

const KEY = "12345678901234567890123456789012";
const OTHER = "abcdefghijklmnopqrstuvwxyz012345";

const builder = (secretKey, options = {}) =>
  new PacketBuilder({ protocolVersion: 3, secretKey, authenticatedHeaders: true, ...options });
const data = (secretKey, options) =>
  builder(secretKey, options).buildDataPacket(encryptBinary(Buffer.from("[]"), secretKey), {
    compressed: true,
    encrypted: true
  });

function receiver() {
  const metricsApi = createMetrics();
  const app = { debug: jest.fn(), error: jest.fn(), handleMessage: jest.fn() };
  const ctx = { app, state: { options: { secretKey: KEY } }, metricsApi };
  return {
    app,
    metrics: metricsApi.metrics,
    receive: (packet) => unpackDecrypt(ctx, packet, KEY),
    noted: (event) => recentLinkEvent(metricsApi.metrics, event, 60_000, 1) !== null
  };
}

test.each([
  ["a HELLO", (key) => builder(key).buildHelloPacket({ clientId: "boat" })],
  ["a heartbeat", (key) => builder(key).buildHeartbeatPacket()],
  ["data", (key) => data(key)],
  ["data without a header tag", (key) => data(key, { authenticatedHeaders: false })]
])("%s", async (_what, packet) => {
  const own = receiver();
  await own.receive(packet(KEY));
  expect(own.noted("refused-mode")).toBe(true);
  expect(own.metrics.malformedPackets).toBe(1);

  const foreign = receiver();
  await foreign.receive(packet(OTHER));
  expect(foreign.noted("refused-mode")).toBe(false);
  expect(foreign.noted("refused-key")).toBe(false);
  expect(foreign.noted("refused-format")).toBe(true);
  expect(foreign.app.error).not.toHaveBeenCalled();
});

test("data bound to an epoch is recognised without knowing the epoch", async () => {
  const sending = builder(KEY, { epochBoundAuth: true, epoch: 7 });
  const { receive, noted } = receiver();
  await receive(
    sending.buildDataPacket(encryptBinary(Buffer.from("[]"), KEY), {
      compressed: true,
      encrypted: true
    })
  );
  expect(noted("refused-mode")).toBe(true);
});

test("a Basic packet with another key is still a key that differs", async () => {
  const { receive, noted } = receiver();
  await receive(encryptBinary(Buffer.from("[]"), OTHER));
  expect(noted("refused-key")).toBe(true);
  expect(noted("refused-format")).toBe(false);
});

test("a packet this side cannot use counts as heard, a keepalive as accepted", async () => {
  const { receive, metrics } = receiver();
  await receive(encryptBinary(brotliCompressSync(Buffer.alloc(3_000_000, 32)), KEY));
  expect(metrics.lastHeardAt).toBeDefined();
  expect(metrics.lastAcceptedAt).toBeUndefined();
  const send = (deltas) =>
    receive(encryptBinary(brotliCompressSync(Buffer.from(JSON.stringify(deltas))), KEY));
  const unusable = [
    [],
    [null],
    [{ context: "vessels.self", updates: [] }],
    [{ context: 42, updates: [{ values: [] }] }]
  ];
  for (const deltas of unusable) {
    await send(deltas);
  }
  await send([{ context: "vessels.self", updates: [{ values: [{ path: "", value: 1 }] }] }]);
  expect(metrics.lastAcceptedAt).toBeUndefined();
  // What an idle Basic client sends (domain/keepalive-manager).
  await send([{ context: "vessels.self", updates: [{ timestamp: "2026-01-01", values: [] }] }]);
  expect(metrics.lastAcceptedAt).toBeDefined();
});

describe("an Advanced receiver and a security option that differs", () => {
  const rinfo = { address: "10.0.0.1", port: 1000 };
  let server;

  function start(options) {
    const metricsApi = createMetrics();
    const app = { debug: jest.fn(), error: jest.fn(), handleMessage: jest.fn() };
    const state = {
      options: { secretKey: KEY, udpPort: 12345, protocolVersion: 3, reliability: {}, ...options },
      socketUdp: { send: (_buffer, _port, _address, done) => done && done(null) },
      instanceId: null
    };
    server = createPipeline(3, "server", app, state, metricsApi);
    return {
      receive: (packet) => server.receivePacket(packet, KEY, rinfo),
      noted: (event) => recentLinkEvent(metricsApi.metrics, event, 60_000, 1) !== null
    };
  }

  afterEach(() => server.stop());

  test.each([
    ["the client does not bind to the epoch", { epochBoundAuth: true }, {}, "refused-epoch"],
    ["only the client signs headers", { authenticatedHeaders: false }, {}, "refused-headers"],
    ["only the server signs headers", {}, { authenticatedHeaders: false }, "refused-headers"]
  ])("%s", async (_what, serverOptions, clientOptions, event) => {
    const own = start(serverOptions);
    await own.receive(data(KEY, clientOptions));
    expect(own.noted(event)).toBe(true);
    server.stop();

    // With another key the options say nothing; the key is what differs.
    const other = start(serverOptions);
    await other.receive(data(OTHER, clientOptions));
    expect(other.noted(event)).toBe(false);
    expect(other.noted("refused-key")).toBe(true);
  });
});
