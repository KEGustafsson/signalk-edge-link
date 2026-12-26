"use strict";

/**
 * What a refused packet says about the other end: only one that was made with
 * the connection's key tells its mode.
 */

const createMetrics = require("../../lib/metrics");
const { encryptBinary } = require("../../lib/crypto");
const { PacketBuilder } = require("../../lib/packet");
const { UDP_RATE_LIMIT_MAX_PACKETS } = require("../../lib/foundation/constants");
const { recentLinkEvent } = require("../../lib/foundation/link-events");
const { createPipeline } = require("../../lib/pipeline-factory");
const { unpackDecrypt } = require("../../lib/transport/pipeline/v1-helpers");
const { createHmac } = require("node:crypto");
const { brotliCompressSync } = require("node:zlib");

const KEY = "12345678901234567890123456789012";
const OTHER = "abcdefghijklmnopqrstuvwxyz012345";

/** A Basic receiver does not know the epoch that the packets are bound to. */
const builder = (secretKey) =>
  new PacketBuilder({ protocolVersion: 3, secretKey, connectionEpoch: 7 });
const basic = (secretKey) => encryptBinary(Buffer.from("[]"), secretKey);
const flags = { compressed: true, encrypted: true };
const data = (secretKey) => builder(secretKey).buildDataPacket(basic(secretKey), flags);

function receiver() {
  const metricsApi = createMetrics();
  const app = { debug: jest.fn(), error: jest.fn(), handleMessage: jest.fn() };
  const ctx = { app, state: { options: { secretKey: KEY } }, metricsApi };
  return {
    app,
    metrics: metricsApi.metrics,
    receive: (packet, from) => unpackDecrypt(ctx, packet, KEY, from),
    noted: (event) => recentLinkEvent(metricsApi.metrics, event, 60_000, 1) !== null
  };
}

test.each([
  ["a HELLO", (key) => builder(key).buildHelloPacket({ clientId: "boat" })],
  ["data", (key) => data(key)],
  ["metadata", (key) => builder(key).buildMetadataPacket(basic(key), flags)]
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

test("a heartbeat does not tell, as nothing in it is encrypted", async () => {
  const { receive, noted } = receiver();
  await receive(builder(KEY).buildHeartbeatPacket());
  expect(noted("refused-mode")).toBe(false);
  expect(noted("refused-format")).toBe(true);
});

test("a Basic packet with another key is still a key that differs", async () => {
  const { receive, noted } = receiver();
  await receive(encryptBinary(Buffer.from("[]"), OTHER));
  expect(noted("refused-key")).toBe(true);
  expect(noted("refused-format")).toBe(false);
});

describe("a flood of packets that are refused", () => {
  const [here, elsewhere] = [{ address: "10.0.0.1" }, { address: "10.0.0.2" }];
  let now;

  beforeEach(() => {
    now = jest.spyOn(performance, "now").mockReturnValue(5000);
  });

  afterEach(() => now.mockRestore());

  /** One with another key that is looked at leaves a debug message. */
  const lookedAt = ({ app }) => app.debug.mock.calls.length;

  test("is looked at 20 times for each address, and hides nothing from elsewhere", () => {
    const own = receiver();
    for (let i = 0; i < 20; i++) {
      own.receive(data(OTHER), here);
    }
    expect(lookedAt(own)).toBe(20);
    own.receive(data(OTHER), here);
    expect(lookedAt(own)).toBe(20);
    own.receive(data(KEY), here);
    expect(own.noted("refused-mode")).toBe(false);
    own.receive(data(KEY), elsewhere);
    expect(own.noted("refused-mode")).toBe(true);
    expect(own.metrics.malformedPackets).toBe(23);
  });

  test("is looked at 200 times in all, and again after a second", () => {
    const own = receiver();
    for (let i = 0; i < 200; i++) {
      own.receive(data(OTHER), { address: `10.0.1.${i}` });
    }
    expect(lookedAt(own)).toBe(200);
    own.receive(data(OTHER), elsewhere);
    expect(lookedAt(own)).toBe(200);
    now.mockReturnValue(5999);
    own.receive(data(KEY), here);
    expect(own.noted("refused-mode")).toBe(false);
    now.mockReturnValue(6000);
    own.receive(data(KEY), here);
    expect(own.noted("refused-mode")).toBe(true);
  });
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

describe("an Advanced receiver and a Basic client", () => {
  const rinfo = { address: "10.0.0.1", port: 1000 };
  let server;

  function start() {
    const metricsApi = createMetrics();
    const app = { debug: jest.fn(), error: jest.fn(), handleMessage: jest.fn() };
    const sent = [];
    const send = (packet, _port, _address, done) => {
      sent.push(packet);
      done?.(null);
    };
    const state = {
      options: { secretKey: KEY, udpPort: 12345, protocolVersion: 3, reliability: {} },
      socketUdp: { send },
      instanceId: null
    };
    server = createPipeline(3, "server", app, state, metricsApi);
    return {
      sent,
      receive: (packet, from = rinfo) => server.receivePacket(packet, KEY, from),
      noted: (event) => recentLinkEvent(metricsApi.metrics, event, 60_000, 1) !== null
    };
  }

  afterEach(() => server.stop());

  test("it is the mode that differs, unless the key does", async () => {
    const own = start();
    await own.receive(basic(KEY));
    expect(own.noted("refused-mode")).toBe(true);
    server.stop();

    const other = start();
    await other.receive(basic(OTHER));
    expect(other.noted("refused-mode")).toBe(false);
    expect(other.noted("refused-format")).toBe(true);
  });

  test("not each packet of a flood is looked at", async () => {
    const { receive, noted, sent } = start();
    // More than the packets that check a link for bonding have, which is an allowance of its own.
    for (let i = 0; i <= UDP_RATE_LIMIT_MAX_PACKETS; i++) {
      await receive(basic(OTHER));
    }
    await receive(basic(KEY));
    expect(noted("refused-mode")).toBe(false);
    // So a link is still checked.
    const probe = Buffer.from("HBPROBE\0\0\0\x01\0");
    const tag = createHmac("sha256", KEY).update(probe).digest().subarray(0, 8);
    await receive(Buffer.concat([probe, tag]));
    expect(sent).toHaveLength(1);
    // It hides nothing that comes from another address.
    await receive(basic(KEY), { address: "10.0.0.2", port: 1000 });
    expect(noted("refused-mode")).toBe(true);
  });
});
