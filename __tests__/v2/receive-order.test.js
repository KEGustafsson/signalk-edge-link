"use strict";

/** Packets that arrive right after each other are handled in that order. */

const { randomBytes } = require("crypto");
const zlib = require("zlib");
const { encryptBinary } = require("../../lib/crypto");
const createMetrics = require("../../lib/metrics");
const { PacketBuilder } = require("../../lib/packet");
const { createPipeline } = require("../../lib/pipeline-factory");

const SECRET_KEY = "12345678901234567890123456789012";
const CLIENT = { address: "10.0.0.1", port: 1000 };

function makeServer(protocolVersion) {
  const app = { debug: jest.fn(), error: jest.fn(), handleMessage: jest.fn() };
  const options = { secretKey: SECRET_KEY, protocolVersion, reliability: {} };
  const socketUdp = { send: (_packet, _port, _address, done) => done?.(null) };
  const state = { options, instanceId: null, socketUdp };
  const metricsApi = createMetrics();
  return { app, pipeline: createPipeline(protocolVersion, "server", app, state, metricsApi) };
}

/** A payload that says which value is the newest. A large one takes longer to unpack. */
function payload(value, bytes = 0) {
  const values = [{ path: "navigation.log", value }];
  if (bytes) {
    values.push({ path: "notifications.filler", value: randomBytes(bytes).toString("hex") });
  }
  const delta = [{ context: "vessels.self", updates: [{ values }] }];
  return encryptBinary(zlib.brotliCompressSync(Buffer.from(JSON.stringify(delta))), SECRET_KEY);
}

const received = (app) =>
  app.handleMessage.mock.calls
    .flatMap(([, delta]) => delta.updates)
    .flatMap(({ values }) => values)
    .filter(({ path }) => path === "navigation.log")
    .map(({ value }) => value);

/** A large packet, then a small one. */
const payloads = () => [payload(1, 20_000), payload(2)];

test("on an Advanced server", async () => {
  const { app, pipeline } = makeServer(3);
  const sender = new PacketBuilder({
    protocolVersion: 3,
    secretKey: SECRET_KEY,
    authenticatedHeaders: true
  });
  const hello = sender.buildHelloPacket({ clientId: "boat", instanceId: "boat", epoch: 1 });
  await pipeline.receivePacket(hello, SECRET_KEY, CLIENT);
  const packets = payloads().map((data) =>
    sender.buildDataPacket(data, { compressed: true, encrypted: true })
  );
  await Promise.all(packets.map((packet) => pipeline.receivePacket(packet, SECRET_KEY, CLIENT)));
  expect(received(app)).toEqual([1, 2]);
  pipeline.stop();
});

test("on a Basic server", async () => {
  const { app, pipeline } = makeServer(1);
  await Promise.all(payloads().map((data) => pipeline.unpackDecrypt(data, SECRET_KEY)));
  expect(received(app)).toEqual([1, 2]);
});
