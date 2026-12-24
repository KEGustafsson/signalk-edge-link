"use strict";

/**
 * Server receive-path regressions, driven through the real dispatcher:
 * late recovery (F1), HELLO seeding (F2/F3), dedup state on reset (F5),
 * resync HELLO (F4), replay gate before session allocation (F15), clients
 * sharing a NAT address (F16), ackDelayMs (F27), path dictionary id (I2).
 */

const { promisify } = require("util");
const zlib = require("zlib");
const {
  createServerContext,
  runsAt
} = require("../../lib/transport/pipeline/reliable-server/context");
const {
  publishServerMetrics
} = require("../../lib/transport/pipeline/reliable-server/metrics-publish");
const { receivePacket } = require("../../lib/transport/pipeline/reliable-server/receive");
const { followClients } = require("../../lib/transport/pipeline/reliable-server/runs");
const {
  expireIdleSessions,
  sendFullStatusRequest,
  sendMetaRequest,
  sendNAK,
  sendPeriodicACKs
} = require("../../lib/transport/pipeline/reliable-server/sessions");
const { PacketBuilder, PacketParser, PacketType } = require("../../lib/packet");
const { encryptBinary } = require("../../lib/crypto");
const { PATH_DICTIONARY_ID } = require("../../lib/pathDictionary");
const createMetrics = require("../../lib/metrics");

const SECRET = "12345678901234567890123456789012";
const brotliCompress = promisify(zlib.brotliCompress);
const client = { address: "10.0.0.5", port: 6000 };

function makeApp() {
  return {
    debug: jest.fn(),
    error: jest.fn(),
    handleMessage: jest.fn(),
    setPluginStatus: jest.fn(),
    setProviderStatus: jest.fn()
  };
}

function makeCtx(app, reliability = {}) {
  const sent = [];
  const state = {
    instanceId: null,
    options: {
      secretKey: SECRET,
      protocolVersion: 3,
      reliability: { ackInterval: 100, ackResendInterval: 1000, nakTimeout: 20, ...reliability }
    },
    socketUdp: {
      send: jest.fn((d, p, a, cb) => {
        sent.push({ data: d, port: p, address: a });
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

function helloPacket(seq, info = {}) {
  return new PacketBuilder({
    protocolVersion: 3,
    secretKey: SECRET,
    initialSequence: seq
  }).buildHelloPacket({ clientId: "c", instanceId: "c", ...info }, { secretKey: SECRET });
}

async function dataPacket(seq, value, path = "navigation.speedOverGround", more = {}) {
  const delta = [{ context: "vessels.self", updates: [{ ...more, values: [{ path, value }] }] }];
  const compressed = await brotliCompress(Buffer.from(JSON.stringify(delta)));
  return new PacketBuilder({
    initialSequence: seq,
    protocolVersion: 3,
    secretKey: SECRET,
    authenticatedHeaders: true
  }).buildDataPacket(encryptBinary(compressed, SECRET), { compressed: true, encrypted: true });
}

/** The session of the run that was heard last at an address. */
const sessionAt = (ctx, place) => ctx.clientSessions.get(runsAt(ctx, place)[0].key);

const dispatchedValues = (app) =>
  app.handleMessage.mock.calls.flatMap((c) =>
    c[1].updates.flatMap((u) => u.values.map((v) => v.value))
  );

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Timers run when told: on a busy machine, a wait can end before two in a row have run. */
const useFakeTimers = () =>
  jest.useFakeTimers({ doNotFake: ["nextTick", "setImmediate", "performance"] });

function acksTo(ctx, port) {
  const parser = new PacketParser({ secretKey: SECRET });
  return ctx.sent
    .filter((s) => s.port === port)
    .map((s) => parser.parseHeader(s.data, { secretKey: SECRET }))
    .filter((p) => p.type === PacketType.ACK);
}

afterEach(() => {
  jest.useRealTimers();
});

describe("F1: a gap given up on is delivered when it arrives late", () => {
  test("the late retransmission is dispatched once", async () => {
    const app = makeApp();
    const ctx = makeCtx(app, { nakTimeout: 5, maxNakRounds: 1 });
    await receivePacket(ctx, helloPacket(10, { epoch: 1000 }), SECRET, client);
    await receivePacket(ctx, await dataPacket(10, 1), SECRET, client);
    await receivePacket(ctx, await dataPacket(12, 3), SECRET, client);
    await sleep(60);
    expect(ctx.metrics.abandonedSequences).toBe(1);

    const late = await dataPacket(11, 2);
    await receivePacket(ctx, late, SECRET, client);
    await receivePacket(ctx, late, SECRET, client);
    expect(dispatchedValues(app)).toEqual([1, 3, 2]);
    sessionAt(ctx, client).sequenceTracker.reset();
  });
});

describe("F2: HELLO starts a run and seeds its tracker", () => {
  test("DATA just before a restart does not lock out the new epoch", async () => {
    const app = makeApp();
    const ctx = makeCtx(app);
    await receivePacket(ctx, helloPacket(3_000_000_000, { epoch: 1000 }), SECRET, client);
    await receivePacket(ctx, await dataPacket(3_000_000_000, 1), SECRET, client);

    // Right after each other: DATA of the old epoch, the restarted client's HELLO.
    const old = receivePacket(ctx, await dataPacket(3_000_000_001, 99), SECRET, client);
    await receivePacket(ctx, helloPacket(50, { epoch: 2000 }), SECRET, client);
    await old;

    await receivePacket(ctx, await dataPacket(50, 2), SECRET, client);
    await receivePacket(ctx, await dataPacket(51, 3), SECRET, client);
    expect(dispatchedValues(app)).toEqual([1, 99, 2, 3]);
    const session = sessionAt(ctx, client);
    expect(session.sequenceTracker.expectedSeq).toBe(52);
  });

  test("DATA of another run right after the HELLO does not lock out this one", async () => {
    const app = makeApp();
    const ctx = makeCtx(app);
    await receivePacket(ctx, helloPacket(50, { epoch: 2000 }), SECRET, client);
    // A packet of a run that the server does not know.
    await receivePacket(ctx, await dataPacket(2_000_000_000, 99), SECRET, client);
    await receivePacket(ctx, await dataPacket(50, 2), SECRET, client);
    await receivePacket(ctx, await dataPacket(51, 3), SECRET, client);
    expect(dispatchedValues(app)).toEqual([99, 2, 3]);
    const session = sessionAt(ctx, client);
    expect(session.sequenceTracker.expectedSeq).toBe(52);
  });

  test("the session of an earlier run at an address expires as well", async () => {
    const ctx = makeCtx(makeApp());
    const clock = jest.spyOn(Date, "now").mockReturnValue(1_000_000);
    await receivePacket(ctx, helloPacket(0, { epoch: 1000 }), SECRET, client);
    await receivePacket(ctx, helloPacket(1_000_000, { epoch: 2000 }), SECRET, client);
    expect(ctx.clientSessions.size).toBe(2);
    clock.mockReturnValue(1_000_001 + ctx.SESSION_IDLE_TTL_MS);
    expireIdleSessions(ctx);
    expect(ctx.clientSessions.size).toBe(0);
    clock.mockRestore();
  });

  test("a new epoch starts without a value-dedup cache (F5)", async () => {
    const app = makeApp();
    const ctx = makeCtx(app);
    const session = () => sessionAt(ctx, client);
    await receivePacket(ctx, helloPacket(0, { epoch: 1000 }), SECRET, client);
    await receivePacket(ctx, await dataPacket(0, "A"), SECRET, client);
    expect(session().valueDedupState).not.toBeNull();
    await receivePacket(ctx, helloPacket(70, { epoch: 2000 }), SECRET, client);
    expect(session().valueDedupState).toBeNull();
  });
});

describe("F3: no HELLO seed", () => {
  test("DATA just behind the first one seen is dispatched", async () => {
    const app = makeApp();
    const ctx = makeCtx(app);
    await receivePacket(ctx, await dataPacket(100, 1), SECRET, client);
    await receivePacket(ctx, await dataPacket(99, 2), SECRET, client);
    expect(dispatchedValues(app)).toEqual([1, 2]);
  });
});

describe("F5: sentinel after a missing packet", () => {
  test("is not expanded from the older baseline", async () => {
    const app = makeApp();
    const ctx = makeCtx(app);
    await receivePacket(ctx, helloPacket(0, { epoch: 1000 }), SECRET, client);
    await receivePacket(ctx, await dataPacket(0, "A"), SECRET, client);
    // Packet 1 (which may carry "B") is missing; packet 2 says "same as last".
    await receivePacket(ctx, await dataPacket(2, { $$: "dup" }), SECRET, client);
    expect(dispatchedValues(app)).toEqual(["A"]);
    sessionAt(ctx, client).sequenceTracker.reset();
  });
});

describe("F4: resync HELLO", () => {
  test("drops the dedup cache and keeps the sequences; a copied one is ignored", async () => {
    const app = makeApp();
    const ctx = makeCtx(app);
    // HELLOs are ordered by epoch, then timestamp: the resync HELLO is built
    // later than the handshake one, as the client's next HELLO always is.
    const clock = jest.spyOn(Date, "now").mockReturnValue(1_000_000);
    try {
      await receivePacket(ctx, helloPacket(0, { epoch: 1000 }), SECRET, client);
      await receivePacket(ctx, await dataPacket(0, 1), SECRET, client);
      const arrived = await dataPacket(1, 2);
      await receivePacket(ctx, arrived, SECRET, client);
      const session = sessionAt(ctx, client);
      expect(session.valueDedupState).not.toBeNull();

      clock.mockReturnValue(1_001_000);
      const resyncHello = helloPacket(500, { epoch: 1000, resync: true });
      const link2 = { address: "10.0.0.6", port: 6001 };
      await receivePacket(ctx, resyncHello, SECRET, link2);
      expect(session.valueDedupState).toBeNull();

      // The client resends what it got no ACK for, also what did arrive.
      for (const packet of [arrived, await dataPacket(2, 3), await dataPacket(3, 4)]) {
        await receivePacket(ctx, packet, SECRET, link2);
      }
      // A copy of the resync HELLO is not newer, so it resets nothing.
      await receivePacket(ctx, resyncHello, SECRET, client);
      expect(ctx.clientSessions.size).toBe(1);
      expect(session.sequenceTracker.expectedSeq).toBe(4);
      expect(session.valueDedupState).not.toBeNull();
      expect(dispatchedValues(app)).toEqual([1, 2, 3, 4]);
      expect(acksTo(ctx, link2.port).pop().payload.readUInt32BE(0)).toBe(3);
    } finally {
      clock.mockRestore();
    }
  });
});

describe("when the server cannot send", () => {
  let ctx;
  const { META_REQUEST, FULL_STATUS_REQUEST } = PacketType;
  const typesSent = () => ctx.sent.splice(0).map(({ data }) => data[3]);

  // Else nobody would ask again.
  test.each([
    ["HELLO", () => helloPacket(0, { epoch: 1000 }), [META_REQUEST, FULL_STATUS_REQUEST]],
    ["DATA", (seq) => dataPacket(seq, seq), [FULL_STATUS_REQUEST]]
  ])(
    "what it wants to know at a client's first %s, it asks at the next",
    async (_, build, types) => {
      ctx = makeCtx(makeApp());
      ctx.state.options.requestFullStatusOnRestart = true;
      const { socketUdp } = ctx.state;
      ctx.state.socketUdp = { send: (_data, _port, _address, done) => done(new Error("no route")) };
      await receivePacket(ctx, await build(0), SECRET, client);
      await sleep(2);
      ctx.state.socketUdp = socketUdp;
      await receivePacket(ctx, await build(1), SECRET, client);
      expect(typesSent()).toEqual(types);
    }
  );
});

describe("the share of lost packets", () => {
  const lossAfter = async (ctx, sequences, place = client) => {
    for (const seq of sequences) {
      await receivePacket(ctx, await dataPacket(seq, seq), SECRET, place);
    }
    ctx.mut.lastMetricsTime -= 1000;
    publishServerMetrics(ctx);
    return ctx.metrics.packetLoss;
  };
  let ctx;

  beforeEach(async () => {
    ctx = makeCtx(makeApp(), { nakTimeout: 5, maxNakRounds: 1 });
    await receivePacket(ctx, helloPacket(1000, { epoch: 1 }), SECRET, client);
    expect(await lossAfter(ctx, [1000, 1001, 1002])).toBe(0);
  });

  afterEach(() => ctx.clientSessions.forEach(({ sequenceTracker }) => sequenceTracker.reset()));

  test("counts from where the client is after somebody else's packet far ahead", async () => {
    await receivePacket(ctx, await dataPacket(6000, 1), SECRET, client);
    await sleep(2);
    await receivePacket(ctx, helloPacket(1003, { epoch: 1 }), SECRET, client);
    // Each second one gets lost.
    expect(await lossAfter(ctx, [1003, 1005, 1007, 1009])).toBeCloseTo(3 / 7);
  });

  const range = (from, count) => Array.from({ length: count }, (_, i) => from + i);

  test.each([
    [3, 150],
    [30, 20]
  ])("does not rise when %i that were given up arrive after %i later ones", async (lost, since) => {
    const next = 1003 + lost + since;
    await lossAfter(ctx, range(1003 + lost, since));
    await sleep(60);
    expect(ctx.metrics.abandonedSequences).toBe(lost);
    expect(await lossAfter(ctx, [...range(1003, lost), next])).toBe(0);
    expect(sessionAt(ctx, client).sequenceTracker.expectedSeq).toBe(next + 1);
  });
});

test("a client before 3.0 that has restarted is asked for a lost packet", async () => {
  const ctx = makeCtx(makeApp(), { nakTimeout: 5 });
  await receivePacket(ctx, helloPacket(0), SECRET, client);
  // More than the window remembers.
  for (let seq = 0; seq < 1100; seq++) {
    ctx.clientSessions.forEach((session) => (session.rateLimitCount = 0));
    await receivePacket(ctx, await dataPacket(seq, seq), SECRET, client);
  }
  await sleep(2);
  await receivePacket(ctx, helloPacket(0), SECRET, client);
  ctx.sent.length = 0;
  useFakeTimers();
  for (const seq of [0, 1, 2, 4, 5]) {
    await receivePacket(ctx, await dataPacket(seq, `new ${seq}`), SECRET, client);
  }
  await sendPeriodicACKs(ctx);
  jest.advanceTimersByTime(20);
  // An ACK of a later one would tell the client that it has arrived.
  expect(acksTo(ctx, client.port).map(({ payload }) => payload.readUInt32BE(0))).toEqual([2]);
  const [nak] = ctx.sent.filter(({ data }) => data[3] === PacketType.NAK);
  const { payload } = ctx.packetParser.parseHeader(nak.data, { epoch: 0 });
  expect(ctx.packetParser.parseNAKPayload(payload)).toEqual([3]);
  ctx.clientSessions.forEach(({ sequenceTracker }) => sequenceTracker.reset());
});

test("a HELLO does not bring back values from before the client's address changed", async () => {
  const app = makeApp();
  const ctx = makeCtx(app);
  const next = { address: client.address, port: 7000 };
  // Its first HELLO gets lost, so this has no name.
  await receivePacket(ctx, await dataPacket(1000, "old"), SECRET, client);
  const clock = jest.spyOn(performance, "now").mockReturnValue(performance.now() + 100);
  await receivePacket(ctx, helloPacket(1001, { epoch: 1000 }), SECRET, next);
  await receivePacket(ctx, await dataPacket(1001, "new"), SECRET, next);
  clock.mockRestore();
  await sleep(2);
  // It is back at its first port.
  await receivePacket(ctx, helloPacket(1002, { epoch: 1000 }), SECRET, client);
  await receivePacket(ctx, await dataPacket(1002, { $$: "dup" }), SECRET, client);
  expect(dispatchedValues(app)).toEqual(["old", "new", "new"]);
  expect(ctx.clientSessions.size).toBe(1);
});

test("a HELLO goes on with the run that it is of, also if another one is at the address", async () => {
  const ctx = makeCtx(makeApp());
  const next = { address: "10.0.0.6", port: 7000 };
  // After a restart of the server, nothing tells it who they are.
  await receivePacket(ctx, await dataPacket(3_000_000_000, 1), SECRET, next);
  await receivePacket(ctx, await dataPacket(1000, 1), SECRET, client);
  const session = sessionAt(ctx, client);
  await receivePacket(ctx, await dataPacket(1001, 2), SECRET, next);
  const clock = jest.spyOn(performance, "now").mockReturnValue(performance.now() + 3000);
  followClients(ctx);
  clock.mockRestore();
  expect(session).toMatchObject(next);
  await receivePacket(ctx, helloPacket(1002, { epoch: 1000 }), SECRET, next);
  expect(sessionAt(ctx, next)).toBe(session);
  expect(session.clientId).toBe("c");
  expect(ctx.clientSessions.size).toBe(2);
});

describe("F15/F16: clients behind one address", () => {
  test("refused DATA does not evict a session at the per-address cap", async () => {
    const ctx = makeCtx(makeApp());
    const at = (port) => ({ address: client.address, port });
    for (let port = 1; port <= 5; port++) {
      // Before 3.0. With an epoch there is no such cap.
      const hello = helloPacket(port * 100_000, { epoch: undefined });
      await receivePacket(ctx, hello, SECRET, at(port));
    }
    const packet = await dataPacket(100_000, 1);
    await receivePacket(ctx, packet, SECRET, at(1));
    const sessions = [...ctx.clientSessions.keys()];
    expect(sessions).toHaveLength(5);
    await receivePacket(ctx, packet, SECRET, at(6));
    expect([...ctx.clientSessions.keys()]).toEqual(sessions);
    // A new one does.
    await receivePacket(ctx, await dataPacket(700_000, 1), SECRET, at(6));
    expect([...ctx.clientSessions.keys()]).not.toEqual(sessions);
  });

  test("a silent client makes room for another one first", async () => {
    const ctx = makeCtx(makeApp());
    const at = (port) => ({ address: client.address, port });
    const clock = jest.spyOn(Date, "now").mockReturnValue(1_000_000);
    const greet = async (port) => {
      clock.mockReturnValue(Date.now() + 1000);
      // Before 3.0. With an epoch they do not limit each other.
      const hello = helloPacket(port * 1_000_000, { epoch: undefined });
      await receivePacket(ctx, hello, SECRET, at(port));
    };
    for (let port = 1; port <= 5; port++) {
      await greet(port);
    }
    clock.mockReturnValue(Date.now() + 61_000);
    // All but the last one.
    for (let port = 1; port <= 4; port++) {
      await receivePacket(ctx, await dataPacket(port * 1_000_000, port), SECRET, at(port));
    }
    await greet(6);
    const ports = () => [...ctx.clientSessions.values()].map(({ port }) => port);
    expect(ports()).toEqual([1, 2, 3, 4, 6]);
    // Else the one that nothing came from for the longest.
    await greet(7);
    expect(ports()).toEqual([2, 3, 4, 6, 7]);
    clock.mockRestore();
  });

  test("a client already sending before the address's first HELLO keeps working", async () => {
    const app = makeApp();
    const ctx = makeCtx(app);
    const b = { address: client.address, port: 2000 };
    const a = { address: client.address, port: 1000 };
    // Server restarted: B's DATA arrives before anyone at the address handshakes.
    await receivePacket(ctx, await dataPacket(100, 1), SECRET, b);
    await receivePacket(ctx, helloPacket(500_000, { epoch: 5000 }), SECRET, a);
    await receivePacket(ctx, await dataPacket(101, 2), SECRET, b);
    expect(dispatchedValues(app)).toEqual([1, 2]);
  });

  test("a copy of such a client's DATA is refused after its session is gone", async () => {
    const app = makeApp();
    const ctx = makeCtx(app);
    const first = await dataPacket(100, 1);
    await receivePacket(ctx, first, SECRET, client);
    await receivePacket(ctx, await dataPacket(101, 2), SECRET, client);
    ctx.clientSessions.clear();
    await receivePacket(ctx, first, SECRET, client);
    expect(dispatchedValues(app)).toEqual([1, 2]);
    expect(ctx.metrics.replayedPackets).toBe(1);
  });

  test("the last ACK is not repeated once another client is heard from there", async () => {
    const ctx = makeCtx(makeApp());
    const clock = jest.spyOn(Date, "now").mockReturnValue(1_000_000);
    const repeat = async () => {
      clock.mockReturnValue(Date.now() + ctx.ackResendInterval);
      ctx.sent.length = 0;
      await sendPeriodicACKs(ctx);
      return acksTo(ctx, client.port).length;
    };
    await receivePacket(ctx, helloPacket(0, { epoch: 1000 }), SECRET, client);
    await receivePacket(ctx, await dataPacket(0, 1), SECRET, client);
    await sendPeriodicACKs(ctx);
    expect(await repeat()).toBe(1);
    // It would take that for the answer to its own packets.
    await receivePacket(ctx, helloPacket(9_000_000, { epoch: 2000 }), SECRET, client);
    expect(await repeat()).toBe(0);
    await receivePacket(ctx, await dataPacket(1, 2), SECRET, client);
    expect(await repeat()).toBe(1);
    clock.mockRestore();
  });
});

describe("an ACK goes to its own client only", () => {
  const other = { address: "10.0.0.6", port: 6001 };
  const elsewhere = { address: "10.0.0.7", port: 6002 };
  const acksAt = (ctx, { port }) => acksTo(ctx, port).map(({ payload }) => payload.readUInt32BE(0));
  let ctx;
  /** What the second client has sent. The first one has sent 1000 only. */
  let packets;

  beforeEach(async () => {
    ctx = makeCtx(makeApp());
    await receivePacket(ctx, helloPacket(1000, { epoch: 1 }), SECRET, client);
    await receivePacket(ctx, await dataPacket(1000, 1), SECRET, client);
    await receivePacket(ctx, helloPacket(1000, { epoch: 2 }), SECRET, other);
    packets = [];
    for (let seq = 1000; seq < 1005; seq++) {
      packets.push(await dataPacket(seq, seq));
      await receivePacket(ctx, packets.at(-1), SECRET, other);
    }
    await sendPeriodicACKs(ctx);
    ctx.sent.length = 0;
  });

  test("for a copy from a new address, though another one has the same sequence", async () => {
    await receivePacket(ctx, packets[0], SECRET, elsewhere);
    expect(acksAt(ctx, elsewhere)).toEqual([1004]);
    expect(ctx.metrics.duplicatePackets).toBe(1);
  });

  // It counts from 0, so one that the server has not heard there yet can have the same ones.
  test.each([
    ["for a copy from its address, also", client, [2]],
    ["not for a copy from elsewhere,", elsewhere, []]
  ])("%s if the client sends no epoch", async (_, from, acks) => {
    ctx = makeCtx(makeApp());
    await receivePacket(ctx, helloPacket(0), SECRET, client);
    for (let seq = 0; seq < 3; seq++) {
      packets[seq] = await dataPacket(seq, seq);
      await receivePacket(ctx, packets[seq], SECRET, client);
    }
    await receivePacket(ctx, packets[0], SECRET, from);
    expect(ctx.metrics.duplicatePackets).toBe(1);
    expect(acksAt(ctx, from)).toEqual(acks);
  });

  test("not for a copy of an earlier run that the server has forgotten", async () => {
    ctx.runs.clear();
    ctx.clientSessions.clear();
    await receivePacket(ctx, helloPacket(1000, { epoch: 3 }), SECRET, other);
    await receivePacket(ctx, await dataPacket(1000, 77), SECRET, other);
    ctx.sent.length = 0;
    await receivePacket(ctx, packets[0], SECRET, elsewhere);
    expect(ctx.metrics.replayedPackets).toBe(1);
    expect(ctx.sent).toEqual([]);
  });

  test("for a copy that is not known by its content, from its address", async () => {
    const { payload } = ctx.packetParser.parseHeader(packets[3], { secretKey: SECRET });
    ctx.recent.data.forget(payload);
    await receivePacket(ctx, packets[3], SECRET, elsewhere);
    expect(ctx.sent).toEqual([]);
    ctx.recent.data.forget(payload);
    await receivePacket(ctx, packets[3], SECRET, other);
    expect(acksAt(ctx, other)).toEqual([1004]);
  });

  test("not for a copy from the address of another one", async () => {
    await receivePacket(ctx, packets[3], SECRET, client);
    expect(ctx.metrics.duplicatePackets).toBe(1);
    expect(ctx.sent).toEqual([]);
  });

  test.each([
    ["also when somebody has sent a recorded HELLO from there", -1, [1004]],
    ["not when another one is there by now", 1, []]
  ])("for a copy from its address, %s", async (_, later, acks) => {
    const now = Date.now();
    const clock = jest.spyOn(Date, "now").mockReturnValue(now + later * 60_000);
    const hello = helloPacket(9000, { epoch: 3 });
    clock.mockRestore();
    await receivePacket(ctx, hello, SECRET, other);
    ctx.sent.length = 0;
    await receivePacket(ctx, packets[0], SECRET, other);
    expect(acksAt(ctx, other)).toEqual(acks);
  });

  test("for what it sends from a new address, while another one has the last one", async () => {
    await receivePacket(ctx, await dataPacket(1005, 6), SECRET, elsewhere);
    expect(acksAt(ctx, elsewhere)).toEqual([1005]);
    await sleep(2);
    await receivePacket(ctx, helloPacket(9000, { epoch: 3 }), SECRET, other);
    await sendPeriodicACKs(ctx);
    expect(acksAt(ctx, other)).toEqual([]);
  });

  test("and what the server asks it for does not go to another one that has its address", async () => {
    await receivePacket(ctx, await dataPacket(1005, 6), SECRET, elsewhere);
    const session = sessionAt(ctx, elsewhere);
    const askedAt = async () => {
      ctx.sent.length = 0;
      await sendNAK(ctx, [1002], session);
      await sendMetaRequest(ctx, session, SECRET);
      await sendFullStatusRequest(ctx, session, SECRET);
      return ctx.sent.map(({ address, port }) => ({ address, port }));
    };
    // It can be at both.
    expect(await askedAt()).toEqual([other, elsewhere, other, elsewhere, other, elsewhere]);
    await receivePacket(ctx, helloPacket(9000, { epoch: 3 }), SECRET, other);
    expect(await askedAt()).toEqual([elsewhere, elsewhere, elsewhere]);
    // Others are at both by now, but one of these was its last.
    await receivePacket(ctx, helloPacket(9000, { epoch: 4 }), SECRET, elsewhere);
    expect(await askedAt()).toEqual([elsewhere, elsewhere, elsewhere]);
  });

  describe("and if it is asked at two addresses", () => {
    let session;
    const askAt = async (...unreachable) => {
      ctx.state.socketUdp.send = jest.fn((data, port, address, done) =>
        done(unreachable.some((place) => place.port === port) ? new Error("no route") : null)
      );
      const { naksSent } = ctx.metrics;
      await sendNAK(ctx, [1002], session);
      const requests = [sendMetaRequest, sendFullStatusRequest].map((send) =>
        send(ctx, session, SECRET)
      );
      const results = await Promise.allSettled(requests);
      expect(ctx.state.socketUdp.send).toHaveBeenCalledTimes(6);
      return { naks: ctx.metrics.naksSent - naksSent, results };
    };

    beforeEach(async () => {
      await receivePacket(ctx, await dataPacket(1005, 6), SECRET, elsewhere);
      session = sessionAt(ctx, other);
      ctx.app.debug.mockClear();
    });

    test.each([
      ["first", other, "10.0.0.6:6001", "10.0.0.7:6002"],
      ["second", elsewhere, "10.0.0.7:6002", "10.0.0.6:6001"]
    ])("one is enough, if the %s cannot be reached", async (_, place, name, reached) => {
      const { naks, results } = await askAt(place);
      expect(naks).toBe(1);
      expect(results.map(({ status }) => status)).toEqual(["fulfilled", "fulfilled"]);
      expect(ctx.app.error).not.toHaveBeenCalled();
      const said = ctx.app.debug.mock.calls.flat();
      const failure = `[v2-server] cannot send to ${name}: no route`;
      expect(said).toHaveLength(6);
      expect(said.filter((text) => text === failure)).toHaveLength(3);
      expect(said).toEqual(
        expect.arrayContaining([
          `Sent NAK to ${reached}: missing=1002`,
          `[v2-server] META_REQUEST sent to ${reached}`,
          `[v2-server] FULL_STATUS_REQUEST sent to ${reached}`
        ])
      );
    });

    test("it fails if none can be reached", async () => {
      const { naks, results } = await askAt(other, elsewhere);
      const failure = "10.0.0.6:6001: no route, 10.0.0.7:6002: no route";
      expect(naks).toBe(0);
      expect(results.map(({ reason }) => reason?.message)).toEqual([failure, failure]);
      expect(ctx.app.error.mock.calls).toEqual([[`Failed to send NAK chunk: ${failure}`]]);
      expect(ctx.app.debug).not.toHaveBeenCalled();
    });
  });

  test("and the rest of a long NAK does not go to another run that has got its key", async () => {
    const session = sessionAt(ctx, other);
    const { key } = session;
    const missing = Array.from({ length: 300 }, (_, i) => 2000 + i);
    ctx.sent.length = 0;
    await sendNAK(ctx, missing, session);
    expect(ctx.sent).toHaveLength(2);
    ctx.sent.length = 0;
    const sending = sendNAK(ctx, missing, session);
    ctx.runs.set(key, { ...ctx.runs.get(key) });
    await sending;
    expect(ctx.sent).toHaveLength(1);
    const again = sendNAK(ctx, missing, session);
    ctx.clientSessions.delete(key);
    await again;
    expect(ctx.sent).toHaveLength(2);
  });
});

describe("a client whose HELLO can have got lost gets no answer that would end its repeats", () => {
  const restarted = { ...client, port: 6001 };
  let ctx;
  let clock;

  beforeEach(async () => {
    clock = jest.spyOn(performance, "now").mockReturnValue(1000);
    ctx = makeCtx(makeApp());
    ctx.state.options.requestFullStatusOnRestart = true;
  });

  afterEach(() => clock.mockRestore());

  /** Two packets with a gap between them, and how much later which kinds of answers go out. */
  const answers = async (ms) => {
    useFakeTimers();
    for (const seq of [900_000, 900_002]) {
      await receivePacket(ctx, await dataPacket(seq, seq), SECRET, restarted);
    }
    clock.mockReturnValue(1000 + ms);
    jest.advanceTimersByTime(40);
    await receivePacket(ctx, await dataPacket(900_003, 1), SECRET, restarted);
    await sendPeriodicACKs(ctx);
    const kinds = ctx.sent.filter(({ port }) => port === 6001).map(({ data }) => data[3]);
    return [...new Set(kinds)].sort();
  };
  const all = [PacketType.ACK, PacketType.NAK, PacketType.FULL_STATUS_REQUEST].sort();

  test("if another one has said hello from its IP address", async () => {
    await receivePacket(ctx, helloPacket(1000, { epoch: 1 }), SECRET, client);
    expect(await answers(9999)).toEqual([]);
    await receivePacket(ctx, helloPacket(900_004, { epoch: 2 }), SECRET, restarted);
    await sendPeriodicACKs(ctx);
    expect(acksTo(ctx, 6001)).toHaveLength(1);
  });

  test("and what is missing is asked for after it, however long that takes", async () => {
    await receivePacket(ctx, helloPacket(1000, { epoch: 1 }), SECRET, client);
    useFakeTimers();
    const packets = await Promise.all([900_000, 900_002].map((seq) => dataPacket(seq, seq)));
    for (const packet of packets) {
      await receivePacket(ctx, packet, SECRET, restarted);
    }
    jest.advanceTimersByTime(9000);
    expect(ctx.metrics.abandonedSequences ?? 0).toBe(0);
    await receivePacket(ctx, helloPacket(900_003, { epoch: 2 }), SECRET, restarted);
    ctx.sent.length = 0;
    jest.advanceTimersByTime(100);
    expect(ctx.sent.length).toBeGreaterThan(0);
    expect(ctx.sent.filter(({ data }) => data[3] !== PacketType.NAK)).toEqual([]);
  });

  test("but not for longer than 10 s, because not every client repeats it", async () => {
    await receivePacket(ctx, helloPacket(1000, { epoch: 1 }), SECRET, client);
    expect(await answers(10_000)).toEqual(all);
  });

  test.each([
    ["the source of a value", [1, "a.b", { source: "#abcdefghijkl" }]],
    ["the value that has not changed", [{ $$: "dup" }, "a.b"]],
    ["all, for a gap that was given up", null]
  ])("and is asked for %s once it has said it", async (_, unknown) => {
    ctx.state.options.requestFullStatusOnRestart = false;
    await receivePacket(ctx, helloPacket(1000, { epoch: 1 }), SECRET, client);
    const requests = () => ctx.sent.filter(({ data }) => data[3] === 8).length;
    const ask = async (seq) => {
      const packet = await dataPacket(seq, ...(unknown ?? [seq]));
      await receivePacket(ctx, packet, SECRET, restarted);
      if (!unknown) {
        await sendFullStatusRequest(ctx, sessionAt(ctx, restarted), SECRET);
      }
    };
    await ask(900_000);
    expect(requests()).toBe(0);
    await receivePacket(ctx, helloPacket(900_001, { epoch: 2 }), SECRET, restarted);
    await ask(900_001);
    expect(requests()).toBe(1);
  });

  test("but it does if others there have not said hello either: the server has restarted", async () => {
    await receivePacket(ctx, await dataPacket(100, 1), SECRET, client);
    expect(await answers(0)).toEqual(all);
  });

  test("but it does if nobody has said hello from there: the server has restarted", async () => {
    await receivePacket(ctx, helloPacket(1000, { epoch: 1 }), SECRET, { ...client, address: "x" });
    expect(await answers(0)).toEqual(all);
  });
});

describe("F27: ackDelayMs", () => {
  test("the periodic ACK carries receiveWindow and the hold time", async () => {
    jest.useFakeTimers({ doNotFake: ["nextTick", "setImmediate"] });
    const app = makeApp();
    const ctx = makeCtx(app);
    await receivePacket(ctx, helloPacket(7, { epoch: 1000 }), SECRET, client);
    await receivePacket(ctx, await dataPacket(7, 1), SECRET, client);
    jest.advanceTimersByTime(80);
    ctx.sent.length = 0;
    await sendPeriodicACKs(ctx);
    const [ack] = acksTo(ctx, client.port);
    expect(ack.payload.length).toBe(10);
    expect(ack.payload.readUInt32BE(0)).toBe(7);
    expect(ack.payload.readUInt32BE(4)).toBe(1024);
    expect(ack.payload.readUInt16BE(8)).toBe(80);
  });
});

describe("I2: path dictionary identifier", () => {
  test("a mismatch is logged once and unknown IDs are counted", async () => {
    const app = makeApp();
    const ctx = makeCtx(app);
    await receivePacket(
      ctx,
      helloPacket(0, { epoch: 1000, pathDictionary: "deadbeef" }),
      SECRET,
      client
    );
    await receivePacket(
      ctx,
      helloPacket(0, { epoch: 1000, pathDictionary: "deadbeef" }),
      SECRET,
      client
    );
    const mismatch = app.error.mock.calls.filter((c) => /path dictionary mismatch/.test(c[0]));
    expect(mismatch).toHaveLength(1);

    await receivePacket(ctx, await dataPacket(0, 1, 999999), SECRET, client);
    expect(ctx.metrics.unknownPathIdValues).toBe(1);
  });

  test("a matching identifier is silent", async () => {
    const app = makeApp();
    const ctx = makeCtx(app);
    await receivePacket(
      ctx,
      helloPacket(0, { pathDictionary: PATH_DICTIONARY_ID }),
      SECRET,
      client
    );
    expect(app.error).not.toHaveBeenCalled();
    expect(PATH_DICTIONARY_ID).toMatch(/^[0-9a-f]{8}$/);
  });
});
