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
const alpha = { address: "10.0.0.1", port: 1000 };

const aurora = { context: "vessels.urn:mrn:imo:mmsi:230000011", name: "Aurora" };
const borealis = { context: "vessels.urn:mrn:imo:mmsi:230000012", name: "Borealis" };

let elapsed;
let pipeline;
let metrics;
let send;

/** A client at an address. What it sends arrives at once. */
function client(epoch, at = alpha) {
  const builder = new PacketBuilder({
    secretKey: SECRET_KEY,
    connectionEpoch: epoch,
    initialSequence: 100
  });
  const own = {
    at,
    receive: (packet) => pipeline.receivePacket(packet, SECRET_KEY, own.at),
    helloPacket: (name, vessel) =>
      builder.buildHelloPacket({
        clientId: name,
        instanceId: name,
        ...(vessel && { vessel: encodeSenderIdentity(vessel.context, vessel.name, SECRET_KEY) })
      }),
    hello: (...sender) => own.receive(own.helloPacket(...sender)),
    heartbeatPacket: () => builder.buildHeartbeatPacket(),
    heartbeat: () => own.receive(own.heartbeatPacket()),
    dataPacket: (payload = brotliCompressSync(Buffer.from("[]"))) =>
      builder.buildDataPacket(encryptBinary(payload, SECRET_KEY), {
        compressed: true,
        encrypted: true
      })
  };
  return own;
}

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
  send = jest.fn((_buffer, _port, _address, done) => done && done(null));
  jest.spyOn(performance, "now").mockImplementation(() => 1_000_000 + elapsed);
  jest.spyOn(Date, "now").mockImplementation(() => 1_800_000_000_000 + elapsed);
  const app = { debug: jest.fn(), error: jest.fn(), handleMessage: jest.fn() };
  const state = {
    options: { secretKey: SECRET_KEY, udpPort: 12345, protocolVersion: 3, reliability: {} },
    socketUdp: { send },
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
  const boat = client(1);
  await boat.hello("alpha");
  wait(MINUTE);
  expect(peers()).toEqual([{ name: "alpha", lastSeenMs: MINUTE }]);
  await boat.heartbeat();
  expect(peers()).toEqual([{ name: "alpha", lastSeenMs: 0 }]);
  expect(metrics.lastHeardAt).toBe(performance.now());
});

test("heartbeats keep an idle sender's session", async () => {
  const boat = client(1);
  await boat.hello("alpha");
  for (let i = 0; i < 10; i++) {
    wait(MINUTE);
    await boat.heartbeat();
  }
  expect(pipeline.getMetrics().sessions).toHaveLength(1);
  expect(peers()).toEqual([{ name: "alpha", lastSeenMs: 0 }]);
});

test("they show it again when its session has ended, but a recorded one does not", async () => {
  const boat = client(1);
  await boat.hello("alpha");
  const recorded = boat.heartbeatPacket();
  await boat.receive(recorded);
  wait(6 * MINUTE);
  await boat.receive(recorded);
  expect(peers()).toEqual([]);
  await boat.heartbeat();
  expect(peers()).toEqual([{ name: "alpha", lastSeenMs: 0 }]);
});

describe("a boat that says which one it is", () => {
  const moved = { ...alpha, port: 1001 };
  const other = { address: "10.0.0.2", port: 1000 };

  test("stays known after its session ended, with the time it was last heard", async () => {
    await client(1).hello("home", aurora);
    wait(6 * MINUTE);
    expect(pipeline.getMetrics().sessions).toHaveLength(0);
    expect(peers()).toEqual([{ name: "Aurora", lastSeenMs: 6 * MINUTE }]);
    await client(2, moved).hello("home", aurora);
    expect(peers()).toEqual([{ name: "Aurora", lastSeenMs: 0 }]);
  });

  test("counts once when its address changes, and goes on in its session", async () => {
    const boat = client(1);
    await boat.hello("home", aurora);
    wait(MINUTE);
    boat.at = moved;
    await boat.hello("home", aurora);
    expect(pipeline.getMetrics().sessions).toHaveLength(1);
    expect(peers()).toEqual([{ name: "Aurora", lastSeenMs: 0 }]);
  });

  test("counts once when it restarts, and has one session", async () => {
    await client(1).hello("home", aurora);
    wait(MINUTE);
    await client(2, moved).hello("home", aurora);
    expect(pipeline.getMetrics().sessions).toMatchObject([{ address: "10.0.0.1:1001" }]);
    expect(peers()).toEqual([{ name: "Aurora", lastSeenMs: 0 }]);
  });

  test("counts once with two clients on it, which both have their session", async () => {
    await client(1).hello("home", aurora);
    wait(MINUTE);
    await client(2, moved).hello("second", aurora);
    expect(pipeline.getMetrics().sessions).toHaveLength(2);
    expect(names()).toEqual(["Aurora"]);
  });

  test("counts once when it learns its own identity while it runs", async () => {
    const boat = client(7);
    await boat.hello("home");
    expect(names()).toEqual(["home"]);
    await boat.hello("home", aurora);
    expect(names()).toEqual(["Aurora"]);
    await boat.hello("home", { ...aurora, name: "Aurora II" });
    expect(names()).toEqual(["Aurora II"]);
    // Not said again: it is still the same client.
    await boat.hello("home");
    expect(names()).toEqual(["Aurora II"]);
    wait(6 * MINUTE);
    expect(names()).toEqual(["Aurora II"]);
  });

  test("keeps its latest contact and name when an older session ends last", async () => {
    const [latest, older] = [client(2, moved), client(1, other)];
    await latest.hello("home", { ...aurora, name: "Aurora II" });
    await older.hello("second", aurora);
    wait(MINUTE);
    await latest.heartbeat();
    // Somebody else gets the address, so the session that was heard last ends first.
    elapsed += 1;
    await client(3, moved).hello("sender");
    const entry = () => peers().find((peer) => peer.name.startsWith("Aurora"));
    expect(entry()).toEqual({ name: "Aurora II", lastSeenMs: 1 });
    wait(6 * MINUTE);
    expect(peers()).toEqual([{ name: "Aurora II", lastSeenMs: 6 * MINUTE + 1 }]);
  });

  test("is told apart from others that joined with the same pairing code", async () => {
    await client(1).hello("home", aurora);
    wait(MINUTE);
    await client(2, other).hello("home", borealis);
    expect(peers()).toEqual([
      { name: "Borealis", lastSeenMs: 0 },
      { name: "Aurora", lastSeenMs: MINUTE }
    ]);
  });

  test("stays known when another client gets its address", async () => {
    await client(1).hello("home", aurora);
    wait(MINUTE);
    await client(2).hello("home", borealis);
    expect(pipeline.getMetrics().sessions).toHaveLength(1);
    expect(peers()).toEqual([
      { name: "Borealis", lastSeenMs: 0 },
      { name: "Aurora", lastSeenMs: MINUTE }
    ]);
    wait(MINUTE);
    await client(3).hello("someone");
    expect(peers()).toEqual([
      { name: "someone", lastSeenMs: 0 },
      { name: "Borealis", lastSeenMs: MINUTE },
      { name: "Aurora", lastSeenMs: 2 * MINUTE }
    ]);
  });

  test("is not touched by its own HELLO replayed from elsewhere", async () => {
    const boat = client(1);
    const recorded = boat.helloPacket("home", aurora);
    await boat.receive(recorded);
    wait(MINUTE);
    await pipeline.receivePacket(recorded, SECRET_KEY, { address: "10.9.9.9", port: 9 });
    expect(peers()).toEqual([{ name: "Aurora", lastSeenMs: MINUTE }]);
    expect(pipeline.getMetrics().sessions).toMatchObject([{ address: "10.0.0.1:1000" }]);
  });

  // Each client's epoch is its own: the boat that comes later can have the lower one.
  test.each([
    ["is still connected", MINUTE],
    ["has left", 6 * MINUTE]
  ])("gets the address of a boat that started after it and %s", async (_, later) => {
    await client(2000).hello("home", aurora);
    wait(later);
    const boat = client(1000);
    await boat.hello("home", borealis);
    await boat.heartbeat();
    expect(peers()).toEqual([
      { name: "Borealis", lastSeenMs: 0 },
      { name: "Aurora", lastSeenMs: later }
    ]);
    // That could be a late HELLO as well, so the session of the other one only expires.
    expect(pipeline.getMetrics().sessions).toHaveLength(later < 5 * MINUTE ? 2 : 1);
  });
});

test("a client that does not say which boat it is on is listed while it is connected", async () => {
  await client(1, { address: "10.0.0.9", port: 1000 }).hello("boat");
  wait(MINUTE);
  await client(2).hello("boat");
  expect(peers()).toEqual([
    { name: "boat", lastSeenMs: 0 },
    { name: "boat", lastSeenMs: MINUTE }
  ]);
  wait(6 * MINUTE);
  expect(peers()).toEqual([]);
});

test("a late HELLO from before a client knew its vessel does not rename it", async () => {
  const boat = client(7);
  const late = boat.helloPacket("home", { ...aurora, name: "Aurora I" });
  await boat.hello("home", aurora);
  await boat.receive(late);
  expect(names()).toEqual(["Aurora"]);
});

test("a returning client is named at once, by its data", async () => {
  const boat = client(1);
  await boat.hello("boat");
  await boat.receive(boat.dataPacket());
  wait(6 * MINUTE);
  expect(peers()).toEqual([]);
  await boat.receive(boat.dataPacket());
  expect(peers()).toEqual([{ name: "boat", lastSeenMs: 0 }]);
});

test("data counts as contact, a repeated packet does not", async () => {
  const boat = client(1);
  await boat.hello("home", aurora);
  const packet = boat.dataPacket();
  wait(MINUTE);
  await boat.receive(packet);
  expect(peers()[0].lastSeenMs).toBe(0);
  wait(MINUTE);
  await boat.receive(packet);
  expect(peers()[0].lastSeenMs).toBe(MINUTE);
  expect(metrics.duplicatePackets).toBe(1);
  // Nor does it start a session.
  wait(6 * MINUTE);
  await boat.receive(packet);
  expect(pipeline.getMetrics().sessions).toEqual([]);
  expect(metrics.replayedPackets).toBe(1);
});

test("a payload counts as accepted only when some of it could be used", async () => {
  const boat = client(1);
  const sendRaw = (payload) => boat.receive(boat.dataPacket(payload));
  const send = (text) => sendRaw(brotliCompressSync(Buffer.from(text)));
  await boat.hello("alpha");
  wait(MINUTE);
  await sendRaw(Buffer.from("not compressed"));
  expect(metrics.lastHeardAt).toBe(performance.now());
  expect(peers()[0].lastSeenMs).toBe(0);
  wait(MINUTE);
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
  expect(metrics.dataPacketsReceived).toBe(1 + unusable.length);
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

test("what others send does not hide a Basic client", async () => {
  const noise = Buffer.alloc(100, 7);
  for (let i = 0; i < 5 * LINK_EVENTS_KEPT; i++) {
    elapsed += 900;
    await pipeline.receivePacket(noise, SECRET_KEY, { address: "10.0.0.9", port: 9000 });
    elapsed += 100;
    const packet = encryptBinary(Buffer.from("x"), SECRET_KEY);
    await pipeline.receivePacket(packet, SECRET_KEY, alpha);
  }
  expect(recentLinkEvent(metrics, "refused-mode", MINUTE)).not.toBeNull();
});
