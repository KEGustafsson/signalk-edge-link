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

const aurora = { context: "vessels.urn:mrn:imo:mmsi:230000011", name: "Aurora" };
const borealis = { context: "vessels.urn:mrn:imo:mmsi:230000012", name: "Borealis" };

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
const hello = (rinfo, name, vessel, more) =>
  pipeline.receivePacket(
    builder().buildHelloPacket({
      clientId: name,
      instanceId: name,
      ...more,
      ...(vessel && { vessel: encodeSenderIdentity(vessel.context, vessel.name, SECRET_KEY) })
    }),
    SECRET_KEY,
    rinfo
  );
const heartbeat = (rinfo) =>
  pipeline.receivePacket(builder().buildHeartbeatPacket(), SECRET_KEY, rinfo);
const peers = () => listLinkPeers({ pipelineServer: pipeline });
const names = () =>
  peers()
    .map((peer) => peer.name)
    .sort();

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
  await heartbeat(alpha);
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
    await heartbeat(alpha);
  }
  expect(pipeline.getMetrics().sessions).toHaveLength(1);
  expect(peers()).toEqual([{ name: "alpha", lastSeenMs: 0 }]);
});

describe("a boat that says which one it is", () => {
  const moved = { ...alpha, port: 1001 };

  test("counts once when its address changes, also with both sessions alive", async () => {
    await hello(alpha, "home", aurora);
    wait(MINUTE);
    await hello(moved, "home", aurora);
    expect(pipeline.getMetrics().sessions).toHaveLength(2);
    expect(peers()).toEqual([{ name: "Aurora", lastSeenMs: 0 }]);
    // As after a switch of bonding links and back.
    wait(MINUTE);
    await heartbeat(alpha);
    expect(peers()).toEqual([{ name: "Aurora", lastSeenMs: 0 }]);
    wait(6 * MINUTE);
    expect(pipeline.getMetrics().sessions).toHaveLength(0);
    expect(peers()).toEqual([{ name: "Aurora", lastSeenMs: 6 * MINUTE }]);
  });

  test("keeps its latest contact when an older session ends last", async () => {
    // The session at the newer address ends first, here because it makes room.
    await hello(moved, "home", aurora);
    await hello({ address: "10.0.0.2", port: 1 }, "home", aurora);
    wait(MINUTE);
    await heartbeat(moved);
    for (let i = 1; i <= MAX_SESSIONS_PER_IP; i++) {
      elapsed += 1;
      await hello({ ...alpha, port: 2000 + i }, `sender-${i}`);
    }
    const age = () => peers().find((peer) => peer.name === "Aurora").lastSeenMs;
    expect(age()).toBe(MAX_SESSIONS_PER_IP);
    wait(6 * MINUTE);
    expect(pipeline.getMetrics().sessions).toHaveLength(0);
    expect(age()).toBe(6 * MINUTE + MAX_SESSIONS_PER_IP);
  });

  test("is told apart from others that joined with the same pairing code", async () => {
    await hello(alpha, "home", aurora);
    wait(6 * MINUTE);
    await hello({ address: "10.0.0.9", port: 1000 }, "home", borealis);
    expect(peers()).toEqual([
      { name: "Borealis", lastSeenMs: 0 },
      { name: "Aurora", lastSeenMs: 6 * MINUTE }
    ]);
    await hello(moved, "home", aurora);
    expect(names()).toEqual(["Aurora", "Borealis"]);
    expect(peers().every((peer) => peer.lastSeenMs === 0)).toBe(true);
  });

  test("is not hidden by its own HELLO replayed from elsewhere", async () => {
    await hello(alpha, "home", aurora);
    wait(MINUTE);
    await hello({ address: "10.9.9.9", port: 9 }, "home", aurora);
    wait(1000);
    await heartbeat(alpha);
    wait(2 * MINUTE);
    expect(peers()).toEqual([{ name: "Aurora", lastSeenMs: expect.closeTo(2 * MINUTE, -4) }]);
  });

  test("is not renamed by a HELLO from before the last restart at its address", async () => {
    await hello(alpha, "home", aurora, { epoch: 1 });
    await hello(alpha, "home", borealis, { epoch: 2 });
    await hello(alpha, "home", aurora, { epoch: 1 });
    expect(names()).toEqual(["Borealis"]);
  });
});

test("clients without a vessel are listed one by one while connected, then as one", async () => {
  const other = { address: "10.0.0.9", port: 1000 };
  await hello(other, "boat");
  wait(MINUTE);
  await hello(alpha, "boat");
  expect(peers()).toEqual([
    { name: "boat", lastSeenMs: 0 },
    { name: "boat", lastSeenMs: MINUTE }
  ]);
  for (let i = 0; i < 6; i++) {
    wait(MINUTE);
    await heartbeat(alpha);
  }
  // The other session has ended. It may have been this client all along.
  expect(peers()).toEqual([{ name: "boat", lastSeenMs: 0 }]);
  wait(6 * MINUTE);
  expect(peers()).toEqual([{ name: "boat", lastSeenMs: 6 * MINUTE }]);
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

test("a payload counts as accepted only when some of it could be used", async () => {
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
  const unusable = [
    " ".repeat(MAX_PARSE_PAYLOAD_SIZE + 1),
    "null",
    "[]",
    "[null]",
    // Compact: an update that decoding drops.
    '[["vessels.self",[null]]]'
  ];
  for (const text of unusable) {
    await send(text);
  }
  expect(metrics.dataPacketsReceived).toBe(unusable.length);
  expect(metrics.lastHeardAt).toBe(performance.now());
  expect(metrics.lastAcceptedAt).toBeUndefined();
  await send(
    JSON.stringify([
      { context: "vessels.self", updates: [{ values: [{ path: "navigation.trip", value: 1 }] }] }
    ])
  );
  expect(metrics.lastAcceptedAt).toBe(performance.now());
});

test("a client without a vessel never replaces boats that are known", async () => {
  const at = (n) => ({ address: `10.0.0.${n}`, port: 1000 });
  await hello(at(1), "home", aurora);
  await hello(at(2), "home", borealis);
  await hello(at(3), "home");
  expect(names()).toEqual(["Aurora", "Borealis", "home"]);
  wait(6 * MINUTE);
  expect(pipeline.getMetrics().sessions).toHaveLength(0);
  expect(names()).toEqual(["Aurora", "Borealis", "home"]);
  await hello({ ...at(3), port: 2000 }, "home");
  expect(names()).toEqual(["Aurora", "Borealis", "home"]);
});

test("a sender that gets the address of one that left does not replace it", async () => {
  await hello(alpha, "home", aurora);
  wait(6 * MINUTE);
  await hello(alpha, "other");
  wait(6 * MINUTE);
  expect(names()).toEqual(["Aurora", "other"]);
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
