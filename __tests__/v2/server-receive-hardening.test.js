"use strict";

/**
 * Server receive-path regressions, driven through the real dispatcher: late recovery (F1), where
 * a HELLO starts the sequences (F2), dedup state (F5), session limit, periodic ACKs and
 * ackDelayMs (F27), path dictionary id (I2).
 */

const { PacketType } = require("../../lib/packet");
const { PATH_DICTIONARY_ID } = require("../../lib/pathDictionary");
const { MAX_CLIENT_SESSIONS } = require("../../lib/foundation/constants");
const {
  publishServerMetrics
} = require("../../lib/transport/pipeline/reliable-server/metrics-publish");
const {
  expireIdleSessions,
  sendPeriodicACKs
} = require("../../lib/transport/pipeline/reliable-server/sessions");
const { HERE, startClient, startServer, stopServers } = require("../helpers/reliable-server");

const EPOCH = 1000;
const range = (from, count) => Array.from({ length: count }, (_, i) => from + i);

/** A server that has had the client's HELLO. */
async function connect({ sequence = 10, ...options } = {}) {
  const server = startServer({ reliability: { nakTimeout: 20 }, ...options });
  const client = startClient(EPOCH, { sequence });
  await server.receive(client.hello());
  server.sent.length = 0;
  const send = async (sequences, value = (seq) => seq) => {
    for (const seq of sequences) {
      await server.receive(client.data(value(seq), { sequence: seq }));
    }
  };
  const session = () => [...server.ctx.clientSessions.values()].find((s) => s.run.epoch === EPOCH);
  return { ...server, client, send, session };
}

beforeEach(() => jest.useFakeTimers({ doNotFake: ["nextTick", "setImmediate"] }));

afterEach(() => {
  stopServers();
  // Nothing goes on asking.
  expect(jest.getTimerCount()).toBe(0);
  jest.useRealTimers();
});

/** Time passes, and the client is there: something comes from it again and again. */
async function stayInContact({ client, receive }, ms) {
  for (let passed = 0; passed < ms; passed += 10) {
    jest.advanceTimersByTime(10);
    await receive(client.heartbeat());
  }
}

describe("F1: what got lost", () => {
  test("is asked for, and after a while given up; it counts once if it still arrives", async () => {
    const server = await connect();
    const { client, receive, send, values, metrics, missed } = server;
    await send([10, 12]);
    jest.advanceTimersByTime(21);
    expect(missed(EPOCH)).toEqual([[11]]);
    await stayInContact(server, 20 * 2 ** 5);
    expect(missed(EPOCH)).toHaveLength(5);
    expect(metrics.abandonedSequences).toBe(1);
    const late = client.data(11, { sequence: 11 });
    await receive(late);
    await receive(late);
    expect(values()).toEqual([10, 12, 11]);
    expect([metrics.duplicatePackets, metrics.replayedPackets]).toEqual([1, 0]);
  });

  test("is not given up while nothing comes from the client: the link can be down", async () => {
    const server = await connect();
    const { client, receive, send, metrics, acked, missed } = server;
    await send([10, 12]);
    jest.advanceTimersByTime(60_000);
    expect(metrics.abandonedSequences ?? 0).toBe(0);
    // Once in two seconds, in case the client can hear it.
    const asked = missed(EPOCH).length;
    expect(asked).toBeGreaterThan(25);
    expect(asked).toBeLessThan(40);
    // The client is back, and what it has sent meanwhile arrives. The ACK must not cover 11 yet.
    await send([13]);
    await sendPeriodicACKs(server.ctx);
    expect(acked(EPOCH).at(-1)).toBe(10);
    await stayInContact(server, 4000);
    expect(missed(EPOCH).length).toBeGreaterThan(asked + 1);
    await receive(client.data(11, { sequence: 11 }));
    await sendPeriodicACKs(server.ctx);
    expect(acked(EPOCH).at(-1)).toBe(13);
    expect(metrics.abandonedSequences ?? 0).toBe(0);
  });

  test("is asked for at once, also if it takes several packets", async () => {
    const { send, sent, missed } = await connect();
    await send([10, 611]);
    sent.length = 0;
    jest.advanceTimersByTime(21);
    await new Promise(setImmediate);
    expect(missed(EPOCH).map(({ length }) => length)).toEqual([256, 256, 88]);
    expect(missed(EPOCH).flat()).toEqual(range(11, 600));
  });

  // The second client is where the first one was.
  test("is asked for where the client is by now", async () => {
    const { client, receive, send, answers, missed } = await connect();
    const next = { address: "10.0.0.6", port: 7000 };
    await send([10, 12]);
    jest.advanceTimersByTime(1);
    await receive(client.hello({ oldest: 11 }), next);
    await receive(startClient(2000).hello());
    jest.advanceTimersByTime(21);
    expect(missed(EPOCH)).toEqual([[11]]);
    expect(answers(PacketType.NAK, EPOCH).map(({ to }) => to)).toEqual(["10.0.0.6:7000"]);
  });
});

// Another client can have got its address meanwhile, which ends its session.
describe.each([
  ["", false],
  [" and its session has ended", true]
])("what the client can still send when its address changes%s", (_, hasEnded) => {
  const THERE = { address: "10.0.0.6", port: 7000 };

  test.each([
    ["is still missing", 0],
    ["was given up", 1]
  ])("is asked for there, also if it %s", async (_, hasGivenUp) => {
    const server = await connect();
    const { client, receive, send, values, metrics, acked, missed, sent } = server;
    await send([10, 12, 13, 15]);
    if (hasGivenUp) {
      await stayInContact(server, 1000);
    }
    expect(metrics.abandonedSequences ?? 0).toBe(2 * hasGivenUp);
    jest.advanceTimersByTime(1);
    if (hasEnded) {
      await receive(startClient(2000).hello());
    }
    sent.length = 0;
    // It has got no ACK for 11 and what comes after it.
    await receive(client.hello({ oldest: 11 }), THERE);
    expect(acked(EPOCH)).toEqual([10]);
    jest.advanceTimersByTime(21);
    expect(missed(EPOCH)).toEqual([[11, 14]]);
    for (const seq of [11, 12, 13, 14, 15]) {
      await receive(client.data(seq, { sequence: seq }), THERE);
    }
    expect(values()).toEqual([10, 12, 13, 15, 11, 14]);
    sent.length = 0;
    jest.advanceTimersByTime(1);
    await receive(client.hello(), THERE);
    expect(acked(EPOCH)).toEqual([15]);
  });
});

test("what is missing stays missing when the session has ended meanwhile", async () => {
  const { ctx, client, receive, send, acked, missed, sent } = await connect();
  await send([10, 12]);
  // Another client says HELLO from the same address, or somebody with a HELLO of it.
  await receive(startClient(2000).hello());
  sent.length = 0;
  await send([13]);
  expect(ctx.clientSessions.size).toBe(2);
  await sendPeriodicACKs(ctx);
  jest.advanceTimersByTime(21);
  expect([acked(EPOCH), missed(EPOCH)]).toEqual([[10], [[11]]]);
  await receive(client.data(11, { sequence: 11 }));
  await sendPeriodicACKs(ctx);
  expect(acked(EPOCH)).toEqual([10, 13]);
});

describe("F2: a HELLO says where the client goes on", () => {
  test("so the server misses the first packet too, if that got lost", async () => {
    const { send, missed } = await connect();
    await send([12]);
    jest.advanceTimersByTime(21);
    expect(missed(EPOCH)).toEqual([[10, 11]]);
  });

  test.each([[100], [100_000]])(
    "but asks for no more than its state if the client only has what comes from %d on",
    async (oldest) => {
      const { ctx, client, receive, send, acked, missed, answers } = await connect();
      await send([10, 11]);
      jest.advanceTimersByTime(1);
      // The connection was gone for longer than the client keeps what it has sent.
      await receive(client.hello({ oldest }));
      await send([oldest, oldest + 1]);
      jest.advanceTimersByTime(1000);
      await sendPeriodicACKs(ctx);
      await new Promise(setImmediate);
      expect(acked(EPOCH)).toEqual([oldest - 1, oldest + 1]);
      expect(missed(EPOCH)).toEqual([]);
      expect(answers(PacketType.FULL_STATUS_REQUEST, EPOCH)).toHaveLength(1);
      // And once more for the next gap.
      await receive(client.hello({ oldest: oldest + 3 }));
      expect(answers(PacketType.FULL_STATUS_REQUEST, EPOCH)).toHaveLength(2);
    }
  );

  // More is missing than the server can keep track of, and DATA is there before the HELLO.
  test.each([[1100], [100_000]])(
    "so after an outage of %d packets, the server acknowledges nothing until then",
    async (gap) => {
      const { ctx, client, receive, send, values, acked, missed, answers } = await connect();
      await send([10, 10 + gap]);
      jest.advanceTimersByTime(21);
      await sendPeriodicACKs(ctx);
      expect(values()).toEqual([10, 10 + gap]);
      expect([acked(EPOCH), missed(EPOCH)]).toEqual([[10], []]);
      await receive(client.hello({ oldest: 7 + gap }));
      jest.advanceTimersByTime(21);
      expect(missed(EPOCH)).toEqual([[7 + gap, 8 + gap, 9 + gap]]);
      await send([7 + gap, 8 + gap, 9 + gap, 11 + gap]);
      await sendPeriodicACKs(ctx);
      expect(acked(EPOCH).at(-1)).toBe(11 + gap);
      expect(values()).toHaveLength(6);
      await new Promise(setImmediate);
      expect(answers(PacketType.FULL_STATUS_REQUEST, EPOCH)).toHaveLength(1);
    }
  );

  test("and the server knows it for as long as the client runs", async () => {
    const { send, endSessions, values, missed } = await connect();
    await send([10, 11]);
    endSessions();
    await send([13]);
    jest.advanceTimersByTime(21);
    expect(missed(EPOCH)).toEqual([[12]]);
    await send([12]);
    expect(values()).toEqual([10, 11, 13, 12]);
  });

  test("a restarted client is not held up by what its last start sent, before or after", async () => {
    const { client, receive, send, values } = await connect({ sequence: 3_000_000_000 });
    await send([3_000_000_000]);
    const [before, after] = [client.data(98), client.data(99)];
    const restarted = startClient(2000, { sequence: 50 });
    void receive(before);
    await receive(restarted.hello());
    await receive(after);
    await receive(restarted.data(2));
    await receive(restarted.data(3));
    expect(values()).toEqual([3_000_000_000, 98, 99, 2, 3]);
  });
});

describe("F5: a value that is the same as the last one", () => {
  const SAME = { $$: "dup" };

  // One packet can carry "B" and is missing, or more than the server can ask for.
  test.each([[1], [2000]])("is not taken from before %d missing packets", async (missing) => {
    const { client, receive, values } = await connect();
    await receive(client.data("A"));
    await receive(client.data(SAME, { sequence: 11 + missing }));
    expect(values()).toEqual(["A"]);
  });

  test.each([[""], [", nor after another HELLO"]])(
    "is not an older one that arrives late, when the session has begun anew%s",
    async (hello) => {
      const { client, receive, values, answers, endSessions } = await connect();
      await receive(client.data("A"));
      const late = client.data("B");
      await receive(client.data("C"));
      endSessions();
      await receive(client.data("something else", { path: "a.c" }));
      if (hello) {
        jest.advanceTimersByTime(1);
        await receive(client.hello({ oldest: 11 }));
      }
      await receive(late);
      // It is still "C". The new session does not know that, so it asks.
      await receive(client.data(SAME));
      expect(values()).toEqual(["A", "C", "something else", "B"]);
      expect(answers(PacketType.FULL_STATUS_REQUEST, EPOCH)).toHaveLength(1);
    }
  );

  // While nothing came, the server went on asking for 11. So it gives up 13 before that.
  test("is known once everything has arrived, in whatever order it was given up", async () => {
    const server = startServer();
    const { receive, values, metrics } = server;
    const client = startClient(EPOCH);
    const send = (sequence, value = sequence, path = "other") =>
      receive(client.data(value, { sequence, path }));
    await receive(client.hello({ oldest: 10 }));
    await send(10, "A", "speed");
    await send(12);
    await stayInContact({ client, receive }, 900);
    jest.advanceTimersByTime(2400);
    await send(14);
    await stayInContact({ client, receive }, 3500);
    expect(metrics.abandonedSequences).toBe(1);
    for (const sequence of [16, 11, 13, 15]) {
      await send(sequence);
    }
    await send(17, SAME, "speed");
    expect(values()).toEqual(["A", 12, 14, 16, 11, 13, 15, "A"]);
  });

  test("is known wherever the client is, but not from its last start", async () => {
    const { client, receive, values, answers } = await connect();
    await receive(client.data("A"));
    jest.advanceTimersByTime(1);
    const next = { address: "10.0.0.6", port: 7000 };
    await receive(client.hello(), next);
    await receive(client.data(SAME), next);
    expect(values()).toEqual(["A", "A"]);

    const restarted = startClient(2000);
    await receive(restarted.hello(), next);
    await receive(restarted.data(SAME), next);
    expect(values()).toEqual(["A", "A"]);
    expect(answers(PacketType.FULL_STATUS_REQUEST, 2000)).toMatchObject([{ to: "10.0.0.6:7000" }]);
  });

  // The session can have ended because the server is full.
  test("is not taken for an older one after another session, while a packet is missing", async () => {
    const { client, receive, endSessions, values, answers } = await connect();
    const send = (value, path) => client.data(value, path && { path });
    const [first, , late, newest] = [send(1), send("lost", "other"), send(2), send(3)];
    await receive(first);
    await receive(newest);
    endSessions();
    // The new session does not know the 3, and gets the 2 after it.
    for (const packet of [late, send(SAME), send(SAME)]) {
      await receive(packet);
    }
    expect(values()).toEqual([1, 3, 2]);
    expect(answers(PacketType.FULL_STATUS_REQUEST, EPOCH)).toHaveLength(1);
  });

  // The first packets arrive in one session, the late ones in the next. "lost" never does.
  test.each([
    ["means a value that the new session does not know", [1, "lost", 2, 3, SAME, 4], [1, 3, 4, 2]],
    ["follows one that it knows", [1, "lost", 3, 2, SAME, 4], [1, 3, 4, 2, 2]]
  ])("when it is late itself, and %s", async (_, sent, expected) => {
    const { client, receive, endSessions, values } = await connect();
    const packets = sent.map((v) => client.data(v, v === "lost" ? { path: "other" } : {}));
    const late = sent.flatMap((v, i) => (v === 2 || v === SAME ? [packets[i]] : []));
    const first = packets.filter((packet, i) => sent[i] !== "lost" && !late.includes(packet));
    for (const packet of first) {
      await receive(packet);
    }
    endSessions();
    for (const packet of late) {
      await receive(packet);
    }
    expect(values()).toEqual(expected);
  });
});

describe("the share of lost packets", () => {
  const lossAfter = async ({ ctx, metrics, send }, sequences) => {
    await send(sequences);
    jest.advanceTimersByTime(1000);
    publishServerMetrics(ctx);
    return metrics.packetLoss;
  };

  test("is that of the client's own packets since the last time", async () => {
    const server = await connect();
    expect(await lossAfter(server, [10, 11, 12])).toBe(0);
    // Each second one gets lost.
    expect(await lossAfter(server, [14, 16, 18])).toBe(0.5);
  });

  test("does not rise when packets that were given up arrive in the end", async () => {
    const server = await connect();
    await lossAfter(server, [10, 11, 12]);
    await lossAfter(server, range(43, 20));
    await stayInContact(server, 1000);
    expect(server.metrics.abandonedSequences).toBe(30);
    expect(await lossAfter(server, [...range(13, 30), 63])).toBe(0);
    expect(server.session().sequenceTracker.expectedSeq).toBe(64);
  });
});

describe("sessions", () => {
  test("a client that gets another port each time has one, where it is now", async () => {
    const { ctx, receive } = startServer();
    const client = startClient(EPOCH);
    for (let port = 6000; port <= 6010; port++) {
      jest.advanceTimersByTime(1);
      await receive(client.hello(), { ...HERE, port });
    }
    expect(ctx.runs.size).toBe(1);
    const sessions = [...ctx.clientSessions.values()];
    expect(sessions.map(({ run }) => run.port)).toEqual([6010]);
  });

  test("clients behind one address do not limit each other", async () => {
    const { ctx, receive } = startServer();
    for (let port = 1; port <= 20; port++) {
      await receive(startClient(port).hello(), { ...HERE, port });
    }
    expect(ctx.clientSessions.size).toBe(20);
  });

  test("a client is asked for its metadata once, and again at another address", async () => {
    const { client, receive, answers } = await connect();
    const asked = () => answers(PacketType.META_REQUEST, EPOCH).map(({ to }) => to);
    for (const port of [6000, 6000, 7000, 7000, 6000]) {
      jest.advanceTimersByTime(1);
      // What it sent before the HELLO was refused.
      await receive(client.hello(), { ...HERE, port });
    }
    expect(asked()).toEqual(["10.0.0.5:7000", "10.0.0.5:6000"]);
  });

  test("the server asks for the full state once, and again after a change of address or bonding link", async () => {
    const { client, receive, answers } = await connect({ requestFullStatusOnRestart: true });
    for (const [info, port, requests] of [
      [{}, HERE.port, 0],
      [{ resync: true }, HERE.port, 1],
      [{}, HERE.port, 1],
      [{}, 7000, 2],
      [{}, 7000, 2]
    ]) {
      jest.advanceTimersByTime(1);
      await receive(client.hello(info), { ...HERE, port });
      expect(answers(PacketType.FULL_STATUS_REQUEST, EPOCH)).toHaveLength(requests);
    }
  });

  test("what the server could not ask for goes out with the next HELLO", async () => {
    const server = startServer({ requestFullStatusOnRestart: true });
    const { ctx, receive, answers } = server;
    const client = startClient(EPOCH);
    const asked = () => [
      answers(PacketType.META_REQUEST, EPOCH).length,
      answers(PacketType.FULL_STATUS_REQUEST, EPOCH).length
    ];
    const { socketUdp } = ctx.state;
    ctx.state.socketUdp = { send: (_packet, _port, _address, done) => done(new Error("ENOBUFS")) };
    await receive(client.hello());
    await new Promise(setImmediate);
    ctx.state.socketUdp = socketUdp;
    for (const requests of [1, 1]) {
      jest.advanceTimersByTime(1);
      await receive(client.hello());
      expect(asked()).toEqual([requests, requests]);
    }
  });

  // The server is full, for example, or another client has started with the same epoch.
  test.each([
    ["the session ends", ({ endSessions }) => endSessions()],
    [
      "a HELLO comes from elsewhere",
      ({ receive }) => receive(startClient(EPOCH).hello(), { address: "10.0.0.9", port: 9 })
    ]
  ])("what is given up is asked for at once, so also if %s right after", async (_, next) => {
    const server = await connect();
    await server.send([10, 12]);
    jest.advanceTimersByTime(1);
    await server.receive(server.client.hello({ oldest: 12 }));
    jest.advanceTimersByTime(1);
    await next(server);
    await new Promise(setImmediate);
    const requests = server.answers(PacketType.FULL_STATUS_REQUEST, EPOCH);
    expect(requests.map(({ to }) => to)).toEqual([`${HERE.address}:${HERE.port}`]);
  });

  test("a long list of what is missing goes out at once, too, in several packets", async () => {
    const { send, receive, answers } = await connect();
    await send([10, 700]);
    jest.advanceTimersByTime(21);
    await receive(startClient(EPOCH).hello(), { address: "10.0.0.9", port: 9 });
    const places = answers(PacketType.NAK, EPOCH).map(({ to }) => to);
    expect(places).toEqual(Array(3).fill(`${HERE.address}:${HERE.port}`));
  });

  // That one can have got lost. What the operator has switched on goes out all the same.
  test("a request for the full state for another reason does not replace the one after a HELLO", async () => {
    const { client, receive, answers, endSessions } = await connect({
      requestFullStatusOnRestart: true
    });
    const requests = () => answers(PacketType.FULL_STATUS_REQUEST, EPOCH).length;
    endSessions();
    await receive(client.data({ $$: "dup" }));
    expect(requests()).toBe(1);
    jest.advanceTimersByTime(1);
    await receive(client.hello());
    expect(requests()).toBe(2);
  });

  test("a restarted client ends the one of its last start, not the other way round", async () => {
    const vessel = ["vessels.me", "Aurora"];
    const { ctx, receive } = startServer();
    const [last, now, other] = [1, 2, 3].map((epoch) => startClient(epoch, { vessel }));
    const epochs = () => [...ctx.clientSessions.values()].map(({ run }) => run.epoch);
    await receive(last.hello(), { ...HERE, port: 1 });
    await receive(now.hello(), { ...HERE, port: 2 });
    expect(epochs()).toEqual([2]);
    // Late, or recorded: the server has been restarted, so it does not know that start.
    ctx.runs.delete(1);
    jest.advanceTimersByTime(1);
    await receive(last.hello(), { ...HERE, port: 1 });
    expect(epochs()).toEqual([2, 1]);
    // Or it is another device with the same settings, and goes on beside this one.
    await receive(now.hello(), { ...HERE, port: 2 });
    expect(epochs()).toEqual([2, 1]);
    // A client with another name on the vessel is another one.
    await receive(other.hello({ clientId: "spare", instanceId: "spare" }), { ...HERE, port: 3 });
    expect(epochs()).toEqual([2, 1, 3]);
  });

  test("there is one for each client in contact, up to a limit; the most silent one makes room", async () => {
    const { ctx, receive } = startServer();
    const clients = range(1, MAX_CLIENT_SESSIONS).map((epoch) => startClient(epoch));
    for (const client of clients) {
      jest.advanceTimersByTime(1);
      await receive(client.hello(), { ...HERE, port: client.epoch });
    }
    jest.advanceTimersByTime(1);
    await receive(clients[0].heartbeat(), { ...HERE, port: 1 });
    await receive(startClient(1000).hello(), { ...HERE, port: 1000 });
    const epochs = () => [...ctx.clientSessions.values()].map(({ run }) => run.epoch);
    const others = range(3, MAX_CLIENT_SESSIONS - 2);
    expect(epochs()).toEqual([1, ...others, 1000]);
    // That one only has to go on. A heartbeat can be a late one, so it takes no place from others.
    jest.advanceTimersByTime(1);
    await receive(clients[1].heartbeat(), { ...HERE, port: 2 });
    expect(epochs()).toEqual([1, ...others, 1000]);
    await receive(clients[1].data(1), { ...HERE, port: 2 });
    expect(epochs()).toEqual([1, ...others.slice(1), 1000, 2]);
  });

  test("clients at one address cannot take more than half of the places from others", async () => {
    const { ctx, receive } = startServer();
    const epochs = () => [...ctx.clientSessions.values()].map(({ run }) => run.epoch);
    const greet = async (clients, addressOf) => {
      for (const epoch of clients) {
        jest.advanceTimersByTime(1);
        await receive(startClient(epoch).hello(), { address: addressOf(epoch), port: epoch });
      }
    };
    const alone = (epoch) => `10.1.0.${epoch}`;
    const together = () => "10.0.0.7";
    await greet(range(1, MAX_CLIENT_SESSIONS), alone);
    await greet(range(301, MAX_CLIENT_SESSIONS), together);
    expect(epochs()).toEqual([...range(51, 50), ...range(351, 50)]);
    // They do not have more than that, so the most silent one of all makes room.
    await greet([101], alone);
    expect(epochs()).toEqual([...range(52, 49), ...range(351, 50), 101]);
    // These have more, because they came first. So they make room, although others are more silent.
    ctx.clientSessions.clear();
    await greet(range(102, 10), alone);
    await greet(range(401, 90), together);
    await greet(range(112, 10), alone);
    expect(epochs()).toEqual([...range(102, 10), ...range(411, 80), ...range(112, 10)]);
  });

  test("recorded HELLOs from its address do not shut a client out, or make its packets costly", async () => {
    const { ctx, client, receive, values } = await connect();
    // Of clients that have started before it, for example of its own last starts.
    for (let epoch = EPOCH - 100; epoch < EPOCH; epoch++) {
      await receive(startClient(epoch).hello());
    }
    const verify = jest.spyOn(ctx.packetParser, "verify");
    await receive(client.data("A"));
    expect(values()).toEqual(["A"]);
    expect(verify).toHaveBeenCalledTimes(2);
    // Of others: with its next HELLO, it is the last one there.
    for (let epoch = EPOCH + 1; epoch < EPOCH + 100; epoch++) {
      await receive(startClient(epoch).hello());
    }
    jest.advanceTimersByTime(1);
    await receive(client.hello());
    verify.mockClear();
    await receive(client.data("B"));
    expect(values()).toEqual(["A", "B"]);
    expect(verify).toHaveBeenCalledTimes(1);
    // Nobody has introduced this one, so all have to be tried.
    verify.mockClear();
    await receive(startClient(5000).data("C"));
    expect(verify).toHaveBeenCalledTimes(8);
  });

  test("one ends when nothing has come for a while, whatever the clock says, and asks for nothing any more", async () => {
    const { ctx, send, missed } = await connect();
    expect(ctx.SESSION_IDLE_TTL_MS).toBe(5 * 60_000);
    ctx.SESSION_IDLE_TTL_MS = 10;
    await send([10, 12]);
    jest.setSystemTime(Date.now() + 3600_000);
    jest.advanceTimersByTime(10);
    expireIdleSessions(ctx);
    expect(ctx.clientSessions.size).toBe(1);
    jest.setSystemTime(Date.now() - 2 * 3600_000);
    jest.advanceTimersByTime(1);
    expireIdleSessions(ctx);
    expect(ctx.clientSessions.size).toBe(0);
    jest.advanceTimersByTime(60_000);
    expect(missed(EPOCH)).toEqual([]);
  });
});

describe("ACKs", () => {
  const acksAfter = async ({ ctx, sent, acked }, ms) => {
    jest.advanceTimersByTime(ms);
    sent.length = 0;
    await sendPeriodicACKs(ctx);
    return acked(EPOCH);
  };

  test("come when there is something new, and else once a second", async () => {
    const server = await connect();
    // The answer to its HELLO was enough.
    expect(await acksAfter(server, 5000)).toEqual([]);
    await server.send([10, 11]);
    expect(await acksAfter(server, 100)).toEqual([11]);
    expect(await acksAfter(server, 100)).toEqual([]);
    expect(await acksAfter(server, 900)).toEqual([11]);
    await server.send([12]);
    expect(await acksAfter(server, 100)).toEqual([12]);
    jest.setSystemTime(Date.now() - 3600_000);
    expect(await acksAfter(server, 100)).toEqual([12]);
  });

  test("go to where the client is, and to nobody else there", async () => {
    const server = await connect();
    const { client, answers, receive, send } = server;
    const next = { address: "10.0.0.6", port: 7000 };
    await send([10]);
    jest.advanceTimersByTime(1);
    await receive(client.hello(), next);
    expect(await acksAfter(server, 5000)).toEqual([10]);
    expect(answers(PacketType.ACK, EPOCH).map(({ to }) => to)).toEqual(["10.0.0.6:7000"]);
    // Another one gets the address.
    await receive(startClient(2000).hello(), next);
    expect(await acksAfter(server, 5000)).toEqual([]);
  });

  test("a HELLO gets one at once, also before the first data", async () => {
    const { receive, acked, sent } = startServer();
    const client = startClient(EPOCH, { sequence: 10 });
    await receive(client.hello());
    expect(acked(EPOCH)).toEqual([9]);
    await receive(client.data(1));
    sent.length = 0;
    jest.advanceTimersByTime(1);
    await receive(client.hello());
    expect(acked(EPOCH)).toEqual([10]);
  });

  test("a repeated packet gets one at once, but copies no more than new data", async () => {
    const { client, receive, acked } = await connect();
    const packet = client.data(1);
    await receive(packet);
    expect(acked(EPOCH)).toEqual([]);
    jest.advanceTimersByTime(100);
    for (let i = 0; i < 50; i++) {
      await receive(packet);
    }
    expect(acked(EPOCH)).toEqual([10]);
    jest.advanceTimersByTime(100);
    await receive(packet);
    expect(acked(EPOCH)).toEqual([10, 10]);
    jest.setSystemTime(Date.now() - 3600_000);
    await receive(packet);
    await receive(packet);
    expect(acked(EPOCH)).toEqual([10, 10, 10]);
  });

  test("F27: they carry the receive window and how long the server has waited, whatever the clock says", async () => {
    const server = await connect({ sequence: 7 });
    await server.send([7]);
    jest.setSystemTime(Date.now() - 3600_000);
    await acksAfter(server, 80);
    const [{ payload }] = server.answers(PacketType.ACK, EPOCH);
    expect(payload.length).toBe(10);
    expect(payload.readUInt32BE(0)).toBe(7);
    expect(payload.readUInt32BE(4)).toBe(1024);
    expect(payload.readUInt16BE(8)).toBe(80);
  });
});

test("a server whose socket is down does not fill the log, although a packet is missing", async () => {
  const { client, receive, ctx, app } = await connect();
  await receive(client.data(1));
  await receive(client.data(3, { sequence: 12 }));
  ctx.state.socketUdp = null;
  await jest.advanceTimersByTimeAsync(3_600_000);
  expect(app.error).not.toHaveBeenCalled();
});

describe("I2: path dictionary identifier", () => {
  test("a mismatch is logged once and unknown IDs are counted", async () => {
    const { app, client, metrics, receive } = await connect();
    for (let i = 0; i < 2; i++) {
      jest.advanceTimersByTime(1);
      await receive(client.hello({ pathDictionary: "deadbeef" }));
    }
    const mismatch = app.error.mock.calls.filter(([line]) => /dictionary mismatch/.test(line));
    expect(mismatch).toHaveLength(1);
    await receive(client.data(1, { path: 999999 }));
    expect(metrics.unknownPathIdValues).toBe(1);
  });

  test("a matching identifier is silent", async () => {
    const { app, client, receive } = await connect();
    jest.advanceTimersByTime(1);
    await receive(client.hello({ pathDictionary: PATH_DICTIONARY_ID }));
    expect(app.error).not.toHaveBeenCalled();
    expect(PATH_DICTIONARY_ID).toMatch(/^[0-9a-f]{8}$/);
  });
});
