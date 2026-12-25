"use strict";

/**
 * Fleet sharing hardening (protocol-v3-spec §15): regression tests for the
 * server's side, with a mocked clock so rate and ordering checks do not
 * depend on CI speed.
 */

const {
  onFleetDelta,
  requeuePending,
  serverSelf
} = require("../../src/transport/pipeline/reliable-server/fleet");
const { fleetTick } = require("../../src/transport/pipeline/reliable-server/fleet-sender");
const { handleFleetNak } = require("../../src/transport/pipeline/reliable-server/fleet-recovery");
const {
  expireIdleSessions,
  removeSession
} = require("../../src/transport/pipeline/reliable-server/sessions");
const { encodeFleetIdentity } = require("../../src/codec/fleet-identity");
const {
  FLEET_CAPABILITY,
  FLEET_KEEPALIVE_MS,
  FLEET_MAX_RETRANSMITS,
  MAX_CLIENT_RUNS,
  MAX_CLIENT_SESSIONS
} = require("../../src/foundation/constants");
const { PacketParser, PacketType } = require("../../src/codec/packet-codec");
const { decodeFleetPayload } = require("../../src/codec/fleet-payload");
const {
  SECRET: secretKey,
  startClient,
  startServer,
  stopServers
} = require("../helpers/reliable-server");

const THERE = { address: "10.0.0.6", port: 7000 };
const EPOCH = 1000;
const vessel = ["vessels.me", "Aurora"];
/** A FLEET_ACK with this confirms a stream before anything has arrived. */
const NOTHING_YET = 0xffffffff;

let now;

beforeEach(() => {
  now = 1_000_000;
  jest.spyOn(Date, "now").mockImplementation(() => now);
});

afterEach(() => {
  stopServers();
  jest.restoreAllMocks();
});

/** What a HELLO says that asks for fleet data. */
const asks = (self = "vessels.me", more = {}) => ({
  capabilities: [FLEET_CAPABILITY],
  fleet: encodeFleetIdentity({ self, nonce: "0123456789abcdef", ...more }, secretKey)
});

/** A server with fleet sharing and one member. */
async function makeServer(fleetSharing, { confirmed = true, serverMmsi = "999000000" } = {}) {
  const server = startServer(
    { fleetSharing: { enabled: true, ...fleetSharing } },
    { getSelfPath: (path) => (path === "mmsi" ? serverMmsi : undefined) }
  );
  const { ctx, receive, sent } = server;
  const client = startClient(EPOCH, { vessel });
  await receive(client.hello(asks()));
  const [session] = ctx.clientSessions.values();
  // Unless a test says otherwise, the client has already confirmed the
  // stream with a FLEET_ACK (§15.4).
  if (confirmed) {
    await receive(client.builder.buildFleetAckPacket(session.fleet.stream, NOTHING_YET));
  }
  return { ...server, client, session, packets: sent };
}

/** The FLEET_DATA that the server has sent, each with where to. */
function fleetPackets(sent, epoch = EPOCH) {
  const parser = new PacketParser({ secretKey });
  return sent
    .filter(({ packet }) => packet[3] === PacketType.FLEET_DATA)
    .map(({ packet, to }) => ({ to, ...parser.parseHeader(packet, { epoch }) }));
}

/** Decode every distinct one into its deltas. */
async function decodeAll(sent) {
  const parser = new PacketParser({ secretKey });
  const seen = new Set();
  const deltas = [];
  for (const { sequence, payload } of fleetPackets(sent)) {
    if (seen.has(sequence)) {
      continue;
    }
    seen.add(sequence);
    const { encrypted } = parser.parseFleetDataPayload(payload);
    const flags = { messagepack: false, pathDictionary: false };
    deltas.push(...(await decodeFleetPayload(encrypted, flags, { secretKey })));
  }
  return deltas;
}

/** Distinct sequences, and every send including retransmits. */
function fleetDataSent(sent) {
  const data = fleetPackets(sent);
  return { distinct: new Set(data.map(({ sequence }) => sequence)).size, sends: data.length };
}

async function receiveAll(receive, packets) {
  for (const packet of packets) {
    await receive(packet);
  }
}

/** What the server has answered to the HELLOs. */
const helloAcks = ({ answers }, epoch = EPOCH) =>
  answers(PacketType.HELLO_ACK, epoch).map(({ to, payload }) => ({
    to,
    ...JSON.parse(payload.toString())
  }));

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

/** Let time pass, with a fleet tick each second. */
async function tick(ctx, seconds) {
  for (let i = 0; i < seconds; i++) {
    await fleetTick(ctx);
    now += 1000;
  }
}

describe("fleet sender ordering", () => {
  test("under a saturated budget every path is still sent, oldest-waiting first", async () => {
    const { ctx, session, packets } = await makeServer({ scope: "all", maxBytesPerSec: 512 });
    const targets = 200;
    for (let round = 0; round < 60; round++) {
      for (let i = 0; i < targets; i++) {
        onFleetDelta(ctx, {
          context: `vessels.t${i}`,
          updates: [
            {
              $source: "ais",
              timestamp: new Date(now).toISOString(),
              values: [{ path: "navigation.speedOverGround", value: round + i / 1000 }]
            }
          ]
        });
      }
      await tick(ctx, 1);
      // A perfect link: the client acknowledges everything sent so far.
      session.fleet.retransmitQueue.acknowledge((session.fleet.nextSeq - 1) >>> 0);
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

describe("fleet coalescing", () => {
  test("a value replaced while it waits is sent only in its newest form", async () => {
    const { ctx, packets } = await makeServer({ scope: "all" });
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

  test("values put back after a deferred send go to the head of the queue", async () => {
    const { ctx, session } = await makeServer({ scope: "all" });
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
  test("a recorded HELLO without a fleet request cannot take a member out of the fleet", async () => {
    // From before the client asked for fleet sharing.
    const { hello } = startClient(EPOCH);
    const recorded = [hello(), hello({ ...asks(), fleet: "not-an-identity" })];
    now += 1000;
    const { ctx, client, receive, session, metrics } = await makeServer({});
    now += 1000;
    for (const packet of recorded) {
      await receive(packet);
    }
    expect(ctx.fleet.members.get("vessels.me")).toBe(EPOCH);
    expect(metrics.fleet.identityRejected).toBe(0);
    // A newer HELLO without the request is the client turning sharing off.
    await receive(client.hello());
    expect(session.fleet).toBeNull();
    expect(ctx.fleet.members.has("vessels.me")).toBe(false);
  });

  test("a vessel that restarts is the member, also elsewhere and with its clock set back", async () => {
    const server = await makeServer({});
    const { ctx, receive, metrics } = server;
    // The epoch is persisted and raised on every restart; the clock is not.
    now -= 900_000;
    await receive(startClient(EPOCH + 1, { vessel }).hello(asks()), THERE);
    expect(ctx.fleet.members.get("vessels.me")).toBe(EPOCH + 1);
    expect(helloAcks(server, EPOCH + 1)).toMatchObject([
      { to: "10.0.0.6:7000", accepted: [FLEET_CAPABILITY] }
    ]);
    // A HELLO of its last start that the server has not had yet.
    now += 1_800_000;
    await receive(server.client.hello(asks()));
    expect(ctx.fleet.members.get("vessels.me")).toBe(EPOCH + 1);
    expect(metrics.fleet.replayedHellos).toBe(1);
  });

  // The client leaves it out of a HELLO that would be too long with it.
  test("a HELLO that asks for the fleet without saying which vessel it is changes nothing", async () => {
    const { ctx, receive, metrics, client, session } = await makeServer({});
    const { stream } = session.fleet;
    const { fleet, ...rest } = asks();
    expect(fleet).toBeDefined();
    await receive(client.hello(rest));
    expect(session.fleet).toMatchObject({ stream, confirmed: true });
    expect(ctx.fleet.members.get("vessels.me")).toBe(EPOCH);
    expect(metrics.fleet.identityRejected).toBe(0);
  });

  // The connection can have got another name since.
  test.each(["c", "old name"])(
    "a late HELLO of its last start as %s, from the same address, does not disturb a member",
    async (name) => {
      const { ctx, receive, metrics, client, session } = await makeServer({});
      const { stream } = session.fleet;
      // The server has been restarted, or has not had it: it does not know that start.
      await receive(startClient(EPOCH - 1, { name, vessel }).hello(asks()));
      expect(metrics.fleet.replayedHellos).toBe(1);
      expect(ctx.fleet.members.get("vessels.me")).toBe(EPOCH);
      expect(ctx.clientSessions.get(session.key)).toBe(session);
      expect(session.fleet).toMatchObject({ stream, confirmed: true });
      // The address can have got another client. That one takes its place, but not its vessel.
      await receive(startClient(EPOCH + 1, { name: "other" }).hello());
      expect(ctx.clientSessions.has(session.key)).toBe(false);
      expect(ctx.fleet.members.get("vessels.me")).toBe(EPOCH);
      await receive(client.data("1"));
      expect(ctx.clientSessions.has(session.key)).toBe(true);
    }
  );

  test("a member that has nothing to send keeps its session and its vessel", async () => {
    const { ctx, receive, client, session } = await makeServer({});
    const [date, time] = [now, performance.now()];
    const clock = jest.spyOn(performance, "now");
    for (let ms = 60_000; ms <= 10 * 60_000; ms += 60_000) {
      now = date + ms;
      clock.mockReturnValue(time + ms);
      await receive(client.heartbeat());
      // It confirms each keepalive of the server.
      await receive(client.builder.buildFleetAckPacket(session.fleet.stream, NOTHING_YET));
      expireIdleSessions(ctx);
      await fleetTick(ctx);
    }
    expect(ctx.clientSessions.get(session.key)).toBe(session);
    expect(ctx.fleet.members.get("vessels.me")).toBe(EPOCH);
  });

  test("a client that has not shown for 5 minutes that it is in the fleet is not, though it sends", async () => {
    const server = await makeServer({ scope: "all" });
    const { ctx, receive, metrics, client, session, packets } = server;
    enqueueValues(ctx, 1, now);
    const time = performance.now();
    jest.spyOn(performance, "now").mockReturnValue(time + 5 * 60_000 + 1);
    await receive(client.data("1"));
    await fleetTick(ctx);
    expect(ctx.clientSessions.get(session.key)).toBe(session);
    expect(ctx.fleet.members.size).toBe(0);
    // So it gets nothing either, and says HELLO when it misses that.
    expect(fleetPackets(packets)).toEqual([]);
    expect(session.fleet).toBeNull();
    expect(metrics.fleet.members).toBe(0);
    await receive(client.hello(asks()));
    expect(ctx.fleet.members.get("vessels.me")).toBe(EPOCH);
    expect(session.fleet).not.toBeNull();
  });

  // Recorded ones have arrived before. Late ones have not, and another client has the address now.
  test.each([
    ["recorded", async ({ receive }, packets) => receiveAll(receive, packets())],
    ["late", async ({ receive }) => receive(startClient(EPOCH + 1, { name: "other" }).hello())]
  ])("%s packets do not keep the vessel of a client that is gone", async (kind, before) => {
    const server = await makeServer({});
    const { ctx, receive, client, session } = server;
    const { stream } = session.fleet;
    const make = () => [
      client.data("1"),
      client.heartbeat(),
      client.builder.buildFleetAckPacket(stream, NOTHING_YET),
      client.builder.buildFleetNakPacket(stream, [0])
    ];
    const recorded = make();
    await before(server, () => recorded);
    const [date, time] = [now, performance.now()];
    const clock = jest.spyOn(performance, "now");
    for (const [ms, count] of [
      [4 * 60_000, 1],
      [5 * 60_000 + 1, 0]
    ]) {
      now = date + ms;
      clock.mockReturnValue(time + ms);
      await receiveAll(receive, kind === "late" ? make() : recorded);
      expireIdleSessions(ctx);
      await fleetTick(ctx);
      expect(ctx.fleet.members.size).toBe(count);
    }
    // Late DATA starts a session again, but not one that is in the fleet.
    expect(ctx.clientSessions.has(session.key)).toBe(kind === "late");
    // The client is back.
    await receive(client.hello(asks()));
    await fleetTick(ctx);
    expect(ctx.fleet.members.size).toBe(1);
  });

  test.each([
    ["it has not been in the fleet for 5 minutes", ({ later }) => later(5 * 60_000 + 1)],
    ["the server has forgotten it", ({ ctx }) => ctx.runs.delete(EPOCH)]
  ])("a member that has to make room keeps its vessel until %s", async (_, end) => {
    const { app, ctx, receive, metrics, session, client } = await makeServer({});
    const about = (from, value) => from.data(value, { context: "vessels.me" });
    const other = startClient(2000, { name: "other" });
    await receive(other.hello(), THERE);
    removeSession(ctx, `${THERE.address}:${THERE.port}`);
    // The server is full, and the member is the most silent client.
    for (let i = 1; i < MAX_CLIENT_SESSIONS; i++) {
      await receive(startClient(3000 + i).hello(), { address: `10.1.0.${i}`, port: 1 });
    }
    await receive(about(other, "1"), THERE);
    expect(ctx.clientSessions.has(session.key)).toBe(false);
    expect(ctx.clientSessions.size).toBe(MAX_CLIENT_SESSIONS);
    await fleetTick(ctx);
    await receive(about(other, "2"), THERE);
    expect(metrics.fleet.originDrops).toBe(2);
    expect(app.handleMessage).not.toHaveBeenCalled();
    // The member itself goes on.
    await receive(about(client, "3"));
    expect(app.handleMessage).toHaveBeenCalledTimes(1);

    removeSession(ctx, session.key);
    const time = performance.now();
    end({ ctx, later: (ms) => jest.spyOn(performance, "now").mockReturnValue(time + ms) });
    await fleetTick(ctx);
    expect(ctx.fleet.members.size).toBe(0);
    await receive(about(other, "4"), THERE);
    expect(app.handleMessage).toHaveBeenCalledTimes(2);
  });

  test("a client that the server had to forget has no vessel until it declares one again", async () => {
    const { ctx, receive, client } = await makeServer({});
    for (let i = 0; i < MAX_CLIENT_RUNS; i++) {
      await receive(startClient(2000 + i).hello(), { address: `10.1.0.${i}`, port: 1 });
    }
    expect(ctx.runs.has(EPOCH)).toBe(false);
    const { fleet, ...rest } = asks();
    await receive(client.hello(rest));
    expect(ctx.fleet.members.size).toBe(0);
    await receive(client.hello({ ...rest, fleet }));
    expect(ctx.fleet.members.get("vessels.me")).toBe(EPOCH);
  });

  test("a claim on the server's own vessel ends when the server learns that it is its own", async () => {
    const own = "vessels.urn:mrn:imo:mmsi:999000999";
    const identity = {};
    const { app, ctx, receive, metrics } = startServer(
      { fleetSharing: { enabled: true, includeServerVessel: true } },
      { getSelfPath: (path) => identity[path] }
    );
    await receive(startClient(EPOCH).hello(asks(own)));
    expect(ctx.fleet.members.get(own)).toBe(EPOCH);
    identity.mmsi = "999000999";
    now += 6000;
    expect(serverSelf(ctx)).toBe(own);
    expect(metrics.fleet.identityRejected).toBe(1);
    // It belongs to no client now, so what others report about it counts, as before the claim.
    const other = startClient(2000, { name: "other" });
    await receive(other.hello(), THERE);
    await receive(other.data("1", { context: own }), THERE);
    expect(metrics.fleet.originDrops).toBe(0);
    expect(app.handleMessage).toHaveBeenCalledTimes(1);
  });

  test("a client cannot declare the server's own vessel, and is told so", async () => {
    const server = await makeServer({}, { serverMmsi: "999000999" });
    const { ctx, receive, metrics } = server;
    const own = "vessels.urn:mrn:imo:mmsi:999000999";
    await receive(startClient(2000).hello(asks(own)), THERE);
    expect(ctx.fleet.members.has(own)).toBe(false);
    expect(metrics.fleet.identityRejected).toBe(1);
    // So it reports declined.
    expect(helloAcks(server, 2000)).toMatchObject([{ to: "10.0.0.6:7000", accepted: [] }]);
  });

  test("a newer HELLO on the same stream applies its requested rate", async () => {
    const server = await makeServer({ maxBytesPerSec: 8192 });
    const { client, receive, session } = server;
    const { stream } = session.fleet;
    for (const maxBytesPerSec of [4096, 1024]) {
      now += 1000;
      await receive(client.hello(asks("vessels.me", { maxBytesPerSec })));
    }
    expect(session.fleet).toMatchObject({ stream, bytesPerSec: 1024, confirmed: true });
    expect(helloAcks(server).pop().fleet).toEqual({ stream, maxBytesPerSec: 1024 });
  });
});

describe("the data of a vessel in the fleet", () => {
  test("comes only from its member: the client that started last", async () => {
    const { client, receive, values, metrics } = await makeServer({});
    const spare = startClient(EPOCH + 1, { name: "spare", vessel });
    const context = "vessels.me";
    await receive(client.data("first", { context }));
    await receive(spare.hello(asks()), THERE);
    await receive(spare.data("spare", { context }), THERE);
    await receive(client.data("late", { context }));
    // That of others comes from anybody.
    await receive(client.data("target", { context: "vessels.ais" }));
    expect(values()).toEqual(["first", "spare", "target"]);
    expect(metrics.fleet).toMatchObject({ originDrops: 1, identityConflicts: 1 });
  });

  // Its last session would else hold the vessel until it expires, five minutes later.
  test("comes from its client at once when that restarts without fleet sharing", async () => {
    const { ctx, receive, values, metrics } = await makeServer({});
    const restarted = startClient(EPOCH + 1, { vessel });
    await receive(restarted.hello(), THERE);
    await receive(restarted.data("alone", { context: "vessels.me" }), THERE);
    expect(values()).toEqual(["alone"]);
    expect(ctx.clientSessions.size).toBe(1);
    expect(metrics.fleet.originDrops ?? 0).toBe(0);
  });

  test.each([
    ["is in contact", async () => {}],
    // The server knows it, and has no session for it.
    ["is not, as another client has its address", (receive) => receive(startClient(3000).hello())]
  ])(
    "does not go to the fleet once its client restarts without it: the last start %s",
    async (_, before) => {
      const { ctx, receive } = await makeServer({});
      const other = startClient(2000, { name: "other", vessel: ["vessels.other", "Borealis"] });
      await receive(other.hello(asks("vessels.other")), THERE);
      const member = [...ctx.clientSessions.values()].at(-1);
      await before(receive);
      const isShared = () => {
        member.fleet.pending.clear();
        const values = [{ path: "navigation.speedOverGround", value: 1 }];
        onFleetDelta(ctx, { context: "vessels.me", updates: [{ $source: "gps", values }] });
        return member.fleet.pending.size > 0;
      };
      expect(isShared()).toBe(true);
      const restarted = startClient(EPOCH + 1, { vessel });
      const elsewhere = { address: "10.0.0.7", port: 1 };
      // At first, Signal K can have not known yet which vessel it is on.
      await receive(restarted.hello({ vessel: undefined }), elsewhere);
      expect(isShared()).toBe(true);
      await receive(restarted.hello(), elsewhere);
      expect(isShared()).toBe(false);
    }
  );
});

describe("an earlier start of a client", () => {
  // Late, or recorded: the server has restarted since, so it does not know that start.
  test("does not stop the data of the vessel, though it said HELLO last", async () => {
    const { ctx, receive, values } = await makeServer({});
    const [earlier, other] = [startClient(EPOCH - 1, { vessel }), startClient(2000)];
    await receive(earlier.hello(asks()));
    expect(ctx.fleet.members.size).toBe(1);
    const restarted = startClient(EPOCH, { vessel });
    await receive(restarted.data("own", { context: "vessels.me", sequence: 501 }));
    // That of another client still does.
    await receive(other.hello(), THERE);
    await receive(other.data("copy", { context: "vessels.me" }), THERE);
    expect(values()).toEqual(["own"]);
  });

  test("does not stop it either when only that one is in the fleet, by a late HELLO", async () => {
    const { ctx, receive, client, values } = await makeServer({});
    const late = client.hello(asks());
    const restarted = startClient(EPOCH + 1, { vessel });
    await receive(restarted.hello());
    await receive(late);
    expect(ctx.fleet.members.get("vessels.me")).toBe(EPOCH);
    await receive(restarted.data("own", { context: "vessels.me" }));
    expect(values()).toEqual(["own"]);
  });
});

describe("fleet return routability", () => {
  test("a session sends one FLEET_DATA until the client confirms its stream", async () => {
    const { ctx, client, receive, session, packets } = await makeServer(
      { scope: "all" },
      { confirmed: false }
    );
    enqueueValues(ctx, 200, now);
    // Long enough for the one packet to use up its retransmits and be
    // abandoned: that must not let a second one out.
    await tick(ctx, 15);
    expect(session.fleet.retransmitQueue.getSize()).toBe(0);
    // A HELLO replayed with a spoofed source gets one packet and at most its
    // retransmits, not a stream.
    const held = fleetDataSent(packets);
    expect(held.distinct).toBe(1);
    expect(held.sends).toBeLessThanOrEqual(1 + FLEET_MAX_RETRANSMITS);
    // Once a keepalive interval has passed, one more packet may go, so a
    // real client whose first packet was lost is not stalled for good.
    await tick(ctx, 7);
    expect(fleetDataSent(packets).distinct).toBe(2);
    // The same if the clock is set back meanwhile.
    now -= 3600_000;
    await tick(ctx, 22);
    expect(fleetDataSent(packets).distinct).toBe(3);
    expect(session.fleet.pending.size).toBeGreaterThan(0);
    // As a client sends on adopting the stream.
    await receive(client.builder.buildFleetAckPacket(session.fleet.stream, NOTHING_YET));
    expect(session.fleet.confirmed).toBe(true);
    await tick(ctx, 2);
    expect(fleetDataSent(packets).distinct).toBeGreaterThan(4);
  });

  test("a packet confirms only the stream that it names", async () => {
    const { client, receive, session, metrics } = await makeServer({}, { confirmed: false });
    const { stream } = session.fleet;
    await receive(client.builder.buildFleetAckPacket((stream + 1) >>> 0, NOTHING_YET));
    await receive(client.builder.buildFleetNakPacket((stream + 1) >>> 0, [0]));
    expect(session.fleet.confirmed).toBe(false);
    expect(metrics.fleet.staleStreamPackets).toBe(2);
    await receive(client.builder.buildFleetNakPacket(stream, [0]));
    expect(session.fleet.confirmed).toBe(true);
  });

  test("a client that is elsewhere now has to confirm its stream there", async () => {
    const server = await makeServer({ scope: "all" });
    const { ctx, client, receive, session, packets } = server;
    enqueueValues(ctx, 200, now);
    await tick(ctx, 1);
    const before = fleetPackets(packets).length;
    expect(before).toBeGreaterThan(1);

    // It can be the client, or somebody with a HELLO that has got lost.
    await receive(client.hello(asks()), THERE);
    enqueueValues(ctx, 200, now);
    await tick(ctx, 3);
    const there = fleetPackets(packets).slice(before);
    expect(new Set(there.map(({ to }) => to))).toEqual(new Set(["10.0.0.6:7000"]));
    expect(new Set(there.map(({ sequence }) => sequence)).size).toBe(1);

    await receive(client.builder.buildFleetAckPacket(session.fleet.stream, 0), THERE);
    await tick(ctx, 3);
    expect(fleetPackets(packets).length).toBeGreaterThan(before + there.length + 1);
  });

  test("nothing more goes to a client that is gone while something is sent to another one", async () => {
    const server = await makeServer({ scope: "all" });
    const { ctx, receive, sent } = server;
    const other = startClient(2000, { name: "other" });
    await receive(other.hello(asks("vessels.other")), THERE);
    now += FLEET_KEEPALIVE_MS;
    sent.length = 0;
    // Somebody else gets the address of the other one meanwhile.
    const { send } = ctx.state.socketUdp;
    ctx.state.socketUdp.send = (packet, port, address, done) => {
      ctx.state.socketUdp.send = send;
      void receive(startClient(3000, { name: "third" }).hello(), THERE);
      send(packet, port, address, done);
    };
    await fleetTick(ctx);
    expect(helloAcks(server)).toHaveLength(1);
    expect(helloAcks(server, 2000)).toEqual([]);
    expect(sent.filter(({ to }) => to === "10.0.0.6:7000").map(({ packet }) => packet[3])).toEqual([
      PacketType.ACK,
      PacketType.META_REQUEST
    ]);
  });
});

describe("fleet loss-adaptive rate", () => {
  const nak = (ctx, session, sequences) => {
    const { packetBuilder, epoch } = session.run;
    const packet = packetBuilder.buildFleetNakPacket(session.fleet.stream, sequences);
    return handleFleetNak(ctx, ctx.packetParser.parseHeader(packet, { epoch }), session);
  };

  test("downlink loss cuts the rate once per burst; repeated NAKs of the same gap do not", async () => {
    const { ctx, session } = await makeServer({ scope: "all" });
    enqueueValues(ctx, 5, now);
    await fleetTick(ctx);
    expect(session.fleet.retransmitQueue.getSize()).toBeGreaterThan(0);
    await nak(ctx, session, [0]);
    expect(ctx.metrics.fleet.rateBackoffs).toBe(1);
    expect(session.fleet.rateFactor).toBeCloseTo(0.7);
    // The client re-NAKs the same gap until it is filled; a second later
    // that is still the same loss, already retransmitted once.
    now += 1500;
    await nak(ctx, session, [0]);
    // A sequence the server no longer holds (abandoned or never sent).
    await nak(ctx, session, [999]);
    expect(ctx.metrics.fleet.rateBackoffs).toBe(1);
    // Loss stops: everything is acknowledged and the rate recovers.
    session.fleet.retransmitQueue.acknowledge((session.fleet.nextSeq - 1) >>> 0);
    now += 1000;
    await tick(ctx, 12);
    expect(session.fleet.rateFactor).toBe(1);
    expect(ctx.metrics.fleet.minRateFactor).toBe(1);
  });

  test("the rate is cut and recovers after the clock was set back", async () => {
    const { ctx, session } = await makeServer({ scope: "all" });
    enqueueValues(ctx, 120, now);
    await fleetTick(ctx);
    await nak(ctx, session, [0]);
    now -= 3600_000;
    await nak(ctx, session, [1]);
    expect(ctx.metrics.fleet.rateBackoffs).toBe(2);

    session.fleet.retransmitQueue.clear();
    session.fleet.pending.clear();
    now -= 3600_000;
    await tick(ctx, 15);
    expect(session.fleet.rateFactor).toBe(1);
  });

  test("packets are sent again, and a keepalive goes out, after the clock was set back", async () => {
    const { ctx, session } = await makeServer({ scope: "all" });
    enqueueValues(ctx, 1, now);
    await fleetTick(ctx);
    now -= 3600_000;
    await fleetTick(ctx);
    expect(ctx.metrics.fleet.retransmits).toBe(1);
    now -= 3600_000;
    await nak(ctx, session, [0]);
    expect(ctx.metrics.fleet.retransmits).toBe(2);

    session.fleet.retransmitQueue.clear();
    expect(ctx.metrics.fleet.keepalivesSent).toBe(0);
    now -= 3600_000;
    await fleetTick(ctx);
    await fleetTick(ctx);
    expect(ctx.metrics.fleet.keepalivesSent).toBe(1);
  });

  test("a tick does not resend at once what a NAK got while it was sending to another client", async () => {
    const { ctx, session: first, receive } = await makeServer({ scope: "all" });
    const other = startClient(2000, { name: "other", vessel: ["vessels.other", "Borealis"] });
    await receive(other.hello(asks("vessels.other")), THERE);
    const second = [...ctx.clientSessions.values()].at(-1);
    const { stream } = second.fleet;
    await receive(other.builder.buildFleetAckPacket(stream, NOTHING_YET), THERE);
    enqueueValues(ctx, 1, now);
    await fleetTick(ctx);
    now += 2500;
    // The NAK of the second client arrives while the resend to the first one is under way.
    const { socketUdp } = ctx.state;
    const { send } = socketUdp;
    socketUdp.send = async (packet, port, address, done) => {
      socketUdp.send = send;
      now += 10;
      await nak(ctx, second, [0]);
      send(packet, port, address, done);
    };
    await fleetTick(ctx);
    const attempts = [first, second].map(({ fleet }) => fleet.retransmitQueue.get(0).attempts);
    expect(attempts).toEqual([1, 1]);
  });

  test("the server's own vessel is looked up again after the clock was set back", () => {
    const { ctx } = startServer(
      { fleetSharing: { enabled: true } },
      { getSelfPath: () => undefined }
    );
    expect(serverSelf(ctx)).toBeNull();
    ctx.app.getSelfPath = (path) => (path === "mmsi" ? "999000000" : undefined);
    expect(serverSelf(ctx)).toBeNull();
    now -= 3600_000;
    expect(serverSelf(ctx)).toBe("vessels.urn:mrn:imo:mmsi:999000000");
  });

  test("a timed-out packet the budget holds back cuts the rate once, not on every tick", async () => {
    const { ctx, session } = await makeServer({ scope: "all" });
    enqueueValues(ctx, 5, now);
    await fleetTick(ctx);
    session.fleet.tokens = -1e9;
    for (let round = 0; round < 6; round++) {
      now += 2500;
      session.fleet.tokens = -1e9;
      await fleetTick(ctx);
    }
    expect(session.fleet.retransmitQueue.get(0).attempts).toBe(0);
    expect(ctx.metrics.fleet.rateBackoffs).toBe(1);
  });

  test("a tick still running is not overlapped by the next one", async () => {
    const { ctx, session } = await makeServer({ scope: "all", maxBytesPerSec: 1048576 });
    enqueueValues(ctx, 120, now);
    await fleetTick(ctx);
    expect(session.fleet.retransmitQueue.getSize()).toBeGreaterThan(1);
    now += 2500;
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
    const { ctx, session } = await makeServer({ scope: "all" });
    enqueueValues(ctx, 5, now);
    await fleetTick(ctx);
    // An empty budget: the retransmit waits, so the packet is never resent.
    session.fleet.tokens = -1e9;
    for (let i = 0; i < 5; i++) {
      await nak(ctx, session, [0]);
      now += 1500;
    }
    expect(session.fleet.retransmitQueue.get(0).attempts).toBe(0);
    expect(ctx.metrics.fleet.rateBackoffs).toBe(1);
  });

  test("repeated NAKs of one gap spread its retransmits instead of spending them at once", async () => {
    const { ctx, session } = await makeServer({ scope: "all" });
    enqueueValues(ctx, 1, now);
    await fleetTick(ctx);
    // The client NAKs every 100 ms while the round trip is 700 ms.
    for (let i = 0; i < 7; i++) {
      await nak(ctx, session, [0]);
      now += 100;
    }
    expect(ctx.metrics.fleet.retransmits).toBe(1);
    expect(session.fleet.retransmitQueue.get(0).attempts).toBe(1);
    // A second later the gap is still open: the next NAK is answered.
    now += 400;
    await nak(ctx, session, [0]);
    expect(ctx.metrics.fleet.retransmits).toBe(2);
  });
});
