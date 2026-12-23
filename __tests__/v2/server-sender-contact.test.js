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
let send;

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
const dataPacket = (deltas = []) =>
  client.buildDataPacket(
    encryptBinary(brotliCompressSync(Buffer.from(JSON.stringify(deltas))), SECRET_KEY),
    { compressed: true, encrypted: true }
  );
/** The packet in which a client reports its round-trip time. */
const reportPacket = (rtt) =>
  dataPacket([
    {
      context: "vessels.self",
      updates: [
        {
          source: { label: "signalk-edge-link-client-telemetry", type: "plugin" },
          timestamp: new Date().toISOString(),
          values: [{ path: "networking.edgeLink.rtt", value: rtt }]
        }
      ]
    }
  ]);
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

  test.each([
    ["with", { epoch: 7 }],
    ["without", {}]
  ])("counts once when it learns its own identity while it runs, %s an epoch", async (_, run) => {
    await hello(alpha, "home", null, run);
    expect(names()).toEqual(["home"]);
    await hello(alpha, "home", aurora, run);
    expect(names()).toEqual(["Aurora"]);
    await hello(alpha, "home", { ...aurora, name: "Aurora II" }, run);
    expect(names()).toEqual(["Aurora II"]);
    // Not said again: it is still the same client.
    await hello(alpha, "home", null, run);
    expect(names()).toEqual(["Aurora II"]);
    wait(6 * MINUTE);
    expect(names()).toEqual(["Aurora II"]);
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

  test.each([
    ["the same epoch", { epoch: 7 }],
    ["no epoch", {}]
  ])("stays known when another boat greets from its address with %s", async (_, run) => {
    await hello(alpha, "home", aurora, run);
    wait(MINUTE);
    await hello(alpha, "home", borealis, run);
    expect(peers()).toEqual([
      { name: "Borealis", lastSeenMs: 0 },
      { name: "Aurora", lastSeenMs: MINUTE }
    ]);
  });

  test("stays known when a client before 3.0, without an epoch, gets its address", async () => {
    const first = helloPacket("home", aurora, { epoch: 7 });
    await pipeline.receivePacket(first, SECRET_KEY, alpha);
    wait(MINUTE);
    const second = helloPacket("home");
    await pipeline.receivePacket(second, SECRET_KEY, alpha);
    const both = [
      { name: "home", lastSeenMs: 0 },
      { name: "Aurora", lastSeenMs: MINUTE }
    ];
    expect(peers()).toEqual(both);
    // Copies of either say nothing about who is there now.
    await pipeline.receivePacket(first, SECRET_KEY, alpha);
    await pipeline.receivePacket(second, SECRET_KEY, alpha);
    expect(peers()).toEqual(both);
    wait(MINUTE);
    await hello(alpha, "home", aurora, { epoch: 7 });
    expect(peers()).toEqual([{ name: "Aurora", lastSeenMs: 0 }]);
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

  // Each client's epoch is its own: the boat that comes later can have the lower one.
  test.each([
    ["is still connected", MINUTE],
    ["has left", 6 * MINUTE]
  ])("gets the address of a boat that started after it and %s", async (_, later) => {
    await hello(alpha, "home", aurora, { epoch: 2000 });
    wait(later);
    await hello(alpha, "home", borealis, { epoch: 1000 });
    await heartbeat(alpha);
    expect(peers()).toEqual([
      { name: "Borealis", lastSeenMs: 0 },
      { name: "Aurora", lastSeenMs: later }
    ]);
    expect(pipeline.getMetrics().sessions).toHaveLength(1);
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

describe("a HELLO that is not the newest of its client", () => {
  const contact = () => [peers(), metrics.lastHeardAt];

  test.each([
    ["earlier in the same run", ["home", aurora, { epoch: 2 }]],
    ["before a restart", ["home", aurora, { epoch: 1 }]],
    ["another boat that was there before", ["other", borealis, { epoch: 3 }]]
  ])("changes nothing when it is from %s", async (_, sender) => {
    const old = helloPacket(...sender);
    await pipeline.receivePacket(old, SECRET_KEY, alpha);
    wait(MINUTE);
    await hello(alpha, "home", aurora, { epoch: 2 });
    wait(MINUTE);
    const before = contact();
    await pipeline.receivePacket(old, SECRET_KEY, alpha);
    expect(contact()).toEqual(before);
    expect(peers()[0]).toEqual({ name: "Aurora", lastSeenMs: MINUTE });
    expect(pipeline.getMetrics().sessions).toMatchObject([
      { clientId: "home", instanceId: "home@10.0.0.1:1000" }
    ]);
  });

  /** A HELLO without an epoch and a timestamp, as no client of ours sends. */
  const bare = (name) => {
    const packets = builder();
    jest
      .spyOn(JSON, "stringify")
      .mockReturnValueOnce(`{"clientId":"${name}","instanceId":"${name}"}`);
    return packets.buildHelloPacket({ clientId: name });
  };

  test("is accepted when it has neither an epoch nor a timestamp to judge by", async () => {
    for (const name of ["boat", "boat"]) {
      wait(6 * MINUTE);
      await pipeline.receivePacket(bare(name), SECRET_KEY, alpha);
      expect(peers()).toEqual([{ name: "boat", lastSeenMs: 0 }]);
    }
  });

  test("one that cannot be judged does not let an older one in", async () => {
    const old = helloPacket("boat");
    await pipeline.receivePacket(old, SECRET_KEY, alpha);
    await hello(alpha, "boat");
    await pipeline.receivePacket(bare("boat"), SECRET_KEY, alpha);
    wait(MINUTE);
    await pipeline.receivePacket(old, SECRET_KEY, alpha);
    expect(peers()).toEqual([{ name: "boat", lastSeenMs: MINUTE }]);
  });

  test.each([["the first"], ["a later"]])(
    "%s one from before the client knew its vessel is outdated too",
    async (which) => {
      const run = { epoch: 7 };
      if (which === "a later") {
        await hello(alpha, "home", null, run);
      }
      const late = helloPacket("home", null, run);
      await hello(alpha, "home", aurora, run);
      wait(MINUTE);
      await pipeline.receivePacket(late, SECRET_KEY, alpha);
      expect(peers()).toEqual([{ name: "Aurora", lastSeenMs: MINUTE }]);
    }
  );

  test("a boat that does not know its vessel yet can have the lower epoch", async () => {
    await hello(alpha, "home", aurora, { epoch: 2000 });
    wait(MINUTE);
    await hello(alpha, "home", null, { epoch: 1000 });
    expect(peers()).toEqual([
      { name: "home", lastSeenMs: 0 },
      { name: "Aurora", lastSeenMs: MINUTE }
    ]);
  });

  test("a copy stays outdated, however many clients were there since", async () => {
    const copy = helloPacket("home", aurora, { epoch: 100 });
    await pipeline.receivePacket(copy, SECRET_KEY, alpha);
    for (let i = 1; i <= 20; i++) {
      await hello(alpha, `other-${i}`, null, { epoch: i });
    }
    wait(MINUTE);
    const before = contact();
    await pipeline.receivePacket(copy, SECRET_KEY, alpha);
    expect(contact()).toEqual(before);
  });

  test("a restarted client whose clock was set back is not outdated", async () => {
    const early = helloPacket("home", aurora, { epoch: 2 });
    const next = helloPacket("home", aurora, { epoch: 2 });
    const before = helloPacket("home", aurora, { epoch: 1 });
    await pipeline.receivePacket(before, SECRET_KEY, alpha);
    wait(MINUTE);
    await pipeline.receivePacket(early, SECRET_KEY, alpha);
    expect(peers()).toEqual([{ name: "Aurora", lastSeenMs: 0 }]);
    // Nor are its next ones, while its clock is still behind.
    wait(MINUTE);
    await pipeline.receivePacket(next, SECRET_KEY, alpha);
    expect(peers()).toEqual([{ name: "Aurora", lastSeenMs: 0 }]);
    // Copies are.
    wait(MINUTE);
    await pipeline.receivePacket(early, SECRET_KEY, alpha);
    await pipeline.receivePacket(next, SECRET_KEY, alpha);
    await pipeline.receivePacket(before, SECRET_KEY, alpha);
    expect(peers()).toEqual([{ name: "Aurora", lastSeenMs: MINUTE }]);
  });

  test("a name taken from an outdated one can be corrected by any other", async () => {
    const copy = helloPacket("previous", borealis, { epoch: 1 });
    const own = helloPacket("boat");
    await pipeline.receivePacket(copy, SECRET_KEY, alpha);
    await hello(alpha, "boat");
    wait(6 * MINUTE);
    const left = peers().find((peer) => peer.name === "Borealis");
    // The boat returns with its clock set back, and its data comes first.
    await pipeline.receivePacket(dataPacket(), SECRET_KEY, alpha);
    await pipeline.receivePacket(copy, SECRET_KEY, alpha);
    expect(names()).toEqual(["Borealis"]);
    await pipeline.receivePacket(own, SECRET_KEY, alpha);
    // The other boat did not call in the meantime.
    expect(peers()).toEqual([{ name: "boat", lastSeenMs: 0 }, left]);
    // A current one is final.
    await hello(alpha, "boat");
    await pipeline.receivePacket(copy, SECRET_KEY, alpha);
    expect(peers()).toEqual([{ name: "boat", lastSeenMs: 0 }, left]);
  });

  test("an outdated one discards nothing", async () => {
    const copy = helloPacket("previous", borealis, { epoch: 1 });
    const own = helloPacket("boat");
    await pipeline.receivePacket(copy, SECRET_KEY, alpha);
    await hello(alpha, "boat");
    wait(6 * MINUTE);
    await pipeline.receivePacket(dataPacket(), SECRET_KEY, alpha);
    await pipeline.receivePacket(own, SECRET_KEY, alpha);
    await pipeline.receivePacket(reportPacket(40), SECRET_KEY, alpha);
    const reading = [metrics.rtt, pipeline.getMetrics().telemetryOwner];
    expect(reading).toEqual([40, "10.0.0.1:1000"]);
    // Data that is being read when the copy arrives is kept too.
    const accepted = metrics.dataPacketsReceived;
    const data = pipeline.receivePacket(dataPacket(), SECRET_KEY, alpha);
    await pipeline.receivePacket(copy, SECRET_KEY, alpha);
    await data;
    expect(metrics.dataPacketsReceived).toBe(accepted + 1);
    expect([metrics.rtt, pipeline.getMetrics().telemetryOwner]).toEqual(reading);
    await pipeline.receivePacket(own, SECRET_KEY, alpha);
    expect(peers()[0]).toEqual({ name: "boat", lastSeenMs: 0, rtt: 40 });
  });

  test("a boat named only by an outdated one was not heard", async () => {
    const copy = helloPacket("home", aurora, { epoch: 1 });
    await pipeline.receivePacket(copy, SECRET_KEY, alpha);
    wait(6 * MINUTE);
    await pipeline.receivePacket(dataPacket(), SECRET_KEY, alpha);
    await pipeline.receivePacket(copy, SECRET_KEY, alpha);
    wait(6 * MINUTE);
    expect(peers()).toEqual([{ name: "Aurora", lastSeenMs: 12 * MINUTE }]);
  });

  // Clients before 4.4 use their clock as it is, also after it was set back.
  test("still names the client of a session that only DATA has created", async () => {
    const old = helloPacket("boat");
    await hello(alpha, "boat");
    wait(6 * MINUTE);
    expect(pipeline.getMetrics().sessions).toEqual([]);
    await pipeline.receivePacket(dataPacket(), SECRET_KEY, alpha);
    expect(peers()).toEqual([{ name: null, lastSeenMs: 0 }]);
    wait(MINUTE);
    send.mockClear();
    await pipeline.receivePacket(old, SECRET_KEY, alpha);
    // It says who is there, but not that they are there now.
    expect(peers()).toEqual([{ name: "boat", lastSeenMs: MINUTE }]);
    expect(send).toHaveBeenCalledTimes(1);
    send.mockClear();
    await pipeline.receivePacket(old, SECRET_KEY, alpha);
    expect(send).not.toHaveBeenCalled();
  });

  test("does not bring back a client whose session has ended", async () => {
    const packet = helloPacket("home", aurora, { epoch: 1 });
    await pipeline.receivePacket(packet, SECRET_KEY, alpha);
    wait(6 * MINUTE);
    send.mockClear();
    await pipeline.receivePacket(packet, SECRET_KEY, alpha);
    expect(peers()).toEqual([{ name: "Aurora", lastSeenMs: 6 * MINUTE }]);
    expect(pipeline.getMetrics().sessions).toEqual([]);
    expect(send).not.toHaveBeenCalled();
  });
});

test("data counts as contact, a repeated packet does not", async () => {
  await hello(alpha, "home", aurora);
  const packet = dataPacket();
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
