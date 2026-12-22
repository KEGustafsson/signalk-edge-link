"use strict";

/**
 * A Basic (v1) receiver and Advanced (v3) packets: only a packet made with the
 * connection's key says that the two ends use different modes.
 */

const createMetrics = require("../../lib/metrics");
const { encryptBinary } = require("../../lib/crypto");
const { PacketBuilder } = require("../../lib/packet");
const { recentLinkEvent } = require("../../lib/foundation/link-events");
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
  await receive(encryptBinary(brotliCompressSync(Buffer.from("[]")), KEY));
  expect(metrics.lastAcceptedAt).toBeDefined();
});
