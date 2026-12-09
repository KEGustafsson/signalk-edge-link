"use strict";

/**
 * Server receive-path regressions, driven through the real dispatcher:
 * late recovery (F1), HELLO seeding (F2/F3), dedup state on reset (F5),
 * resync HELLO (F4), replay gate before session allocation (F15), clients
 * sharing a NAT address (F16), ackDelayMs (F27), path dictionary id (I2).
 */

const { promisify } = require("util");
const zlib = require("zlib");
const { createServerContext } = require("../../lib/transport/pipeline/reliable-server/context");
const { receivePacket } = require("../../lib/transport/pipeline/reliable-server/receive");
const { sendPeriodicACKs } = require("../../lib/transport/pipeline/reliable-server/sessions");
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
    ctx.clientSessions.get(`${client.address}:${client.port}`).sequenceTracker.reset();
  });
});

describe("F2: HELLO seeds the window and tracker", () => {
  test("pre-restart DATA still decompressing does not lock out the new epoch", async () => {
    const app = makeApp();
    const ctx = makeCtx(app);
    await receivePacket(ctx, helloPacket(3_000_000_000, { epoch: 1000 }), SECRET, client);
    await receivePacket(ctx, await dataPacket(3_000_000_000, 1), SECRET, client);

    // Old-epoch DATA starts decompressing, then the restarted client's HELLO.
    const old = receivePacket(ctx, await dataPacket(3_000_000_001, 99), SECRET, client);
    await receivePacket(ctx, helloPacket(50, { epoch: 2000 }), SECRET, client);
    await old;

    await receivePacket(ctx, await dataPacket(50, 2), SECRET, client);
    await receivePacket(ctx, await dataPacket(51, 3), SECRET, client);
    expect(dispatchedValues(app)).toEqual([1, 2, 3]);
    const session = ctx.clientSessions.get(`${client.address}:${client.port}`);
    expect(session.sequenceTracker.expectedSeq).toBe(52);
  });

  test("an old-sequence DATA processed after the HELLO cannot set the window", async () => {
    const app = makeApp();
    const ctx = makeCtx(app);
    await receivePacket(ctx, helloPacket(50, { epoch: 2000 }), SECRET, client);
    // A previous-epoch packet with an unrelated sequence (network reorder).
    await receivePacket(ctx, await dataPacket(2_000_000_000, 99), SECRET, client);
    await receivePacket(ctx, await dataPacket(50, 2), SECRET, client);
    expect(dispatchedValues(app)).toEqual([2]);
  });

  test("the epoch reset drops the session's value-dedup cache (F5)", async () => {
    const app = makeApp();
    const ctx = makeCtx(app);
    await receivePacket(ctx, helloPacket(0, { epoch: 1000 }), SECRET, client);
    await receivePacket(ctx, await dataPacket(0, "A"), SECRET, client);
    const session = ctx.clientSessions.get(`${client.address}:${client.port}`);
    expect(session.valueDedupState).not.toBeNull();
    await receivePacket(ctx, helloPacket(70, { epoch: 2000 }), SECRET, client);
    expect(session.valueDedupState).toBeNull();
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
    ctx.clientSessions.get(`${client.address}:${client.port}`).sequenceTracker.reset();
  });
});

describe("F4: resync HELLO", () => {
  test("drops the tracker's state and the dedup cache; a copied one is ignored", async () => {
    const app = makeApp();
    const ctx = makeCtx(app);
    const key = `${client.address}:${client.port}`;
    // HELLOs are ordered by epoch, then timestamp: the resync HELLO is built
    // later than the handshake one, as the client's next HELLO always is.
    const clock = jest.spyOn(Date, "now").mockReturnValue(1_000_000);
    try {
      await receivePacket(ctx, helloPacket(0, { epoch: 1000 }), SECRET, client);
      await receivePacket(ctx, await dataPacket(0, 1), SECRET, client);
      await receivePacket(ctx, await dataPacket(1, 2), SECRET, client);
      const session = ctx.clientSessions.get(key);
      expect(session.valueDedupState).not.toBeNull();

      clock.mockReturnValue(1_001_000);
      const resyncHello = helloPacket(500, { epoch: 1000, resync: true });
      await receivePacket(ctx, resyncHello, SECRET, client);
      // Not seeded from the HELLO: the client's recovery burst resends
      // packets below 500 first, and the first DATA starts the baseline.
      expect(session.sequenceTracker.expectedSeq).toBeNull();
      expect(session.valueDedupState).toBeNull();

      await receivePacket(ctx, await dataPacket(500, 3), SECRET, client);
      // A copy of the resync HELLO is not newer, so it resets nothing.
      await receivePacket(ctx, resyncHello, SECRET, client);
      expect(session.sequenceTracker.expectedSeq).toBe(501);
      expect(session.valueDedupState).not.toBeNull();
      expect(dispatchedValues(app)).toEqual([1, 2, 3]);
    } finally {
      clock.mockRestore();
    }
  });
});

describe("F15/F16: unhandshaked ports", () => {
  test("a refused DATA does not evict a session at the per-address cap", async () => {
    const app = makeApp();
    const ctx = makeCtx(app);
    for (let port = 1; port <= 5; port++) {
      await receivePacket(ctx, helloPacket(0, { epoch: 1000 + port }), SECRET, {
        address: client.address,
        port
      });
    }
    expect(ctx.clientSessions.size).toBe(5);
    await receivePacket(ctx, await dataPacket(0, 1), SECRET, { address: client.address, port: 6 });
    expect(ctx.clientSessions.size).toBe(5);
    expect(ctx.clientSessions.has(`${client.address}:1`)).toBe(true);
    expect(ctx.metrics.replayedPackets).toBe(1);
  });

  test("a client already sending before the address's first HELLO keeps working", async () => {
    const app = makeApp();
    const ctx = makeCtx(app);
    const b = { address: client.address, port: 2000 };
    const a = { address: client.address, port: 1000 };
    // Server restarted: B's DATA arrives before anyone at the address handshakes.
    await receivePacket(ctx, await dataPacket(100, 1), SECRET, b);
    await receivePacket(ctx, helloPacket(0, { epoch: 5000 }), SECRET, a);
    await receivePacket(ctx, await dataPacket(101, 2), SECRET, b);
    expect(dispatchedValues(app)).toEqual([1, 2]);
  });

  test("a copy of such a client's DATA is refused after its session is gone", async () => {
    const app = makeApp();
    const ctx = makeCtx(app);
    const b = { address: client.address, port: 2000 };
    const a = { address: client.address, port: 1000 };
    const first = await dataPacket(100, 1);
    await receivePacket(ctx, first, SECRET, b);
    await receivePacket(ctx, helloPacket(0, { epoch: 5000 }), SECRET, a);
    await receivePacket(ctx, await dataPacket(101, 2), SECRET, b);
    // B's session expires; its guard, with epoch 0, stays.
    ctx.clientSessions.delete(`${b.address}:${b.port}`);
    const replayed = ctx.metrics.replayedPackets ?? 0;

    await receivePacket(ctx, first, SECRET, b);

    expect(dispatchedValues(app)).toEqual([1, 2]);
    expect(ctx.metrics.replayedPackets).toBe(replayed + 1);
  });

  test("accepted DATA keeps its guard recent", async () => {
    const app = makeApp();
    const ctx = makeCtx(app);
    const clock = jest.spyOn(Date, "now").mockReturnValue(1_000_000);
    try {
      await receivePacket(ctx, helloPacket(0, { epoch: 1000 }), SECRET, client);
      clock.mockReturnValue(1_060_000);
      await receivePacket(ctx, await dataPacket(0, 1), SECRET, client);
      expect(ctx.replayGuards.get(`${client.address}:${client.port}`).lastSeen).toBe(1_060_000);
    } finally {
      clock.mockRestore();
    }
  });

  test("periodic ACKs stop while a session's DATA is refused", async () => {
    const app = makeApp();
    const ctx = makeCtx(app);
    const b = { address: client.address, port: 2000 };
    const a = { address: client.address, port: 1000 };
    await receivePacket(ctx, await dataPacket(100, 1), SECRET, b);
    // B's guard is lost (LRU), then A's first HELLO marks the address.
    ctx.replayGuards.delete(`${b.address}:${b.port}`);
    await receivePacket(ctx, helloPacket(0, { epoch: 5000 }), SECRET, a);
    await receivePacket(ctx, await dataPacket(101, 2), SECRET, b);
    expect(dispatchedValues(app)).toEqual([1]);

    ctx.sent.length = 0;
    await sendPeriodicACKs(ctx);
    expect(acksTo(ctx, b.port)).toHaveLength(0);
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
