"use strict";

/**
 * Fleet sharing hardening (protocol-v3-spec §15): regression tests for the
 * server fleet sender and client receiver, driven through one server context
 * with a mocked clock so rate and ordering checks do not depend on CI speed.
 */

const {
  createServerContext,
  isReplaced,
  runsAt
} = require("../../src/transport/pipeline/reliable-server/context");
const {
  followClients,
  noteCopyFrom,
  noteHeardFrom,
  unnamedRunAt
} = require("../../src/transport/pipeline/reliable-server/runs");
const {
  removeSession,
  sessionOf
} = require("../../src/transport/pipeline/reliable-server/sessions");
const {
  createSessionState,
  fleetOriginRejected,
  onFleetDelta,
  requeuePending
} = require("../../src/transport/pipeline/reliable-server/fleet");
const {
  fleetTick,
  flushSession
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

const { randomBytes } = require("node:crypto");
const { brotliCompressSync } = require("node:zlib");
const { encryptBinary } = require("../../src/codec/crypto");

const secretKey = "12345678901234567890123456789012";

/** A server context with one accepted fleet session and a captured socket. */
function makeServer(fleetSharing, { confirmed = true, serverMmsi = "999000000", ...options } = {}) {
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
  const session = sessionOf(ctx, unnamedRunAt(ctx, { address: "10.0.0.1", port: 1 }));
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
    handleFleetHello(ctx, session, { epoch: 100, timestamp: 4000 });
    expect(session.fleet).not.toBeNull();
    expect(ctx.fleet.members.get("vessels.me")).toBe(session.key);
    expect(ctx.metrics.fleet.replayedHellos).toBe(1);
    // A garbled identity in an old HELLO is ignored the same way.
    const garbled = { capabilities: [FLEET_CAPABILITY], fleet: "not-an-identity" };
    handleFleetHello(ctx, session, { ...garbled, epoch: 100, timestamp: 4500 });
    expect(session.fleet).not.toBeNull();
    expect(ctx.metrics.fleet.identityRejected).toBe(0);
    // A newer HELLO without the request is the client turning sharing off.
    handleFleetHello(ctx, session, { epoch: 100, timestamp: 6000 });
    expect(session.fleet).toBeNull();
    expect(ctx.fleet.members.has("vessels.me")).toBe(false);
  });

  test("a client restarted with its clock set back is accepted by its higher epoch", () => {
    const { ctx, session } = makeServer({});
    const [last] = ctx.runs.values();
    last.lastHello = { epoch: 100, ts: 5000 };
    ctx.fleet.helloMarks.set("vessels.me", { epoch: 100, ts: 5000 });
    const restarted = sessionOf(ctx, unnamedRunAt(ctx, { address: "10.0.0.1", port: 1 }));
    // The epoch is persisted and raised on every restart; the clock is not.
    handleFleetHello(ctx, restarted, fleetHelloInfoAt(101, 1000, "vessels.me"));
    expect(ctx.metrics.fleet).toMatchObject({ replayedHellos: 0, identityConflicts: 0 });
    expect(ctx.fleet.members.get("vessels.me")).toBe(restarted.key);
    // A HELLO captured in the previous run stays a replay.
    handleFleetHello(ctx, session, fleetHelloInfoAt(100, 9000, "vessels.me"));
    expect(ctx.metrics.fleet.replayedHellos).toBe(1);
    expect(ctx.fleet.members.get("vessels.me")).toBe(restarted.key);
  });

  test("a restarted vessel on a new port takes over from its stale session by epoch", () => {
    const { ctx, session } = makeServer({});
    ctx.fleet.helloMarks.set("vessels.me", { epoch: 100, ts: 5000 });
    const restarted = sessionOf(ctx, unnamedRunAt(ctx, { address: "10.0.0.1", port: 2 }));
    // A replay of the old run from the new port is refused...
    handleFleetHello(ctx, restarted, fleetHelloInfoAt(100, 4000, "vessels.me"));
    expect(ctx.fleet.members.get("vessels.me")).toBe(session.key);
    expect(ctx.metrics.fleet.replayedHellos).toBe(1);
    // ...the restarted run, clock behind, is not.
    handleFleetHello(ctx, restarted, fleetHelloInfoAt(101, 1000, "vessels.me"));
    expect(ctx.fleet.members.get("vessels.me")).toBe(restarted.key);
    // Another port looks like another client.
    expect(ctx.metrics.fleet.identityConflicts).toBe(1);
  });

  test("an older HELLO does not keep out the values of the vessel's newest run", () => {
    const { ctx, session } = makeServer({});
    const accept = (place, order, vessel = "vessels.me") => {
      const run = unnamedRunAt(ctx, place);
      const info = fleetHelloInfoAt(order.epoch, order.ts, vessel);
      run.lastHello = order;
      handleFleetHello(ctx, sessionOf(ctx, run), info);
      return run;
    };
    removeSession(ctx, session.key);
    const newest = accept({ address: "10.0.0.2", port: 2 }, { epoch: 101, ts: 1000 });
    removeSession(ctx, newest.key);
    // With no member there, somebody can still make one with a recorded HELLO.
    const old = accept({ address: "10.0.0.3", port: 3 }, { epoch: 100, ts: 4000 });
    expect(ctx.fleet.members.get("vessels.me")).toBe(old.key);

    const other = accept({ address: "10.0.0.4", port: 4 }, { epoch: 102, ts: 1 }, "vessels.you");
    const isRejected = (run, context = "vessels.me") =>
      fleetOriginRejected(ctx, { context, updates: [] }, sessionOf(ctx, run));
    expect([isRejected(newest), isRejected(other)]).toEqual([false, true]);
    // The other way round it is kept out.
    accept({ address: "10.0.0.5", port: 5 }, { epoch: 103, ts: 1 });
    expect(isRejected(newest)).toBe(true);
  });

  test("a vessel that joins at the address of another one is sent to that as well", () => {
    const { ctx, session } = makeServer({});
    const value = { value: 1, $source: "gps", timestamp: new Date().toISOString() };
    ctx.app.signalk = { retrieve: () => ({ vessels: { you: { design: { draft: value } } } }) };
    const [known] = ctx.runs.values();
    known.lastHello = { epoch: 1, ts: 1000 };
    const other = unnamedRunAt(ctx, { address: "10.0.0.1", port: 1 });
    Object.assign(other, { lastHello: { epoch: 2, ts: 2000 }, heard: 1 });
    // It can be moving, and then it needs them where it is.
    expect(isReplaced(ctx, session)).toBe(true);
    handleFleetHello(ctx, sessionOf(ctx, other), fleetHelloInfoAt(2, 2000, "vessels.you"));
    expect([...session.fleet.pending.values()]).toMatchObject([{ context: "vessels.you" }]);
  });

  test("a client cannot declare the server's own vessel", () => {
    const { ctx } = makeServer({}, { serverMmsi: "999000999" });
    const other = sessionOf(ctx, unnamedRunAt(ctx, { address: "10.0.0.2", port: 2 }));
    handleFleetHello(ctx, other, fleetHelloInfo("vessels.urn:mrn:imo:mmsi:999000999", 1000));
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
    handleFleetHello(ctx, session, helloAsking(4096, 1000));
    handleFleetHello(ctx, session, helloAsking(1024, 2000));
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
    const other = sessionOf(ctx, unnamedRunAt(ctx, { address: "10.0.0.2", port: 2 }));
    handleFleetHello(ctx, other, fleetHelloInfo("vessels.urn:mrn:imo:mmsi:999000999", 1000));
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

  // Up to 4 it was sent to the last address, where the client can have got it.
  test.each([
    ["FLEET_ACK of the last packet before it", (b, s) => b.buildFleetAckPacket(s, 4), false],
    ["FLEET_ACK of the first one after it", (b, s) => b.buildFleetAckPacket(s, 5), true],
    [
      "FLEET_ACK that reports the first one after it behind a gap",
      (b, s) => b.buildFleetAckPacket(s, 2, { received: 1 << 2 }),
      true
    ],
    ["FLEET_NAK of ones before it", (b, s) => b.buildFleetNakPacket(s, [2, 3]), false],
    [
      "FLEET_NAK that shows that one after it arrived",
      (b, s) => b.buildFleetNakPacket(s, [4]),
      true
    ],
    [
      "FLEET_NAK that shows that, with some from before the number went round",
      (b, s) => b.buildFleetNakPacket(s, [0xffffffff, 4]),
      true
    ],
    ["FLEET_NAK of none", (b, s) => b.buildFleetNakPacket(s, []), false]
  ])("after a change of address, a %s confirms the new one: %#", async (_, build, isProof) => {
    const { ctx, session } = makeServer();
    const to = { address: "10.0.0.2", port: 2 };
    session.fleet.nextSeq = 5;
    const since = performance.now() - 2000;
    session.fleet.awaiting = { sequence: 4, since };
    ctx.runs.get(session.key).visit = { ...to, since };
    followClients(ctx);
    expect(session).toMatchObject(to);
    expect(session.fleet).toMatchObject({ confirmed: false, awaiting: undefined });
    const packet = build(ctx.packetBuilder, session.fleet.stream);
    const parsed = ctx.packetParser.parseHeader(packet, { epoch: 0 });
    const isAck = parsed.type === PacketType.FLEET_ACK;
    await (isAck ? handleFleetAck : handleFleetNak)(ctx, parsed, to);
    expect(session.fleet.confirmed).toBe(isProof);
  });

  test.each([
    ["keeps the client there if it was sent since the client is heard elsewhere", 4, 4, false],
    ["does so too if an earlier one has not been reported", 2, 4, false],
    ["does not if it was sent before", 4, 5, true]
  ])("a report of a packet at the old address %s", (_, awaited, nextSeq, isVisiting) => {
    const { ctx, session } = makeServer();
    const run = ctx.runs.get(session.key);
    session.fleet.nextSeq = 5;
    session.fleet.awaiting = { sequence: awaited, since: performance.now() - 2500 };
    const { stream } = session.fleet;
    run.visit = { address: "10.0.0.2", port: 2, since: performance.now() - 1900, stream, nextSeq };
    const ack = ctx.packetBuilder.buildFleetAckPacket(session.fleet.stream, 4);
    handleFleetAck(ctx, ctx.packetParser.parseHeader(ack, { epoch: 0 }), { ...session });
    expect(session.fleet.awaiting).toBe(undefined);
    expect(!!run.visit).toBe(isVisiting);
  });

  test.each([
    ["FLEET_ACK", (builder, stream) => builder.buildFleetAckPacket(stream, 4)],
    ["FLEET_NAK", (builder, stream) => builder.buildFleetNakPacket(stream, [3])]
  ])("a %s shows contact with the client", async (_, build) => {
    const { ctx, session } = makeServer();
    session.lastPacketTime = 0;
    const packet = build(ctx.packetBuilder, session.fleet.stream);
    await receivePacket(ctx, packet, secretKey, { address: session.address, port: session.port });
    expect(session.lastPacketTime).toBe(now);
    expect(session.heardAt).toBeGreaterThan(0);
    expect(ctx.metrics.lastHeardAt).toBe(session.heardAt);
  });

  test.each([
    ["FLEET_ACK", (builder, stream) => builder.buildFleetAckPacket(stream, 4)],
    ["FLEET_NAK", (builder, stream) => builder.buildFleetNakPacket(stream, [3])]
  ])("a %s counts for the stream of the run that it is bound to only", async (_, build) => {
    const bound = { authenticatedHeaders: true, epochBoundAuth: true };
    const { ctx, session } = makeServer({}, bound);
    const { address, port, fleet } = session;
    const receive = (packet) => receivePacket(ctx, packet, secretKey, { address, port });
    const of = (connectionEpoch) =>
      new PacketBuilder({ protocolVersion: 3, secretKey, ...bound, connectionEpoch });
    ctx.runs.get(session.key).epoch = 5;
    await receive(of(6).buildHelloPacket({ clientId: "c", instanceId: "c", epoch: 6 }));
    expect(runsAt(ctx, session).map(({ epoch }) => epoch)).toEqual([6, 5]);
    fleet.awaiting = { sequence: 4, since: performance.now() };
    await receive(build(of(6), fleet.stream));
    expect(fleet.awaiting).toBeDefined();
    await receive(build(of(5), fleet.stream));
    expect(fleet.awaiting).toBe(undefined);
    // Another client has started in the same millisecond.
    await receive(of(5).buildHelloPacket({ clientId: "d", instanceId: "d", epoch: 5 }));
    expect(runsAt(ctx, session).map(({ epoch }) => epoch)).toEqual([5, 6, 5]);
    fleet.awaiting = { sequence: 4, since: performance.now() };
    await receive(build(of(5), fleet.stream));
    expect(fleet.awaiting).toBe(undefined);
  });

  describe("after a change of address, what was in flight before", () => {
    const to = { address: "10.0.0.2", port: 2 };
    let ctx;
    let session;
    let packets;
    const flushed = async () => {
      while (session.fleet?.flushing) {
        await new Promise(setImmediate);
      }
    };
    const move = async (place = to) => {
      const since = performance.now() - 2000;
      ctx.runs.get(session.key).visit = { ...place, since };
      // What it is asked with has not been reported.
      session.fleet.awaiting = { sequence: session.fleet.nextSeq, since };
      followClients(ctx);
      await flushed();
    };
    /** The sequences of the FLEET_DATA that was sent since the last call. */
    const sent = () =>
      packets
        .splice(0)
        .map((packet) => ctx.packetParser.parseHeader(packet, { epoch: 0 }))
        .filter(({ type }) => type === PacketType.FLEET_DATA)
        .map(({ sequence }) => sequence);
    /** What goes out in a second in which so many values change. */
    const tick = async (values = 0) => {
      enqueueValues(ctx, values, now);
      session.lastPacketTime = now;
      await fleetTick(ctx);
      now += 1000;
      return sent();
    };
    const nakFrom = (place, ...sequences) => {
      const packet = ctx.packetBuilder.buildFleetNakPacket(session.fleet.stream, sequences);
      return handleFleetNak(ctx, ctx.packetParser.parseHeader(packet, { epoch: 0 }), place);
    };
    const nak = (...sequences) => nakFrom(to, ...sequences);
    /** As clients before 4.5.0 do: without the packets after it. */
    const ack = (sequence, from = to) => {
      const packet = ctx.packetBuilder.buildFleetAckPacket(session.fleet.stream, sequence);
      handleFleetAck(ctx, ctx.packetParser.parseHeader(packet, { epoch: 0 }), from);
    };

    beforeEach(async () => {
      ({ ctx, session, packets } = makeServer({ scope: "all" }));
      for (let i = 0; i < 4; i++) {
        await tick(1);
      }
      now += 5000;
    });

    test("is sent again without anything else while the address stays the same", async () => {
      expect(await tick()).toEqual([0, 1, 2, 3]);
      expect(session.fleet.nextSeq).toBe(4);
    });

    test("waits until the client has got a new packet there", async () => {
      // It has just confirmed the last address.
      Object.assign(session.fleet, { confirmed: false, unconfirmedSentAt: now });
      ack(0xffffffff, session);
      await move();
      expect(await tick(1)).toEqual([4]);
      expect(await tick(1)).toEqual([]);
      expect(await tick(1)).toEqual([4]);
      await nak(0, 1, 2, 3);
      expect(sent()).toEqual([0, 1, 2, 3]);
    });

    test("and values wait until the client has got one without values there", async () => {
      const valuesOf = (sequence) =>
        decodeAll([session.fleet.retransmitQueue.get(sequence).packet]);
      ack(3, session);
      await move();
      expect(await tick(3)).toEqual([4]);
      expect(await valuesOf(4)).toEqual([]);
      for (let i = 0; i < 20; i++) {
        await tick();
      }
      // The first one got lost each time.
      expect(session.fleet.nextSeq).toBe(6);
      expect(await valuesOf(5)).toEqual([]);
      ack(5);
      expect(await tick()).toEqual([6]);
      expect(await valuesOf(6)).toHaveLength(3);
    });

    test("does not count as lost there", async () => {
      await move();
      expect(await tick(1)).toEqual([4]);
      const { rateBackoffs } = ctx.metrics.fleet;
      await nak(0, 1, 2, 3);
      expect(ctx.metrics.fleet.rateBackoffs).toBe(rateBackoffs);
      await nak(4);
      expect(ctx.metrics.fleet.rateBackoffs).toBe(rateBackoffs + 1);
    });

    test("is no reason for a snapshot before the client is there", async () => {
      ctx.app.signalk = { retrieve: () => ({ vessels: {} }) };
      await move();
      const before = ctx.metrics.fleet.snapshotsSent;
      for (let i = 0; i < 50; i++) {
        await tick();
      }
      expect(ctx.metrics.fleet.snapshotsSent).toBe(before);
      ack(session.fleet.nextSeq - 1);
      await tick();
      expect(ctx.metrics.fleet.snapshotsSent).toBe(before + 1);
    });

    test("that cannot be sent again is no error of the packet that asks for it", async () => {
      ctx.state.socketUdp.send = (_packet, _port, _address, done) => done(new Error("EPERM"));
      await expect(nakFrom(session, 0, 1)).resolves.toBe(undefined);
    });

    test("and values wait also that are just being encoded", async () => {
      ack(3, session);
      enqueueValues(ctx, 3, now);
      const flushing = flushSession(ctx, session);
      void move();
      await flushing;
      expect(sent()).toEqual([]);
      expect(session.fleet.pending.size).toBe(3);
    });

    test("the client is there also if only its FLEET_NAKs arrive", async () => {
      await move();
      await tick(1);
      await nak(0, 1, 2, 3);
      const [run] = runsAt(ctx, to);
      const mono = jest.spyOn(performance, "now").mockReturnValue(performance.now() + 3000);
      // Somebody sends a packet again that the client has sent from the last address.
      noteCopyFrom(ctx, run, { address: "10.0.0.1", port: 1 }, 1);
      mono.mockRestore();
      expect(run.visit).toBe(undefined);
    });

    test("does not keep the new packet from being sent again, however many wait", async () => {
      session.fleet.bytesPerSec = 1_000_000;
      now += 1000;
      expect((await tick(1000)).length).toBeGreaterThan(20);
      now += 5000;
      await move();
      const first = session.fleet.confirmFrom;
      expect(await tick(1)).toEqual([first]);
      now += 1000;
      expect(await tick()).toEqual([first]);
    });

    test("waits as well when there is nothing new: then an empty one goes there", async () => {
      await move();
      const { socketUdp } = ctx.state;
      const send = jest.spyOn(socketUdp, "send");
      const each = [];
      for (let i = 0; i < 6; i++) {
        each.push(await tick());
      }
      expect(each).toEqual([[4], [], [4], [], [4], []]);
      expect(await decodeAll([send.mock.calls[0][0]])).toEqual([]);
      await nak(2, 3);
      expect(sent()).toEqual([2, 3]);
      expect(await tick()).toEqual([0, 1, 4]);
    });

    test("or nothing: the client gets an empty one there at once, until it has got one", async () => {
      const wait = async () => {
        const each = [];
        for (let i = 0; i < 22; i++) {
          each.push(...(await tick()));
        }
        return each;
      };
      ack(3, session);
      await move();
      // Four times each, one after 20 s.
      expect(await wait()).toEqual([4, 4, 4, 4, 5]);
      ack(5);
      expect(await wait()).toEqual([]);
    });

    test.each([
      // A FLEET_ACK reports 32 packets after the one up to which it acknowledges all.
      [null, 31, 31, 0],
      [null, 32, 32 + 1025, 4],
      [1, 33, 33, 0],
      [1, 34, 34 + 1025, 2]
    ])(
      "with %p as the last one acknowledged, packet %i goes out as %i, and %i are given up",
      async (acknowledged, next, first, givenUp) => {
        if (acknowledged !== null) {
          ack(acknowledged, session);
        }
        session.fleet.nextSeq = next;
        await move();
        expect(session.fleet).toMatchObject({ confirmFrom: first, snapshotDue: givenUp > 0 });
        expect(ctx.metrics.fleet.packetsAbandoned).toBe(givenUp);
        expect(await tick()).toEqual([first]);
      }
    );

    test("goes to one address after another, but a new packet only every 20 s", async () => {
      const each = [];
      for (let i = 0; i < 45; i++) {
        if (i % 3 === 0) {
          await move({ ...to, port: 2 + (i % 2) });
        }
        each.push(...(await tick()));
      }
      expect([...new Set(each)]).toEqual([4, 5, 6]);
    });

    test("waits also when the client is back where it was, but it is asked at once", async () => {
      const last = { address: "10.0.0.1", port: 1 };
      await move();
      expect(await tick(1)).toEqual([4]);
      // Somebody else can be there by now.
      await move(last);
      expect(await tick(1)).toEqual([5]);
      expect(await decodeAll([session.fleet.retransmitQueue.get(5).packet])).toEqual([]);
      // Away again, it has not confirmed anything since the last packet that asked it to.
      await move({ ...to, port: 3 });
      expect(await tick(1)).toEqual([]);
      await move(last);
      expect(await tick(1)).toEqual([6]);
      await nakFrom(last, 0, 1, 2, 3, 4, 5);
      expect(sent()).toEqual([0, 1, 2, 3, 4, 5]);
      expect(await tick()).toEqual([7]);
    });

    test("is not all that a client gets that is heard elsewhere: it is asked with a new one", async () => {
      const run = ctx.runs.get(session.key);
      noteHeardFrom(ctx, run, to);
      await flushed();
      expect(sent()).toEqual([4]);
      expect(await decodeAll([session.fleet.retransmitQueue.get(4).packet])).toEqual([]);
      await move();
      expect(sent()).toEqual([5]);
      // Not where it has not confirmed its address.
      run.askAt = 0;
      noteHeardFrom(ctx, run, { ...to, port: 3 });
      await flushed();
      expect(sent()).toEqual([]);
    });

    test("is asked for twice a second at most, also if the client reports it each time", async () => {
      const run = ctx.runs.get(session.key);
      ack(3, session);
      const start = performance.now();
      const mono = jest.spyOn(performance, "now");
      const asked = [];
      for (let ms = 0; ms < 2000; ms += 100) {
        mono.mockReturnValue(start + ms);
        noteHeardFrom(ctx, run, to);
        followClients(ctx);
        await flushed();
        for (const sequence of sent()) {
          asked.push(ms);
          ack(sequence, session);
          expect(run.visit).toBe(undefined);
        }
      }
      mono.mockRestore();
      expect(asked).toEqual([0, 500, 1000, 1500]);
    });

    test.each([
      ["without values if there are none", 0],
      ["with the values that wait", 3]
    ])("is asked for %s", async (_, waiting) => {
      ack(3, session);
      enqueueValues(ctx, waiting, now);
      noteHeardFrom(ctx, ctx.runs.get(session.key), to);
      await flushed();
      const { packet } = session.fleet.retransmitQueue.get(4);
      expect(sent()).toEqual([4]);
      expect(await decodeAll([packet])).toHaveLength(waiting);
      expect(session.fleet.pending.size).toBe(0);
    });

    test.each([
      ["none", null],
      ["another one", { stream: 1, nextSeq: 500 }]
    ])("shows that the client is there also if there was %s before", async (_, before) => {
      const run = ctx.runs.get(session.key);
      const { fleet } = session;
      session.fleet = before && { ...fleet, ...before };
      noteHeardFrom(ctx, run, to);
      await flushed();
      session.fleet = fleet;
      // It knows the stream, but has not got anything yet.
      ack(0xffffffff, session);
      expect(run.visit).toMatchObject(to);
      ack(0, session);
      expect(run.visit).toBe(undefined);
    });

    test("shows that the client is there also if another one has been sent since", async () => {
      const run = ctx.runs.get(session.key);
      ack(3, session);
      noteHeardFrom(ctx, run, to);
      await flushed();
      run.askAt = 0;
      followClients(ctx);
      await flushed();
      expect(sent()).toEqual([4, 5]);
      ack(4, session);
      expect(run.visit).toBe(undefined);
    });

    test("is not waited for if the byte budget allows none", async () => {
      ack(3, session);
      enqueueValues(ctx, 3, now);
      Object.assign(session.fleet, { tokens: -3000, lastRefillAt: now });
      const run = ctx.runs.get(session.key);
      noteHeardFrom(ctx, run, to);
      await flushed();
      expect(sent()).toEqual([]);
      run.visit.since -= 1900;
      followClients(ctx);
      expect(session.port).toBe(1);
      run.visit.since -= 100;
      followClients(ctx);
      expect(session.port).toBe(2);
    });

    test("ends with the session of the client, also when it is being sent", async () => {
      enqueueValues(ctx, 1, now);
      const ticking = fleetTick(ctx);
      removeSession(ctx, session.key);
      await ticking;
      expect(sent()).toEqual([0]);
    });

    test("is not drawn there by a copy of an earlier FLEET_NAK", async () => {
      await move();
      await nak(0, 1, 2);
      expect(sent()).toEqual([4]);
    });

    test("waits also when it is just being sent again", async () => {
      const { socketUdp } = ctx.state;
      const { send } = socketUdp;
      const targets = [];
      socketUdp.send = (packet, port, address, done) => {
        targets.push(address);
        if (targets.length === 2) {
          void move();
        }
        send(packet, port, address, done);
      };
      expect(await tick()).toEqual([0, 1]);
      await flushed();
      expect(sent()).toEqual([4]);
      expect(targets).toEqual(["10.0.0.1", "10.0.0.1", "10.0.0.2"]);
    });
  });

  test("the server waits for a report of what is new, not of what it sends again", async () => {
    const { ctx, session } = makeServer({ scope: "all" });
    const mono = jest.spyOn(performance, "now").mockReturnValue(5000);
    const tick = async (at) => {
      now += at - performance.now();
      mono.mockReturnValue(at);
      session.lastPacketTime = now;
      await fleetTick(ctx);
    };
    const report = (...what) => {
      const packet = ctx.packetBuilder.buildFleetAckPacket(session.fleet.stream, ...what);
      handleFleetAck(ctx, ctx.packetParser.parseHeader(packet, { epoch: 0 }), session);
    };
    const first = session.fleet.nextSeq;
    enqueueValues(ctx, 1, now);
    await tick(6000);
    enqueueValues(ctx, 1, now);
    await tick(7000);
    expect(session.fleet.awaiting).toEqual({ sequence: first, since: 6000 });
    report((first - 1) >>> 0);
    expect(session.fleet.awaiting).toBeDefined();
    // The second one, behind the first one.
    report((first - 1) >>> 0, { received: 1 << 1 });
    expect(session.fleet.awaiting).toBe(undefined);
    const { retransmits } = ctx.metrics.fleet;
    await tick(10_000);
    expect(ctx.metrics.fleet.retransmits).toBe(retransmits + 1);
    expect(session.fleet.awaiting).toBe(undefined);
    mono.mockRestore();
  });

  test("a session gets no second packet while the first one waits for the budget", async () => {
    const { ctx, session, packets } = makeServer({ scope: "all" }, { confirmed: false });
    const send = async (length) => {
      onFleetDelta(ctx, {
        context: "vessels.other",
        updates: [
          { $source: "x", values: [{ path: "p", value: randomBytes(length).toString("hex") }] }
        ]
      });
      session.lastPacketTime = now;
      await fleetTick(ctx);
    };
    await send(500);
    expect(fleetDataSent(packets).distinct).toBe(1);
    now += 21_000;
    // Enough for the next one, but not to send this one again.
    Object.assign(session.fleet, { tokens: packets[0].length - 1, lastRefillAt: now });
    await send(10);
    expect(fleetDataSent(packets)).toEqual({ sends: 1, distinct: 1 });
  });

  test("a session that is not confirmed gets nothing when there is nothing for it", async () => {
    const { ctx, packets } = makeServer({ scope: "all" }, { confirmed: false });
    await fleetTick(ctx);
    expect(fleetDataSent(packets).sends).toBe(0);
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

function metadataPacket(ctx, contexts) {
  const entries = contexts.map((context) => ({ context, path: "a", meta: { units: "m" } }));
  const envelope = { v: 1, kind: "snapshot", seq: 1, idx: 0, total: 1, entries };
  const content = brotliCompressSync(Buffer.from(JSON.stringify(envelope)));
  return ctx.packetBuilder.buildMetadataPacket(encryptBinary(content, secretKey), {
    compressed: true,
    encrypted: true
  });
}

test.each([
  ["of the vessel", ["vessels.me"], 0],
  ["of the vessel and another one", ["vessels.me", "vessels.other"], 1]
])("when all sessions are used, metadata %s does not count for its owner", async (_, of, count) => {
  const { ctx, session } = makeServer();
  ctx.app.handleMessage = jest.fn();
  // The one of the owner is needed least.
  for (let port = 2; ctx.clientSessions.size < MAX_CLIENT_SESSIONS; port++) {
    const run = unnamedRunAt(ctx, { address: "10.0.1.1", port });
    run.epoch = port;
    sessionOf(ctx, run);
  }
  const packet = metadataPacket(ctx, of);
  await receivePacket(ctx, packet, secretKey, { address: "10.0.0.2", port: 2 });
  expect(ctx.metrics.fleet.originDrops).toBe(1);
  expect(ctx.app.handleMessage).toHaveBeenCalledTimes(count);
  const contexts = ctx.app.handleMessage.mock.calls.map(([, { context }]) => context);
  expect(contexts).not.toContain("vessels.me");
  // Refused as a whole, it takes no place.
  expect(ctx.clientSessions.has(session.key)).toBe(count === 0);
});

test.each([
  ["counts when it comes again and is allowed by then", ["vessels.me"], [0, 1, 1]],
  ["does not count again if a part of it has", ["vessels.me", "vessels.other"], [1, 1, 1]]
])("metadata that was refused %s", async (_, contexts, counts) => {
  const { ctx } = makeServer();
  ctx.app.handleMessage = jest.fn();
  const packet = metadataPacket(ctx, contexts);
  for (const [i, count] of counts.entries()) {
    // A copy can come from anywhere.
    await receivePacket(ctx, packet, secretKey, { address: "10.0.0.2", port: 2 + i });
    expect(ctx.app.handleMessage).toHaveBeenCalledTimes(count);
    ctx.fleet.members.delete("vessels.me");
  }
  expect(ctx.metrics.fleet.originDrops).toBe(1);
  // That of the member, and one for the packet that counted.
  expect(ctx.clientSessions.size).toBe(2);
});

const HERE = { address: "10.0.0.1", port: 1 };
const THERE = { address: "10.0.0.2", port: 2 };
const NEWER = { epoch: 3, ts: 3000 };
const OLDER = { epoch: 1, ts: 1000 };
const on = (context) => ({ identity: { sender: { vessel: { context } } } });

// The last packet of the owner came from there. The server still sends to it here.
test.each([
  ["its client has not said hello again, and sends from there", {}, THERE, false],
  ["it has not said hello, and sends from elsewhere", {}, HERE, true],
  ["it does not say its vessel, and sends from there", { lastHello: NEWER }, THERE, false],
  ["it does not say its vessel, and did so before the owner", { lastHello: OLDER }, THERE, true],
  ["it is on the vessel", { lastHello: NEWER, ...on("vessels.me") }, THERE, false],
  ["it is on the vessel, and elsewhere", { lastHello: NEWER, ...on("vessels.me") }, HERE, true],
  ["it is on another vessel", { lastHello: NEWER, ...on("vessels.you") }, THERE, true],
  ["the fleet has it for the vessel", { lastHello: NEWER, vessel: "vessels.me" }, HERE, false],
  ["the fleet had it before", { lastHello: OLDER, vessel: "vessels.me" }, THERE, true],
  ["the fleet has it for another one", { lastHello: NEWER, vessel: "vessels.you" }, THERE, true],
  [
    "the fleet had it for the vessel, and it is on another one now",
    { lastHello: NEWER, vessel: "vessels.me", ...on("vessels.you") },
    THERE,
    true
  ],
  [
    "the fleet had it for another one, and it is on the vessel now",
    { lastHello: NEWER, vessel: "vessels.you", ...on("vessels.me") },
    THERE,
    false
  ]
])("what a client sends for the vessel of a member: %s", (_, sender, from, isRejected) => {
  const { ctx, session } = makeServer({});
  Object.assign(ctx.runs.get(session.key), { from: THERE, lastHello: { epoch: 2, ts: 2000 } });
  // Both have the same address for the answers.
  const run = unnamedRunAt(ctx, HERE);
  Object.assign(run, { from, ...sender });
  const reject = () => fleetOriginRejected(ctx, { context: "vessels.me", updates: [] }, run);
  expect(reject()).toBe(isRejected);
  // Its session can just have made room for that of the other one.
  removeSession(ctx, session.key);
  expect(reject()).toBe(isRejected);
  expect(ctx.metrics.fleet.originDrops).toBe(isRejected ? 2 : 0);
});

test.each([
  ["from there", THERE, 1],
  ["from elsewhere, also if its last DATA came from there", HERE, 0]
])(
  "metadata for the vessel of a member that sends from there counts %s",
  async (_, from, count) => {
    const { ctx, session } = makeServer();
    ctx.app.handleMessage = jest.fn();
    Object.assign(ctx.runs.get(session.key), { ...THERE, from: THERE, epoch: 1 });
    const run = unnamedRunAt(ctx, from);
    sessionOf(ctx, run);
    noteHeardFrom(ctx, run, THERE, 0);
    expect(runsAt(ctx, from)[0]).toBe(run);
    await receivePacket(ctx, metadataPacket(ctx, ["vessels.me"]), secretKey, from);
    expect(ctx.app.handleMessage).toHaveBeenCalledTimes(count);
    expect(ctx.metrics.fleet.originDrops).toBe(1 - count);
  }
);

test("metadata from where only copies of a member's packets came is not taken for its own", async () => {
  const { ctx, session } = makeServer();
  ctx.app.handleMessage = jest.fn();
  const run = ctx.runs.get(session.key);
  run.visit = { ...THERE, since: performance.now(), sequence: 0 };
  const receive = () =>
    receivePacket(ctx, metadataPacket(ctx, ["vessels.me"]), secretKey, { ...THERE });
  await receive();
  expect(ctx.app.handleMessage).not.toHaveBeenCalled();
  expect(ctx.metrics.fleet.originDrops).toBe(1);
  noteHeardFrom(ctx, run, THERE, 0);
  await receive();
  expect(ctx.app.handleMessage).toHaveBeenCalledTimes(1);
});

test.each([
  ["whatever came from the last one", false, 1],
  ["in its order if that is bound to the run", true, 0]
])("after a change of address, metadata counts %s", async (_, epochBoundAuth, count) => {
  const { ctx, session } = makeServer();
  ctx.app.handleMessage = jest.fn();
  session.lastMetaEnvSeq = 100;
  const run = ctx.runs.get(session.key);
  noteHeardFrom(ctx, run, THERE, 0);
  run.visit.since -= 2000;
  followClients({ ...ctx, epochBoundAuth });
  await receivePacket(ctx, metadataPacket(ctx, ["vessels.me"]), secretKey, THERE);
  expect(ctx.app.handleMessage).toHaveBeenCalledTimes(count);
});

describe("a client that is heard at the address of a session", () => {
  const place = { address: "10.0.0.1", port: 1 };
  const run = (key, heard, vessel, epoch, ts) => ({
    ...place,
    key,
    heard,
    lastHello: { epoch, ts },
    identity: { sender: { vessel: vessel && { context: vessel } } }
  });

  // The run of the session has started at 2000 and said hello at 5000.
  test.each([
    ["another vessel that said hello later", "a", "b", 1000, 6000, true],
    ["another vessel that said hello before", "a", "b", 3000, 4000, false],
    ["the same vessel after a restart that set its clock back", "a", "a", 3000, 1000, true],
    ["an earlier run of the same vessel", "a", "a", 1000, 6000, false],
    [
      "one that does not say its vessel, and said hello later",
      undefined,
      undefined,
      1000,
      6000,
      true
    ],
    [
      "one that does not say its vessel, and said hello before",
      undefined,
      undefined,
      3000,
      4000,
      false
    ]
  ])("%s", (_, vessel, other, epoch, ts, isReplacement) => {
    const runs = [run("known", 1, vessel, 2000, 5000), run("new", 2, other, epoch, ts)];
    const ctx = { runs: new Map(runs.map((entry) => [entry.key, entry])) };
    expect(isReplaced(ctx, { ...place, key: "known" })).toBe(isReplacement);
    // The same if the last packet of the client came from elsewhere.
    Object.assign(runs[0], { from: { ...place, port: 2 }, heardHere: 0.5 });
    expect(isReplaced(ctx, { ...place, key: "known" })).toBe(isReplacement);
    // But not while it is moving there.
    runs[0].visit = { ...place, port: 2, since: 1 };
    expect(isReplaced(ctx, { ...place, key: "known" })).toBe(false);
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
