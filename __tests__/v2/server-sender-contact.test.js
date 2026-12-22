"use strict";

/**
 * When a server last heard each sender: heartbeats count, and a sender stays
 * known after its session expires.
 */

const { brotliCompressSync } = require("node:zlib");
const createMetrics = require("../../lib/metrics");
const { encryptBinary } = require("../../lib/crypto");
const { encodeSenderIdentity } = require("../../lib/codec/sender-identity");
const { MAX_PARSE_PAYLOAD_SIZE } = require("../../lib/foundation/constants");
const { LINK_EVENTS_KEPT, recentLinkEvent } = require("../../lib/foundation/link-events");
const { PacketBuilder } = require("../../lib/packet");
const { createPipeline } = require("../../lib/pipeline-factory");
const { listLinkPeers } = require("../../lib/routes/link-health");

const SECRET_KEY = "12345678901234567890123456789012";
const MINUTE = 60_000;
const MAX_SESSIONS_PER_IP = 5;
const alpha = { address: "10.0.0.1", port: 1000 };

let elapsed;
let pipeline;
let metrics;

const builder = () =>
  new PacketBuilder({
    protocolVersion: 3,
    secretKey: SECRET_KEY,
    initialSequence: 100,
    authenticatedHeaders: true
  });
const hello = (rinfo, name, vessel) =>
  pipeline.receivePacket(
    builder().buildHelloPacket({
      clientId: name,
      instanceId: name,
      ...(vessel && { vessel: encodeSenderIdentity(vessel.context, vessel.name, SECRET_KEY) })
    }),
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

test("heartbeats keep an idle sender's session", async () => {
  await hello(alpha, "alpha");
  for (let i = 0; i < 10; i++) {
    wait(MINUTE);
    await pipeline.receivePacket(builder().buildHeartbeatPacket(), SECRET_KEY, alpha);
  }
  expect(pipeline.getMetrics().sessions).toHaveLength(1);
  expect(peers()).toEqual([{ name: "alpha", lastSeenMs: 0 }]);
});

test("a sender that moves to another address counts once", async () => {
  await hello(alpha, "alpha");
  wait(MINUTE);
  await pipeline.receivePacket(builder().buildHeartbeatPacket(), SECRET_KEY, alpha);
  await hello({ ...alpha, port: 1001 }, "alpha");
  expect(peers()).toEqual([{ name: "alpha", lastSeenMs: 0 }]);
  // Nor does it leave a record behind when the old session expires.
  for (let i = 0; i < 6; i++) {
    wait(MINUTE);
    await pipeline.receivePacket(builder().buildHeartbeatPacket(), SECRET_KEY, {
      ...alpha,
      port: 1001
    });
  }
  expect(pipeline.getMetrics().sessions).toHaveLength(1);
  expect(peers()).toEqual([{ name: "alpha", lastSeenMs: 0 }]);
});

test("a sender that returns to its first link after a failover counts once", async () => {
  const backup = { address: "10.0.0.7", port: 1000 };
  const switchTo = (rinfo, timestamp) =>
    pipeline.receivePacket(
      builder().buildHelloPacket({ clientId: "boat", instanceId: "boat", resync: true, timestamp }),
      SECRET_KEY,
      rinfo
    );
  await hello(alpha, "boat");
  wait(MINUTE);
  await switchTo(backup, Date.now());
  wait(MINUTE);
  await switchTo(alpha, Date.now());
  expect(pipeline.getMetrics().sessions).toHaveLength(2);
  expect(peers()).toEqual([{ name: "boat", lastSeenMs: 0 }]);
});

test("boats that joined with one pairing code are told apart by their vessel", async () => {
  const aurora = { context: "vessels.urn:mrn:imo:mmsi:230000011", name: "Aurora" };
  const borealis = { context: "vessels.urn:mrn:imo:mmsi:230000012", name: "Borealis" };
  await hello(alpha, "home", aurora);
  wait(6 * MINUTE);
  // Starts after the other fell silent, which a shared name would read as a move.
  await hello({ address: "10.0.0.9", port: 1000 }, "home", borealis);
  expect(peers()).toEqual([
    { name: "Borealis", lastSeenMs: 0 },
    { name: "Aurora", lastSeenMs: 6 * MINUTE }
  ]);
  await hello({ ...alpha, port: 1001 }, "home", aurora);
  expect(peers()).toEqual([
    { name: "Borealis", lastSeenMs: 0 },
    { name: "Aurora", lastSeenMs: 0 }
  ]);
});

test("two senders with the same name are told apart while both talk", async () => {
  const other = { address: "10.0.0.9", port: 1000 };
  await hello(alpha, "boat");
  wait(MINUTE);
  await hello(other, "boat");
  wait(MINUTE);
  await pipeline.receivePacket(builder().buildHeartbeatPacket(), SECRET_KEY, alpha);
  expect(peers()).toEqual([
    { name: "boat", lastSeenMs: 0 },
    { name: "boat", lastSeenMs: MINUTE }
  ]);
  // And the one that goes quiet stays listed next to the other, which repeats
  // its HELLO every few minutes.
  for (let i = 0; i < 6; i++) {
    wait(MINUTE);
    await hello(alpha, "boat");
  }
  expect(peers()).toEqual([
    { name: "boat", lastSeenMs: 0 },
    { name: "boat", lastSeenMs: 7 * MINUTE }
  ]);
});

test("a sender whose session makes room for others stays listed", async () => {
  await hello(alpha, "alpha");
  for (let i = 1; i <= MAX_SESSIONS_PER_IP; i++) {
    elapsed += 1;
    await hello({ ...alpha, port: 2000 + i }, `sender-${i}`);
  }
  expect(pipeline.getMetrics().sessions).toHaveLength(MAX_SESSIONS_PER_IP);
  expect(peers()).toContainEqual({ name: "alpha", lastSeenMs: MAX_SESSIONS_PER_IP });
});

test("a packet too large to use counts as heard, not as accepted", async () => {
  const sending = builder();
  const data = (text) =>
    sending.buildDataPacket(encryptBinary(brotliCompressSync(Buffer.from(text)), SECRET_KEY), {
      compressed: true,
      encrypted: true
    });
  await hello(alpha, "alpha");
  await pipeline.receivePacket(data(" ".repeat(MAX_PARSE_PAYLOAD_SIZE + 1)), SECRET_KEY, alpha);
  expect(metrics.dataPacketsReceived).toBe(1);
  expect(metrics.lastAcceptedAt).toBeUndefined();
  await pipeline.receivePacket(data('{"updates":[]}'), SECRET_KEY, alpha);
  expect(metrics.lastAcceptedAt).toBe(performance.now());
});

test("a payload that is not an object counts as heard, a keepalive as accepted", async () => {
  const sending = builder();
  const send = (text) =>
    pipeline.receivePacket(
      sending.buildDataPacket(encryptBinary(brotliCompressSync(Buffer.from(text)), SECRET_KEY), {
        compressed: true,
        encrypted: true
      }),
      SECRET_KEY,
      alpha
    );
  await hello(alpha, "alpha");
  await send("null");
  await send("[null]");
  expect(metrics.dataPacketsReceived).toBe(2);
  expect(metrics.lastAcceptedAt).toBeUndefined();
  await send("[]");
  expect(metrics.lastAcceptedAt).toBe(performance.now());
});

test("an older client with the same id never replaces boats that are known", async () => {
  const at = (n) => ({ address: `10.0.0.${n}`, port: 1000 });
  const boats = ["Aurora", "Borealis"].map((name, i) => ({
    context: `vessels.urn:mrn:imo:mmsi:23000001${i}`,
    name
  }));
  await hello(at(1), "home", boats[0]);
  await hello(at(2), "home", boats[1]);
  wait(MINUTE);
  await hello(at(3), "home");
  // All three talk past their announcements, then fall silent.
  wait(MINUTE);
  for (const n of [1, 2, 3]) {
    await pipeline.receivePacket(builder().buildHeartbeatPacket(), SECRET_KEY, at(n));
  }
  wait(6 * MINUTE);
  expect(pipeline.getMetrics().sessions).toHaveLength(0);
  expect(
    peers()
      .map((peer) => peer.name)
      .sort()
  ).toEqual(["Aurora", "Borealis", "home"]);
  // The older client comes back as itself.
  await hello({ ...at(3), port: 2000 }, "home");
  expect(peers()).toHaveLength(3);
});

test("a sender that gets the address of one that left does not replace it", async () => {
  await hello(alpha, "home", { context: "vessels.urn:mrn:imo:mmsi:230000010", name: "Aurora" });
  wait(6 * MINUTE);
  await hello(alpha, "other");
  wait(6 * MINUTE);
  expect(
    peers()
      .map((peer) => peer.name)
      .sort()
  ).toEqual(["Aurora", "other"]);
});

test("a Basic client with this key is recognised; other packets are not", async () => {
  const recent = (event) => recentLinkEvent(metrics, event, MINUTE);
  const send = async (packet) => {
    for (let i = 0; i < LINK_EVENTS_KEPT; i++) {
      elapsed += 1000;
      await pipeline.receivePacket(packet, SECRET_KEY, alpha);
    }
  };
  await send(encryptBinary(Buffer.from("x"), "z".repeat(16) + "0123456789abcdef"));
  expect(recent("refused-mode")).toBeNull();
  expect(recent("refused-format")).not.toBeNull();
  await send(encryptBinary(Buffer.from("x"), SECRET_KEY));
  expect(recent("refused-mode")).not.toBeNull();
});
