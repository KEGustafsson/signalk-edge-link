"use strict";

/**
 * Fleet sharing hardening (protocol-v3-spec §15): regression tests for the
 * server fleet sender and client receiver, driven through one server context
 * with a mocked clock so rate and ordering checks do not depend on CI speed.
 */

const {
  createServerContext,
  isReplaced
} = require("../../src/transport/pipeline/reliable-server/context");
const {
  identify,
  noteData,
  runOfData,
  runOfHello
} = require("../../src/transport/pipeline/reliable-server/runs");
const {
  expireIdleSessions,
  removeSession,
  sessionOf
} = require("../../src/transport/pipeline/reliable-server/sessions");
const {
  createSessionState,
  fleetOriginRejected,
  onFleetDelta,
  queueJoinSnapshots,
  releaseVessels,
  requeuePending
} = require("../../src/transport/pipeline/reliable-server/fleet");
const {
  fleetTick,
  startFleet,
  stopFleet
} = require("../../src/transport/pipeline/reliable-server/fleet-sender");
const { receivePacket } = require("../../src/transport/pipeline/reliable-server/receive");
const {
  handleFleetAck,
  handleFleetNak
} = require("../../src/transport/pipeline/reliable-server/fleet-recovery");
const { handleFleetHello } = require("../../src/transport/pipeline/reliable-server/fleet-hello");
const { encodeFleetIdentity } = require("../../src/codec/fleet-identity");
const {
  FLEET_CAPABILITY,
  FLEET_MAX_RETRANSMITS,
  MAX_CLIENT_SESSIONS
} = require("../../src/foundation/constants");
const { PacketBuilder, PacketParser, PacketType } = require("../../src/codec/packet-codec");
const { decodeFleetPayload } = require("../../src/codec/fleet-payload");
const { makeMetricsApi } = require("../helpers/metrics-fixture");

const { brotliCompressSync } = require("node:zlib");
const { encryptBinary } = require("../../src/codec/crypto");

const secretKey = "12345678901234567890123456789012";

/** The session of a client that the server does not know, as its first DATA starts it. */
const sessionAt = (ctx, place) => sessionOf(ctx, runOfData(ctx, place, 1));

/** The run of a client that has said hello. */
const greet = (ctx, place, order, sender = null) => {
  const run = runOfHello(ctx, place, { order, sequence: 1, resync: false });
  identify(ctx, run, { clientId: null, sourceClientInstanceId: null, sender });
  return run;
};

/** A server context with one accepted fleet session and a captured socket. */
function makeServer(
  fleetSharing,
  { confirmed = true, serverMmsi = "999000000", options = {} } = {}
) {
  const packets = [];
  const app = {
    debug: () => {},
    error: () => {},
    getSelfPath: (path) => (path === "mmsi" ? serverMmsi : undefined)
  };
  const state = {
    options: {
      secretKey,
      protocolVersion: 3,
      fleetSharing: { enabled: true, ...fleetSharing },
      ...options
    },
    socketUdp: {
      send: (pkt, _port, _address, cb) => {
        packets.push(Buffer.from(pkt));
        cb(null);
      }
    }
  };
  const ctx = createServerContext({ app, state, metricsApi: makeMetricsApi() });
  const session = sessionAt(ctx, { address: "10.0.0.1", port: 1 });
  session.fleet = createSessionState(ctx, { self: "vessels.me", nonce: "0123456789abcdef" });
  // Unless a test says otherwise, the client has already confirmed the
  // stream with a FLEET_ACK (§15.4).
  session.fleet.confirmed = confirmed;
  ctx.fleet.members.set("vessels.me", session.key);
  return { ctx, session, packets };
}

/** Decode every distinct FLEET_DATA packet into its deltas. */
async function decodeAll(packets) {
  const parser = new PacketParser({ secretKey });
  const seen = new Set();
  const deltas = [];
  for (const pkt of packets) {
    const parsed = parser.parseHeader(pkt, { epoch: 0 });
    if (parsed.type !== PacketType.FLEET_DATA || seen.has(parsed.sequence)) {
      continue;
    }
    seen.add(parsed.sequence);
    const { encrypted } = parser.parseFleetDataPayload(parsed.payload);
    deltas.push(
      ...(await decodeFleetPayload(
        encrypted,
        { messagepack: false, pathDictionary: false },
        { secretKey }
      ))
    );
  }
  return deltas;
}

describe("fleet sender ordering", () => {
  let now;
  let clock;

  beforeEach(() => {
    now = 1_000_000;
    clock = jest.spyOn(Date, "now").mockImplementation(() => now);
  });

  afterEach(() => {
    clock.mockRestore();
  });

  test("under a saturated budget every path is still sent, oldest-waiting first", async () => {
    const { ctx, session, packets } = makeServer({ scope: "all", maxBytesPerSec: 512 });
    const targets = 200;
    for (let tick = 0; tick < 60; tick++) {
      for (let i = 0; i < targets; i++) {
        onFleetDelta(ctx, {
          context: `vessels.t${i}`,
          updates: [
            {
              $source: "ais",
              timestamp: new Date(now).toISOString(),
              values: [{ path: "navigation.speedOverGround", value: tick + i / 1000 }]
            }
          ]
        });
      }
      session.lastPacketTime = now;
      await fleetTick(ctx);
      // A perfect link: the client acknowledges everything sent so far.
      session.fleet.retransmitQueue.acknowledge((session.fleet.nextSeq - 1) >>> 0);
      now += 1000;
    }
    const sent = new Map();
    for (const delta of await decodeAll(packets)) {
      sent.set(delta.context, (sent.get(delta.context) ?? 0) + 1);
    }
    // More updates than the budget carries, so pacing had to choose.
    expect(ctx.metrics.fleet.rateLimitedFlushes).toBeGreaterThan(0);
    const counts = Array.from({ length: targets }, (_, i) => sent.get(`vessels.t${i}`) ?? 0);
    expect(Math.min(...counts)).toBeGreaterThan(0);
  });
});

/** A fleet HELLO `info` object as the client builds it. */
function fleetHelloInfo(self, timestamp) {
  return {
    capabilities: [FLEET_CAPABILITY],
    fleet: encodeFleetIdentity({ self, nonce: "fedcba9876543210" }, secretKey),
    timestamp
  };
}

/** A fleet HELLO `info` with an explicit epoch and timestamp. */
function fleetHelloInfoAt(epoch, timestamp, self = "vessels.me") {
  return { ...fleetHelloInfo(self, timestamp), epoch };
}

/** Queue one value per context for every session. */
function enqueueValues(ctx, count, at) {
  for (let i = 0; i < count; i++) {
    onFleetDelta(ctx, {
      context: `vessels.v${i}`,
      updates: [
        {
          $source: "gps",
          timestamp: new Date(at).toISOString(),
          values: [{ path: "navigation.speedOverGround", value: i, extra: "x".repeat(40) }]
        }
      ]
    });
  }
}

/** FLEET_DATA packets sent: distinct sequences, and every send including retransmits. */
function fleetDataSent(packets) {
  const parser = new PacketParser({ secretKey });
  const data = packets
    .map((pkt) => parser.parseHeader(pkt, { epoch: 0 }))
    .filter((parsed) => parsed.type === PacketType.FLEET_DATA);
  return { distinct: new Set(data.map((parsed) => parsed.sequence)).size, sends: data.length };
}

describe("fleet coalescing", () => {
  test("a value replaced while it waits is sent only in its newest form", async () => {
    const { ctx, packets } = makeServer({ scope: "all" });
    for (const value of [1, 2, 3]) {
      onFleetDelta(ctx, {
        context: "vessels.other",
        updates: [
          {
            $source: "gps",
            timestamp: new Date(Date.now() + value).toISOString(),
            values: [{ path: "navigation.speedOverGround", value }]
          }
        ]
      });
    }
    await fleetTick(ctx);
    const values = (await decodeAll(packets)).flatMap((d) => d.updates.flatMap((u) => u.values));
    expect(values.map((v) => v.value)).toEqual([3]);
  });

  test("values put back after a deferred send go to the head of the queue", () => {
    const { ctx, session } = makeServer({ scope: "all" });
    enqueueValues(ctx, 3, Date.now());
    const pending = session.fleet.pending;
    const [first, second, third] = [...pending.values()];
    // The sender took the first two, could not send them, and puts them back
    // while the third waited.
    pending.delete([...pending.keys()][0]);
    pending.delete([...pending.keys()][0]);
    requeuePending(session.fleet, [first, second]);
    expect([...session.fleet.pending.values()]).toEqual([first, second, third]);
  });
});

describe("fleet HELLO hardening", () => {
  test("a replayed HELLO without a fleet request cannot take a member out of the fleet", () => {
    const { ctx, session } = makeServer({});
    session.fleet.lastHello = { epoch: 100, ts: 5000 };
    // Captured earlier, before the client asked for fleet sharing.
    handleFleetHello(ctx, session, { epoch: 100, timestamp: 4000 }, false);
    expect(session.fleet).not.toBeNull();
    expect(ctx.fleet.members.get("vessels.me")).toBe(session.key);
    expect(ctx.metrics.fleet.replayedHellos).toBe(1);
    // A garbled identity in an old HELLO is ignored the same way.
    handleFleetHello(
      ctx,
      session,
      { capabilities: [FLEET_CAPABILITY], fleet: "not-an-identity", epoch: 100, timestamp: 4500 },
      false
    );
    expect(session.fleet).not.toBeNull();
    expect(ctx.metrics.fleet.identityRejected).toBe(0);
    // A newer HELLO without the request is the client turning sharing off.
    handleFleetHello(ctx, session, { epoch: 100, timestamp: 6000 }, false);
    expect(session.fleet).toBeNull();
    expect(ctx.fleet.members.has("vessels.me")).toBe(false);
  });

  test("a client restarted with its clock set back is accepted by its higher epoch", () => {
    const { ctx, session } = makeServer({});
    session.fleet.lastHello = { epoch: 100, ts: 5000 };
    // The epoch is persisted and raised on every restart; the clock is not.
    handleFleetHello(ctx, session, fleetHelloInfoAt(101, 1000));
    expect(ctx.metrics.fleet.replayedHellos).toBe(0);
    expect(session.fleet.lastHello).toEqual({ epoch: 101, ts: 1000 });
    // A HELLO captured in the previous run stays a replay.
    handleFleetHello(ctx, session, fleetHelloInfoAt(100, 9000));
    expect(ctx.metrics.fleet.replayedHellos).toBe(1);
    expect(session.fleet.lastHello).toEqual({ epoch: 101, ts: 1000 });
  });

  test("a restarted vessel on a new port takes over from its stale session by epoch", () => {
    const { ctx, session } = makeServer({});
    ctx.fleet.helloMarks.set("vessels.me", { epoch: 100, ts: 5000 });
    const restarted = sessionAt(ctx, { address: "10.0.0.1", port: 2 });
    // A replay of the old run from the new port is refused...
    handleFleetHello(ctx, restarted, fleetHelloInfoAt(100, 4000, "vessels.me"));
    expect(ctx.fleet.members.get("vessels.me")).toBe(session.key);
    expect(ctx.metrics.fleet.replayedHellos).toBe(1);
    // ...the restarted run, clock behind, is not.
    handleFleetHello(ctx, restarted, fleetHelloInfoAt(101, 1000, "vessels.me"));
    expect(ctx.fleet.members.get("vessels.me")).toBe(restarted.key);
  });

  test("an older HELLO does not keep out the values of the vessel's newest run", () => {
    const { ctx, session } = makeServer({});
    const accept = (place, order, vessel = "vessels.me") => {
      const run = greet(ctx, place, order);
      handleFleetHello(ctx, sessionOf(ctx, run), fleetHelloInfoAt(order.epoch, order.ts, vessel));
      return run;
    };
    removeSession(ctx, session.key);
    const newest = accept({ address: "10.0.0.2", port: 2 }, { epoch: 101, ts: 1000 });
    removeSession(ctx, newest.key);
    // With no member there, somebody can still make one with a recorded HELLO.
    const old = accept({ address: "10.0.0.3", port: 3 }, { epoch: 100, ts: 4000 });
    expect(ctx.fleet.members.get("vessels.me")).toBe(old.key);

    const other = accept({ address: "10.0.0.4", port: 4 }, { epoch: 102, ts: 1 }, "vessels.you");
    const isRejected = (run) =>
      fleetOriginRejected(ctx, { context: "vessels.me", updates: [] }, sessionOf(ctx, run));
    expect([isRejected(newest), isRejected(other)]).toEqual([false, true]);
    // The other way round it is kept out.
    accept({ address: "10.0.0.5", port: 5 }, { epoch: 103, ts: 1 });
    expect(isRejected(newest)).toBe(true);
  });

  test("a client cannot declare the server's own vessel", () => {
    const { ctx } = makeServer({}, { serverMmsi: "999000999" });
    const other = sessionAt(ctx, { address: "10.0.0.2", port: 2 });
    handleFleetHello(ctx, other, fleetHelloInfo("vessels.urn:mrn:imo:mmsi:999000999", 1000), false);
    expect(other.fleet).toBeNull();
    expect(ctx.fleet.members.has("vessels.urn:mrn:imo:mmsi:999000999")).toBe(false);
    expect(ctx.metrics.fleet.identityRejected).toBe(1);
  });

  test("a newer HELLO on the same stream applies its requested rate", async () => {
    const { ctx, session, packets } = makeServer({ maxBytesPerSec: 8192 });
    const stream = session.fleet.stream;
    const helloAsking = (maxBytesPerSec, timestamp) => ({
      capabilities: [FLEET_CAPABILITY],
      fleet: encodeFleetIdentity(
        { self: "vessels.me", nonce: "fedcba9876543210", maxBytesPerSec },
        secretKey
      ),
      epoch: 1,
      timestamp
    });
    handleFleetHello(ctx, session, helloAsking(4096, 1000), false);
    handleFleetHello(ctx, session, helloAsking(1024, 2000), false);
    await new Promise((resolve) => setImmediate(resolve));
    expect(session.fleet.stream).toBe(stream);
    expect(session.fleet.bytesPerSec).toBe(1024);
    const parser = new PacketParser({ secretKey });
    const acks = packets
      .map((pkt) => parser.parseHeader(pkt, { epoch: 0 }))
      .filter((parsed) => parsed.type === PacketType.HELLO_ACK)
      .map((parsed) => JSON.parse(parsed.payload.toString()));
    expect(acks.at(-1).fleet).toEqual({ stream, maxBytesPerSec: 1024 });
  });

  test("refusing the server's own vessel answers, so the client reports declined", async () => {
    const { ctx, packets } = makeServer({}, { serverMmsi: "999000999" });
    const other = sessionAt(ctx, { address: "10.0.0.2", port: 2 });
    handleFleetHello(ctx, other, fleetHelloInfo("vessels.urn:mrn:imo:mmsi:999000999", 1000), false);
    await new Promise((resolve) => setImmediate(resolve));
    const parser = new PacketParser({ secretKey });
    const acks = packets
      .map((pkt) => parser.parseHeader(pkt, { epoch: 0 }))
      .filter((parsed) => parsed.type === PacketType.HELLO_ACK)
      .map((parsed) => JSON.parse(parsed.payload.toString()));
    expect(acks).toHaveLength(1);
    expect(acks[0].accepted).not.toContain(FLEET_CAPABILITY);
  });
});

describe("fleet return routability", () => {
  let now;
  let clock;

  beforeEach(() => {
    now = 2_000_000;
    clock = jest.spyOn(Date, "now").mockImplementation(() => now);
  });

  afterEach(() => {
    clock.mockRestore();
  });

  test("a session sends one FLEET_DATA until the client confirms its stream", async () => {
    const { ctx, session, packets } = makeServer({ scope: "all" }, { confirmed: false });
    enqueueValues(ctx, 200, now);
    // Long enough for the one packet to use up its retransmits and be
    // abandoned: that must not let a second one out.
    for (let tick = 0; tick < 15; tick++) {
      session.lastPacketTime = now;
      await fleetTick(ctx);
      now += 1000;
    }
    expect(session.fleet.retransmitQueue.getSize()).toBe(0);
    // A HELLO replayed with a spoofed source gets one packet and at most its
    // retransmits, not a stream.
    const held = fleetDataSent(packets);
    expect(held.distinct).toBe(1);
    expect(held.sends).toBeLessThanOrEqual(1 + FLEET_MAX_RETRANSMITS);
    // Once a keepalive interval has passed, one more packet may go, so a
    // real client whose first packet was lost is not stalled for good.
    for (let tick = 0; tick < 7; tick++) {
      session.lastPacketTime = now;
      await fleetTick(ctx);
      now += 1000;
    }
    expect(fleetDataSent(packets).distinct).toBe(2);
    expect(session.fleet.pending.size).toBeGreaterThan(0);
    // FLEET_ACK(stream, 0xFFFFFFFF), as a client sends on adopting the stream.
    const ack = ctx.packetParser.parseHeader(
      ctx.packetBuilder.buildFleetAckPacket(session.fleet.stream, 0xffffffff),
      { epoch: 0 }
    );
    handleFleetAck(ctx, ack, { address: session.address, port: session.port });
    expect(session.fleet.confirmed).toBe(true);
    session.lastPacketTime = now;
    await fleetTick(ctx);
    expect(fleetDataSent(packets).distinct).toBeGreaterThan(2);
  });

  test("an ACK for another stream does not confirm the session", () => {
    const { ctx, session } = makeServer({}, { confirmed: false });
    const ack = ctx.packetParser.parseHeader(
      ctx.packetBuilder.buildFleetAckPacket((session.fleet.stream + 1) >>> 0, 0xffffffff),
      { epoch: 0 }
    );
    handleFleetAck(ctx, ack, { address: session.address, port: session.port });
    expect(session.fleet.confirmed).toBe(false);
    expect(ctx.metrics.fleet.staleStreamPackets).toBe(1);
  });
});

describe.each([
  ["does not ask for the fleet", {}],
  ["asks for it with an identity that cannot be read", { capabilities: [FLEET_CAPABILITY] }]
])("a client whose HELLO %s", (_, info) => {
  test.each([
    ["", 1],
    [" after a restart", 2]
  ])("leaves it%s", (_when, epoch) => {
    const { ctx } = makeServer({});
    const place = { address: "10.0.0.2", port: 2 };
    const member = sessionOf(ctx, greet(ctx, place, { epoch: 1, ts: 1000 }));
    member.fleet = createSessionState(ctx, { self: "vessels.us", nonce: "0123456789abcdef" });
    ctx.fleet.members.set("vessels.us", member.key);
    const session = sessionOf(ctx, greet(ctx, place, { epoch, ts: 2000 }));
    handleFleetHello(ctx, session, { ...info, epoch, timestamp: 2000 });
    expect(member.fleet).toBeNull();
    expect([...ctx.fleet.members.keys()]).toEqual(["vessels.me"]);
  });
});

describe("two clients have said hello from one address", () => {
  const place = { address: "10.0.0.2", port: 2 };
  /** The second one has replaced the first one. */
  const start = (options) => {
    const { ctx, packets } = makeServer({ scope: "all" }, { options });
    const sessions = [1, 2].map((epoch) => {
      const session = sessionOf(ctx, greet(ctx, place, { epoch, ts: epoch * 1000 }));
      const identity = { self: `vessels.${epoch}`, nonce: "0123456789abcdef" };
      session.fleet = createSessionState(ctx, identity);
      session.lastPacketTime = 1000;
      return session;
    });
    return { ctx, sessions, packets };
  };
  const bound = { epochBoundAuth: true, authenticatedHeaders: true };
  const builderOf = (connectionEpoch) =>
    new PacketBuilder({ protocolVersion: 3, secretKey, ...bound, connectionEpoch });
  const ackOf = (ctx, { fleet }) =>
    ctx.packetParser.parseHeader(ctx.packetBuilder.buildFleetAckPacket(fleet.stream, 0xffffffff), {
      epoch: 0
    });

  test("a FLEET_ACK is for the one whose stream it names", () => {
    const { ctx, sessions } = start();
    handleFleetAck(ctx, ackOf(ctx, sessions[0]), place);
    expect(sessions.map(({ fleet }) => fleet.confirmed)).toEqual([true, false]);
    expect(ctx.metrics.fleet.staleStreamPackets).toBe(0);
  });

  test.each([
    ["FLEET_ACK", (builder, stream) => builder.buildFleetAckPacket(stream, 0xffffffff)],
    ["FLEET_NAK", (builder, stream) => builder.buildFleetNakPacket(stream, [0])]
  ])("a %s bound to an epoch counts only for the stream of its client", async (_, build) => {
    const { ctx, sessions } = start(bound);
    for (const { fleet } of sessions) {
      await receivePacket(ctx, build(builderOf(2), fleet.stream), secretKey, place);
    }
    expect(sessions.map(({ fleet }) => fleet.confirmed)).toEqual([false, true]);
    expect(ctx.metrics.fleet.staleStreamPackets).toBe(1);
  });

  test.each([
    ["FLEET_ACK", (builder, { fleet }) => builder.buildFleetAckPacket(fleet.stream, 0xffffffff)],
    ["FLEET_NAK", (builder, { fleet }) => builder.buildFleetNakPacket(fleet.stream, [0])],
    ["HEARTBEAT", (builder) => builder.buildHeartbeatPacket()]
  ])("a %s of the one that has left does not keep its session", async (_, build) => {
    const { ctx, sessions } = start(bound);
    const isKept = async (index) => {
      const packet = build(builderOf(index + 1), sessions[index]);
      await receivePacket(ctx, packet, secretKey, place);
      return sessions[index].lastPacketTime > 1000;
    };
    expect([await isKept(0), await isKept(1)]).toEqual([false, true]);
  });

  test("a HEARTBEAT of one without fleet sharing keeps its session, though it was replaced", async () => {
    const { ctx, sessions } = start(bound);
    sessions[0].fleet = null;
    await receivePacket(ctx, builderOf(1).buildHeartbeatPacket(), secretKey, place);
    expect(sessions[0].lastPacketTime).toBeGreaterThan(1000);
  });

  const leaf = { value: 1, $source: "s", timestamp: new Date().toISOString() };
  const update = { $source: "s", timestamp: leaf.timestamp, values: [{ path: "a", value: 1 }] };
  test.each([
    ["another vessel has joined", (ctx, joined) => queueJoinSnapshots(ctx, joined, "vessels.2")],
    ["the server has a new socket", (ctx) => [startFleet, stopFleet].forEach((step) => step(ctx))],
    ["they change", (ctx) => onFleetDelta(ctx, { context: "vessels.2", updates: [update] })]
  ])("the first one gets the values when it is back if %s meanwhile", async (_, happen) => {
    const { ctx, sessions, packets } = start();
    const [first, second] = sessions;
    ctx.app.signalk = { retrieve: () => ({ vessels: { 2: { a: leaf } } }) };
    first.fleet.confirmed = true;
    happen(ctx, second);
    greet(ctx, place, { epoch: 1, ts: 3000 });
    await fleetTick(ctx);
    const isForFirst = (packet) =>
      ctx.packetParser.parseHeader(packet, { epoch: 0 }).payload.readUInt32BE(0) ===
      first.fleet.stream;
    const deltas = await decodeAll(packets.filter(isForFirst));
    expect(deltas).toMatchObject([
      { context: "vessels.2", updates: [{ values: [{ path: "a", value: 1 }] }] }
    ]);
  });
});

test.each([
  ["counts when it comes again and is allowed by then", ["vessels.me"], [0, 1, 1]],
  ["does not count again if a part of it has", ["vessels.me", "vessels.other"], [1, 1, 1]]
])("metadata that was refused %s", async (_, contexts, counts) => {
  const { ctx } = makeServer();
  ctx.app.handleMessage = jest.fn();
  const entries = contexts.map((context) => ({ context, path: "a", meta: { units: "m" } }));
  const envelope = { v: 1, kind: "snapshot", seq: 1, idx: 0, total: 1, entries };
  const content = brotliCompressSync(Buffer.from(JSON.stringify(envelope)));
  const packet = ctx.packetBuilder.buildMetadataPacket(encryptBinary(content, secretKey), {
    compressed: true,
    encrypted: true
  });
  for (const [i, count] of counts.entries()) {
    // A copy can come from anywhere.
    await receivePacket(ctx, packet, secretKey, { address: "10.0.0.2", port: 2 + i });
    expect(ctx.app.handleMessage).toHaveBeenCalledTimes(count);
    ctx.fleet.members.delete("vessels.me");
  }
  expect(ctx.metrics.fleet.originDrops).toBe(1);
  // It starts no session: only that of the member is there.
  expect(ctx.clientSessions.size).toBe(1);
});

const HERE = { address: "10.0.0.2", port: 2 };
const ELSEWHERE = { address: "10.0.0.3", port: 3 };
const NEWER = { epoch: 3, ts: 3000 };
const OLDER = { epoch: 1, ts: 1000 };
const on = (context) => ({ identity: { sender: { vessel: { context } } } });

test.each([
  ["it has not said hello, and is where the owner is", HERE, {}, false],
  ["it has not said hello, and is elsewhere", ELSEWHERE, {}, true],
  ["it does not say its vessel, and is there", HERE, { lastHello: NEWER }, false],
  ["it does not say its vessel, and did so before the owner", HERE, { lastHello: OLDER }, true],
  ["it is on the vessel", HERE, { lastHello: NEWER, ...on("vessels.us") }, false],
  [
    "it is on the vessel, but elsewhere",
    ELSEWHERE,
    { lastHello: NEWER, ...on("vessels.us") },
    true
  ],
  ["it is on another vessel", HERE, { lastHello: NEWER, ...on("vessels.you") }, true],
  ["the fleet has it for it", ELSEWHERE, { lastHello: NEWER, vessel: "vessels.us" }, false],
  ["the fleet had it before", HERE, { lastHello: OLDER, vessel: "vessels.us" }, true],
  ["the fleet has it for another one", HERE, { lastHello: NEWER, vessel: "vessels.you" }, true],
  [
    "the fleet had it for it, but it is on another one now",
    HERE,
    { lastHello: NEWER, vessel: "vessels.us", ...on("vessels.you") },
    true
  ],
  [
    "the fleet had it for another one, but it is on the vessel now",
    HERE,
    { lastHello: NEWER, vessel: "vessels.you", ...on("vessels.us") },
    false
  ]
])("what a client sends for the vessel of a member: %s", (_, place, sender, isRejected) => {
  const { ctx } = makeServer({});
  const owner = greet(ctx, HERE, { epoch: 2, ts: 2000 });
  sessionOf(ctx, owner);
  ctx.fleet.members.set("vessels.us", owner.key);
  const run = Object.assign(greet(ctx, place, NEWER), { lastHello: null, ...sender });
  const reject = () => fleetOriginRejected(ctx, { context: "vessels.us", updates: [] }, run);
  expect(reject()).toBe(isRejected);
  // The session of the owner can just have made room for that of the other one.
  removeSession(ctx, owner.key);
  expect(reject()).toBe(isRejected);
  expect(ctx.metrics.fleet.originDrops).toBe(isRejected ? 2 : 0);
});

test.each([
  ["has expired", (ctx) => expireIdleSessions(ctx)],
  ["had to make room for another one", (ctx, { key }) => removeSession(ctx, key)]
])("others can send the data of a member's vessel once its session %s", (_, end) => {
  const { ctx, session } = makeServer({});
  const other = sessionAt(ctx, ELSEWHERE);
  const isRejected = () => fleetOriginRejected(ctx, { context: "vessels.me", updates: [] }, other);
  session.lastPacketTime -= ctx.SESSION_IDLE_TTL_MS + 1000;
  releaseVessels(ctx);
  expect(isRejected()).toBe(true);
  end(ctx, session);
  expect([...ctx.clientSessions.values()]).toEqual([other]);
  releaseVessels(ctx);
  expect(isRejected()).toBe(false);
});

test("a full server refuses the data of a member's vessel in the packet that takes its session, not in the next", async () => {
  const { ctx, session } = makeServer({});
  ctx.app.handleMessage = jest.fn();
  for (let i = 1; i < MAX_CLIENT_SESSIONS; i++) {
    sessionAt(ctx, { address: `10.0.1.${i}`, port: 1 });
  }
  // It has been silent for longer than all others.
  session.lastPacketTime -= 1000;
  const delta = { context: "vessels.me", updates: [{ values: [{ path: "a", value: 1 }] }] };
  const content = brotliCompressSync(Buffer.from(JSON.stringify([delta])));
  const builder = new PacketBuilder({
    protocolVersion: 3,
    secretKey,
    initialSequence: 1_000_000,
    authenticatedHeaders: true
  });
  const counts = [];
  for (let i = 0; i < 2; i++) {
    const flags = { compressed: true, encrypted: true };
    const packet = builder.buildDataPacket(encryptBinary(content, secretKey), flags);
    await receivePacket(ctx, packet, secretKey, { address: "10.0.2.1", port: 1 });
    expect(ctx.clientSessions.has(session.key)).toBe(false);
    counts.push(ctx.app.handleMessage.mock.calls.length);
  }
  expect(counts).toEqual([0, 1]);
});

// The run of the session has started at 2000 and said hello at 5000.
test.each([
  ["another vessel that said hello later", "a", "b", 1000, 6000, true],
  ["another vessel that said hello before", "a", "b", 3000, 4000, false],
  ["the same vessel after a restart that set its clock back", "a", "a", 3000, 1000, true],
  ["an earlier run of the same vessel", "a", "a", 1000, 6000, false],
  ["one that does not say its vessel, and said hello later", null, null, 1000, 6000, true],
  ["one that does not say its vessel, and said hello before", null, null, 3000, 4000, false]
])("the address of a session is taken: %s", (_, vessel, other, epoch, ts, isTaken) => {
  const { ctx } = makeServer({});
  const senderOn = (context) => ({ name: "shore", vessel: context && { context } });
  const run = greet(ctx, HERE, { epoch: 2000, ts: 5000 }, senderOn(vessel));
  const session = sessionOf(ctx, run);
  const next = greet(ctx, HERE, { epoch, ts }, senderOn(other));
  expect(isReplaced(ctx, session)).toBe(isTaken);
  // It stays so until something new comes from there, also if the next one leaves.
  noteData(ctx, run, 1, ELSEWHERE);
  greet(ctx, ELSEWHERE, { epoch, ts: ts + 1 }, senderOn(other));
  expect(isReplaced(ctx, session)).toBe(isTaken);
  noteData(ctx, run, 2, HERE);
  noteData(ctx, next, 1, HERE);
  expect(isReplaced(ctx, session)).toBe(false);
});

test("no HELLO_ACK goes to a client that is replaced while the fleet data of another one is sent", async () => {
  const { ctx } = makeServer({ scope: "all" });
  const session = sessionOf(ctx, greet(ctx, HERE, { epoch: 1, ts: 1000 }));
  session.fleet = createSessionState(ctx, { self: "vessels.us", nonce: "0123456789abcdef" });
  const update = { $source: "s", timestamp: "t", values: [{ path: "a", value: 1 }] };
  onFleetDelta(ctx, { context: "vessels.us", updates: [update] });
  session.fleet.lastSentAt = 0;
  const ports = [];
  ctx.state.socketUdp.send = (_packet, port, _address, done) => {
    ports.push(port);
    greet(ctx, HERE, { epoch: 2, ts: 2000 });
    done(null);
  };
  await fleetTick(ctx);
  expect(ports).toEqual([1]);
});

test("of each client, the last sign from its address and from where it is now is kept", () => {
  const { ctx } = makeServer({});
  const run = greet(ctx, HERE, { epoch: 1, ts: 1000 });
  for (const place of [HERE, ELSEWHERE, HERE, ELSEWHERE]) {
    noteData(ctx, run, (run.signs[0].sequence + 1) >>> 0, place);
  }
  expect(run.signs).toMatchObject([
    { ...ELSEWHERE, sequence: 4 },
    { ...HERE, sequence: 3 }
  ]);
});

describe("two clients at one address", () => {
  const start = () => {
    const { ctx } = makeServer({});
    const [first, second] = [1, 2].map((epoch) => greet(ctx, HERE, { epoch, ts: epoch * 1000 }));
    const replaced = () => [first, second].map((run) => isReplaced(ctx, sessionOf(ctx, run)));
    expect(replaced()).toEqual([true, false]);
    return { ctx, first, second, replaced };
  };

  test("are both there if the one that was replaced goes on, also when the other one greets again", () => {
    const { ctx, first, replaced } = start();
    noteData(ctx, first, 1, HERE);
    greet(ctx, HERE, { epoch: 2, ts: 3000 });
    expect(replaced()).toEqual([false, false]);
  });

  test("the one that was replaced takes it back with its next HELLO", () => {
    const { ctx, replaced } = start();
    greet(ctx, HERE, { epoch: 1, ts: 3000 });
    expect(replaced()).toEqual([false, true]);
  });

  test.each([
    ["DATA", (ctx, run, i) => noteData(ctx, run, i, HERE)],
    ["HELLO", (ctx, _run, i) => greet(ctx, HERE, { epoch: 2, ts: 3000 + i })]
  ])("one from which only heartbeats come for 10 minutes has left at the next %s", (_, send) => {
    const { ctx, first, second, replaced } = start();
    // It is back, but that can have been a recorded packet.
    noteData(ctx, first, 1, HERE);
    first.heard = performance.now() - 599_000;
    send(ctx, second, 1);
    expect(replaced()).toEqual([false, false]);
    first.heard = performance.now() - 601_000;
    send(ctx, second, 2);
    expect(replaced()).toEqual([true, false]);
  });

  test("a late FLEET_ACK of the one that was replaced changes nothing", () => {
    const { ctx, first, second, replaced } = start();
    const { fleet } = Object.assign(sessionOf(ctx, second), {
      fleet: createSessionState(ctx, { self: "vessels.us", nonce: "0123456789abcdef" }),
      lastPacketTime: Date.now() - 200_000
    });
    noteData(ctx, first, 1, HERE);
    expect(replaced()).toEqual([false, true]);
    const packet = ctx.packetBuilder.buildFleetAckPacket(fleet.stream, 0xffffffff);
    handleFleetAck(ctx, ctx.packetParser.parseHeader(packet, { epoch: 0 }), HERE);
    expect(fleet.confirmed).toBe(true);
    expect(replaced()).toEqual([false, true]);
  });

  test("one that has not said hello is back with its data, but takes nothing", () => {
    const { ctx } = makeServer({});
    const place = { address: "10.0.0.4", port: 4 };
    const unknown = runOfData(ctx, place, 1);
    const session = sessionOf(ctx, greet(ctx, place, { epoch: 1, ts: 1000 }));
    expect(isReplaced(ctx, sessionOf(ctx, unknown))).toBe(true);
    session.lastPacketTime -= 200_000;
    noteData(ctx, unknown, 1, place);
    expect(isReplaced(ctx, sessionOf(ctx, unknown))).toBe(false);
    expect(isReplaced(ctx, session)).toBe(false);
  });
});

describe("a client whose clock is behind gets the address of another one", () => {
  const start = (silence = 0) => {
    const { ctx } = makeServer({});
    const session = sessionOf(ctx, greet(ctx, HERE, { epoch: 3, ts: 9000 }));
    session.lastPacketTime = Date.now() - silence;
    const next = greet(ctx, HERE, { epoch: 2, ts: 3000 });
    return { ctx, session, next };
  };

  test("when it confirms its stream, not with its HELLO alone", () => {
    const { ctx, session, next } = start();
    const { fleet } = Object.assign(sessionOf(ctx, next), {
      fleet: createSessionState(ctx, { self: "vessels.us", nonce: "0123456789abcdef" })
    });
    expect(isReplaced(ctx, session)).toBe(false);
    const packet = ctx.packetBuilder.buildFleetAckPacket(fleet.stream, 0xffffffff);
    const ack = ctx.packetParser.parseHeader(packet, { epoch: 0 });
    handleFleetAck(ctx, ack, HERE);
    expect(isReplaced(ctx, session)).toBe(true);
    // Only the first one shows it: the number of the stream is known then.
    noteData(ctx, ctx.runs.get(session.key), 1, HERE);
    handleFleetAck(ctx, ack, HERE);
    expect(isReplaced(ctx, session)).toBe(false);
  });

  test.each([
    ["has to be confirmed again, or something new has to come from it", true, 0],
    ["goes on waiting if nobody has ever confirmed it", false, 5]
  ])("then the stream of that one %s", (_, wasConfirmed, unconfirmedSentAt) => {
    const { ctx, session } = start();
    const fleet = createSessionState(ctx, { self: "vessels.us", nonce: "0123456789abcdef" });
    const state = { confirmed: wasConfirmed, wasConfirmed, unconfirmedSentAt: 5 };
    session.fleet = Object.assign(fleet, state);
    // Not after its own next HELLO.
    greet(ctx, HERE, { epoch: 3, ts: 9001 });
    expect(fleet).toMatchObject(state);
    greet(ctx, HERE, { epoch: 2, ts: 3001 });
    expect(fleet).toMatchObject({ confirmed: false, unconfirmedSentAt });
    const run = ctx.runs.get(session.key);
    noteData(ctx, run, 1, ELSEWHERE);
    expect(fleet.confirmed).toBe(false);
    noteData(ctx, run, 2, HERE);
    expect(fleet.confirmed).toBe(wasConfirmed);
  });

  test("not with a FLEET_ACK for a stream that somebody has confirmed before", () => {
    const { ctx, session } = start();
    const fleet = createSessionState(ctx, { self: "vessels.us", nonce: "0123456789abcdef" });
    session.fleet = fleet;
    const packet = ctx.packetBuilder.buildFleetAckPacket(fleet.stream, 0xffffffff);
    const confirm = () =>
      handleFleetAck(ctx, ctx.packetParser.parseHeader(packet, { epoch: 0 }), HERE);
    confirm();
    // The one that was there before goes on sending, and one more comes.
    const before = greet(ctx, HERE, { epoch: 1, ts: 1000 });
    before.cameAt = 1;
    expect(fleet.confirmed).toBe(false);
    confirm();
    expect(fleet.confirmed).toBe(true);
    expect(isReplaced(ctx, sessionOf(ctx, before))).toBe(false);
  });

  test("not when that one confirms its own stream late", () => {
    const { ctx, session, next } = start();
    session.fleet = createSessionState(ctx, { self: "vessels.us", nonce: "0123456789abcdef" });
    const packet = ctx.packetBuilder.buildFleetAckPacket(session.fleet.stream, 0xffffffff);
    handleFleetAck(ctx, ctx.packetParser.parseHeader(packet, { epoch: 0 }), HERE);
    expect(isReplaced(ctx, sessionOf(ctx, next))).toBe(false);
  });

  test.each([
    ["with its data, if nothing has come from that one for 15 seconds", 16_000, HERE, true],
    ["not with its data from elsewhere", 16_000, ELSEWHERE, false],
    ["not while something has just come from that one", 14_000, HERE, false]
  ])("%s", (_, silence, from, isTaken) => {
    const { ctx, session, next } = start(silence);
    expect(isReplaced(ctx, session)).toBe(false);
    noteData(ctx, next, 1, from);
    expect(isReplaced(ctx, session)).toBe(isTaken);
  });

  test.each([
    [149, false],
    [151, true]
  ])("%d seconds after a heartbeat of that one, if both have been there", (seconds, isTaken) => {
    const now = 1_000_000;
    const clock = jest.spyOn(performance, "now").mockReturnValue(now);
    const { ctx, session, next } = start(seconds * 1000);
    next.cameAt = now - 200_000;
    noteData(ctx, next, 1, HERE);
    expect(isReplaced(ctx, session)).toBe(isTaken);
    clock.mockRestore();
  });

  test("not with data of an earlier start of the same client", () => {
    const { ctx } = makeServer({});
    const sender = { name: "shore", vessel: { context: "vessels.us" } };
    const last = greet(ctx, HERE, { epoch: 1, ts: 1000 }, sender);
    const session = sessionOf(ctx, greet(ctx, HERE, { epoch: 2, ts: 2000 }, sender));
    session.lastPacketTime -= 200_000;
    noteData(ctx, last, 1, HERE);
    expect(isReplaced(ctx, session)).toBe(false);
  });
});

describe("fleet loss-adaptive rate", () => {
  let now;
  let clock;

  beforeEach(() => {
    now = 3_000_000;
    clock = jest.spyOn(Date, "now").mockImplementation(() => now);
  });

  afterEach(() => {
    clock.mockRestore();
  });

  const nakFor = (ctx, stream, sequences) =>
    ctx.packetParser.parseHeader(ctx.packetBuilder.buildFleetNakPacket(stream, sequences), {
      epoch: 0
    });

  test("downlink loss cuts the rate once per burst; repeated NAKs of the same gap do not", async () => {
    const { ctx, session } = makeServer({ scope: "all" });
    enqueueValues(ctx, 5, now);
    await fleetTick(ctx);
    expect(session.fleet.retransmitQueue.getSize()).toBeGreaterThan(0);
    const from = { address: session.address, port: session.port };
    await handleFleetNak(ctx, nakFor(ctx, session.fleet.stream, [0]), from);
    expect(ctx.metrics.fleet.rateBackoffs).toBe(1);
    expect(session.fleet.rateFactor).toBeCloseTo(0.7);
    // The client re-NAKs the same gap until it is filled; a second later
    // that is still the same loss, already retransmitted once.
    now += 1500;
    await handleFleetNak(ctx, nakFor(ctx, session.fleet.stream, [0]), from);
    // A sequence the server no longer holds (abandoned or never sent).
    await handleFleetNak(ctx, nakFor(ctx, session.fleet.stream, [999]), from);
    expect(ctx.metrics.fleet.rateBackoffs).toBe(1);
    // Loss stops: everything is acknowledged and the rate recovers.
    session.fleet.retransmitQueue.acknowledge((session.fleet.nextSeq - 1) >>> 0);
    for (let tick = 0; tick < 12; tick++) {
      now += 1000;
      session.lastPacketTime = now;
      await fleetTick(ctx);
    }
    expect(session.fleet.rateFactor).toBe(1);
    expect(ctx.metrics.fleet.minRateFactor).toBe(1);
  });

  test("a timed-out packet the budget holds back cuts the rate once, not on every tick", async () => {
    const { ctx, session } = makeServer({ scope: "all" });
    enqueueValues(ctx, 5, now);
    await fleetTick(ctx);
    session.fleet.tokens = -1e9;
    for (let tick = 0; tick < 6; tick++) {
      now += 2500;
      session.lastPacketTime = now;
      session.fleet.tokens = -1e9;
      await fleetTick(ctx);
    }
    expect(session.fleet.retransmitQueue.get(0).attempts).toBe(0);
    expect(ctx.metrics.fleet.rateBackoffs).toBe(1);
  });

  test("a tick still running is not overlapped by the next one", async () => {
    const { ctx, session } = makeServer({ scope: "all", maxBytesPerSec: 1048576 });
    enqueueValues(ctx, 120, now);
    await fleetTick(ctx);
    expect(session.fleet.retransmitQueue.getSize()).toBeGreaterThan(1);
    now += 2500;
    session.lastPacketTime = now;
    // A slow socket: each send completes a little later.
    const socket = ctx.state.socketUdp;
    const send = socket.send;
    socket.send = (pkt, port, address, cb) =>
      send(pkt, port, address, () => setTimeout(() => cb(null), 5));
    // Two ticks started back to back, as setInterval does while one is still
    // sending. Each timed-out packet is resent once, not once per tick.
    await Promise.all([fleetTick(ctx), fleetTick(ctx)]);
    const queue = session.fleet.retransmitQueue;
    const attempts = queue.getOldestSequences(100).map((seq) => queue.get(seq).attempts);
    expect(Math.max(...attempts)).toBe(1);
  });

  test("a gap whose retransmit the budget holds back cuts the rate once, not on every NAK", async () => {
    const { ctx, session } = makeServer({ scope: "all" });
    enqueueValues(ctx, 5, now);
    await fleetTick(ctx);
    const from = { address: session.address, port: session.port };
    // An empty budget: the retransmit waits, so the packet is never resent.
    session.fleet.tokens = -1e9;
    for (let i = 0; i < 5; i++) {
      await handleFleetNak(ctx, nakFor(ctx, session.fleet.stream, [0]), from);
      now += 1500;
    }
    expect(session.fleet.retransmitQueue.get(0).attempts).toBe(0);
    expect(ctx.metrics.fleet.rateBackoffs).toBe(1);
  });

  test("repeated NAKs of one gap spread its retransmits instead of spending them at once", async () => {
    const { ctx, session } = makeServer({ scope: "all" });
    enqueueValues(ctx, 1, now);
    await fleetTick(ctx);
    const from = { address: session.address, port: session.port };
    // The client NAKs every 100 ms while the round trip is 700 ms.
    for (let i = 0; i < 7; i++) {
      await handleFleetNak(ctx, nakFor(ctx, session.fleet.stream, [0]), from);
      now += 100;
    }
    expect(ctx.metrics.fleet.retransmits).toBe(1);
    expect(session.fleet.retransmitQueue.get(0).attempts).toBe(1);
    // A second later the gap is still open: the next NAK is answered.
    now += 400;
    await handleFleetNak(ctx, nakFor(ctx, session.fleet.stream, [0]), from);
    expect(ctx.metrics.fleet.retransmits).toBe(2);
  });
});
