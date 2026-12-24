"use strict";

/**
 * H3 end-to-end anti-replay tests. White-box: drives the server context
 * directly so we can simulate session idle-expiry / eviction (drop the live
 * session while the per-peer replay guard intentionally survives).
 */

const { promisify } = require("util");
const zlib = require("zlib");
const {
  createServerContext,
  runsAt
} = require("../../lib/transport/pipeline/reliable-server/context");
const { receivePacket } = require("../../lib/transport/pipeline/reliable-server/receive");
const {
  followClients,
  noteCopyFrom,
  noteHeardFrom
} = require("../../lib/transport/pipeline/reliable-server/runs");
const { sendPeriodicACKs } = require("../../lib/transport/pipeline/reliable-server/sessions");
const { RecentPackets } = require("../../lib/transport/reliability/recent-packets");
const { PacketBuilder, PacketFlags, PacketType } = require("../../lib/packet");
const { crc16 } = require("../../lib/codec/packet/constants");
const { encryptBinary } = require("../../lib/crypto");
const createMetrics = require("../../lib/metrics");
const { MAX_CLIENT_RUNS, MAX_CLIENT_SESSIONS } = require("../../lib/foundation/constants");

const SECRET = "12345678901234567890123456789012";
const brotliCompress = promisify(zlib.brotliCompress);
const client = { address: "10.0.0.5", port: 6000 };
const epochAt = (ctx, place) => runsAt(ctx, place)[0].epoch;

function makeApp() {
  return {
    debug: jest.fn(),
    error: jest.fn(),
    handleMessage: jest.fn(),
    setPluginStatus: jest.fn(),
    setProviderStatus: jest.fn()
  };
}

function makeCtx(app, options = {}) {
  const state = {
    instanceId: null,
    options: {
      secretKey: SECRET,
      protocolVersion: 3,
      // Legacy unauthenticated DATA frames keep these tests focused on the
      // replay window (independent of the header-HMAC path).
      authenticatedHeaders: false,
      reliability: { ackInterval: 100, ackResendInterval: 1000, nakTimeout: 50 },
      ...options
    },
    socketUdp: { send: jest.fn((d, p, a, cb) => cb && cb(null)) }
  };
  const ctx = createServerContext({ app, state, metricsApi: createMetrics() });
  contexts.push(ctx);
  return ctx;
}

const contexts = [];
afterEach(() => {
  // Their NAK timers.
  contexts
    .splice(0)
    .forEach((ctx) => ctx.clientSessions.forEach((session) => session.sequenceTracker.reset()));
});

// `seq` is the HELLO header sequence; a real client's builder puts its next
// DATA sequence there.
/** A HELLO from the time `at` by the client's clock. */
function helloPacket(epoch, seq = 0, { at, ...more } = {}) {
  const info = { clientId: "c", instanceId: "c", ...more };
  if (epoch !== undefined) {
    info.epoch = epoch;
  }
  const builder = new PacketBuilder({
    protocolVersion: 3,
    secretKey: SECRET,
    initialSequence: seq
  });
  const clock = at && jest.spyOn(Date, "now").mockReturnValue(at);
  const packet = builder.buildHelloPacket(info, { secretKey: SECRET });
  clock?.mockRestore();
  return packet;
}

async function dataPacket(seq, value, options = {}) {
  const delta = [
    {
      context: "vessels.self",
      updates: [{ values: [{ path: "navigation.speedOverGround", value }] }]
    }
  ];
  const compressed = await brotliCompress(Buffer.from(JSON.stringify(delta)));
  const encrypted = encryptBinary(compressed, SECRET);
  return new PacketBuilder({
    initialSequence: seq,
    protocolVersion: 3,
    secretKey: SECRET,
    ...options
  }).buildDataPacket(encrypted, { compressed: true, encrypted: true });
}

describe("H3 anti-replay", () => {
  test("rejects a DATA replay after the live session is gone (idle/eviction)", async () => {
    const app = makeApp();
    const ctx = makeCtx(app);

    await receivePacket(ctx, helloPacket(1000), SECRET, client);
    const pkt = await dataPacket(500, 4);
    await receivePacket(ctx, pkt, SECRET, client);
    expect(app.handleMessage).toHaveBeenCalledTimes(1);

    // Simulate session idle-expiry / eviction: the live session disappears but
    // the replay guard persists.
    ctx.clientSessions.clear();
    expect(ctx.runs.size).toBe(1);

    // Replay the captured datagram — must NOT be re-injected.
    await receivePacket(ctx, pkt, SECRET, client);
    expect(app.handleMessage).toHaveBeenCalledTimes(1);
    expect(ctx.metrics.replayedPackets).toBe(1);
  });

  // The server compares a packet with the last 10,000, and tells older ones by their sequence.
  describe("a copy, when more than 10,000 packets came after it", () => {
    const signed = { authenticatedHeaders: true };
    const stranger = { address: "10.0.0.7", port: 6000 };
    let app;
    let ctx;
    const receive = (packet, from = client) => receivePacket(ctx, packet, SECRET, from);
    const data = (seq) => dataPacket(seq, seq, signed);
    /** The values that were accepted. */
    const values = () =>
      app.handleMessage.mock.calls.map(([, delta]) => delta.updates[0].values[0].value);
    const sendCopies = async (...copies) => {
      ctx.recent.data = new RecentPackets();
      for (const place of [client, stranger, { ...client, port: 5001 }]) {
        for (const copy of copies) {
          await receive(copy, place);
        }
      }
    };

    beforeEach(() => {
      app = makeApp();
      ctx = makeCtx(app, signed);
    });

    test("is known by its sequence, from any address", async () => {
      await receive(helloPacket(1000, 500));
      const packet = await data(500);
      await receive(packet);
      ctx.clientSessions.clear();
      await sendCopies(packet);
      expect(values()).toEqual([500]);
      expect(ctx.metrics.replayedPackets).toBe(3);
    });

    test("is known where a packet came from that the server never got", async () => {
      await receive(helloPacket(1000, 5000));
      const packets = [await data(4990), await data(5000)];
      for (const packet of packets) {
        await receive(packet);
      }
      // Too old to be sent again by the client.
      await receive(await data(3970), stranger);
      await sendCopies(...packets);
      expect(values()).toEqual([4990, 5000, 3970]);
    });

    test("is known before the client has said hello", async () => {
      const packet = await data(500);
      await receive(packet);
      await sendCopies(packet);
      expect(values()).toEqual([500]);
    });

    test("is known after a HELLO tells whose packets these were", async () => {
      await receive(helloPacket(1000, 500, { at: 1_000_000 }));
      await receive(await data(500));
      const elsewhere = { address: "10.0.0.6", port: 6000 };
      const packet = await data(100_000);
      await receive(packet, elsewhere);
      expect(ctx.clientSessions.size).toBe(2);
      await receive(helloPacket(1000, 100_001, { at: 1_200_000 }), elsewhere);
      expect(ctx.clientSessions.size).toBe(1);
      expect(epochAt(ctx, elsewhere)).toBe(1000);
      await sendCopies(packet);
      expect(values()).toEqual([500, 100_000]);
    });

    test("is known when the HELLO of its run comes later, from another address", async () => {
      const packet = await data(9_000_005);
      await receive(packet, stranger);
      // From before that packet, as somebody has recorded both.
      await receive(helloPacket(2000, 9_000_000));
      await sendCopies(packet);
      expect(values()).toEqual([9_000_005]);
    });

    test("is known when another client has said hello where it came from", async () => {
      const packet = await data(9_000_000);
      await receive(packet);
      await receive(await data(500));
      await receive(helloPacket(1000, 501));
      // Now its own run gets a name, elsewhere.
      await receive(helloPacket(2000, 9_000_001), stranger);
      await sendCopies(packet);
      expect(values()).toEqual([9_000_000, 500]);
    });

    test("is known at a new address, also if it has overtaken the HELLO from there", async () => {
      await receive(helloPacket(1000, 500, { at: 1_000_000 }));
      await receive(await data(500));
      const packets = [await data(9_000_000), await data(100_000), await data(100_002)];
      for (const packet of packets) {
        await receive(packet, stranger);
      }
      await receive(helloPacket(1000, 100_001, { at: 1_200_000 }), stranger);
      await sendCopies(...packets);
      expect(values()).toEqual([500, 9_000_000, 100_000, 100_002]);
    });

    test("is known if it is of no client, after packets of many others", async () => {
      const packet = await data(9_000_000);
      await receive(packet);
      await receive(await data(500));
      await receive(helloPacket(1000, 501));
      ctx.clientSessions.clear();
      for (let run = 1; run <= 300; run++) {
        await receive(await data(run * 10_000_000), { address: `10.0.${run % 5}.6`, port: run });
      }
      expect(ctx.runs.size).toBe(256);
      await sendCopies(packet);
      expect(values().filter((value) => value === 9_000_000)).toHaveLength(1);
    });

    test("is known after packets of many others, if its client has said hello", async () => {
      await receive(helloPacket(1000, 500));
      const packet = await data(500);
      await receive(packet);
      ctx.clientSessions.clear();
      for (let run = 1; run <= 300; run++) {
        await receive(await data(run * 1_000_000), { address: `10.0.${run % 5}.6`, port: run });
      }
      expect(ctx.runs.size).toBe(256);
      await sendCopies(packet);
      expect(values().filter((value) => value === 500)).toHaveLength(1);
    });

    test("is told from the client's own by its first HELLO, after very many of others", async () => {
      await receive(await data(600), stranger);
      const [{ received }] = ctx.runs.values();
      for (let i = 0; i < 20_000; i++) {
        received.add(600 + 3 * i);
      }
      await receive(helloPacket(1000, 601));
      await receive(await data(601));
      expect(values()).toEqual([600, 601]);
    });

    test("is known where a HELLO of a client before 3.0 came from", async () => {
      await receive(helloPacket(1000, 1_000_000));
      const packet = await data(1_000_000);
      await receive(packet);
      await receive(helloPacket(undefined, 500), stranger);
      await sendCopies(packet);
      expect(values()).toEqual([1_000_000]);
    });

    test("is told from the client's own by the next HELLO, after very many of others", async () => {
      await receive(helloPacket(1000, 500, { at: 1_000_000 }));
      await receive(await data(500));
      // More than the server can keep apart, with sequences that the client gets to.
      const [{ received }] = ctx.runs.values();
      for (let i = 0; i < 20_000; i++) {
        received.add(600 + 3 * i);
      }
      await receive(await data(601));
      expect(values()).toEqual([500]);
      await receive(helloPacket(1000, 601, { at: 1_200_000 }));
      await receive(await data(601));
      await receive(await data(603), stranger);
      await receive(helloPacket(1000, 602, { at: 1_300_000 }));
      await receive(await data(602));
      expect(values()).toEqual([500, 601, 602]);
    });

    // They count from 0 at every start and say no epoch.
    test("does not count for a client before 3.0, which can have started again", async () => {
      await receive(helloPacket(undefined, 5000));
      for (let start = 0; start < 3; start++) {
        ctx.recent.data = new RecentPackets();
        await receive(await data(0));
        await receive(await data(1));
      }
      expect(values()).toEqual([0, 1, 0, 1, 0, 1]);
      expect(ctx.clientSessions.size).toBe(1);
    });

    test("is no packet of another client before 3.0, whose HELLO got lost", async () => {
      for (const seq of [0, 1, 2000]) {
        await receive(await data(seq));
      }
      await receive(helloPacket(undefined, 2001));
      ctx.recent.data = new RecentPackets();
      await receive(await data(0), stranger);
      await receive(await data(1), stranger);
      expect(values()).toEqual([0, 1, 2000, 0, 1]);
    });

    test("can also say that it is bound to a run, without authenticated headers", async () => {
      ctx = makeCtx(app);
      await receive(helloPacket(1000, 500));
      const packet = await dataPacket(500, 500);
      await receive(packet);
      packet[4] |= PacketFlags.EPOCH_BOUND_AUTH;
      packet.writeUInt16BE(crc16(packet.subarray(0, 13)), 13);
      ctx.recent.data = new RecentPackets();
      await receive(helloPacket(2000, 100_000_000));
      await receive(packet);
      expect(values()).toEqual([500]);
    });

    test("takes no sequence from the client, without authenticated headers", async () => {
      ctx = makeCtx(app);
      await receive(helloPacket(1000, 500));
      const packet = await dataPacket(500, 500);
      await receive(packet);
      ctx.recent.data = new RecentPackets();
      // Anybody can change it then.
      packet.writeUInt32BE(501, 5);
      packet.writeUInt16BE(crc16(packet.subarray(0, 13)), 13);
      await receive(packet, stranger);
      await receive(await dataPacket(501, 501));
      expect(values()).toEqual([500, 500, 501]);
    });

    test("takes none before the client has said hello either", async () => {
      ctx = makeCtx(app);
      await receive(await dataPacket(502, 7), stranger);
      await receive(helloPacket(1000, 501));
      await receive(await dataPacket(501, 501));
      await receive(await dataPacket(502, 502));
      expect(values()).toEqual([7, 501, 502]);
    });
  });

  test("a copy with another sequence in its header is one, too", async () => {
    const app = makeApp();
    const ctx = makeCtx(app);
    await receivePacket(ctx, helloPacket(1000, 500), SECRET, client);
    const pkt = await dataPacket(500, 4);
    await receivePacket(ctx, pkt, SECRET, client);
    // Without authenticated headers, anybody can change it.
    const changeTo = (sequence) => {
      pkt.writeUInt32BE(sequence, 5);
      pkt.writeUInt16BE(crc16(pkt.subarray(0, 13)), 13);
    };
    await receivePacket(ctx, await dataPacket(502, 5), SECRET, client);
    changeTo(502);
    await receivePacket(ctx, pkt, SECRET, client);
    expect(ctx.metrics.replayedPackets).toBe(1);
    await receivePacket(ctx, helloPacket(2000, 9_000_000), SECRET, client);
    changeTo(501);
    await receivePacket(ctx, pkt, SECRET, client);
    expect(epochAt(ctx, client)).toBe(2000);
    expect(app.handleMessage).toHaveBeenCalledTimes(2);
    expect(ctx.metrics).toMatchObject({ replayedPackets: 2, duplicatePackets: 0 });
  });

  describe("bound packets from before the first HELLO", () => {
    const bound = { authenticatedHeaders: true, epochBoundAuth: true };
    const packet = (seq) => dataPacket(seq, 4, { ...bound, connectionEpoch: 1000 });

    test("can have arrived before the server restarted", async () => {
      const app = makeApp();
      const ctx = makeCtx(app, bound);
      const elsewhere = { address: "10.0.0.6", port: 6000 };
      const earlier = helloPacket(1000, 5000, { at: 1_000_000 });
      await receivePacket(ctx, helloPacket(1000, 9000, { at: 1_004_000 }), SECRET, client);
      await receivePacket(ctx, await packet(9000 - 1025), SECRET, client);
      await receivePacket(ctx, await packet(5000), SECRET, client);
      expect(ctx.metrics.replayedPackets).toBe(2);
      // Also with the HELLO from then, from another address.
      await receivePacket(ctx, earlier, SECRET, elsewhere);
      await receivePacket(ctx, await packet(5000), SECRET, elsewhere);
      expect(app.handleMessage).not.toHaveBeenCalled();
      // The last ones it can send once more.
      await receivePacket(ctx, await packet(8999), SECRET, client);
      expect(app.handleMessage).toHaveBeenCalledTimes(1);
    });

    test("are told from later copies by their sequence", async () => {
      const app = makeApp();
      const ctx = makeCtx(app, bound);
      await receivePacket(ctx, helloPacket(1000, 9000, { at: 1_004_000 }), SECRET, client);
      const copy = await packet(9000);
      await receivePacket(ctx, copy, SECRET, client);
      ctx.recent.data = new RecentPackets();
      await receivePacket(ctx, copy, SECRET, client);
      expect(app.handleMessage).toHaveBeenCalledTimes(1);
    });

    test("are not told by a flag that anybody can set, without authenticated headers", async () => {
      const app = makeApp();
      const ctx = makeCtx(app);
      await receivePacket(ctx, helloPacket(1000, 9000, { at: 1_004_000 }), SECRET, client);
      const plain = await dataPacket(5000, 4);
      plain[4] |= PacketFlags.EPOCH_BOUND_AUTH;
      plain.writeUInt16BE(crc16(plain.subarray(0, 13)), 13);
      await receivePacket(ctx, plain, SECRET, client);
      expect(app.handleMessage).toHaveBeenCalledTimes(1);
    });

    test("are sent again after a change of the client's link", async () => {
      const app = makeApp();
      const ctx = makeCtx(app, bound);
      const hello = helloPacket(1000, 9000, { at: 1_004_000, resync: true });
      await receivePacket(ctx, hello, SECRET, client);
      await receivePacket(ctx, await packet(5000), SECRET, client);
      expect(app.handleMessage).toHaveBeenCalledTimes(1);
    });
  });

  describe("the run that a HELLO is of", () => {
    test("can have started before it, and what arrived then is known", async () => {
      const app = makeApp();
      const ctx = makeCtx(app);
      const pkt = await dataPacket(500, 4);
      await receivePacket(ctx, pkt, SECRET, client);
      await receivePacket(ctx, helloPacket(1000, 501), SECRET, client);
      expect([ctx.runs.size, ctx.clientSessions.size, epochAt(ctx, client)]).toEqual([1, 1, 1000]);
      ctx.recent.data = new RecentPackets();
      await receivePacket(ctx, pkt, SECRET, client);
      expect(app.handleMessage).toHaveBeenCalledTimes(1);
    });

    test("is not one of somebody else who sent from there before", async () => {
      const ctx = makeCtx(makeApp());
      await receivePacket(ctx, await dataPacket(500, 4), SECRET, client);
      await receivePacket(ctx, helloPacket(1000, 1_000_000), SECRET, client);
      expect([...ctx.runs.values()].map(({ epoch }) => epoch)).toEqual([0, 1000]);
    });

    test("is not one of a client before 3.0, whose next start would not be known", async () => {
      const ctx = makeCtx(makeApp());
      await receivePacket(ctx, helloPacket(undefined, 500), SECRET, client);
      await receivePacket(ctx, helloPacket(1000, 501), SECRET, client);
      expect([...ctx.runs.values()].map(({ epoch }) => epoch)).toEqual([0, 1000]);
    });

    test("is the same after the clock of the client was set back", async () => {
      const ctx = makeCtx(makeApp());
      await receivePacket(ctx, helloPacket(1000, 0, { at: 5000 }), SECRET, client);
      for (let seq = 0; seq < 2000; seq += 1000) {
        await receivePacket(ctx, await dataPacket(seq, seq), SECRET, client);
      }
      // It adds one to the time of its last HELLO then.
      await receivePacket(ctx, helloPacket(1000, 2000, { at: 5001 }), SECRET, client);
      expect(ctx.runs.size).toBe(1);
    });
  });

  describe("where a client is", () => {
    const signed = { authenticatedHeaders: true };
    const stranger = { address: "10.0.0.7", port: 6000 };
    let ctx;
    let run;
    const receive = (packet, from = client) => receivePacket(ctx, packet, SECRET, from);
    const send = async (sequences, from) => {
      for (const seq of sequences) {
        await receive(await dataPacket(seq, seq, signed), from);
      }
    };
    const expected = () => ctx.clientSessions.get(run.key).sequenceTracker.expectedSeq;

    beforeEach(async () => {
      ctx = makeCtx(makeApp(), signed);
      await receive(helloPacket(1000, 5000, { at: 1_000_000 }));
      await send([5000, 5001]);
      [run] = ctx.runs.values();
    });

    // One alone can be of somebody else.
    test.each([
      ["the next one", [5002], 5003],
      ["one after some that got lost", [5500], 5501],
      ["one that it sends again", [5002, 5004, 5005, 5003], 5006],
      ["one far ahead", [9000], 5002],
      ["two in a row far ahead", [9000, 9001], 9002],
      ["one behind others that were each further ahead", [5900, 6800, 7700, 5002], 5003]
    ])("tells %s", async (_, sequences, next) => {
      await send(sequences);
      expect(run.next).toBe(next);
      expect(ctx.runs.size).toBe(1);
    });

    test("is where it goes on, also if another one at its last address was near", async () => {
      ctx.clientSessions.clear();
      await send([5002], stranger);
      await receive(helloPacket(2000, 5400));
      await send([5003]);
      expect(run.received.has(5003)).toBe(true);
    });

    test("is the one at the address of two that are as near", async () => {
      await receive(helloPacket(2000, 5012), stranger);
      await send([5007], stranger);
      expect(run.received.has(5007)).toBe(false);
    });

    test("is the one that has not had it, if another one used its sequences", async () => {
      await send([5002, 5003, 5004]);
      ctx.recent.data = new RecentPackets();
      await receive(helloPacket(2000, 5002), stranger);
      // The first one got lost.
      await send([5003, 5004], stranger);
      const other = [...ctx.runs.values()].find(({ epoch }) => epoch === 2000);
      expect([5003, 5004].map((seq) => other.received.has(seq))).toEqual([true, true]);
    });

    test("makes no copy new, though it has the client's next sequence", async () => {
      await send([9000]);
      run.next = 9000;
      ctx.recent.data = new RecentPackets();
      ctx.app.handleMessage.mockClear();
      await send([9000]);
      expect(ctx.app.handleMessage).not.toHaveBeenCalled();
    });

    test.each([
      ["the last 1024 packets", {}, 99_000],
      ["more after a change of its link", { resync: true }, 40_000]
    ])("lets it send %s again, also to a server that had none", async (_, more, sequence) => {
      ctx = makeCtx(makeApp(), signed);
      await receive(helloPacket(1000, 100_000, more));
      await send([sequence]);
      expect(ctx.runs.size).toBe(1);
    });

    // With the fleet data that it was sent last.
    test.each([
      ["answers", null, false],
      ["has not answered yet", 1900, false],
      ["does not answer any more", 2000, true]
    ])("is where its copies come from only if it %s", (_, ms, isMoving) => {
      const awaiting = ms === null ? undefined : { sequence: 1, since: performance.now() - ms };
      ctx.clientSessions.get(run.key).fleet = { awaiting };
      const isVisited = () => run.visit !== undefined;
      noteCopyFrom(ctx, run, stranger, 5001);
      expect(isVisited()).toBe(isMoving);
      noteCopyFrom(ctx, run, client, 5001);
      expect(isVisited()).toBe(isMoving);
      ctx.clientSessions.get(run.key).fleet = null;
      noteCopyFrom(ctx, run, client, 5001);
      expect(isVisited()).toBe(false);
    });

    // Somebody who is faster sends what it sends. What it has sent before can be late.
    test.each([
      ["the first one", [5002], 5002, true],
      ["the first one, after another", [5002, 5003], 5002, true],
      ["the last one", [5002, 5003], 5003, true],
      ["the last one, when the number has gone round", [0xffffffff, 0], 0, true],
      ["one before them", [5002, 5003], 5001, false],
      ["one before them, when the number has gone round", [0, 1], 0xffffffff, false]
    ])(
      "is still there if a copy comes from there of %s that came from elsewhere",
      (_, sequences, copied, isThere) => {
        sequences.forEach((seq, i) =>
          noteHeardFrom(ctx, run, { ...stranger, port: 6001 + i }, seq)
        );
        noteCopyFrom(ctx, run, client, copied);
        expect(run.visit === undefined).toBe(isThere);
      }
    );

    test("is not still there if a copy of its last HELLO comes from there", async () => {
      await send([5002], stranger);
      await receive(helloPacket(1000, 5000, { at: 1_000_000 }));
      expect(run.visit).toMatchObject(stranger);
    });

    test("goes before what is of nobody, also if that is nearer", async () => {
      ctx = makeCtx(makeApp(), signed);
      await send([7000], stranger);
      await receive(helloPacket(1000, 5000));
      await send([5000, 5900, 6800, 7001]);
      const named = [...ctx.runs.values()].find(({ epoch }) => epoch === 1000);
      expect(named.received.has(7001)).toBe(true);
    });

    test("changes with its data, also if the server does not know it", async () => {
      ctx = makeCtx(makeApp(), signed);
      await send([500, 501]);
      await send([502], stranger);
      expect(ctx.runs.size).toBe(1);
    });

    test("is not where something of nobody has arrived", async () => {
      ctx = makeCtx(makeApp(), signed);
      await send([9_000_000, 500]);
      await receive(helloPacket(1000, 501));
      await send([9_000_001], stranger);
      expect([...ctx.runs.values()].map(({ address }) => address)).toEqual([
        client.address,
        "",
        stranger.address
      ]);
    });

    test("is in the same run when it says hello after packets of somebody else", async () => {
      await send([9000, 9001]);
      await receive(helloPacket(1000, 5002, { at: 1_000_001 }));
      expect(ctx.runs.size).toBe(1);
      expect(run.next).toBe(5002);
    });

    test("tells its next HELLO, and no value from before is used then", async () => {
      const session = ctx.clientSessions.get(run.key);
      await send([8000]);
      expect(expected()).toBe(8001);
      session.valueDedupState = { cache: new Map() };
      await receive(helloPacket(1000, 5002, { at: 1_000_001 }));
      expect(expected()).toBe(5002);
      expect(session.valueDedupState).toBe(null);
    });

    test("is not before the packets that have overtaken its HELLO", async () => {
      await send([5002, 5003]);
      await receive(helloPacket(1000, 5002, { at: 1_000_001 }));
      expect(expected()).toBe(5004);
    });
  });

  describe("the runs that the server remembers", () => {
    const place = (port) => ({ address: "10.0.0.6", port });
    const hello = (run) => helloPacket(1000 + run, run * 1_000_000, { at: 10_000 + run });

    test("are the last 256, and those of the clients that are there", async () => {
      const ctx = makeCtx(makeApp());
      await receivePacket(ctx, hello(1), SECRET, client);
      for (let run = 2; run <= 300; run++) {
        await receivePacket(ctx, hello(run), SECRET, place(run % 5));
      }
      expect(ctx.runs.size).toBe(256);
      const known = [...ctx.runs.values()].map(({ epoch }) => epoch);
      expect(known).toEqual(expect.arrayContaining([1001, 1300, 1299, 1050]));
      expect(known).not.toContain(1002);
    });

    test("still have the one of a HELLO that names it when there is no more room", async () => {
      const ctx = makeCtx(makeApp());
      // The HELLO gives it the second one only.
      for (const seq of [100, 3000]) {
        await receivePacket(ctx, await dataPacket(seq, seq), SECRET, client);
      }
      ctx.clientSessions.clear();
      for (let run = 1; run < MAX_CLIENT_RUNS; run++) {
        await receivePacket(ctx, hello(run), SECRET, { address: "10.1.0.1", port: run });
      }
      expect(ctx.runs.size).toBe(MAX_CLIENT_RUNS);
      await receivePacket(ctx, helloPacket(9000, 3001), SECRET, client);
      expect(epochAt(ctx, client)).toBe(9000);
    });

    test("are at an address in the order in which they were heard there", async () => {
      const ctx = makeCtx(makeApp());
      const there = () => runsAt(ctx, client).map(({ epoch }) => epoch);
      await receivePacket(ctx, hello(1), SECRET, client);
      await receivePacket(ctx, hello(2), SECRET, client);
      const [, second] = ctx.runs.values();
      // Somebody who is faster sends what the second one sends.
      noteHeardFrom(ctx, second, place(9));
      expect(there()).toEqual([1002, 1001]);
      await receivePacket(ctx, hello(3), SECRET, client);
      noteHeardFrom(ctx, second, place(9));
      expect(there()).toEqual([1003, 1002, 1001]);
      expect(runsAt(ctx, place(9))).toEqual([second]);
    });

    test("and so where one of them went, also when it is heard elsewhere then", async () => {
      const ctx = makeCtx(makeApp());
      await receivePacket(ctx, hello(1), SECRET, client);
      await receivePacket(ctx, hello(2), SECRET, place(9));
      const [first, second] = ctx.runs.values();
      noteHeardFrom(ctx, first, place(9));
      first.visit.since -= 2000;
      followClients(ctx);
      noteHeardFrom(ctx, first, client);
      expect(runsAt(ctx, place(9))).toEqual([first, second]);
      // Copies come last: anybody can send them.
      second.visit = { ...client, since: 0 };
      expect(runsAt(ctx, client)).toEqual([first, second]);
    });

    describe("have a session each", () => {
      const at = (port) => ({ address: "10.0.0.6", port });
      const sessionsOf = (ctx) => [...ctx.clientSessions.keys()].map((key) => ctx.runs.get(key));
      /** A client says hello, and sends a value. */
      const start = async (run, place, greeting = hello(run)) => {
        await receivePacket(ctx, greeting, SECRET, place);
        await receivePacket(ctx, await dataPacket(run * 1_000_000, run), SECRET, place);
      };
      let ctx;

      beforeEach(() => {
        ctx = makeCtx(makeApp());
      });

      afterEach(() => jest.restoreAllMocks());

      test("also if there are many at one IP address, or at one address and port", async () => {
        for (let run = 1; run <= 20; run++) {
          await receivePacket(ctx, hello(run), SECRET, at(run % 10));
        }
        expect(ctx.clientSessions.size).toBe(20);
      });

      test("but without a HELLO only five at one IP address, which take none from others", async () => {
        await receivePacket(ctx, hello(1), SECRET, at(1));
        for (let port = 2; port <= 8; port++) {
          await receivePacket(ctx, await dataPacket(port * 10_000_000, port), SECRET, at(port));
        }
        await receivePacket(ctx, hello(2), SECRET, at(9));
        expect(sessionsOf(ctx).map(({ port }) => port)).toEqual([1, 4, 5, 6, 7, 8, 9]);
        await receivePacket(ctx, await dataPacket(5, 9), SECRET, client);
        expect(ctx.clientSessions.size).toBe(8);
      });

      test("also of those that come there from elsewhere", async () => {
        const signed = { authenticatedHeaders: true };
        ctx = makeCtx(makeApp(), signed);
        const data = async (sequence, from) =>
          receivePacket(ctx, await dataPacket(sequence, 1, signed), SECRET, from);
        const goOn = () => {
          ctx.runs.forEach(({ visit }) => visit && (visit.since -= 2000));
          followClients(ctx);
        };
        for (let i = 1; i <= 8; i++) {
          await data(i * 10_000_000, { address: `10.0.1.${i}`, port: 1 });
          await data(i * 10_000_000 + 1, at(i));
        }
        expect(ctx.clientSessions.size).toBe(8);
        goOn();
        expect(sessionsOf(ctx)).toMatchObject([4, 5, 6, 7, 8].map(at));
        // One that only gets another port there does not need more room.
        await data(80_000_002, at(9));
        goOn();
        expect(sessionsOf(ctx)).toMatchObject([4, 5, 6, 7, 9].map(at));
      });

      test("until there are too many: those go first whose client is gone", async () => {
        // The first two are alone at their addresses. Of the others only the last one is there.
        await receivePacket(ctx, await dataPacket(1, 1), SECRET, { ...client, port: 1 });
        await receivePacket(ctx, hello(1), SECRET, client);
        for (let run = 2; run <= MAX_CLIENT_SESSIONS + 10; run++) {
          await receivePacket(ctx, hello(run), SECRET, at(1));
        }
        expect(ctx.clientSessions.size).toBe(MAX_CLIENT_SESSIONS);
        const epochs = sessionsOf(ctx).map(({ epoch }) => epoch);
        expect([...epochs.slice(0, 3), epochs.pop()]).toEqual([0, 1001, 1013, 1110]);
      });

      test("which copies of a HELLO without an epoch do not take from them", async () => {
        for (let run = 1; run <= 10; run++) {
          await start(run, at(run));
        }
        const copy = helloPacket(undefined, 0, { at: 20_000 });
        for (let i = 1; i <= MAX_CLIENT_SESSIONS; i++) {
          await receivePacket(ctx, copy, SECRET, { address: `10.0.1.${i}`, port: 1 });
        }
        expect(ctx.clientSessions.size).toBe(MAX_CLIENT_SESSIONS);
        expect(sessionsOf(ctx)[9].epoch).toBe(1010);
      });

      test("which HELLOs alone take from one at most, as long as the others send data", async () => {
        for (let run = 1; run <= MAX_CLIENT_SESSIONS; run++) {
          await start(run, at(run));
        }
        for (let run = 201; run <= 220; run++) {
          await receivePacket(ctx, hello(run), SECRET, { address: `10.0.1.${run}`, port: 1 });
        }
        const epochs = sessionsOf(ctx).map(({ epoch }) => epoch);
        expect(epochs).toEqual([...Array.from({ length: 99 }, (_, i) => 1002 + i), 1220]);
        await receivePacket(ctx, await dataPacket(1_000_001, 1), SECRET, at(1));
        expect(sessionsOf(ctx).pop().epoch).toBe(1001);
      });

      test("which an address takes from itself if it has half of all", async () => {
        const last = [];
        for (let run = 1; run <= MAX_CLIENT_SESSIONS + 10; run++) {
          const place = run <= 40 ? { address: `10.0.1.${run}`, port: 1 } : at(run);
          await start(run, place);
          last.push(ctx.clientSessions.size);
        }
        // As long as there is room, it can have more.
        expect(last.slice(99)).toEqual(Array(11).fill(100));
        const epochs = sessionsOf(ctx).map(({ epoch }) => epoch);
        const theirs = Array.from({ length: 40 }, (_, i) => 1001 + i);
        expect(epochs.slice(0, 41)).toEqual([...theirs, 1051]);
        // Not while one is needed less, wherever that is.
        await receivePacket(ctx, hello(201), SECRET, { ...client, port: 1 });
        await receivePacket(ctx, hello(202), SECRET, at(202));
        const now = sessionsOf(ctx).map(({ epoch }) => epoch);
        expect(now).toEqual([...theirs.slice(1), ...epochs.slice(40), 1202]);
        ctx.clientSessions.values().next().value.lastPacketTime -= 150_001;
        await receivePacket(ctx, hello(203), SECRET, at(203));
        expect(sessionsOf(ctx)[0].epoch).toBe(1003);
      });

      test.each([
        ["alone", (run) => receivePacket(ctx, hello(run), SECRET, at(run))],
        ["with DATA", (run) => start(run, at(run))]
      ])("which HELLOs %s leave to half of the clients before 3.0", async (_, take) => {
        const old = (i) => ({ address: `10.0.1.${i}`, port: 1 });
        for (let i = 1; i <= MAX_CLIENT_SESSIONS; i++) {
          await receivePacket(ctx, helloPacket(undefined, 0, { at: i }), SECRET, old(i));
          await receivePacket(ctx, await dataPacket(0, i), SECRET, old(i));
        }
        for (let run = 1; run <= MAX_CLIENT_SESSIONS; run++) {
          await take(run);
        }
        expect(sessionsOf(ctx).filter(({ epoch }) => !epoch)).toHaveLength(MAX_CLIENT_SESSIONS / 2);
      });

      test("until there are too many: then the one goes that was silent for the longest", async () => {
        const another = (port) => ({ ...client, port });
        // Each has a time of its own.
        const [ninth, tenth, last] = [101, 102, 103].map(hello);
        for (let run = 1; run <= MAX_CLIENT_SESSIONS; run++) {
          await start(run, at(run));
        }
        jest.spyOn(Date, "now").mockReturnValue(1_000_000);
        ctx.clientSessions.forEach((session) => (session.lastPacketTime = 1_000_000));
        const [first, second, third, fourth] = ctx.clientSessions.values();
        const isThere = ({ key }) => ctx.clientSessions.has(key);
        third.lastPacketTime -= 1000;
        await start(101, client, ninth);
        expect([first, second, third, fourth].map(isThere)).toEqual([true, true, false, true]);
        // An idle client can be silent for two minutes, with the longest heartbeatInterval.
        fourth.lastPacketTime -= 149_000;
        await receivePacket(ctx, await dataPacket(1, 1), SECRET, another(1));
        const [unnamed] = [...ctx.clientSessions.values()].slice(-1);
        expect([first, second, fourth, unnamed].map(isThere)).toEqual([true, true, false, true]);
        second.lastPacketTime -= 150_000;
        await start(102, another(2), tenth);
        expect([first, second, unnamed].map(isThere)).toEqual([true, true, false]);
        await receivePacket(ctx, await dataPacket(1, 2), SECRET, another(1));
        const [next] = [...ctx.clientSessions.values()].slice(-1);
        expect([first, second, next].map(isThere)).toEqual([true, false, true]);
        first.lastPacketTime -= 150_001;
        await receivePacket(ctx, last, SECRET, another(3));
        expect([first, next].map(isThere)).toEqual([false, true]);
      });
    });

    test("are tried for a bound packet, but only a few", async () => {
      const bound = { authenticatedHeaders: true, epochBoundAuth: true };
      const app = makeApp();
      const ctx = makeCtx(app, bound);
      for (let run = 1; run <= 10; run++) {
        await receivePacket(ctx, hello(run), SECRET, client);
      }
      const parse = jest.spyOn(ctx.packetParser, "parseHeader");
      const other = await dataPacket(77, 1, { ...bound, connectionEpoch: 99 });
      await receivePacket(ctx, other, SECRET, client);
      expect(parse).toHaveBeenCalledTimes(4);
      expect(app.handleMessage).not.toHaveBeenCalled();
      const first = await dataPacket(1_000_000, 1, { ...bound, connectionEpoch: 1001 });
      await receivePacket(ctx, first, SECRET, client);
      expect(app.handleMessage).toHaveBeenCalledTimes(1);
    });

    test("tell whose a bound packet is, also when its content is forgotten", async () => {
      const bound = { authenticatedHeaders: true, epochBoundAuth: true };
      const ctx = makeCtx(makeApp(), bound);
      await receivePacket(ctx, helloPacket(1, 5000), SECRET, client);
      const packet = await dataPacket(5000, 1, { ...bound, connectionEpoch: 1 });
      await receivePacket(ctx, packet, SECRET, client);
      const parsed = ctx.packetParser.parseHeader(packet, { secretKey: SECRET, epoch: 1 });
      ctx.recent.data.forget(parsed.payload);
      const { send } = ctx.state.socketUdp;
      send.mockClear();
      await receivePacket(ctx, packet, SECRET, { ...client, port: 6001 });
      expect(ctx.metrics.duplicatePackets).toBe(1);
      // The ACK.
      expect(send.mock.calls.map(([data, port]) => [data[3], port])).toEqual([[2, 6001]]);
    });

    test("are tried from the one on that misses the packet", async () => {
      const bound = { authenticatedHeaders: true, epochBoundAuth: true };
      const app = makeApp();
      const ctx = makeCtx(app, bound);
      const send = async (epoch, ...sequences) => {
        for (const seq of sequences) {
          const packet = await dataPacket(seq, seq, { ...bound, connectionEpoch: epoch });
          await receivePacket(ctx, packet, SECRET, client);
        }
      };
      await receivePacket(ctx, helloPacket(1, 5000), SECRET, client);
      await send(1, 5000, 5001, 5002, 5003);
      await receivePacket(ctx, helloPacket(2, 5002), SECRET, client);
      for (let run = 11; run <= 15; run++) {
        await receivePacket(ctx, hello(run), SECRET, client);
      }
      await send(2, 5003);
      expect(app.handleMessage).toHaveBeenCalledTimes(5);
    });

    // It sends a burst and one a millisecond, but no more than 2^16 count.
    test.each([
      [0, 8000, true],
      [0, 9000, false],
      [1, 9000, true],
      [90 * 86_400, 73_000, true],
      [90 * 86_400, 74_000, false]
    ])("after %i s without a packet, one that is %i ahead: %s", async (seconds, ahead, isOfIt) => {
      const ctx = makeCtx(makeApp());
      await receivePacket(ctx, helloPacket(1000, 500), SECRET, client);
      const later = performance.now() + seconds * 1000;
      const clock = jest.spyOn(performance, "now").mockReturnValue(later);
      await receivePacket(ctx, await dataPacket(500 + ahead, 1), SECRET, client);
      clock.mockRestore();
      expect(epochAt(ctx, client)).toBe(isOfIt ? 1000 : 0);
    });
  });

  test("accepts a legitimate restart (higher epoch) with a new sequence baseline", async () => {
    const app = makeApp();
    const ctx = makeCtx(app);

    await receivePacket(ctx, helloPacket(1000, 900000), SECRET, client);
    await receivePacket(ctx, await dataPacket(900000, 1), SECRET, client);
    expect(app.handleMessage).toHaveBeenCalledTimes(1);

    // Restart: another epoch + a much lower random base, which was before the start of
    // the last run.
    await receivePacket(ctx, helloPacket(2000, 50), SECRET, client);
    await receivePacket(ctx, await dataPacket(50, 2), SECRET, client);
    expect(app.handleMessage).toHaveBeenCalledTimes(2);
    expect(epochAt(ctx, client)).toBe(2000);
  });

  test("a replayed (stale) HELLO opens nothing for a replayed DATA packet", async () => {
    const app = makeApp();
    const ctx = makeCtx(app);
    const hello = helloPacket(1000);
    await receivePacket(ctx, hello, SECRET, client);
    const pkt = await dataPacket(500, 7);
    await receivePacket(ctx, pkt, SECRET, client);
    ctx.clientSessions.clear();

    // Attacker replays the captured HELLO, then the captured DATA.
    await receivePacket(ctx, hello, SECRET, client);
    await receivePacket(ctx, pkt, SECRET, client);

    expect(app.handleMessage).toHaveBeenCalledTimes(1); // replay still blocked
    expect(ctx.clientSessions.size).toBe(0);
    expect(ctx.metrics.replayedPackets).toBe(2);
  });

  test("rejects an in-session replay", async () => {
    const app = makeApp();
    const ctx = makeCtx(app);

    await receivePacket(ctx, helloPacket(1000), SECRET, client);
    const pkt = await dataPacket(500, 3);
    await receivePacket(ctx, pkt, SECRET, client);
    await receivePacket(ctx, pkt, SECRET, client); // immediate replay
    expect(app.handleMessage).toHaveBeenCalledTimes(1);
    // While the live session still remembers the sequence, an identical
    // datagram is indistinguishable from a retransmit crossing an ACK, so it
    // counts as a duplicate; replayedPackets is reserved for sequences the
    // session has no record of (see the post-expiry tests).
    expect(ctx.metrics.duplicatePackets).toBe(1);
    expect(ctx.metrics.replayedPackets ?? 0).toBe(0);
  });

  test("a HELLO that was late makes no gap of what has arrived", async () => {
    const ctx = makeCtx(makeApp(), { reliability: { nakTimeout: 1, maxNakRounds: 1 } });
    await receivePacket(ctx, helloPacket(1000, 99, { at: 5000 }), SECRET, client);
    for (const seq of [99, 101]) {
      await receivePacket(ctx, await dataPacket(seq, seq), SECRET, client);
    }
    const [{ sequenceTracker }] = ctx.clientSessions.values();
    // It gives up the lost one.
    for (let ms = 0; ms < 1000 && sequenceTracker.expectedSeq !== 102; ms += 5) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(sequenceTracker.expectedSeq).toBe(102);
    // From before the lost one.
    await receivePacket(ctx, helloPacket(1000, 100, { at: 6000 }), SECRET, client);
    expect(sequenceTracker.expectedSeq).toBe(100);
    await receivePacket(ctx, await dataPacket(102, 102), SECRET, client);
    expect(sequenceTracker.getMissingSequences()).toEqual([100]);
  });

  test("a HELLO that its data has overtaken takes nothing from what the data refers to", async () => {
    const ctx = makeCtx(makeApp());
    await receivePacket(ctx, helloPacket(1000, 99, { at: 5000 }), SECRET, client);
    for (const seq of [99, 100]) {
      await receivePacket(ctx, await dataPacket(seq, seq), SECRET, client);
    }
    const [session] = ctx.clientSessions.values();
    const known = { cache: new Map() };
    session.valueDedupState = known;
    await receivePacket(ctx, helloPacket(1000, 100, { at: 6000 }), SECRET, client);
    expect(session.valueDedupState).toBe(known);
  });

  test("rejects a replay from a rotated source port while the session is live", async () => {
    const app = makeApp();
    const ctx = makeCtx(app);

    await receivePacket(ctx, helloPacket(1000), SECRET, client);
    const pkt = await dataPacket(500, 4);
    await receivePacket(ctx, pkt, SECRET, client);
    for (let i = 501; i <= 2600; i++) {
      ctx.clientSessions.get("10.0.0.5:6000").sequenceTracker.processSequence(i);
    }
    // What arrived is known for each run of a client, not for each address and port.
    await receivePacket(ctx, pkt, SECRET, { address: client.address, port: 61234 });
    await receivePacket(ctx, pkt, SECRET, { address: client.address, port: 40000 });

    expect(app.handleMessage).toHaveBeenCalledTimes(1);
    expect(ctx.clientSessions.size).toBe(1);
    expect(ctx.metrics.replayedPackets).toBe(2);
  });

  test.each([
    ["of the same client", 1, { authenticatedHeaders: true }],
    ["of another one until its next HELLO, without authenticated headers", 2, {}]
  ])("new DATA of a client counts from any port, once, as %s", async (_, sessions, options) => {
    const app = makeApp();
    const ctx = makeCtx(app, options);

    await receivePacket(ctx, helloPacket(1000), SECRET, client);
    await receivePacket(ctx, await dataPacket(500, 1, options), SECRET, client);
    // Its router can have given it another port.
    const moved = await dataPacket(501, 2, options);
    await receivePacket(ctx, moved, SECRET, { address: client.address, port: 55555 });
    await receivePacket(ctx, moved, SECRET, { address: client.address, port: 55556 });

    expect(app.handleMessage).toHaveBeenCalledTimes(2);
    expect(ctx.clientSessions.size).toBe(sessions);
    const there = { address: client.address, port: 55555 };
    const hello = helloPacket(1000, 502, { at: Date.now() + 1000 });
    await receivePacket(ctx, hello, SECRET, there);
    expect(ctx.clientSessions.size).toBe(1);
    // The value is the same as the last one. If that came to another session, the server asks.
    const { send } = ctx.state.socketUdp;
    send.mockClear();
    await receivePacket(ctx, await dataPacket(502, { $$: "dup" }, options), SECRET, there);
    const values = app.handleMessage.mock.calls.map(
      ([, { updates }]) => updates[0].values[0].value
    );
    const isAsked = send.mock.calls.some(
      ([packet]) => packet[3] === PacketType.FULL_STATUS_REQUEST
    );
    expect([values, isAsked]).toEqual(sessions === 1 ? [[1, 2, 2], false] : [[1, 2], true]);
  });

  test("a client whose first DATA came from another port gets its ACK again if that is lost", async () => {
    const ctx = makeCtx(makeApp());
    const there = { address: client.address, port: 55555 };
    await receivePacket(ctx, helloPacket(1000, 500), SECRET, client);
    // Without authenticated headers, only the next HELLO tells that this is of the same client.
    await receivePacket(ctx, await dataPacket(500, 1), SECRET, there);
    await receivePacket(ctx, helloPacket(1000, 501, { at: Date.now() + 1000 }), SECRET, there);
    expect(ctx.clientSessions.size).toBe(1);
    const clock = jest.spyOn(performance, "now").mockReturnValue(performance.now() + 3000);
    followClients(ctx);
    const { send } = ctx.state.socketUdp;
    send.mockClear();
    await sendPeriodicACKs(ctx);
    clock.mockRestore();
    const acks = send.mock.calls.filter(([packet]) => packet[3] === PacketType.ACK);
    expect(acks.map(([, port]) => port)).toEqual([55555]);
  });

  test("a HELLO tells also of packets whose place in the sequence was not next there", async () => {
    // Without authenticated headers, the packets from another port are of a run without a name.
    const ctx = makeCtx(makeApp());
    const there = { address: client.address, port: 55555 };
    await receivePacket(ctx, await dataPacket(500, 1), SECRET, client);
    await receivePacket(ctx, helloPacket(1000, 501), SECRET, there);
    await receivePacket(ctx, await dataPacket(501, 2), SECRET, there);
    await receivePacket(ctx, await dataPacket(502, 3), SECRET, client);
    await receivePacket(ctx, helloPacket(1000, 503, { at: Date.now() + 1000 }), SECRET, client);
    const [session, ...others] = ctx.clientSessions.values();
    expect(others).toEqual([]);
    expect(session.sequenceTracker.expectedSeq).toBe(503);
  });

  test("accepts a legitimate reconnect from a new port once it handshakes", async () => {
    const app = makeApp();
    const ctx = makeCtx(app);

    await receivePacket(ctx, helloPacket(1000), SECRET, client);
    await receivePacket(ctx, await dataPacket(500, 1), SECRET, client);
    expect(app.handleMessage).toHaveBeenCalledTimes(1);

    // Client restarts and rebinds to a new ephemeral port: it HELLOs first with
    // a higher epoch, so its DATA must still be accepted.
    const reconnected = { address: client.address, port: 7100 };
    await receivePacket(ctx, helloPacket(2000), SECRET, reconnected);
    await receivePacket(ctx, await dataPacket(50, 2), SECRET, reconnected);

    expect(app.handleMessage).toHaveBeenCalledTimes(2);
    expect(ctx.metrics.replayedPackets).toBe(0);
    // The DATA is of the run that the HELLO has started.
    expect(epochAt(ctx, reconnected)).toBe(2000);
    expect(ctx.runs.size).toBe(2);
  });

  // Regression: the session's sequence tracker outlived an epoch increase. A restarted
  // peer picks a fresh random
  // initial sequence; when that landed BELOW the previous stream (but within the
  // resync threshold) every packet was classified as a late arrival — correctly
  // not re-dispatched, and therefore silently dropped.
  test("accepts a restarted peer whose new sequence base is below the old one", async () => {
    const app = makeApp();
    const ctx = makeCtx(app);

    await receivePacket(ctx, helloPacket(1000, 500), SECRET, client);
    await receivePacket(ctx, await dataPacket(500, 1), SECRET, client);
    expect(app.handleMessage).toHaveBeenCalledTimes(1);

    // Restart: higher epoch, new base only moderately lower than 500 — far
    // inside the behind-resync threshold, so nothing else would rescue it.
    await receivePacket(ctx, helloPacket(2000, 50), SECRET, client);
    await receivePacket(ctx, await dataPacket(50, 2), SECRET, client);
    await receivePacket(ctx, await dataPacket(51, 3), SECRET, client);

    expect(app.handleMessage).toHaveBeenCalledTimes(3);
    expect(ctx.metrics.replayedPackets).toBe(0);
    // Each run has a session with a window of its own.
    const sessions = [...ctx.clientSessions.values()];
    expect(sessions.map(({ sequenceTracker }) => sequenceTracker.expectedSeq)).toEqual([501, 52]);
    expect(epochAt(ctx, client)).toBe(2000);
  });

  test("accepts a pre-H3 peer sharing a NAT address with an H3 peer", async () => {
    const app = makeApp();
    const ctx = makeCtx(app);
    const modern = { address: "10.0.0.5", port: 6000 };
    const legacy = { address: "10.0.0.5", port: 6001 };

    await receivePacket(ctx, helloPacket(1000), SECRET, modern);
    await receivePacket(ctx, await dataPacket(500, 1), SECRET, modern);

    // Same address, different port, HELLO carries no epoch.
    await receivePacket(ctx, helloPacket(undefined, 50_000), SECRET, legacy);
    await receivePacket(ctx, await dataPacket(50_000, 2), SECRET, legacy);

    expect(app.handleMessage).toHaveBeenCalledTimes(2);
    expect(ctx.metrics.replayedPackets).toBe(0);
    expect([epochAt(ctx, modern), epochAt(ctx, legacy)]).toEqual([1000, 0]);
  });

  test("tells a copy from a repeated sequence for pre-H3 peers that send no epoch", async () => {
    const app = makeApp();
    const ctx = makeCtx(app);

    // Legacy HELLO without an epoch field.
    await receivePacket(ctx, helloPacket(undefined), SECRET, client);
    expect(epochAt(ctx, client)).toBe(0);

    const pkt = await dataPacket(500, 9);
    await receivePacket(ctx, pkt, SECRET, client);
    ctx.clientSessions.clear();
    await receivePacket(ctx, pkt, SECRET, client);
    expect(ctx.metrics.replayedPackets).toBe(1);
    expect(app.handleMessage).toHaveBeenCalledTimes(1);

    // The peer does not say when it restarts, and uses the same sequences again then.
    await receivePacket(ctx, await dataPacket(500, 10), SECRET, client);
    expect(ctx.metrics.replayedPackets).toBe(1);
    expect(app.handleMessage).toHaveBeenCalledTimes(2);
  });
});

describe("METADATA anti-replay", () => {
  async function metaPacket(builder, envSeq) {
    const envelope = {
      v: 1,
      kind: "snapshot",
      seq: envSeq,
      idx: 0,
      total: 1,
      entries: [
        { context: "vessels.self", path: "navigation.speedOverGround", meta: { units: "m/s" } }
      ]
    };
    const compressed = await brotliCompress(Buffer.from(JSON.stringify(envelope)));
    const encrypted = encryptBinary(compressed, SECRET);
    return builder.buildMetadataPacket(encrypted, { compressed: true, encrypted: true });
  }

  test("rejects a META replay after the live session is gone (idle/eviction)", async () => {
    // Regression: envelope dedup lives in the evictable session, so a captured
    // METADATA datagram replayed after session expiry re-injected stale meta
    // (and a replayed seq-0 chunk reset restart detection). The last packets are
    // known by their content, also without a session.
    const app = makeApp();
    const ctx = makeCtx(app);
    const builder = new PacketBuilder({ protocolVersion: 3, secretKey: SECRET });

    await receivePacket(ctx, helloPacket(1000), SECRET, client);
    const pkt = await metaPacket(builder, 0);
    await receivePacket(ctx, pkt, SECRET, client);
    expect(app.handleMessage).toHaveBeenCalledTimes(1);

    ctx.clientSessions.clear();
    expect(ctx.runs.size).toBe(1);

    await receivePacket(ctx, pkt, SECRET, client);
    expect(app.handleMessage).toHaveBeenCalledTimes(1);
    expect(ctx.metrics.replayedPackets).toBe(1);
  });

  test("accepts META from a legitimately restarted peer (higher epoch)", async () => {
    const app = makeApp();
    const ctx = makeCtx(app);

    await receivePacket(ctx, helloPacket(1000), SECRET, client);
    const oldBuilder = new PacketBuilder({ protocolVersion: 3, secretKey: SECRET });
    // The old process has numbered more of them than the new one will.
    for (let i = 0; i < 10; i++) {
      await receivePacket(ctx, await metaPacket(oldBuilder, i), SECRET, client);
    }
    const dispatchedBefore = app.handleMessage.mock.calls.length;

    // Peer restarts: the higher epoch starts a new run, which has a session of its
    // own, and its fresh builder restarts the META header sequence at 0.
    await receivePacket(ctx, helloPacket(2000), SECRET, client);
    const newBuilder = new PacketBuilder({ protocolVersion: 3, secretKey: SECRET });
    await receivePacket(ctx, await metaPacket(newBuilder, 0), SECRET, client);
    expect(app.handleMessage.mock.calls.length).toBe(dispatchedBefore + 1);
  });

  test("a copy is refused as well when the peer has no epoch, also without its session", async () => {
    const app = makeApp();
    const ctx = makeCtx(app);
    const builder = new PacketBuilder({ protocolVersion: 3, secretKey: SECRET });

    await receivePacket(ctx, helloPacket(undefined), SECRET, client);
    const pkt = await metaPacket(builder, 0);
    await receivePacket(ctx, pkt, SECRET, client);
    ctx.clientSessions.clear();
    await receivePacket(ctx, pkt, SECRET, client);
    expect(app.handleMessage).toHaveBeenCalledTimes(1);
    expect(ctx.metrics.replayedPackets).toBe(1);
  });
});

describe("META entry structural bounds", () => {
  async function customMetaPacket(builder, entries, envSeq = 0) {
    const envelope = { v: 1, kind: "snapshot", seq: envSeq, idx: 0, total: 1, entries };
    const compressed = await brotliCompress(Buffer.from(JSON.stringify(envelope)));
    const encrypted = encryptBinary(compressed, SECRET);
    return builder.buildMetadataPacket(encrypted, { compressed: true, encrypted: true });
  }

  test("drops entries that exceed depth/size bounds, keeps real Signal K meta", async () => {
    const app = makeApp();
    const ctx = makeCtx(app);
    const builder = new PacketBuilder({ protocolVersion: 3, secretKey: SECRET });
    await receivePacket(ctx, helloPacket(1000), SECRET, client);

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
    await receivePacket(ctx, await customMetaPacket(builder, entries), SECRET, client);

    expect(app.handleMessage).toHaveBeenCalledTimes(1);
    const delta = app.handleMessage.mock.calls[0][1];
    const metaItems = delta.updates[0].meta;
    expect(metaItems).toHaveLength(1);
    expect(metaItems[0].path).toBe("electrical.batteries.0.voltage");
    expect(metaItems[0].value.units).toBe("V");
  });
});
