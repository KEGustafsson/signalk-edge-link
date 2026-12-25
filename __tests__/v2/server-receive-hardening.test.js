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
const {
  expireIdleSessions,
  sendFullStatusRequest,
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
    useFakeTimers();
    const app = makeApp();
    const ctx = makeCtx(app, { nakTimeout: 5, maxNakRounds: 1 });
    await receivePacket(ctx, helloPacket(10, { epoch: 1000 }), SECRET, client);
    await receivePacket(ctx, await dataPacket(10, 1), SECRET, client);
    await receivePacket(ctx, await dataPacket(12, 3), SECRET, client);
    jest.advanceTimersByTime(60);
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
      await sendPeriodicACKs(ctx);
      expect(acksTo(ctx, link2.port).pop().payload.readUInt32BE(0)).toBe(3);
    } finally {
      clock.mockRestore();
    }
  });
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
    useFakeTimers();
    await lossAfter(ctx, range(1003 + lost, since));
    jest.advanceTimersByTime(60);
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

test("a HELLO goes on after what has arrived from two addresses before it", async () => {
  const app = makeApp();
  const ctx = makeCtx(app);
  const next = { address: "10.0.0.6", port: 7000 };
  // After a restart of the server, nothing tells it who they are.
  await receivePacket(ctx, await dataPacket(1000, 1), SECRET, client);
  await receivePacket(ctx, await dataPacket(1002, 2), SECRET, next);
  const stranger = { address: "10.0.0.7", port: 8000 };
  await receivePacket(ctx, await dataPacket(3_000_000_000, 3), SECRET, stranger);
  await receivePacket(ctx, helloPacket(1003, { epoch: 1000 }), SECRET, next);
  await receivePacket(ctx, await dataPacket(1003, 4), SECRET, next);
  expect(dispatchedValues(app)).toEqual([1, 2, 3, 4]);
  // The first address keeps its session, as it could be of somebody else.
  expect(ctx.clientSessions.size).toBe(3);
  const { sequenceTracker } = sessionAt(ctx, next);
  expect([sequenceTracker.expectedSeq, ...sequenceTracker.nakTimers.keys()]).toEqual([1001, 1001]);
  sequenceTracker.reset();
});

test("all that is missing is asked for at once, also if it takes several packets", async () => {
  const ctx = makeCtx(makeApp());
  await receivePacket(ctx, helloPacket(1000, { epoch: 1000 }), SECRET, client);
  const sent = [];
  // It does not say when it has sent them. Meanwhile, another client could get the address.
  ctx.state.socketUdp.send = (data) => sent.push(data);
  void sendNAK(
    ctx,
    Array.from({ length: 600 }, (_, i) => 1000 + i),
    sessionAt(ctx, client)
  );
  const missing = sent.map((data) => {
    const { payload } = ctx.packetParser.parseHeader(data, { epoch: 1000 });
    return ctx.packetParser.parseNAKPayload(payload).length;
  });
  expect(missing).toEqual([256, 256, 88]);
});

test("a request for the full state that could not be sent is sent at the next HELLO", async () => {
  const ctx = makeCtx(makeApp());
  await receivePacket(ctx, helloPacket(1000, { epoch: 1000 }), SECRET, client);
  ctx.state.socketUdp.send = (_data, _port, _address, done) => done(new Error("unreachable"));
  const request = sendFullStatusRequest(ctx, sessionAt(ctx, client), SECRET);
  await expect(request).rejects.toThrow("unreachable");
  // The first one is still being sent when the second HELLO comes.
  const sending = [];
  ctx.state.socketUdp.send = (data) => sending.push(data);
  for (let i = 0; i < 2; i++) {
    await sleep(2);
    await receivePacket(ctx, helloPacket(1000, { epoch: 1000 }), SECRET, client);
  }
  expect(sending.map((data) => data[3])).toEqual([PacketType.FULL_STATUS_REQUEST]);
});

test.each([
  ["was only sent to the address before", (done) => done(null)],
  ["is still being sent to the address before", () => {}]
])(
  "one that cannot be sent to the last address of the client and %s is sent again",
  async (_, answer) => {
    const ctx = makeCtx(makeApp());
    const next = { address: "10.0.0.7", port: 6002 };
    await receivePacket(ctx, helloPacket(1000, { epoch: 1000 }), SECRET, client);
    await receivePacket(ctx, await dataPacket(1000, 1), SECRET, next);
    const { send } = ctx.state.socketUdp;
    const places = [];
    ctx.state.socketUdp.send = (data, port, address, done) => {
      places.push(port);
      if (port === next.port) {
        done(new Error("unreachable"));
      } else {
        answer(done);
      }
    };
    const request = sendFullStatusRequest(ctx, sessionAt(ctx, client), SECRET);
    const result = await Promise.race([request.catch((err) => err.message), sleep(50)]);
    expect(places).toEqual([next.port, client.port]);
    expect(result).toBe("unreachable");
    ctx.state.socketUdp.send = send;
    ctx.sent.length = 0;
    await receivePacket(ctx, await dataPacket(1001, 1), SECRET, next);
    const requests = ctx.sent.filter(({ data }) => data[3] === PacketType.FULL_STATUS_REQUEST);
    expect(requests.map(({ port }) => port)).toContain(next.port);
  }
);

test("one that can only be sent to the last address of the client is not sent again", async () => {
  const ctx = makeCtx(makeApp());
  const next = { address: "10.0.0.7", port: 6002 };
  await receivePacket(ctx, helloPacket(1000, { epoch: 1000 }), SECRET, client);
  await receivePacket(ctx, await dataPacket(1000, 1), SECRET, next);
  const { send } = ctx.state.socketUdp;
  const refused = [];
  ctx.state.socketUdp.send = (data, port, address, done) => {
    if (port === next.port) {
      return send(data, port, address, done);
    }
    refused.push(data[3]);
    done(new Error("unreachable"));
  };
  ctx.sent.length = 0;
  await sendFullStatusRequest(ctx, sessionAt(ctx, client), SECRET);
  expect(refused).toEqual([PacketType.FULL_STATUS_REQUEST]);
  await receivePacket(ctx, await dataPacket(1001, 2), SECRET, next);
  const requests = ctx.sent.filter(({ data }) => data[3] === PacketType.FULL_STATUS_REQUEST);
  expect(requests.map(({ port }) => port)).toEqual([next.port]);
});

test("one that fails is sent again to its own client, not to another one at its last address", async () => {
  const ctx = makeCtx(makeApp());
  const next = { address: "10.0.0.7", port: 6002 };
  await receivePacket(ctx, helloPacket(1000, { epoch: 1000 }), SECRET, client);
  await receivePacket(ctx, await dataPacket(1000, 1), SECRET, next);
  const session = sessionAt(ctx, client);
  const other = helloPacket(900_000, { epoch: 2000, instanceId: "other" });
  await receivePacket(ctx, other, SECRET, client);
  const { send } = ctx.state.socketUdp;
  ctx.state.socketUdp.send = (data, port, address, done) => done(new Error("unreachable"));
  const request = sendFullStatusRequest(ctx, session, SECRET);
  await expect(request).rejects.toThrow("unreachable");
  ctx.state.socketUdp.send = send;
  ctx.sent.length = 0;
  await receivePacket(ctx, await dataPacket(900_000, 2), SECRET, client);
  await receivePacket(ctx, await dataPacket(1001, 3), SECRET, next);
  const requests = ctx.sent.filter(({ data }) => data[3] === PacketType.FULL_STATUS_REQUEST);
  expect(requests.map(({ port }) => port)).toEqual([next.port]);
});

test.each([
  ["the first", "not sent again, because the client has the second one", 0, []],
  ["the second", "sent again", 1, [client.port]]
])("of two that overlap, %s one cannot be sent: it is %s", async (_, __, refused, again) => {
  const ctx = makeCtx(makeApp());
  await receivePacket(ctx, helloPacket(1000, { epoch: 1000 }), SECRET, client);
  const { send } = ctx.state.socketUdp;
  const answers = [];
  ctx.state.socketUdp.send = (data, port, address, done) => answers.push(done);
  const sending = [0, 1].map(() => sendFullStatusRequest(ctx, sessionAt(ctx, client), SECRET));
  answers.forEach((done, i) => done(i === refused ? new Error("unreachable") : null));
  const results = await Promise.allSettled(sending);
  expect(results.map(({ status }) => status).indexOf("rejected")).toBe(refused);
  ctx.state.socketUdp.send = send;
  ctx.sent.length = 0;
  await receivePacket(ctx, await dataPacket(1000, 1), SECRET, client);
  const requests = ctx.sent.filter(({ data }) => data[3] === PacketType.FULL_STATUS_REQUEST);
  expect(requests.map(({ port }) => port)).toEqual(again);
});

test.each([
  ["is sent once, with its next packet", {}, [0, 1, 1, 1]],
  [
    "is not sent again if the HELLO has brought another one",
    { requestFullStatusOnRestart: true },
    [1, 1, 1, 1]
  ]
])("one for an unknown client that fails after its HELLO %s", async (_, options, expected) => {
  const ctx = makeCtx(makeApp());
  Object.assign(ctx.state.options, options);
  await receivePacket(ctx, await dataPacket(1000, 1), SECRET, client);
  ctx.sent.length = 0;
  const { send } = ctx.state.socketUdp;
  let answer;
  ctx.state.socketUdp.send = (data, port, address, done) => (answer = done);
  const request = sendFullStatusRequest(ctx, sessionAt(ctx, client), SECRET);
  ctx.state.socketUdp.send = send;
  const counts = [];
  const receive = async (packet) => {
    await receivePacket(ctx, packet, SECRET, client);
    const requests = ctx.sent.filter(({ data }) => data[3] === PacketType.FULL_STATUS_REQUEST);
    counts.push(requests.length);
  };
  await receive(helloPacket(1001, { epoch: 1000 }));
  answer(new Error("unreachable"));
  await expect(request).rejects.toThrow("unreachable");
  await receive(await dataPacket(1001, 2));
  await receive(await dataPacket(1002, 3));
  await sleep(2);
  await receive(helloPacket(1003, { epoch: 1000 }));
  expect(counts).toEqual(expected);
});

test("one for an unknown client that fails is sent with its next packet where another one was long ago", async () => {
  const ctx = makeCtx(makeApp());
  const now = jest.spyOn(performance, "now").mockReturnValue(1000);
  try {
    await receivePacket(ctx, helloPacket(1000, { epoch: 1000 }), SECRET, client);
    now.mockReturnValue(200_000);
    await receivePacket(ctx, await dataPacket(2_000_000_000, 1), SECRET, client);
    const { send } = ctx.state.socketUdp;
    ctx.state.socketUdp.send = (data, port, address, done) => done(new Error("unreachable"));
    const request = sendFullStatusRequest(ctx, sessionAt(ctx, client), SECRET);
    await expect(request).rejects.toThrow("unreachable");
    ctx.state.socketUdp.send = send;
    await receivePacket(ctx, await dataPacket(2_000_000_001, 2), SECRET, client);
  } finally {
    now.mockRestore();
  }
  const requests = ctx.sent.filter(({ data }) => data[3] === PacketType.FULL_STATUS_REQUEST);
  expect(requests.map(({ port }) => port)).toEqual([client.port]);
});

test.each([
  ["and moved on", []],
  ["and once more from elsewhere", ["it"]],
  ["and once more from elsewhere, and another one where it was", ["it", "another one"]]
])(
  "one that fails after the client has said hello %s is sent with its next packet",
  async (_, greets) => {
    const ctx = makeCtx(makeApp());
    const next = { address: "10.0.0.7", port: 6002 };
    await receivePacket(ctx, await dataPacket(1000, 1), SECRET, client);
    const { send } = ctx.state.socketUdp;
    let answer;
    ctx.state.socketUdp.send = (data, port, address, done) => (answer = done);
    const request = sendFullStatusRequest(ctx, sessionAt(ctx, client), SECRET);
    ctx.state.socketUdp.send = send;
    await receivePacket(ctx, helloPacket(1001, { epoch: 1000 }), SECRET, client);
    if (greets.includes("it")) {
      await sleep(2);
      await receivePacket(ctx, helloPacket(1001, { epoch: 1000 }), SECRET, next);
    }
    await receivePacket(ctx, await dataPacket(1001, 2), SECRET, next);
    if (greets.includes("another one")) {
      const other = helloPacket(900_000, { epoch: 2000, instanceId: "other" });
      await receivePacket(ctx, other, SECRET, client);
    }
    answer(new Error("unreachable"));
    await expect(request).rejects.toThrow("unreachable");
    const requestsAfter = async (packet, from) => {
      ctx.sent.length = 0;
      await receivePacket(ctx, packet, SECRET, from);
      const requests = ctx.sent.filter(({ data }) => data[3] === PacketType.FULL_STATUS_REQUEST);
      return requests.map(({ port }) => port);
    };
    if (greets.includes("another one")) {
      expect(await requestsAfter(await dataPacket(900_000, 3), client)).toEqual([]);
    }
    expect(await requestsAfter(await dataPacket(1002, 4), next)).toContain(next.port);
  }
);

test.each([
  ["an unknown client has lost is sent once if its HELLO", false],
  ["a client has lost is sent once if its next DATA", true]
])("one for what %s comes just then", async (_, isKnown) => {
  useFakeTimers();
  const ctx = makeCtx(makeApp(), { nakTimeout: 5, maxNakRounds: 1 });
  if (isKnown) {
    await receivePacket(ctx, helloPacket(10, { epoch: 1000 }), SECRET, client);
  }
  await receivePacket(ctx, await dataPacket(10, 1), SECRET, client);
  await receivePacket(ctx, await dataPacket(12, 3), SECRET, client);
  const next = isKnown ? await dataPacket(13, 4) : helloPacket(13, { epoch: 1000 });
  ctx.sent.length = 0;
  jest.advanceTimersByTime(60);
  expect(ctx.metrics.abandonedSequences).toBe(1);
  await receivePacket(ctx, next, SECRET, client);
  await new Promise(setImmediate);
  const requests = ctx.sent.filter(({ data }) => data[3] === PacketType.FULL_STATUS_REQUEST);
  expect(requests.map(({ port }) => port)).toEqual([client.port]);
});

describe("a client that says hello where an unknown one is", () => {
  const next = { address: "10.0.0.7", port: 6002 };
  /** The DATA of the unknown one: of the client, but too far ahead to tell, or of another one. */
  const [OWN, OTHER] = [80_000, 2_000_000_000];
  let ctx;
  beforeEach(async () => {
    ctx = makeCtx(makeApp());
    await receivePacket(ctx, helloPacket(1000, { epoch: 1000 }), SECRET, client);
    await sleep(2);
  });
  const helloIn = (ms, sequence, epoch) => {
    const now = jest.spyOn(Date, "now").mockReturnValue(Date.now() + ms);
    const packet = helloPacket(sequence, { epoch });
    now.mockRestore();
    return packet;
  };
  /** The next one of the client. It has sent a packet in each millisecond at most. */
  const hello = () => helloIn(OWN, OWN + 1, 1000);
  /** Ask the client and the unknown one. Each send ends when told, with an error or null. */
  const askBoth = async (sequence) => {
    await receivePacket(ctx, await dataPacket(sequence, 1), SECRET, next);
    const { send } = ctx.state.socketUdp;
    const answers = [];
    ctx.state.socketUdp.send = (data, port, address, done) => answers.push(done);
    const asked = [client, next].map((place) =>
      sendFullStatusRequest(ctx, sessionAt(ctx, place), SECRET).catch(() => {})
    );
    ctx.state.socketUdp.send = send;
    return async (index, err) => {
      answers[index](err);
      await asked[index];
    };
  };
  const requestsAfter = async (packet) => {
    ctx.sent.length = 0;
    await receivePacket(ctx, packet, SECRET, next);
    const requests = ctx.sent.filter(({ data }) => data[3] === PacketType.FULL_STATUS_REQUEST);
    return requests.map(({ port }) => port);
  };
  const refused = new Error("unreachable");

  test.each([["was"], ["is being"]])(
    "is asked with its HELLO if that is due, also if the unknown one %s asked",
    async (when) => {
      const end = await askBoth(OWN);
      await end(0, refused);
      if (when === "was") {
        await end(1, null);
      }
      expect(await requestsAfter(hello())).toEqual([next.port]);
      if (when === "is being") {
        await end(1, null);
      }
      expect(await requestsAfter(await dataPacket(OWN + 1, 2))).toEqual([]);
    }
  );

  test.each([
    ["the one to its address before", 0],
    ["the one to the unknown one", 1]
  ])("is asked again if both are being sent, and %s fails", async (_, failing) => {
    const end = await askBoth(OWN);
    await requestsAfter(hello());
    await end(failing, refused);
    await end(1 - failing, null);
    expect(await requestsAfter(await dataPacket(OWN + 1, 2))).toContain(next.port);
    expect(await requestsAfter(await dataPacket(OWN + 2, 3))).toEqual([]);
    expect(await requestsAfter(helloIn(OWN + 3, OWN + 3, 1000))).toEqual([]);
  });

  test("does not keep the requests that were sent", async () => {
    const end = await askBoth(OWN);
    await end(0, null);
    await end(1, null);
    await requestsAfter(hello());
    expect(runsAt(ctx, next).map((run) => run.statusRequests)).toEqual([[], []]);
  });

  test.each([
    ["with its HELLO, if it has failed before", true],
    ["with its next packet, if it fails after its HELLO", false]
  ])("is asked for what it sent long ago as the unknown one %s", async (_, isBefore) => {
    const end = await askBoth(OWN);
    await end(0, null);
    // The packets since then got lost.
    const sequence = OWN + 2000;
    const requests = [];
    if (isBefore) {
      await end(1, refused);
    }
    requests.push(await requestsAfter(helloIn(sequence, sequence, 1000)));
    if (!isBefore) {
      await end(1, refused);
      requests.push(await requestsAfter(await dataPacket(sequence, 2)));
    }
    expect(requests.at(-1)).toEqual([next.port]);
    expect(requests.flat()).toHaveLength(1);
  });

  test.each([
    ["before it says hello", true],
    ["after it has said hello", false]
  ])("does not take the request from another one, if that fails %s", async (_, isBefore) => {
    const end = await askBoth(OTHER);
    await end(0, null);
    // The client may have restarted, and this HELLO is late. Its DATA from elsewhere is its own.
    const elsewhere = { address: "10.0.0.8", port: 6003 };
    await receivePacket(ctx, await dataPacket(OWN, 2), SECRET, elsewhere);
    await requestsAfter(hello());
    if (isBefore) {
      await end(1, refused);
    }
    const requests = [await requestsAfter(helloIn(OWN + 1, OTHER + 1, 2000))];
    if (!isBefore) {
      await end(1, refused);
      requests.push(await requestsAfter(await dataPacket(OTHER + 1, 3)));
    }
    expect(requests.at(-1)).toEqual([next.port]);
    expect(requests.flat()).toHaveLength(1);
  });

  test("is asked twice at most for an unknown one that does not come back", async () => {
    const end = await askBoth(OTHER);
    await end(0, null);
    const requests = await requestsAfter(hello());
    await end(1, refused);
    for (let i = 1; i <= 3; i++) {
      requests.push(...(await requestsAfter(await dataPacket(OWN + i, i))));
      requests.push(...(await requestsAfter(helloIn(OWN + i, OWN + 1 + i, 1000))));
    }
    expect(requests).toEqual([next.port, next.port]);
  });
});

test("one for an unknown client is sent with its HELLO, also if that takes the last place for a run", async () => {
  const ctx = makeCtx(makeApp());
  for (let i = 1; i < 256; i++) {
    const at = { address: `10.1.0.${i}`, port: 1 };
    await receivePacket(ctx, helloPacket(i * 100_000, { epoch: i }), SECRET, at);
  }
  await receivePacket(ctx, await dataPacket(1000, 1), SECRET, client);
  expect(ctx.runs.size).toBe(256);
  const { send } = ctx.state.socketUdp;
  ctx.state.socketUdp.send = (data, port, address, done) => done(new Error("unreachable"));
  const request = sendFullStatusRequest(ctx, sessionAt(ctx, client), SECRET);
  await expect(request).rejects.toThrow("unreachable");
  ctx.state.socketUdp.send = send;
  ctx.sent.length = 0;
  await receivePacket(ctx, helloPacket(1001, { epoch: 1000 }), SECRET, client);
  expect(ctx.runs.size).toBe(256);
  const requests = ctx.sent.filter(({ data }) => data[3] === PacketType.FULL_STATUS_REQUEST);
  expect(requests.map(({ port }) => port)).toEqual([client.port]);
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
    await receivePacket(ctx, helloPacket(700_000, { epoch: undefined }), SECRET, at(6));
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
    const repeated = async () => {
      clock.mockReturnValue(Date.now() + ctx.ackResendInterval);
      ctx.sent.length = 0;
      await sendPeriodicACKs(ctx);
      return acksTo(ctx, client.port).map(({ payload }) => payload.readUInt32BE(0));
    };
    await receivePacket(ctx, helloPacket(0, { epoch: 1000 }), SECRET, client);
    await receivePacket(ctx, await dataPacket(0, 1), SECRET, client);
    await sendPeriodicACKs(ctx);
    expect(await repeated()).toEqual([0]);
    // It would take that for the answer to its own packets. Also if its HELLO got lost.
    await receivePacket(ctx, await dataPacket(2_000_000_000, 3), SECRET, client);
    expect(await repeated()).toEqual([]);
    await receivePacket(ctx, await dataPacket(1, 2), SECRET, client);
    expect(await repeated()).toEqual([1]);
    await receivePacket(ctx, helloPacket(9_000_000, { epoch: 2000 }), SECRET, client);
    expect(await repeated()).toEqual([]);
    // Then the first one has to say hello again.
    await receivePacket(ctx, await dataPacket(2, 4), SECRET, client);
    expect(await repeated()).toEqual([]);
    await receivePacket(ctx, helloPacket(3, { epoch: 1000 }), SECRET, client);
    expect(await repeated()).toEqual([2]);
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

  test.each([
    ["a new address", elsewhere],
    ["the address of another one", client]
  ])("for a copy from %s, though another one has the same sequence", async (_, from) => {
    await receivePacket(ctx, packets[0], SECRET, from);
    expect(acksAt(ctx, other)).toEqual([1004]);
    expect(ctx.sent).toHaveLength(1);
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

  // Clients before 4.5 can take it for their own, and drop what has not arrived.
  test.each([
    ["another one that is late there", 1005],
    ["one that has not said hello", 900_000]
  ])("so none at the address of another client for a packet of %s", async (_, seq) => {
    for (const packet of [await dataPacket(seq, 1), await dataPacket(1001, 1)]) {
      await receivePacket(ctx, packet, SECRET, client);
      await sendPeriodicACKs(ctx);
    }
    expect(ctx.metrics.dataPacketsReceived).toBe(8);
    expect(acksAt(ctx, client)).toEqual([1001]);
  });

  /** A HELLO of a third client, with a time that is minutes later or earlier. */
  const helloAt = (minutes, sequence) => {
    const clock = jest.spyOn(Date, "now").mockReturnValue(Date.now() + minutes * 60_000);
    const hello = helloPacket(sequence, { epoch: 3 });
    clock.mockRestore();
    return hello;
  };

  test("so none for either of two clients while the times of their HELLOs do not tell", async () => {
    await receivePacket(ctx, helloAt(-1, 50_000), SECRET, client);
    for (const packet of [await dataPacket(50_000, 1), await dataPacket(1001, 1)]) {
      await receivePacket(ctx, packet, SECRET, client);
      await sendPeriodicACKs(ctx);
    }
    expect(ctx.metrics.dataPacketsReceived).toBe(8);
    expect(acksAt(ctx, client)).toEqual([]);
    await receivePacket(ctx, helloPacket(1002, { epoch: 1 }), SECRET, client);
    await receivePacket(ctx, await dataPacket(1002, 1), SECRET, client);
    expect(acksAt(ctx, client)).toEqual([1002]);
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

  test.each([
    ["earlier", -1, [1004]],
    ["later", 1, []]
  ])(
    "not for a copy once another one says hello there, with a time that is %s",
    async (_, minutes, acksAfterHello) => {
      await receivePacket(ctx, helloAt(minutes, 9000), SECRET, other);
      await receivePacket(ctx, packets[0], SECRET, other);
      expect(acksAt(ctx, other)).toEqual([]);
      await receivePacket(ctx, helloPacket(1005, { epoch: 2 }), SECRET, other);
      await receivePacket(ctx, packets[0], SECRET, other);
      expect(acksAt(ctx, other)).toEqual(acksAfterHello);
    }
  );
});

describe("a client whose HELLO can have got lost gets no answer that would end its repeats", () => {
  const restarted = { ...client, port: 6001 };
  let ctx;

  beforeEach(async () => {
    ctx = makeCtx(makeApp());
    ctx.state.options.requestFullStatusOnRestart = true;
  });

  /** Which kinds of answers go out for packets with a gap between them. */
  const answers = async () => {
    useFakeTimers();
    for (const seq of [900_000, 900_002]) {
      await receivePacket(ctx, await dataPacket(seq, seq), SECRET, restarted);
    }
    jest.advanceTimersByTime(40);
    await receivePacket(ctx, await dataPacket(900_003, 1), SECRET, restarted);
    await sendPeriodicACKs(ctx);
    const kinds = ctx.sent.filter(({ port }) => port === 6001).map(({ data }) => data[3]);
    return [...new Set(kinds)].sort();
  };
  const all = [PacketType.ACK, PacketType.NAK, PacketType.FULL_STATUS_REQUEST].sort();

  test("if another one has said hello from its IP address", async () => {
    await receivePacket(ctx, helloPacket(1000, { epoch: 1 }), SECRET, client);
    expect(await answers()).toEqual([]);
    await receivePacket(ctx, helloPacket(900_004, { epoch: 2 }), SECRET, restarted);
    await receivePacket(ctx, await dataPacket(900_004, 1), SECRET, restarted);
    await sendPeriodicACKs(ctx);
    expect(acksTo(ctx, 6001)).toHaveLength(1);
  });

  test("but it does if others there have not said hello either: the server has restarted", async () => {
    await receivePacket(ctx, await dataPacket(100, 1), SECRET, client);
    expect(await answers()).toEqual(all);
  });

  test("but it does if nobody has said hello from there: the server has restarted", async () => {
    await receivePacket(ctx, helloPacket(1000, { epoch: 1 }), SECRET, { ...client, address: "x" });
    expect(await answers()).toEqual(all);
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
