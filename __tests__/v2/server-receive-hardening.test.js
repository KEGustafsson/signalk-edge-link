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
const { receivePacket } = require("../../lib/transport/pipeline/reliable-server/receive");
const {
  expireIdleSessions,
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

async function dataPacket(seq, value, path = "navigation.speedOverGround") {
  const delta = [{ context: "vessels.self", updates: [{ values: [{ path, value }] }] }];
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

describe("F15/F16: clients behind one address", () => {
  test("refused DATA does not evict a session at the per-address cap", async () => {
    const ctx = makeCtx(makeApp());
    const at = (port) => ({ address: client.address, port });
    for (let port = 1; port <= 5; port++) {
      const hello = helloPacket(port * 100_000, { epoch: 1000 + port });
      await receivePacket(ctx, hello, SECRET, at(port));
    }
    const packet = await dataPacket(100_000, 1);
    await receivePacket(ctx, packet, SECRET, at(1));
    const sessions = [...ctx.clientSessions.keys()];
    expect(sessions).toHaveLength(5);
    await receivePacket(ctx, packet, SECRET, at(6));
    expect([...ctx.clientSessions.keys()]).toEqual(sessions);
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
