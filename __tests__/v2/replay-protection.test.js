"use strict";

/**
 * H3 end-to-end anti-replay tests: somebody who does not have the key records packets and sends
 * them again, whenever and from wherever they like. Each packet of a client counts once.
 */

const { MAX_CLIENT_RUNS } = require("../../lib/foundation/constants");
const { PacketType } = require("../../lib/packet");
const { removeSession } = require("../../lib/transport/pipeline/reliable-server/sessions");
const { HERE, startClient, startServer, stopServers } = require("../helpers/reliable-server");

const OTHER_PORT = { address: HERE.address, port: 61234 };
const ELSEWHERE = { address: "203.0.113.9", port: 40000 };

let now;

beforeEach(() => {
  // Each HELLO has a time of its own.
  now = 1_800_000_000_000;
  jest.spyOn(Date, "now").mockImplementation(() => now++);
});

afterEach(() => {
  stopServers();
  jest.restoreAllMocks();
});

describe("H3 anti-replay", () => {
  test("a packet counts once while the session lives, and after it has ended", async () => {
    const { receive, values, metrics, endSessions, ctx } = startServer();
    const boat = startClient(1000);
    const [hello, data] = [boat.hello(), boat.data(4)];
    await receive(hello);
    await receive(data);
    // Still in the session's memory, it can be a retransmit that has crossed the ACK.
    await receive(data);
    expect([metrics.duplicatePackets, metrics.replayedPackets]).toEqual([1, 0]);

    endSessions();
    await receive(data);
    // Nor does the HELLO let it in once more.
    await receive(hello);
    await receive(data);
    expect(values()).toEqual([4]);
    expect(metrics.replayedPackets).toBe(3);
    // A copy is no sign that the client is there.
    expect(ctx.clientSessions.size).toBe(0);
  });

  /** What a client sends besides HELLO and DATA. */
  const others = ({ heartbeat, metadata, builder }) => [
    heartbeat(),
    metadata(1, []),
    builder.buildFleetAckPacket(7, 1),
    builder.buildFleetNakPacket(7, [2])
  ];

  test("so does each one that carries no data: it shows that the client is there, a copy does not", async () => {
    const { receive, metrics, ctx } = startServer();
    const boat = startClient(1000);
    await receive(boat.hello());
    const [run] = ctx.runs.values();
    const packets = [...others(boat), ...others(boat)];
    for (const packet of packets) {
      for (const isNew of [true, false]) {
        run.heardAt = 0;
        await receive(packet);
        expect(run.heardAt > 0).toBe(isNew);
      }
    }
    expect(metrics.replayedPackets).toBe(packets.length);
  });

  test("only HELLO and DATA start a session: the rest can be late, from a client that is gone", async () => {
    const { receive, endSessions, ctx } = startServer();
    const boat = startClient(1000);
    await receive(boat.hello());
    endSessions();
    const [run] = ctx.runs.values();
    run.heardAt = 0;
    for (const packet of others(boat)) {
      await receive(packet);
    }
    expect([ctx.clientSessions.size, run.heardAt]).toEqual([0, 0]);
    await receive(boat.data(1));
    expect(ctx.clientSessions.size).toBe(1);
    endSessions();
    await receive(boat.hello());
    expect(ctx.clientSessions.size).toBe(1);
  });

  test("the server does not take its own packets for those of the client, if it gets them back", async () => {
    const { receive, sent, endSessions, ctx } = startServer({ requestFullStatusOnRestart: true });
    const boat = startClient(1000);
    await receive(boat.hello());
    await receive(boat.data(1));
    await receive(boat.data(2, { sequence: 502 }));
    ctx.clientSessions.forEach(({ sequenceTracker }) => sequenceTracker.onLossDetected([501]));
    endSessions();
    expect(new Set(sent.map(({ packet }) => packet[3]))).toEqual(
      new Set([
        PacketType.ACK,
        PacketType.NAK,
        PacketType.META_REQUEST,
        PacketType.FULL_STATUS_REQUEST
      ])
    );
    for (const { packet } of [...sent]) {
      await receive(packet);
    }
    expect(ctx.clientSessions.size).toBe(0);
    // Their numbers are far ahead of its own.
    await receive(boat.data(3, { sequence: 503 }));
    const [run] = ctx.runs.values();
    run.heardAt = 0;
    await receive(boat.heartbeat());
    expect(run.heardAt).toBeGreaterThan(0);
  });

  test.each([
    ["another port", OTHER_PORT],
    ["elsewhere", ELSEWHERE]
  ])("nothing is taken from %s, whether it has arrived or not", async (_, from) => {
    const { receive, values, metrics, ctx } = startServer();
    const boat = startClient(1000);
    await receive(boat.hello());
    const packets = [boat.data(1), boat.data(2), boat.heartbeat()];
    await receive(packets[0]);
    for (const packet of packets) {
      await receive(packet, from);
    }
    expect(values()).toEqual([1]);
    expect(metrics.epochAuthPending).toBe(3);
    expect(ctx.clientSessions.size).toBe(1);

    // The client says HELLO there when it has really moved.
    await receive(boat.hello({ oldest: 501 }), from);
    await receive(packets[1], from);
    expect(values()).toEqual([1, 2]);
  });

  test("a restarted client begins anew, wherever its numbers start", async () => {
    const { receive, values, metrics } = startServer();
    const before = startClient(1000, { sequence: 900_000 });
    const old = before.data(1);
    await receive(before.hello({ oldest: 900_000 }));
    await receive(old);
    // Just below the old ones, and far below.
    for (const [epoch, sequence] of [
      [2000, 899_990],
      [3000, 50]
    ]) {
      const after = startClient(epoch, { sequence });
      await receive(after.hello());
      await receive(after.data(epoch));
      await receive(after.data(epoch + 1));
      await receive(old);
    }
    expect(values()).toEqual([1, 2000, 2001, 3000, 3001]);
    expect(metrics.replayedPackets).toBe(2);
  });

  test("nobody can take the place of a client with a HELLO of another one", async () => {
    const { receive, values, ctx } = startServer();
    const boat = startClient(5000);
    await receive(boat.hello());
    await receive(boat.data(1));
    // From the address of the client: the server has never had these HELLOs.
    for (const epoch of [1000, 9000]) {
      const other = startClient(epoch);
      await receive(other.hello());
      await receive(boat.data(epoch));
    }
    const last = boat.data(2);
    await receive(last);
    await receive(last);
    expect(values()).toEqual([1, 1000, 9000, 2]);
    expect(ctx.clientSessions.get("10.0.0.5:6000").sequenceTracker.expectedSeq).toBe(504);
  });

  test("a HELLO that got lost on its way takes the client away until its next one", async () => {
    const { receive, values } = startServer();
    const boat = startClient(1000);
    await receive(boat.hello());
    const recorded = boat.hello();
    await receive(recorded, ELSEWHERE);
    const data = boat.data(1);
    await receive(data);
    expect(values()).toEqual([]);
    // As it gets no ACK, it says HELLO and sends the data again.
    await receive(boat.hello({ oldest: 500 }));
    await receive(data);
    // The same works only once.
    await receive(recorded, ELSEWHERE);
    await receive(boat.data(2));
    expect(values()).toEqual([1, 2]);
  });

  test("a restarted server takes nothing from before the client's HELLO", async () => {
    const boat = startClient(1000);
    const before = [boat.hello(), boat.data(1), boat.data(2)];
    const waiting = boat.data(3);

    const { receive, values } = startServer();
    await receive(boat.hello({ oldest: waiting.readUInt32BE(5) }));
    for (const packet of before) {
      await receive(packet);
    }
    await receive(waiting);
    await receive(boat.data(4));
    expect(values()).toEqual([3, 4]);
  });

  test("also if somebody was faster than the client with an older HELLO", async () => {
    const boat = startClient(1000);
    const before = [boat.hello(), boat.data(1), boat.data(2)];

    const { receive, values } = startServer();
    await receive(before[0], ELSEWHERE);
    await receive(boat.hello());
    await receive(before[1], ELSEWHERE);
    await receive(before[1]);
    await receive(before[2]);
    await receive(boat.data(3));
    expect(values()).toEqual([3]);
  });

  test("a resent packet far behind the newest is taken, but not what the client no longer has", async () => {
    const { receive, values } = startServer();
    const boat = startClient(1000, { sequence: 0 });
    await receive(boat.hello());
    const [first, second] = [boat.data("first"), boat.data("second")];
    await receive(boat.data("newest", { sequence: 50_000 }));
    await receive(second);
    await receive(boat.hello({ oldest: 1 }));
    await receive(first);
    expect(values()).toEqual(["newest", "second"]);
  });

  test("the server remembers clients for longer than their sessions, but not without end", async () => {
    let time = performance.now();
    jest.spyOn(performance, "now").mockImplementation(() => (time += 1));
    const { receive, ctx, endSessions } = startServer();
    const [first, second, present] = [1, 2, 3].map((epoch) => startClient(epoch));
    await receive(first.hello(), ELSEWHERE);
    await receive(second.hello(), ELSEWHERE);
    await receive(first.data("still there"), ELSEWHERE);
    endSessions();
    await receive(present.hello());
    for (let epoch = 4; epoch <= MAX_CLIENT_RUNS + 1; epoch++) {
      const at = { address: "198.51.100.7", port: epoch };
      await receive(startClient(epoch).hello(), at);
      removeSession(ctx, `${at.address}:${at.port}`);
    }
    expect(ctx.runs.size).toBe(MAX_CLIENT_RUNS);
    // The one has made room that was silent for longest, not the one that said HELLO first.
    expect([1, 2, 3, 4].map((epoch) => ctx.runs.has(epoch))).toEqual([true, false, true, true]);
    // Never one that is there.
    await receive(startClient(1000).hello(), ELSEWHERE);
    await receive(startClient(1001).hello(), ELSEWHERE);
    expect([1, 2, 3, 4].map((epoch) => ctx.runs.has(epoch))).toEqual([false, false, true, false]);
  });
});

describe("METADATA anti-replay", () => {
  const entry = (path) => ({ context: "vessels.self", path, meta: { units: "m/s" } });
  const paths = (app) =>
    app.handleMessage.mock.calls.flatMap(([, { updates }]) => updates[0].meta.map((m) => m.path));

  test("a packet counts once, also after the session has ended", async () => {
    const { app, receive, metrics, endSessions, ctx } = startServer();
    const boat = startClient(1000);
    await receive(boat.hello());
    const packet = boat.metadata(0, [entry("a")]);
    await receive(packet);
    endSessions();
    await receive(packet);
    expect(paths(app)).toEqual(["a"]);
    expect(metrics.replayedPackets).toBe(1);
    expect(ctx.clientSessions.size).toBe(0);
    await receive(boat.hello());
    await receive(packet);
    await receive(boat.metadata(1, [entry("b")]));
    expect(paths(app)).toEqual(["a", "b"]);
  });

  test("a late packet does not bring back older metadata, also after the session has ended", async () => {
    const { app, receive, metrics, endSessions } = startServer();
    const boat = startClient(1000);
    await receive(boat.hello());
    await receive(boat.metadata(0, [entry("a")]));
    // It is on its way while the next one arrives.
    const late = boat.metadata(1, [entry("late")]);
    await receive(boat.metadata(2, [entry("b")]));
    endSessions();
    await receive(boat.hello());
    await receive(late);
    expect(paths(app)).toEqual(["a", "b"]);
    expect(metrics.duplicatePackets).toBe(1);
    await receive(boat.metadata(3, [entry("c")]));
    expect(paths(app)).toEqual(["a", "b", "c"]);
  });

  test("a restarted client numbers its envelopes from 0 again", async () => {
    const { app, receive } = startServer();
    const before = startClient(1000);
    await receive(before.hello());
    for (let seq = 0; seq < 10; seq++) {
      await receive(before.metadata(seq, [entry(`old-${seq}`)]));
    }
    const after = startClient(2000);
    await receive(after.hello());
    await receive(after.metadata(0, [entry("new")]));
    expect(paths(app).slice(-2)).toEqual(["old-9", "new"]);
  });

  test("copies do not use up what a client may send in a second", async () => {
    const { app, receive, metrics } = startServer();
    jest.spyOn(performance, "now").mockReturnValue(1000);
    const boat = startClient(1000);
    await receive(boat.hello());
    const [data, metadata] = [boat.data(1), boat.metadata(0, [entry("a")])];
    for (let i = 0; i < 300; i++) {
      await receive(data);
      await receive(metadata);
    }
    await receive(boat.metadata(1, [entry("b")]));
    expect(metrics.rateLimitedPackets ?? 0).toBe(0);
    expect(app.handleMessage).toHaveBeenCalledTimes(3);
  });
});

describe("META entry structural bounds", () => {
  test("drops entries that exceed depth/size bounds, keeps real Signal K meta", async () => {
    const { app, receive } = startServer();
    const boat = startClient(1000);
    await receive(boat.hello());

    let deep = { end: true };
    for (let i = 0; i < 12; i++) {
      deep = { nest: deep };
    }
    const entries = [
      // Realistic meta: units, description, zones — must pass.
      {
        context: "vessels.self",
        path: "electrical.batteries.0.voltage",
        meta: {
          units: "V",
          description: "House battery voltage",
          zones: [{ lower: 11.5, state: "alarm", message: "Low voltage" }]
        }
      },
      // Structurally unbounded / hostile shapes — must be dropped.
      { context: "vessels.self", path: "a.b", meta: deep },
      { context: "vessels.self", path: "a.c", meta: { ["x".repeat(5000)]: 1 } },
      { context: "vessels.self", path: "x".repeat(1000), meta: { units: "V" } },
      { context: "vessels.self", path: "a.d", meta: { __proto__2: 1, constructor: {} } }
    ];
    await receive(boat.metadata(0, entries));

    expect(app.handleMessage).toHaveBeenCalledTimes(1);
    const delta = app.handleMessage.mock.calls[0][1];
    const metaItems = delta.updates[0].meta;
    expect(metaItems).toHaveLength(1);
    expect(metaItems[0].path).toBe("electrical.batteries.0.voltage");
    expect(metaItems[0].value.units).toBe("V");
  });
});
