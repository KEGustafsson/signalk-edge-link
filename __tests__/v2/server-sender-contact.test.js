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
let client;
let pipeline;
let metrics;

const builder = () =>
  new PacketBuilder({
    protocolVersion: 3,
    secretKey: SECRET_KEY,
    initialSequence: 100,
    authenticatedHeaders: true
  });
const helloPacket = (name, vessel, more) =>
  client.buildHelloPacket({
    clientId: name,
    instanceId: name,
    ...more,
    ...(vessel && { vessel: encodeSenderIdentity(vessel.context, vessel.name, SECRET_KEY) })
  });
const hello = (rinfo, ...sender) =>
  pipeline.receivePacket(helloPacket(...sender), SECRET_KEY, rinfo);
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
  client = builder();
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
  const other = { address: "10.0.0.2", port: 1000 };

  test("stays known after its session ended, with the time it was last heard", async () => {
    await hello(alpha, "home", aurora);
    wait(6 * MINUTE);
    expect(pipeline.getMetrics().sessions).toHaveLength(0);
    expect(peers()).toEqual([{ name: "Aurora", lastSeenMs: 6 * MINUTE }]);
    await hello(moved, "home", aurora);
    expect(peers()).toEqual([{ name: "Aurora", lastSeenMs: 0 }]);
  });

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
  });

  test("counts once when its connection is renamed", async () => {
    await hello(alpha, "home", aurora);
    await hello(moved, "home-renamed", aurora);
    expect(names()).toEqual(["Aurora"]);
  });

  test("counts once when it learns or changes its own identity while it runs", async () => {
    const run = { epoch: 7 };
    await hello(alpha, "home", null, run);
    expect(names()).toEqual(["home"]);
    await hello(alpha, "home", borealis, run);
    expect(names()).toEqual(["Borealis"]);
    await hello(alpha, "home", aurora, run);
    expect(names()).toEqual(["Aurora"]);
    wait(6 * MINUTE);
    expect(names()).toEqual(["Aurora"]);
  });

  test("keeps its latest contact and name when an older session ends last", async () => {
    // Heard last at `moved`, whose session ends first because it makes room.
    await hello(moved, "home", { ...aurora, name: "Aurora II" });
    await hello(other, "home", aurora);
    wait(MINUTE);
    await heartbeat(moved);
    for (let i = 1; i <= MAX_SESSIONS_PER_IP; i++) {
      elapsed += 1;
      await hello({ ...alpha, port: 2000 + i }, `sender-${i}`);
    }
    const entry = () => peers().find((peer) => peer.name.startsWith("Aurora"));
    expect(entry()).toEqual({ name: "Aurora II", lastSeenMs: MAX_SESSIONS_PER_IP });
    wait(6 * MINUTE);
    expect(peers()).toEqual([{ name: "Aurora II", lastSeenMs: 6 * MINUTE + MAX_SESSIONS_PER_IP }]);
  });

  test("is told apart from others that joined with the same pairing code", async () => {
    await hello(alpha, "home", aurora);
    wait(MINUTE);
    await hello(other, "home", borealis);
    expect(peers()).toEqual([
      { name: "Borealis", lastSeenMs: 0 },
      { name: "Aurora", lastSeenMs: MINUTE }
    ]);
  });

  test("stays known when another client gets its address", async () => {
    await hello(alpha, "home", aurora, { epoch: 1 });
    wait(MINUTE);
    await hello(alpha, "home", borealis, { epoch: 2 });
    expect(peers()).toEqual([
      { name: "Borealis", lastSeenMs: 0 },
      { name: "Aurora", lastSeenMs: MINUTE }
    ]);
    wait(MINUTE);
    await hello(alpha, "someone", null, { epoch: 3 });
    expect(peers()).toEqual([
      { name: "someone", lastSeenMs: 0 },
      { name: "Borealis", lastSeenMs: MINUTE },
      { name: "Aurora", lastSeenMs: 2 * MINUTE }
    ]);
  });

  test("is not hidden by its own HELLO replayed from elsewhere", async () => {
    await hello(alpha, "home", aurora);
    wait(MINUTE);
    await hello({ address: "10.9.9.9", port: 9 }, "home", aurora);
    wait(MINUTE);
    await heartbeat(alpha);
    expect(peers()).toEqual([{ name: "Aurora", lastSeenMs: 0 }]);
  });

  test("is not renamed by a HELLO from before the last restart at its address", async () => {
    await hello(alpha, "home", aurora, { epoch: 1 });
    await hello(alpha, "home", borealis, { epoch: 2 });
    await hello(alpha, "home", aurora, { epoch: 1 });
    expect(peers()[0]).toEqual({ name: "Borealis", lastSeenMs: 0 });
    expect(names()).toEqual(["Aurora", "Borealis"]);
  });
});

test("a client that does not say which boat it is on is listed while it is connected", async () => {
  await hello({ address: "10.0.0.9", port: 1000 }, "boat");
  wait(MINUTE);
  await hello(alpha, "boat");
  expect(peers()).toEqual([
    { name: "boat", lastSeenMs: 0 },
    { name: "boat", lastSeenMs: MINUTE }
  ]);
  wait(6 * MINUTE);
  expect(peers()).toEqual([]);
});

describe("a HELLO that is not the newest from its address", () => {
  const contact = () => [peers(), metrics.lastHeardAt];

  test.each([
    ["repeated", { epoch: 2 }],
    ["from before a restart", { epoch: 1 }]
  ])("does not count as contact when it is %s", async (_, run) => {
    const old = helloPacket("home", aurora, run);
    await pipeline.receivePacket(old, SECRET_KEY, alpha);
    await hello(alpha, "home", aurora, { epoch: 2 });
    wait(MINUTE);
    const before = contact();
    await pipeline.receivePacket(old, SECRET_KEY, alpha);
    expect(contact()).toEqual(before);
    expect(peers()).toEqual([{ name: "Aurora", lastSeenMs: MINUTE }]);
  });

  test("does not bring back a client whose session has ended", async () => {
    const packet = helloPacket("home", aurora, { epoch: 1 });
    await pipeline.receivePacket(packet, SECRET_KEY, alpha);
    wait(6 * MINUTE);
    await pipeline.receivePacket(packet, SECRET_KEY, alpha);
    expect(peers()).toEqual([{ name: "Aurora", lastSeenMs: 6 * MINUTE }]);
  });
});

test("data counts as contact, a repeated packet does not", async () => {
  await hello(alpha, "home", aurora);
  const packet = builder().buildDataPacket(
    encryptBinary(brotliCompressSync(Buffer.from("[]")), SECRET_KEY),
    {
      compressed: true,
      encrypted: true
    }
  );
  wait(MINUTE);
  await pipeline.receivePacket(packet, SECRET_KEY, alpha);
  expect(peers()[0].lastSeenMs).toBe(0);
  wait(MINUTE);
  await pipeline.receivePacket(packet, SECRET_KEY, alpha);
  expect(peers()[0].lastSeenMs).toBe(MINUTE);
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
