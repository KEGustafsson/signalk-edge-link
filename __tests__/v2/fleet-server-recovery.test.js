"use strict";

/**
 * Fleet regressions: values of a dropped FLEET_DATA are resent (F10), budget
 * and snapshot costs are bounded (I9), FLEET_ACK reports packets received
 * behind a gap (I7), and a client does not learn its own uplink back (F11).
 */

const { createServerContext } = require("../../lib/transport/pipeline/reliable-server/context");
const { runOfHello } = require("../../lib/transport/pipeline/reliable-server/runs");
const { sessionOf } = require("../../lib/transport/pipeline/reliable-server/sessions");
const fleet = require("../../lib/transport/pipeline/reliable-server/fleet");
const {
  fleetTick,
  startFleet,
  stopFleet
} = require("../../lib/transport/pipeline/reliable-server/fleet-sender");
const {
  handleFleetAck,
  handleFleetNak,
  retransmitStale
} = require("../../lib/transport/pipeline/reliable-server/fleet-recovery");
const fleetPayload = require("../../lib/codec/fleet-payload");
const valuesSnapshot = require("../../lib/codec/values-snapshot");
const {
  dispatchFleetDeltas
} = require("../../lib/transport/pipeline/reliable-client/fleet-dispatch");
const { LearnedContexts } = require("../../lib/transport/pipeline/reliable-client/fleet-learned");
const { processDelta } = require("../../lib/app/connection/process-delta");
const { PacketBuilder } = require("../../lib/packet");
const createMetrics = require("../../lib/metrics");
const { FLEET_RETRANSMIT_QUEUE_SIZE } = require("../../lib/constants");

const SECRET = "12345678901234567890123456789012";
const MEMBER = "vessels.urn:mrn:imo:mmsi:230000001";
const OTHER = "vessels.urn:mrn:imo:mmsi:230000002";

/** Make the server's tree walk return `deltas`; `valuesMapPaths` marks
 *  multi-source paths (see readValuesSnapshot). */
function mockWalk(deltas, valuesMapPaths = new Set()) {
  return jest
    .spyOn(valuesSnapshot, "readValuesSnapshot")
    .mockReturnValue({ deltas, valuesMapPaths });
}

function makeCtx(fleetSharing = { enabled: true, scope: "all", includeServerVessel: true }) {
  const app = {
    debug: jest.fn(),
    error: jest.fn(),
    handleMessage: jest.fn(),
    getSelfPath: (p) => (p === "mmsi" ? "999000999" : undefined),
    signalk: { retrieve: () => ({}) }
  };
  const sent = [];
  const state = {
    instanceId: "hub",
    options: { secretKey: SECRET, protocolVersion: 3, reliability: {}, fleetSharing },
    socketUdp: {
      send: jest.fn((pkt, port, address, cb) => {
        sent.push({ pkt: Buffer.from(pkt), port, address });
        if (cb) {
          cb(null);
        }
      })
    }
  };
  const ctx = createServerContext({ app, state, metricsApi: createMetrics() });
  ctx.sent = sent;
  return ctx;
}

function addMember(ctx, port, self) {
  const hello = { epoch: port, timestamp: 0, oldest: 0 };
  const session = sessionOf(ctx, runOfHello(ctx, { address: "10.0.0.1", port }, hello).run);
  session.fleet = fleet.createSessionState(ctx, { self, nonce: "00" });
  ctx.fleet.members.set(self, session.run.epoch);
  return session;
}

const sogDelta = (context, value, $source = "n2k.115") => ({
  context,
  updates: [
    {
      $source,
      timestamp: new Date().toISOString(),
      values: [{ path: "navigation.speedOverGround", value }]
    }
  ]
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe("F10: lost fleet values are resent", () => {
  test("a FLEET_DATA dropped from the retransmit queue makes a snapshot due", () => {
    const ctx = makeCtx();
    const session = addMember(ctx, 1000, MEMBER);
    const queue = session.fleet.retransmitQueue;
    for (let seq = 0; seq <= FLEET_RETRANSMIT_QUEUE_SIZE; seq++) {
      queue.add(seq, Buffer.alloc(10));
    }
    expect(ctx.metrics.fleet.packetsAbandoned).toBeGreaterThan(0);
    expect(session.fleet.snapshotDue).toBe(true);
    // A snapshot for this session only; the others already have its values.
    expect(session.fleet.fanOutDue).toBe(false);
  });

  test("restarting fleet after a stop owes kept sessions a snapshot", () => {
    const ctx = makeCtx();
    const session = addMember(ctx, 1000, MEMBER);
    startFleet(ctx);
    stopFleet(ctx);
    session.fleet.snapshotDue = false;
    startFleet(ctx);
    expect(session.fleet.snapshotDue).toBe(true);
    stopFleet(ctx);
  });

  test("a snapshot cached before a stop is not reused after a restart", () => {
    const ctx = makeCtx();
    const walk = mockWalk([sogDelta(OTHER, 1)]);
    const a = addMember(ctx, 1000, MEMBER);
    startFleet(ctx);
    fleet.queueJoinSnapshots(ctx, a, MEMBER);
    stopFleet(ctx);
    // The value changes while sharing is stopped: no live delta is seen.
    walk.mockReturnValue({ deltas: [sogDelta(OTHER, 2)], valuesMapPaths: new Set() });
    startFleet(ctx);
    const b = addMember(ctx, 2000, "vessels.urn:mrn:imo:mmsi:230000003");
    fleet.queueJoinSnapshots(ctx, b, b.fleet.self);
    stopFleet(ctx);
    expect(walk).toHaveBeenCalledTimes(2);
    const values = [...b.fleet.pending.values()].filter((v) => v.context === OTHER);
    expect(values.map((v) => v.value)).toEqual([2]);
  });
});

describe("I9: bounded fleet sender work", () => {
  test("no packet is encoded while the bucket does not cover the last deferred one", async () => {
    const ctx = makeCtx();
    const session = addMember(ctx, 1000, MEMBER);
    fleet.onFleetDelta(ctx, sogDelta(OTHER, 1));
    expect(session.fleet.pending.size).toBe(1);
    session.fleet.confirmed = true;
    session.fleet.tokens = 600;
    session.fleet.lastRefillAt = Date.now();
    session.fleet.deferredBytes = 1400;
    const encode = jest.spyOn(fleetPayload, "encodeFleetPayload");
    await fleetTick(ctx);
    expect(encode).not.toHaveBeenCalled();
    expect(session.fleet.pending.size).toBe(1);
  });

  test("the pending queue is capped, dropping the longest-waiting value", () => {
    const ctx = makeCtx();
    const session = addMember(ctx, 1000, MEMBER);
    for (let i = 0; i < fleet.FLEET_MAX_PENDING_VALUES; i++) {
      session.fleet.pending.set(`k${i}`, {});
    }
    fleet.onFleetDelta(ctx, sogDelta(OTHER, 1));
    expect(session.fleet.pending.size).toBe(fleet.FLEET_MAX_PENDING_VALUES);
    expect(session.fleet.pending.has("k0")).toBe(false);
  });

  test("a value dropped from the full queue makes a snapshot due", () => {
    const ctx = makeCtx();
    const session = addMember(ctx, 1000, MEMBER);
    for (let i = 0; i < fleet.FLEET_MAX_PENDING_VALUES; i++) {
      session.fleet.pending.set(`k${i}`, {});
    }
    fleet.onFleetDelta(ctx, sogDelta(OTHER, 1));
    expect(session.fleet.snapshotDue).toBe(true);
    // Only this session lost a value; the others need nothing.
    expect(session.fleet.fanOutDue).toBe(false);
  });

  test("values dropped from the full queue are counted on their own", () => {
    const ctx = makeCtx();
    const session = addMember(ctx, 1000, MEMBER);
    for (let i = 0; i < fleet.FLEET_MAX_PENDING_VALUES; i++) {
      session.fleet.pending.set(`k${i}`, {});
    }
    fleet.onFleetDelta(ctx, sogDelta(OTHER, 1));
    fleet.onFleetDelta(ctx, sogDelta(OTHER, 2, "n2k.200"));
    // The same key again only takes the newer value: nothing dropped.
    fleet.onFleetDelta(ctx, sogDelta(OTHER, 3, "n2k.200"));
    const metrics = ctx.metrics.fleet;
    expect(metrics.pendingEvictions).toBe(2);
    expect(metrics.packetsAbandoned).toBe(0);
    expect(metrics.rateLimitedFlushes).toBe(0);
  });

  test("a metadata change dropped from the full queue is forgotten as sent", () => {
    const ctx = makeCtx();
    const session = addMember(ctx, 1000, MEMBER);
    const metaKey = `${OTHER}\u0000navigation.speedOverGround`;
    // The session had this path's metadata; a change to it waits longest.
    session.fleet.metaSent.add(metaKey);
    session.fleet.pending.set(`m\u0000${metaKey}`, {
      kind: "meta",
      context: OTHER,
      path: "navigation.speedOverGround",
      value: { units: "m/s" }
    });
    for (let i = 1; i < fleet.FLEET_MAX_PENDING_VALUES; i++) {
      session.fleet.pending.set(`k${i}`, {});
    }
    fleet.onFleetDelta(ctx, sogDelta(OTHER, 1, "n2k.200"));
    expect(session.fleet.pending.has(`m\u0000${metaKey}`)).toBe(false);
    expect(session.fleet.metaSent.has(metaKey)).toBe(false);
  });

  test("a join snapshot larger than the queue limit reaches every path as the queue drains", async () => {
    const ctx = makeCtx();
    const total = fleet.FLEET_MAX_PENDING_VALUES + 5000;
    const values = [];
    for (let i = 0; i < total; i++) {
      values.push({ path: `environment.test.p${i}`, value: i });
    }
    mockWalk([
      {
        context: OTHER,
        updates: [{ $source: "n2k.115", timestamp: new Date().toISOString(), values }]
      }
    ]);
    const session = addMember(ctx, 1000, MEMBER);
    fleet.queueJoinSnapshots(ctx, session, MEMBER);
    // The pass stops short of the limit instead of evicting its own values.
    expect(session.fleet.pending.size).toBeLessThan(fleet.FLEET_MAX_PENDING_VALUES);
    expect(session.fleet.snapshotDue).toBe(false);
    // Stand in for flushes: take what is pending as sent, then tick. The real
    // flush is held off so the tick only does snapshot bookkeeping.
    session.fleet.flushing = true;
    const delivered = new Set();
    for (let round = 0; round < 20 && delivered.size < total; round++) {
      for (const value of session.fleet.pending.values()) {
        delivered.add(value.path);
      }
      session.fleet.pending.clear();
      await fleetTick(ctx);
      expect(session.fleet.pending.size).toBeLessThan(fleet.FLEET_MAX_PENDING_VALUES);
    }
    expect(delivered.size).toBe(total);
    expect(session.fleet.snapshotDue).toBe(false);
    expect(ctx.metrics.fleet.pendingEvictions).toBe(0);
  });

  test("a snapshot owed within 10 seconds of the last one is sent once they have passed", async () => {
    const clock = jest.spyOn(Date, "now").mockReturnValue(1_000_000);
    const ctx = makeCtx();
    mockWalk([sogDelta(OTHER, 1)]);
    const session = addMember(ctx, 1000, MEMBER);
    fleet.queueJoinSnapshots(ctx, session, MEMBER);
    session.fleet.snapshotDue = true;
    clock.mockReturnValue(1_009_999);
    await fleetTick(ctx);
    expect(ctx.metrics.fleet.snapshotsSent).toBe(1);
    clock.mockReturnValue(1_010_000);
    await fleetTick(ctx);
    expect(ctx.metrics.fleet.snapshotsSent).toBe(2);
    expect(session.fleet.snapshotDue).toBe(false);
  });

  test("an owed snapshot waits until the pass part-way through has finished", async () => {
    const ctx = makeCtx();
    mockWalk([sogDelta(OTHER, 1)]);
    const session = addMember(ctx, 1000, MEMBER);
    session.fleet.flushing = true;
    session.fleet.snapshotCursor = "";
    session.fleet.snapshotDue = true;
    await fleetTick(ctx);
    // The tick resumed the pass rather than starting a new one.
    expect(ctx.metrics.fleet.snapshotsSent).toBe(0);
    expect(session.fleet.snapshotCursor).toBe(null);
    expect(session.fleet.pending.size).toBe(1);
    await fleetTick(ctx);
    expect(ctx.metrics.fleet.snapshotsSent).toBe(1);
  });

  test("an owed snapshot goes out after the clock was set back", async () => {
    const ctx = makeCtx();
    mockWalk([sogDelta(OTHER, 1)]);
    const session = addMember(ctx, 1000, MEMBER);
    session.fleet.flushing = true;
    session.fleet.lastSnapshotAt = Date.now() + 3600_000;
    session.fleet.snapshotDue = true;
    await fleetTick(ctx);
    expect(ctx.metrics.fleet.snapshotsSent).toBe(1);
  });

  test("a tree walk is used for 3 seconds, whatever the clock says", () => {
    const ctx = makeCtx();
    const walk = mockWalk([sogDelta(OTHER, 1)]);
    const now = Date.now();
    const elapsed = jest.spyOn(performance, "now").mockReturnValue(1000);
    const join = (port) => fleet.queueJoinSnapshots(ctx, addMember(ctx, port, MEMBER), MEMBER);
    join(1000);
    jest.spyOn(Date, "now").mockReturnValue(now - 3600_000);
    elapsed.mockReturnValue(3999);
    join(1001);
    expect(walk).toHaveBeenCalledTimes(1);
    elapsed.mockReturnValue(4000);
    join(1002);
    expect(walk).toHaveBeenCalledTimes(2);
    elapsed.mockReturnValue(7000);
    fleet.onFleetDelta(ctx, sogDelta(OTHER, 2));
    expect(ctx.fleet.snapshotCache).toBeNull();
  });

  test("a tree that cannot be read is not cached and keeps the snapshot owed", () => {
    const ctx = makeCtx();
    const walk = jest.spyOn(valuesSnapshot, "readValuesSnapshot").mockReturnValue(null);
    const session = addMember(ctx, 1000, MEMBER);
    fleet.queueJoinSnapshots(ctx, session, MEMBER);
    expect(session.fleet.snapshotDue).toBe(true);
    expect(ctx.fleet.snapshotCache).toBeNull();
    expect(ctx.metrics.fleet?.snapshotsSent ?? 0).toBe(0);

    // A pass part-way through keeps its cursor while the tree is unreadable.
    session.fleet.snapshotCursor = "k";
    fleet.resumeSnapshot(ctx, session);
    expect(session.fleet.snapshotCursor).toBe("k");

    // Once the tree reads again, the owed snapshot goes out.
    walk.mockReturnValue({ deltas: [sogDelta(OTHER, 1)], valuesMapPaths: new Set() });
    session.fleet.snapshotCursor = null;
    session.fleet.lastSnapshotAt = 0;
    fleet.queueJoinSnapshots(ctx, session, MEMBER);
    expect(session.fleet.snapshotDue).toBe(false);
    const values = [...session.fleet.pending.values()].filter((v) => v.context === OTHER);
    expect(values.map((v) => v.value)).toEqual([1]);
  });

  test("a shared walk takes the last value when one live delta repeats a path", () => {
    const ctx = makeCtx();
    mockWalk([sogDelta(OTHER, 1, "n2k.115")]);
    const a = addMember(ctx, 1000, MEMBER);
    fleet.queueJoinSnapshots(ctx, a, MEMBER);
    const ts = new Date().toISOString();
    fleet.onFleetDelta(ctx, {
      context: OTHER,
      updates: [
        {
          $source: "n2k.200",
          timestamp: ts,
          values: [{ path: "navigation.speedOverGround", value: 2 }]
        },
        {
          $source: "n2k.300",
          timestamp: ts,
          values: [{ path: "navigation.speedOverGround", value: 3 }]
        }
      ]
    });
    const b = addMember(ctx, 2000, "vessels.urn:mrn:imo:mmsi:230000003");
    fleet.queueJoinSnapshots(ctx, b, b.fleet.self);
    const values = [...b.fleet.pending.values()].filter((v) => v.context === OTHER);
    expect(values.map((v) => [v.$source, v.value])).toEqual([["n2k.300", 3]]);
  });

  test("a shared walk keeps the other sources of a multi-source path", () => {
    const ctx = makeCtx();
    // An older server with only a values map: the walk returns both sources.
    const walk = mockWalk(
      [sogDelta(OTHER, 1, "n2k.115"), sogDelta(OTHER, 2, "n2k.200")],
      new Set([`${OTHER}\u0000navigation.speedOverGround`])
    );
    const a = addMember(ctx, 1000, MEMBER);
    fleet.queueJoinSnapshots(ctx, a, MEMBER);
    // Only one of the two sources updates between the joins.
    fleet.onFleetDelta(ctx, sogDelta(OTHER, 3, "n2k.115"));
    const b = addMember(ctx, 2000, "vessels.urn:mrn:imo:mmsi:230000003");
    fleet.queueJoinSnapshots(ctx, b, b.fleet.self);
    expect(walk).toHaveBeenCalledTimes(1);
    const values = [...b.fleet.pending.values()].filter((v) => v.context === OTHER);
    expect(values.map((v) => [v.$source, v.value]).sort()).toEqual([
      ["n2k.115", 3],
      ["n2k.200", 2]
    ]);
  });

  test("joins close together share one tree walk and still get newer values", () => {
    const ctx = makeCtx();
    const walk = mockWalk([sogDelta(OTHER, 1)]);
    const a = addMember(ctx, 1000, MEMBER);
    fleet.queueJoinSnapshots(ctx, a, MEMBER);
    // A value changes between the two joins.
    fleet.onFleetDelta(ctx, sogDelta(OTHER, 2));
    const b = addMember(ctx, 2000, "vessels.urn:mrn:imo:mmsi:230000003");
    fleet.queueJoinSnapshots(ctx, b, b.fleet.self);
    expect(walk).toHaveBeenCalledTimes(1);
    const values = [...b.fleet.pending.values()].filter((v) => v.context === OTHER);
    expect(values.map((v) => v.value)).toEqual([2]);
  });

  test("a shared walk leaves out a path whose source changed since, as a fresh walk would", () => {
    const ctx = makeCtx();
    const walk = mockWalk([sogDelta(OTHER, 1, "n2k.115")]);
    const a = addMember(ctx, 1000, MEMBER);
    fleet.queueJoinSnapshots(ctx, a, MEMBER);
    // Another source takes over the path between the two joins.
    fleet.onFleetDelta(ctx, sogDelta(OTHER, 2, "n2k.200"));
    const b = addMember(ctx, 2000, "vessels.urn:mrn:imo:mmsi:230000003");
    fleet.queueJoinSnapshots(ctx, b, b.fleet.self);
    expect(walk).toHaveBeenCalledTimes(1);
    const values = [...b.fleet.pending.values()].filter((v) => v.context === OTHER);
    expect(values.map((v) => [v.$source, v.value])).toEqual([["n2k.200", 2]]);
  });

  test("a shared walk sends only the latest of several source changes since", () => {
    const ctx = makeCtx();
    const walk = mockWalk([sogDelta(OTHER, 1, "n2k.115")]);
    const a = addMember(ctx, 1000, MEMBER);
    fleet.queueJoinSnapshots(ctx, a, MEMBER);
    // Two more sources take over the path in turn between the two joins.
    fleet.onFleetDelta(ctx, sogDelta(OTHER, 2, "n2k.200"));
    fleet.onFleetDelta(ctx, sogDelta(OTHER, 3, "n2k.300"));
    const b = addMember(ctx, 2000, "vessels.urn:mrn:imo:mmsi:230000003");
    fleet.queueJoinSnapshots(ctx, b, b.fleet.self);
    expect(walk).toHaveBeenCalledTimes(1);
    const values = [...b.fleet.pending.values()].filter((v) => v.context === OTHER);
    expect(values.map((v) => [v.$source, v.value])).toEqual([["n2k.300", 3]]);
  });
});

describe("I7: selective FLEET_ACK", () => {
  test("packets reported received behind a gap are not retransmitted on timeout", async () => {
    const ctx = makeCtx();
    const session = addMember(ctx, 1000, MEMBER);
    const queue = session.fleet.retransmitQueue;
    for (let seq = 0; seq < 4; seq++) {
      queue.add(seq, Buffer.from([seq]));
    }
    // Cumulative 0; 2 and 3 received (bits 1 and 2 = sequences 2 and 3).
    const ack = new PacketBuilder({ protocolVersion: 3, secretKey: SECRET }).buildFleetAckPacket(
      session.fleet.stream,
      0,
      { received: (1 << 1) | (1 << 2) }
    );
    handleFleetAck(ctx, ctx.packetParser.parseHeader(ack, { secretKey: SECRET }), session);
    session.fleet.tokens = 1e6;
    ctx.sent.length = 0;
    await retransmitStale(ctx, session, Date.now() + 5000);
    expect(ctx.sent.map((s) => s.pkt[0])).toEqual([1]);
  });

  test("a packet an ACK reports received while its NAK batch is sending is not resent", async () => {
    const ctx = makeCtx();
    const session = addMember(ctx, 1000, MEMBER);
    const queue = session.fleet.retransmitQueue;
    for (let seq = 0; seq < 4; seq++) {
      queue.add(seq, Buffer.from([seq]));
    }
    const builder = new PacketBuilder({ protocolVersion: 3, secretKey: SECRET });
    // The client receives 3 while the server resends 1 from the NAK [1, 3];
    // its ACK (cumulative 0, 3 received) is handled during that send.
    const ack = ctx.packetParser.parseHeader(
      builder.buildFleetAckPacket(session.fleet.stream, 0, { received: 1 << 2 }),
      { secretKey: SECRET }
    );
    const socket = ctx.state.socketUdp;
    const send = socket.send.getMockImplementation();
    socket.send.mockImplementation((pkt, port, address, cb) => {
      handleFleetAck(ctx, ack, session);
      send(pkt, port, address, cb);
    });
    session.fleet.tokens = 1e6;
    ctx.sent.length = 0;
    const nak = builder.buildFleetNakPacket(session.fleet.stream, [1, 3]);
    await handleFleetNak(ctx, ctx.packetParser.parseHeader(nak, { secretKey: SECRET }), session);
    expect(ctx.sent.map((s) => s.pkt[0])).toEqual([1]);
  });

  test("a delayed NAK for a packet the latest ACK reports received is ignored", async () => {
    const ctx = makeCtx();
    const session = addMember(ctx, 1000, MEMBER);
    const queue = session.fleet.retransmitQueue;
    for (let seq = 0; seq < 4; seq++) {
      queue.add(seq, Buffer.from([seq]));
    }
    const builder = new PacketBuilder({ protocolVersion: 3, secretKey: SECRET });
    // Cumulative 0; 2 and 3 received.
    const ack = builder.buildFleetAckPacket(session.fleet.stream, 0, {
      received: (1 << 1) | (1 << 2)
    });
    handleFleetAck(ctx, ctx.packetParser.parseHeader(ack, { secretKey: SECRET }), session);
    session.fleet.tokens = 1e6;
    ctx.sent.length = 0;
    // A NAK the client sent for 2 and 3 before they arrived.
    const nak = builder.buildFleetNakPacket(session.fleet.stream, [2, 3]);
    await handleFleetNak(ctx, ctx.packetParser.parseHeader(nak, { secretKey: SECRET }), session);
    expect(ctx.sent).toEqual([]);
    expect(ctx.metrics.fleet?.rateBackoffs ?? 0).toBe(0);
    expect(session.fleet.rateFactor).toBe(1);
    // Sequence 1 is still missing: a NAK for it is answered and counted.
    const nak1 = builder.buildFleetNakPacket(session.fleet.stream, [1, 2]);
    await handleFleetNak(ctx, ctx.packetParser.parseHeader(nak1, { secretKey: SECRET }), session);
    expect(ctx.sent.map((s) => s.pkt[0])).toEqual([1]);
    expect(ctx.metrics.fleet.rateBackoffs).toBe(1);
  });

  test("a reordered ACK with the same cumulative sequence does not drop reported packets", async () => {
    const ctx = makeCtx();
    const session = addMember(ctx, 1000, MEMBER);
    const queue = session.fleet.retransmitQueue;
    for (let seq = 0; seq < 4; seq++) {
      queue.add(seq, Buffer.from([seq]));
    }
    const builder = new PacketBuilder({ protocolVersion: 3, secretKey: SECRET });
    const ackWith = (received) =>
      ctx.packetParser.parseHeader(
        builder.buildFleetAckPacket(session.fleet.stream, 0, { received }),
        { secretKey: SECRET }
      );
    // The newer ACK (2 and 3 received) overtakes the older one (only 2).
    handleFleetAck(ctx, ackWith((1 << 1) | (1 << 2)), session);
    handleFleetAck(ctx, ackWith(1 << 1), session);
    session.fleet.tokens = 1e6;
    ctx.sent.length = 0;
    await retransmitStale(ctx, session, Date.now() + 5000);
    expect(ctx.sent.map((s) => s.pkt[0])).toEqual([1]);
  });

  test("a gap behind 16 selectively acknowledged packets is still retransmitted", async () => {
    const ctx = makeCtx();
    const session = addMember(ctx, 1000, MEMBER);
    const queue = session.fleet.retransmitQueue;
    for (let seq = 0; seq <= 18; seq++) {
      queue.add(seq, Buffer.from([seq]));
    }
    // Cumulative 0; 2..17 received (bits 1..16), 1 and 18 lost.
    let received = 0;
    for (let seq = 2; seq <= 17; seq++) {
      received |= 1 << (seq - 1);
    }
    const ack = new PacketBuilder({ protocolVersion: 3, secretKey: SECRET }).buildFleetAckPacket(
      session.fleet.stream,
      0,
      { received: received >>> 0 }
    );
    handleFleetAck(ctx, ctx.packetParser.parseHeader(ack, { secretKey: SECRET }), session);
    session.fleet.tokens = 1e6;
    ctx.sent.length = 0;
    await retransmitStale(ctx, session, Date.now() + 5000);
    expect(ctx.sent.map((s) => s.pkt[0])).toEqual([1, 18]);
  });

  test("the client's FLEET_ACK carries the received bitmap", async () => {
    const harness = require("../helpers/fleet-harness");
    const hub = harness.makeHub({ enabled: true, batchIntervalMs: 100 });
    const a = harness.makeClient("230000001", 40001);
    try {
      await a.client.sendHello(harness.HUB_ADDR, harness.HUB_PORT);
      await harness.deliverToHub(hub, a);
      await harness.deliverToClient(hub, a);
      const parser = new (require("../../lib/packet").PacketParser)({
        secretKey: SECRET
      });
      const acks = a.toHub
        .filter((pkt) => pkt[3] === 0x0b)
        .map((pkt) => parser.parseHeader(pkt, { epoch: a.port }));
      expect(acks.length).toBeGreaterThan(0);
      expect(acks[0].payload.length).toBe(12);
    } finally {
      hub.server.stop();
      a.client.stop();
    }
  });

  test("the builder appends the received bitmap only when given", () => {
    const b = new PacketBuilder({ protocolVersion: 3, secretKey: SECRET });
    const plain = b.buildFleetAckPacket(7, 5);
    const sack = b.buildFleetAckPacket(7, 5, { received: 0x6 });
    expect(sack.length - plain.length).toBe(4);
    expect(sack.readUInt32BE(15 + 8)).toBe(0x6);
  });
});

describe("F11: own uplink coming back over the fleet channel", () => {
  function runtime(learned) {
    return {
      self: MEMBER,
      pathFilter: null,
      appliedTimes: new Map(),
      learnedContexts: learned
    };
  }

  test("an update with a context and $source this client uplinked is dropped, not learned", () => {
    const learned = new LearnedContexts(null);
    const now = Date.now();
    learned.noteUplink("vessels.urn:mrn:imo:mmsi:244000001", "ais.local", now);
    const ctx = {
      app: { handleMessage: jest.fn(), debug: jest.fn() },
      metricsApi: { metrics: {} }
    };

    dispatchFleetDeltas(ctx, runtime(learned), [
      sogDelta("vessels.urn:mrn:imo:mmsi:244000001", 3, "ais.local"),
      sogDelta(OTHER, 4, "n2k.115")
    ]);
    expect(learned.has("vessels.urn:mrn:imo:mmsi:244000001")).toBe(false);
    expect(learned.has(OTHER)).toBe(true);
    expect(ctx.metricsApi.metrics.fleet.ownUplinkDrops).toBe(1);
    expect(ctx.app.handleMessage).toHaveBeenCalledTimes(1);
  });

  test("the uplink records the (context, $source) pairs it sends", () => {
    const learned = new LearnedContexts(null);
    const app = { debug: jest.fn(), error: jest.fn() };
    const ctx = {
      state: { readyToSend: true, subscribing: false, deltas: [], fleetLearnedContexts: learned },
      metrics: createMetrics().metrics,
      options: {},
      appProxy: app,
      app,
      instanceId: "a",
      services: { enqueueMetaDiff: jest.fn(), flushDeltaBatch: jest.fn(() => Promise.resolve()) },
      recordError: jest.fn(),
      scheduleReportOutputMessages: jest.fn(),
      recentOutboundDeltas: new Map(),
      cleanupDedupeMap: jest.fn()
    };
    processDelta(ctx, sogDelta("vessels.urn:mrn:imo:mmsi:244000001", 3, "ais.local"));
    expect(
      learned.uplinkedRecently("vessels.urn:mrn:imo:mmsi:244000001", "ais.local", Date.now())
    ).toBe(true);
  });
});
