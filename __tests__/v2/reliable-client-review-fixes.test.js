"use strict";

/**
 * Regression tests for the reliable client review items: ACK range (F2),
 * link switch (F4), blackout loss and ACK age (F22), bonding init retry
 * and active-link liveness (F26), server ACK delay in RTT (F27), retransmit
 * spacing (F28), link status (I3) and the monotonic ACK clock (I6).
 *
 * performance.now() is driven by hand so ACK ages and retransmit spacing are
 * exact; the 1 s metrics tick runs on Jest's fake setInterval.
 */

const createMetrics = require("../../lib/metrics");
const { createPipelineV2Client } = require("../../lib/pipeline-v2-client");
const { PacketBuilder, PacketParser, PacketType } = require("../../lib/packet");
const { RetransmitQueue } = require("../../lib/retransmit-queue");
const { BondingManager } = require("../../lib/bonding");

const SECRET = "12345678901234567890123456789012";
const PEER = { address: "127.0.0.1", port: 4446 };
const FIRST_SEQ = 100;

let mono;

// The real clock, taken before Jest fakes Date, for waits on work the test
// does not drive (Brotli runs on the thread pool).
const realNow = Date.now;
const UNTIL_TIMEOUT_MS = 5000;

// A test makes up to two such waits. Its own timeout outlasts them, so a wait
// that runs out fails on its assertion and not on Jest's timeout.
jest.setTimeout(3 * UNTIL_TIMEOUT_MS);

beforeEach(() => {
  mono = 100000;
  jest.spyOn(performance, "now").mockImplementation(() => mono);
  jest.useFakeTimers({
    doNotFake: ["performance", "nextTick", "setImmediate", "queueMicrotask"]
  });
});

afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

function makeClient({ reliability = {}, congestionControl = {}, useValueDedup = false } = {}) {
  const app = {
    debug: jest.fn(),
    error: jest.fn(),
    handleMessage: jest.fn(),
    setPluginStatus: jest.fn(),
    setProviderStatus: jest.fn()
  };
  const sent = [];
  const state = {
    instanceId: "client-review",
    // The PacketBuilders here have the same, as a server has it from the HELLO.
    connectionEpoch: 0,
    deltaTimerTime: 1000,
    avgBytesPerDelta: 200,
    maxDeltasPerBatch: 50,
    lastPacketTime: 0,
    readyToSend: false,
    stopped: false,
    options: {
      secretKey: SECRET,
      udpAddress: PEER.address,
      udpPort: PEER.port,
      protocolVersion: 3,
      initialSequence: FIRST_SEQ,
      useValueDedup,
      reliability,
      congestionControl
    },
    socketUdp: {
      send: jest.fn((buf, _port, _addr, cb) => {
        sent.push(Buffer.from(buf));
        if (cb) {
          cb(null);
        }
      })
    }
  };
  const metricsApi = createMetrics();
  const pipeline = createPipelineV2Client(app, state, metricsApi);
  return { app, state, metricsApi, metrics: metricsApi.metrics, pipeline, sent };
}

async function sendDeltas(pipeline, count) {
  for (let i = 0; i < count; i++) {
    await pipeline.sendDelta(
      [{ context: "vessels.self", updates: [{ values: [{ path: "a.b", value: i }] }] }],
      SECRET,
      PEER.address,
      PEER.port
    );
  }
}

const server = new PacketBuilder({ protocolVersion: 3, secretKey: SECRET, initialSequence: 1 });

function ack(seq) {
  return server.buildACKPacket(seq);
}

function ackWithDelay(seq, delayMs) {
  const payload = Buffer.alloc(10);
  payload.writeUInt32BE(seq >>> 0, 0);
  payload.writeUInt32BE(0, 4);
  payload.writeUInt16BE(delayMs, 8);
  return server._buildPacket(PacketType.ACK, payload, {}, {});
}

function nak(seqs) {
  return server.buildNAKPacket(seqs);
}

async function deliver(pipeline, packet) {
  await pipeline.handleControlPacket(packet, { ...PEER, family: "IPv4", size: packet.length });
}

async function flush() {
  for (let i = 0; i < 5; i++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

/** Run one metrics tick, which takes 1 s: what came just before it is that old afterwards. */
function tick(pipeline) {
  pipeline.startMetricsPublishing();
  mono += 1000;
  jest.advanceTimersByTime(1000);
  pipeline.stopMetricsPublishing();
}

function helloPayloads(sent) {
  const parser = new PacketParser({ secretKey: SECRET });
  return sent
    .map((buf) => {
      try {
        return parser.parseHeader(buf);
      } catch {
        return null;
      }
    })
    .filter((p) => p && p.type === PacketType.HELLO)
    .map((p) => JSON.parse(p.payload.toString()));
}

/** The server's answer to the last HELLO: an ACK that names it. Or one to an `earlier` HELLO. */
async function answerHello(pipeline, sent, seq, { earlier = 0 } = {}) {
  const timestamp = helloPayloads(sent).at(-1).timestamp - earlier;
  const builder = new PacketBuilder({ secretKey: SECRET, initialSequence: timestamp });
  await deliver(pipeline, builder.buildACKPacket(seq));
  await flush();
}

describe("F2: ACK range check", () => {
  test("an ACK beyond the last sent sequence is ignored and counted", async () => {
    const { pipeline, metrics } = makeClient();
    await sendDeltas(pipeline, 3);

    await deliver(pipeline, ack(FIRST_SEQ + 5000));
    expect(pipeline.getRetransmitQueue().getSize()).toBe(3);
    expect(metrics.outOfRangeAcks).toBe(1);

    // Genuine ACKs still work afterwards.
    await deliver(pipeline, ack(FIRST_SEQ + 1));
    expect(pipeline.getRetransmitQueue().getSize()).toBe(1);
  });
});

describe("F27: server ACK delay", () => {
  test("parseACKPayloadFull reads ackDelayMs only from a 10-byte payload", () => {
    const parser = new PacketParser({ secretKey: SECRET });
    const ten = Buffer.alloc(10);
    ten.writeUInt32BE(7, 0);
    ten.writeUInt32BE(64, 4);
    ten.writeUInt16BE(250, 8);
    expect(parser.parseACKPayloadFull(ten)).toEqual({
      sequence: 7,
      receiveWindow: 64,
      ackDelayMs: 250
    });
    expect(parser.parseACKPayloadFull(ten.subarray(0, 8)).ackDelayMs).toBeUndefined();
  });

  test("the RTT sample excludes the server's hold time and never goes negative", async () => {
    const { pipeline, metrics } = makeClient();
    await sendDeltas(pipeline, 2);

    mono += 300;
    await deliver(pipeline, ackWithDelay(FIRST_SEQ, 200));
    expect(metrics.rtt).toBe(100);

    await deliver(pipeline, ackWithDelay(FIRST_SEQ + 1, 5000));
    expect(metrics.rtt).toBe(0);
  });

  test("an older server's 4-byte ACK is sampled whole", async () => {
    const { pipeline, metrics } = makeClient();
    await sendDeltas(pipeline, 1);
    mono += 300;
    await deliver(pipeline, ack(FIRST_SEQ));
    expect(metrics.rtt).toBe(300);
  });
});

describe("F28: retransmit spacing", () => {
  test("repeated NAKs within the smoothed RTT spend one attempt", async () => {
    const { pipeline, state } = makeClient();
    pipeline.getCongestionControl().updateMetrics({ rtt: 400, packetLoss: 0 });
    await sendDeltas(pipeline, 2);
    const sendsBefore = state.socketUdp.send.mock.calls.length;

    for (let i = 0; i < 4; i++) {
      await deliver(pipeline, nak([FIRST_SEQ]));
      mono += 100;
    }
    expect(state.socketUdp.send.mock.calls.length - sendsBefore).toBe(1);
    expect(pipeline.getRetransmitQueue().get(FIRST_SEQ).attempts).toBe(1);

    mono += 100; // 500 ms after the first retransmit
    await deliver(pipeline, nak([FIRST_SEQ]));
    expect(pipeline.getRetransmitQueue().get(FIRST_SEQ).attempts).toBe(2);
  });

  test("the recovery burst counts the packets it abandons", async () => {
    const { pipeline, metrics, sent } = makeClient({ reliability: { maxRetransmits: 1 } });
    await pipeline.sendHello(PEER.address, PEER.port);
    await sendDeltas(pipeline, 2);
    await deliver(pipeline, nak([FIRST_SEQ]));
    expect(metrics.packetsAbandoned ?? 0).toBe(0);

    // An answer after a long gap that does not cover FIRST_SEQ starts the burst.
    mono += 5000;
    await answerHello(pipeline, sent, FIRST_SEQ - 1);

    expect(metrics.packetsAbandoned).toBe(1);
    expect(pipeline.getRetransmitQueue().get(FIRST_SEQ)).toBeUndefined();
    pipeline.stop();
  });

  test("burst selection skips never-retransmitted entries younger than the floor", () => {
    const queue = new RetransmitQueue();
    queue.add(1, Buffer.from("old"));
    mono += 1000;
    queue.add(2, Buffer.from("fresh"));
    expect(queue.getOldestSequences(10, 0, 500)).toEqual([1]);
  });
});

describe("F22: blackout loss, ACK age and congestion", () => {
  test("packets that expire unacknowledged count as loss", async () => {
    const { pipeline, metrics } = makeClient();
    await sendDeltas(pipeline, 4);
    mono += 200000;
    pipeline.getRetransmitQueue().expireOld(1000);
    tick(pipeline);
    expect(metrics.packetLoss).toBe(1);
  });

  test("a sequence NAKed repeatedly counts as one loss per packet sent", async () => {
    const { pipeline, metrics } = makeClient();
    await sendDeltas(pipeline, 10);
    for (let i = 0; i < 3; i++) {
      await deliver(pipeline, nak([FIRST_SEQ]));
      mono += 1000;
    }
    expect(pipeline.getRetransmitQueue().get(FIRST_SEQ).attempts).toBe(3);
    // The other nine are delivered: one outcome per packet.
    await deliver(pipeline, ack(FIRST_SEQ + 9));
    tick(pipeline);
    expect(metrics.packetLoss).toBeCloseTo(0.1, 5);
  });

  test("a NAK for many packets is weighed against their deliveries, not the sends it displaces", async () => {
    // Regression: sends and losses shared one 50-slot window, so a NAK for
    // 25 packets pushed out 25 send samples and read as 25/25 = 100% loss.
    const { pipeline, metrics } = makeClient();
    await sendDeltas(pipeline, 50);
    const lost = Array.from({ length: 25 }, (_, i) => FIRST_SEQ + i);
    await deliver(pipeline, nak(lost));
    await deliver(pipeline, ack(FIRST_SEQ + 49));
    tick(pipeline);
    expect(metrics.packetLoss).toBeCloseTo(0.5, 5);
  });

  test("a packet counts when it leaves the queue, so a NAK alone reads no loss", async () => {
    const { pipeline, metrics } = makeClient();
    await sendDeltas(pipeline, 4);
    await deliver(pipeline, nak([FIRST_SEQ]));
    tick(pipeline);
    // No packet has left the queue yet: no outcome, no spike to 100%.
    expect(metrics.packetLoss).toBe(0);
    await deliver(pipeline, ack(FIRST_SEQ + 3));
    tick(pipeline);
    expect(metrics.packetLoss).toBeCloseTo(0.25, 5);
  });

  test("the metrics tick publishes ACK age and backs congestion control off", async () => {
    const { pipeline, metrics } = makeClient({ congestionControl: { enabled: true } });
    await sendDeltas(pipeline, 1);
    mono += 4000;
    tick(pipeline);
    expect(metrics.ackAgeMs).toBe(5000);
    expect(pipeline.getCongestionControl().getAvgLoss()).toBe(1);
  });
});

describe("F26(c): liveness only from the active link", () => {
  async function bondedClient() {
    const client = makeClient();
    jest.spyOn(BondingManager.prototype, "initialize").mockResolvedValue(undefined);
    jest.spyOn(BondingManager.prototype, "getActiveDestination").mockReturnValue({
      socket: client.state.socketUdp,
      address: PEER.address,
      port: PEER.port
    });
    await client.pipeline.initBonding({
      primary: { address: PEER.address, port: PEER.port },
      backup: { address: PEER.address, port: PEER.port + 1 }
    });
    return client;
  }

  async function onLink(pipeline, linkName, packet) {
    pipeline.getBondingManager()._onControlPacket(linkName, packet, {
      ...PEER,
      family: "IPv4",
      size: packet.length
    });
    await flush();
  }

  test("an ACK on the standby link acknowledges but does not refresh liveness", async () => {
    const { pipeline, metrics, app } = await bondedClient();
    await sendDeltas(pipeline, 2);
    mono += 14000;

    await onLink(pipeline, "backup", ack(FIRST_SEQ + 1));
    expect(pipeline.getRetransmitQueue().getSize()).toBe(0);
    tick(pipeline);
    expect(metrics.ackAgeMs).toBe(15000);
    // The standby packet did not confirm the handshake either.
    expect(app.setPluginStatus).toHaveBeenLastCalledWith("Waiting for server", true);

    await onLink(pipeline, "primary", ack(FIRST_SEQ + 1));
    tick(pipeline);
    expect(metrics.ackAgeMs).toBe(1000);
    expect(app.setPluginStatus).toHaveBeenLastCalledWith("Connected", true);
    pipeline.stop();
  });

  test("a standby ACK covering everything sent ends the wait", async () => {
    // Otherwise the next packet after a quiet spell inherits the old start of
    // the wait and reads as "No response" at once.
    const { pipeline, app } = await bondedClient();
    await sendDeltas(pipeline, 1);
    await onLink(pipeline, "backup", ack(FIRST_SEQ));
    expect(pipeline.getRetransmitQueue().getSize()).toBe(0);

    mono += 20000;
    await sendDeltas(pipeline, 1);
    tick(pipeline);

    expect(app.setPluginStatus).not.toHaveBeenCalledWith(
      expect.stringContaining("No response"),
      false
    );
    pipeline.stop();
  });

  test("a repeated ACK with packets outstanding does not refresh liveness", async () => {
    const { pipeline, metrics } = makeClient();
    await sendDeltas(pipeline, 2);
    await deliver(pipeline, ack(FIRST_SEQ));
    mono += 14000;
    await deliver(pipeline, ack(FIRST_SEQ));
    tick(pipeline);
    expect(metrics.ackAgeMs).toBe(15000);

    await deliver(pipeline, ack(FIRST_SEQ + 1));
    tick(pipeline);
    expect(metrics.ackAgeMs).toBe(1000);
  });
});

describe("I3: client link status", () => {
  test("waits for the server, reports silence, recovers without repeating itself", async () => {
    const { pipeline, app } = makeClient();
    tick(pipeline);
    expect(app.setPluginStatus).toHaveBeenLastCalledWith("Waiting for server", true);

    await sendDeltas(pipeline, 1);
    mono += 10000;
    tick(pipeline);
    expect(app.setPluginStatus).toHaveBeenLastCalledWith("No response from server for 11s", false);

    await deliver(pipeline, ack(FIRST_SEQ));
    tick(pipeline);
    expect(app.setPluginStatus).toHaveBeenLastCalledWith("Connected", true);

    const calls = app.setPluginStatus.mock.calls.length;
    tick(pipeline);
    tick(pipeline);
    expect(app.setPluginStatus.mock.calls.length).toBe(calls);
  });
});

describe("I6: ACK age ignores wall-clock steps", () => {
  test("a forward Date.now() step neither re-handshakes nor reports silence", async () => {
    const { pipeline, app, sent } = makeClient();
    await sendDeltas(pipeline, 2);
    await deliver(pipeline, ack(FIRST_SEQ));
    tick(pipeline);
    const hellos = helloPayloads(sent).length;

    const realNow = Date.now;
    Date.now = () => realNow() + 60 * 60 * 1000;
    try {
      tick(pipeline);
    } finally {
      Date.now = realNow;
    }
    expect(helloPayloads(sent).length).toBe(hellos);
    expect(app.setPluginStatus).toHaveBeenLastCalledWith("Connected", true);
  });
});

describe("F4: a bonding link switch", () => {
  test("sends a HELLO on the new link, and what is not acknowledged once more", async () => {
    const { pipeline, state, sent } = makeClient();
    await sendDeltas(pipeline, 3);
    await deliver(pipeline, ack(FIRST_SEQ));
    mono += 500;
    const sendsBefore = state.socketUdp.send.mock.calls.length;

    await pipeline.resyncAfterLinkSwitch(PEER.address, PEER.port);
    // Until the server has answered there, it can refuse them. An older ACK does not count: it can
    // have come over the last link.
    await answerHello(pipeline, sent, FIRST_SEQ, { earlier: 1 });
    expect(helloPayloads(sent)).toMatchObject([{ oldest: FIRST_SEQ + 1, resync: true }]);
    expect(state.socketUdp.send.mock.calls.length - sendsBefore).toBe(1);

    await answerHello(pipeline, sent, FIRST_SEQ);
    // HELLO plus both unacknowledged DATA packets.
    expect(state.socketUdp.send.mock.calls.length - sendsBefore).toBe(3);

    await pipeline.sendHello(PEER.address, PEER.port);
    expect(helloPayloads(sent).at(-1)).not.toHaveProperty("resync");
    pipeline.stop();
  });

  test("on a slow link, an answer counts also if the client has said HELLO again meanwhile", async () => {
    const { pipeline, sent } = makeClient();
    await pipeline.sendHello(PEER.address, PEER.port);
    jest.advanceTimersByTime(1000);
    await flush();
    const [first, second] = helloPayloads(sent);
    await answerHello(pipeline, sent, FIRST_SEQ - 1, {
      earlier: second.timestamp - first.timestamp
    });
    jest.advanceTimersByTime(60_000);
    await flush();
    expect(helloPayloads(sent)).toHaveLength(2);
    pipeline.stop();
  });

  test("a link switch whose HELLO completes after a stop and restart starts no recovery", async () => {
    const { pipeline, state, sent } = makeClient();
    await sendDeltas(pipeline, 1);
    const hello = deferNextSend(state);
    const resync = pipeline.resyncAfterLinkSwitch(PEER.address, PEER.port);
    await until(() => hello.finish !== null);

    pipeline.stop();
    state.stopped = false; // a restart resets the shared connection flag
    hello.finish();
    await resync;
    await answerHello(pipeline, sent, FIRST_SEQ - 1);
    mono += 1000;
    jest.advanceTimersByTime(1000);
    await flush();

    expect(dataSequences(sent)).toEqual([FIRST_SEQ]);
  });

  test("a HELLO that completes after a stop and restart schedules no retry", async () => {
    const { pipeline, state, sent } = makeClient();
    const hello = deferNextSend(state);
    const resync = pipeline.resyncAfterLinkSwitch(PEER.address, PEER.port);
    await until(() => hello.finish !== null);

    pipeline.stop();
    state.stopped = false; // a restart resets the shared connection flag
    hello.finish();
    await resync;
    for (let i = 0; i < 6; i++) {
      jest.advanceTimersByTime(30000);
      await flush();
    }

    expect(helloPayloads(sent)).toHaveLength(1);
  });

  test("each HELLO names the oldest DATA that is not acknowledged by then", async () => {
    const { pipeline, sent } = makeClient();
    await pipeline.sendHello(PEER.address, PEER.port);
    await sendDeltas(pipeline, 2);
    jest.advanceTimersByTime(1000);
    await flush();
    await deliver(pipeline, ack(FIRST_SEQ + 1));
    await pipeline.sendHello(PEER.address, PEER.port);
    // Before the first DATA, with two waiting, and with none waiting any more.
    expect(helloPayloads(sent).map(({ oldest }) => oldest)).toEqual([
      FIRST_SEQ,
      FIRST_SEQ,
      FIRST_SEQ + 2
    ]);
    pipeline.stop();
  });
});

describe("F26(b): bonding initialisation retry", () => {
  const cfg = {
    primary: { address: PEER.address, port: PEER.port, interface: "192.0.2.1" },
    backup: { address: PEER.address, port: PEER.port + 1 }
  };

  test("a failed start degrades the status and a retry brings bonding up", async () => {
    const init = jest
      .spyOn(BondingManager.prototype, "initialize")
      .mockRejectedValueOnce(new Error("EADDRNOTAVAIL"))
      .mockResolvedValue(undefined);
    const { pipeline, app } = makeClient();
    await deliver(pipeline, ack(FIRST_SEQ - 1)); // handshake confirmed

    await expect(pipeline.initBonding(cfg)).rejects.toThrow("EADDRNOTAVAIL");
    tick(pipeline);
    expect(app.setPluginStatus).toHaveBeenLastCalledWith(
      expect.stringContaining("bonding unavailable"),
      false
    );

    const onReady = jest.fn();
    pipeline.retryBondingInit(cfg, onReady);
    jest.advanceTimersByTime(5000);
    await flush();

    expect(init).toHaveBeenCalledTimes(2);
    expect(onReady).toHaveBeenCalledTimes(1);
    expect(pipeline.getBondingManager()).not.toBeNull();
    tick(pipeline);
    expect(app.setPluginStatus).toHaveBeenLastCalledWith("Connected", true);
    pipeline.stop();
  });

  test("stop() cancels a pending retry", async () => {
    const init = jest
      .spyOn(BondingManager.prototype, "initialize")
      .mockRejectedValue(new Error("EADDRNOTAVAIL"));
    const { pipeline } = makeClient();
    await expect(pipeline.initBonding(cfg)).rejects.toThrow();
    pipeline.retryBondingInit(cfg, jest.fn());
    pipeline.stop();
    jest.advanceTimersByTime(10 * 60 * 1000);
    await flush();
    expect(init).toHaveBeenCalledTimes(1);
  });
});

function dataSequences(sent) {
  const parser = new PacketParser({ secretKey: SECRET });
  return sent
    .map((buf) => {
      try {
        return parser.parseHeader(buf);
      } catch {
        return null;
      }
    })
    .filter((p) => p && p.type === PacketType.DATA)
    .map((p) => p.sequence >>> 0);
}

function failNextSend(state, times = 1) {
  for (let i = 0; i < times; i++) {
    state.socketUdp.send.mockImplementationOnce((_buf, _port, _addr, cb) => {
      cb(Object.assign(new Error("forced local send failure"), { code: "EIO" }));
    });
  }
}

/** Hold the next socket send until the returned function is called. */
function deferNextSend(state) {
  const realSend = state.socketUdp.send.getMockImplementation();
  const held = { finish: null };
  state.socketUdp.send.mockImplementationOnce((buf, port, addr, cb) => {
    held.finish = () => realSend(buf, port, addr, cb);
  });
  return held;
}

/** Wait, on the real clock, for work the test does not drive: a count of
 *  event-loop turns passes before a loaded machine finishes compressing. */
async function until(predicate) {
  const deadline = realNow() + UNTIL_TIMEOUT_MS;
  while (!predicate() && realNow() < deadline) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  expect(predicate()).toBe(true);
}

describe("first sends in sequence order", () => {
  test("a later DATA packet waits while an earlier first send is still in flight", async () => {
    // The independent telemetry sender, or a second batch, must not reach the
    // server before an earlier packet whose send is still awaited: in a fresh
    // session it would set the baseline and its ACK would drop the earlier one.
    const { pipeline, state, sent } = makeClient();
    const first = deferNextSend(state);
    const a = sendDeltas(pipeline, 1);
    await until(() => first.finish !== null);
    const b = sendDeltas(pipeline, 1);
    // B is built and queued; it must not reach the socket before A completes.
    await until(() => pipeline.getRetransmitQueue().getSize() === 2);
    await flush();
    expect(dataSequences(sent)).toEqual([]);

    first.finish();
    await a;
    await b;
    expect(dataSequences(sent)).toEqual([FIRST_SEQ, FIRST_SEQ + 1]);
    pipeline.stop();
  });

  test("a recovery burst does not send a packet ahead of an earlier unsent one", async () => {
    // Seq 100 and 101 both wait after failed first sends. A burst tries 100
    // and that send fails too; a second link switch within 100's retransmit
    // spacing then starts a burst that skips 100 and finds 101 old enough. It
    // must not send 101 first: 101 could set the receiver's baseline and its
    // ACK remove 100 undelivered.
    const { pipeline, state, sent } = makeClient();
    failNextSend(state);
    await sendDeltas(pipeline, 1); // seq 100 fails and waits
    mono += 100;
    failNextSend(state);
    await sendDeltas(pipeline, 1); // seq 100 fails again; seq 101 waits behind it

    await pipeline.resyncAfterLinkSwitch(PEER.address, PEER.port);
    await answerHello(pipeline, sent, FIRST_SEQ - 1);
    failNextSend(state);
    mono += 150;
    jest.advanceTimersByTime(200); // the burst's retransmit of seq 100 fails
    await flush();
    const entry100 = pipeline.getRetransmitQueue().get(FIRST_SEQ);
    expect(entry100.attempts).toBe(1);
    expect(entry100.transmitted).toBe(false);

    mono += 100; // still within seq 100's retransmit spacing
    await pipeline.resyncAfterLinkSwitch(PEER.address, PEER.port);
    await answerHello(pipeline, sent, FIRST_SEQ - 1);
    expect(dataSequences(sent)).toEqual([]);

    mono += 1000;
    jest.advanceTimersByTime(1000);
    await flush();
    const order = dataSequences(sent);
    expect(order[0]).toBe(FIRST_SEQ);
    expect(order).toContain(FIRST_SEQ + 1);
    pipeline.stop();
  });

  test("a local retry that completes after its entry left the queue still counts once", async () => {
    const { pipeline, state, sent, metrics } = makeClient();
    failNextSend(state);
    await sendDeltas(pipeline, 1);
    const retry = deferNextSend(state);
    jest.advanceTimersByTime(1000); // the local retry starts and is held
    await until(() => retry.finish !== null);

    pipeline.getRetransmitQueue().acknowledge(FIRST_SEQ); // gone while in flight
    retry.finish();
    await flush();

    expect(metrics.bandwidth.packetsOut).toBe(1);
    expect(metrics.bandwidth.bytesOut).toBe(sent[0].length);
    pipeline.stop();
  });

  test("a NAK retransmit that completes after NAKs abandoned its entry still counts once", async () => {
    const { pipeline, state, sent, metrics } = makeClient({ reliability: { maxRetransmits: 1 } });
    failNextSend(state);
    await sendDeltas(pipeline, 1); // the first send fails
    const retransmit = deferNextSend(state);
    const firstNak = deliver(pipeline, nak([FIRST_SEQ])); // its only attempt, in flight
    await until(() => retransmit.finish !== null);

    mono += 500; // past the retransmit spacing: the next NAK abandons the entry
    await deliver(pipeline, nak([FIRST_SEQ]));
    expect(pipeline.getRetransmitQueue().get(FIRST_SEQ)).toBeUndefined();

    retransmit.finish();
    await firstNak;
    expect(metrics.bandwidth.packetsOut).toBe(1);
    expect(metrics.bandwidth.bytesOut).toBe(sent[0].length);
    pipeline.stop();
  });
});

describe("a retransmit batch whose later packet leaves the queue mid-batch", () => {
  test("still counts that packet's first send once", async () => {
    const { pipeline, state, sent, metrics } = makeClient({ reliability: { maxRetransmits: 1 } });
    await sendDeltas(pipeline, 1); // 100 sent
    failNextSend(state);
    await sendDeltas(pipeline, 1); // 101's first send fails: never sent
    expect(metrics.bandwidth.packetsOut).toBe(1);

    // One NAK selects both; 100's retransmit is held in flight.
    const retransmit = deferNextSend(state);
    const batch = deliver(pipeline, nak([FIRST_SEQ, FIRST_SEQ + 1]));
    await until(() => retransmit.finish !== null);

    // Meanwhile a later NAK abandons 101 (its one attempt is spent).
    mono += 500;
    await deliver(pipeline, nak([FIRST_SEQ + 1]));
    expect(pipeline.getRetransmitQueue().get(FIRST_SEQ + 1)).toBeUndefined();

    retransmit.finish();
    await batch;
    expect(dataSequences(sent)).toEqual([FIRST_SEQ, FIRST_SEQ, FIRST_SEQ + 1]);
    expect(metrics.bandwidth.packetsOut).toBe(2);
    expect(metrics.bandwidth.bytesOut).toBe(sent[0].length + sent[2].length);
    pipeline.stop();
  });
});

describe("recovery burst with packets still too recent to retransmit", () => {
  test("keeps its timer and retransmits the packet once it is old enough", async () => {
    const { pipeline, sent } = makeClient();
    await pipeline.sendHello(PEER.address, PEER.port);
    await sendDeltas(pipeline, 1);
    await deliver(pipeline, nak([FIRST_SEQ])); // so its ACK does not tell the RTT
    mono += 5000; // ACK silence long enough to start a burst
    await sendDeltas(pipeline, 1); // ...but this packet is brand new
    await answerHello(pipeline, sent, FIRST_SEQ);
    expect(dataSequences(sent).slice(2)).toEqual([FIRST_SEQ + 1]);

    mono += 250; // past the 200 ms retransmit spacing
    jest.advanceTimersByTime(200);
    await flush();

    expect(dataSequences(sent).slice(2)).toEqual([FIRST_SEQ + 1, FIRST_SEQ + 1]);
    expect(pipeline.getRetransmitQueue().get(FIRST_SEQ + 1).attempts).toBe(1);
    pipeline.stop();
  });

  test("a link-switch recovery retries a packet sent just before the switch", async () => {
    const { pipeline, sent } = makeClient();
    await sendDeltas(pipeline, 1);
    await pipeline.resyncAfterLinkSwitch(PEER.address, PEER.port);
    await answerHello(pipeline, sent, FIRST_SEQ - 1);
    expect(dataSequences(sent)).toEqual([FIRST_SEQ]);

    mono += 250;
    jest.advanceTimersByTime(200);
    await flush();

    expect(dataSequences(sent)).toEqual([FIRST_SEQ, FIRST_SEQ]);
    pipeline.stop();
  });

  test("sends each packet once: the ACK for it can wait for an earlier one", async () => {
    const { pipeline, sent } = makeClient();
    await pipeline.sendHello(PEER.address, PEER.port);
    await sendDeltas(pipeline, 2);
    mono += 5000;
    await answerHello(pipeline, sent, FIRST_SEQ - 1);
    for (let i = 0; i < 10; i++) {
      mono += 250;
      jest.advanceTimersByTime(200);
      await flush();
    }
    expect(dataSequences(sent).slice(2)).toEqual([FIRST_SEQ, FIRST_SEQ + 1]);

    // If there is still no ACK for it, the client says HELLO, and sends it once more.
    mono += 5000;
    await pipeline.sendHello(PEER.address, PEER.port);
    await answerHello(pipeline, sent, FIRST_SEQ - 1);
    expect(dataSequences(sent).slice(4)).toEqual([FIRST_SEQ, FIRST_SEQ + 1]);
    pipeline.stop();
  });

  test("sends nothing again that is newer than itself, though that always waits for an ACK", async () => {
    const { pipeline, sent } = makeClient();
    await pipeline.sendHello(PEER.address, PEER.port);
    await sendDeltas(pipeline, 2);
    mono += 5000;
    await answerHello(pipeline, sent, FIRST_SEQ - 1);
    // A fast client, and a long way to the server: two or three packets are always on their way.
    for (let i = 2; i < 12; i++) {
      await sendDeltas(pipeline, 1);
      await deliver(pipeline, ack(FIRST_SEQ + i - 3));
      mono += 250;
      jest.advanceTimersByTime(200);
      await flush();
    }
    const newer = dataSequences(sent).filter((seq) => seq > FIRST_SEQ + 1);
    expect(newer).toEqual(Array.from({ length: 10 }, (_, i) => FIRST_SEQ + 2 + i));
    pipeline.stop();
  });

  test("stops once the packets it was started for have left the queue", async () => {
    const { pipeline, sent } = makeClient();
    await sendDeltas(pipeline, 1);
    await deliver(pipeline, nak([FIRST_SEQ]));
    mono += 5000;
    await sendDeltas(pipeline, 1);
    await deliver(pipeline, ack(FIRST_SEQ));
    await deliver(pipeline, ack(FIRST_SEQ + 1));
    mono += 250;
    jest.advanceTimersByTime(200);
    await flush();
    // Later DATA, outside the backlog, is not retransmitted by the old burst.
    await sendDeltas(pipeline, 1);
    mono += 1000;
    jest.advanceTimersByTime(1000);
    await flush();
    expect(dataSequences(sent).slice(2)).toEqual([FIRST_SEQ + 1, FIRST_SEQ + 2]);
    pipeline.stop();
  });
});

describe("DATA whose send fails locally", () => {
  test("is sent again before any later DATA, in sequence order", async () => {
    const { pipeline, state, sent, metrics } = makeClient();
    failNextSend(state);
    await sendDeltas(pipeline, 1);
    expect(dataSequences(sent)).toEqual([]);

    await sendDeltas(pipeline, 1);

    expect(dataSequences(sent)).toEqual([FIRST_SEQ, FIRST_SEQ + 1]);
    expect(metrics.bandwidth.packetsOut).toBe(2);
    expect(metrics.bandwidth.bytesOut).toBe(sent.reduce((n, b) => n + b.length, 0));
    pipeline.stop();
  });

  test("later DATA waits while the earlier packet still cannot be sent", async () => {
    const { pipeline, state, sent } = makeClient();
    failNextSend(state, 2);
    await sendDeltas(pipeline, 1); // fails
    await sendDeltas(pipeline, 1); // the retry of the first fails; this one is held
    expect(dataSequences(sent)).toEqual([]);
    expect(pipeline.getRetransmitQueue().getSize()).toBe(2);

    jest.advanceTimersByTime(1000);
    await flush();
    expect(dataSequences(sent)).toEqual([FIRST_SEQ, FIRST_SEQ + 1]);
    pipeline.stop();
  });

  test("a failed recovery-burst send keeps it ahead of later DATA", async () => {
    // A retransmit counts as an attempt before its send completes; a failed
    // one must not release the ordering guard.
    const { pipeline, state, sent } = makeClient();
    failNextSend(state);
    await sendDeltas(pipeline, 1); // held
    await pipeline.resyncAfterLinkSwitch(PEER.address, PEER.port);
    await answerHello(pipeline, sent, FIRST_SEQ - 1);
    failNextSend(state);
    mono += 250;
    jest.advanceTimersByTime(200); // the burst's retransmit fails too
    await flush();
    expect(pipeline.getRetransmitQueue().get(FIRST_SEQ).attempts).toBeGreaterThan(0);
    expect(dataSequences(sent)).toEqual([]);

    await sendDeltas(pipeline, 1);

    expect(dataSequences(sent)).toEqual([FIRST_SEQ, FIRST_SEQ + 1]);
    pipeline.stop();
  });

  test("is retried on a timer when no later DATA follows", async () => {
    const { pipeline, state, sent } = makeClient();
    failNextSend(state);
    await sendDeltas(pipeline, 1);
    jest.advanceTimersByTime(1000);
    await flush();
    expect(dataSequences(sent)).toEqual([FIRST_SEQ]);
    expect(pipeline.getRetransmitQueue().get(FIRST_SEQ).attempts).toBe(0);
    pipeline.stop();
  });

  test("stop() drops the held packets and cancels the retry", async () => {
    const { pipeline, state, sent } = makeClient();
    failNextSend(state);
    await sendDeltas(pipeline, 1);
    pipeline.stop();
    jest.advanceTimersByTime(10000);
    await flush();
    expect(dataSequences(sent)).toEqual([]);
  });
});

describe("outbound traffic counters for retransmitted DATA", () => {
  test("a packet first sent by a retransmit counts once in bytesOut and packetsOut", async () => {
    const { pipeline, state, sent, metrics } = makeClient();
    failNextSend(state);
    await sendDeltas(pipeline, 1);
    expect(metrics.bandwidth.packetsOut).toBe(0);

    await deliver(pipeline, nak([FIRST_SEQ]));

    expect(dataSequences(sent)).toEqual([FIRST_SEQ]);
    expect(metrics.bandwidth.packetsOut).toBe(1);
    expect(metrics.bandwidth.bytesOut).toBe(sent[0].length);
    expect(metrics.retransmissions).toBe(1);
    pipeline.stop();
  });

  test("a first send and a retransmit that overlap count the packet once", async () => {
    // The first send is still in flight when a NAK retransmits the packet:
    // both sends complete, and only the one that completes first counts.
    const { pipeline, state, metrics } = makeClient();
    let finishFirst;
    const realSend = state.socketUdp.send.getMockImplementation();
    state.socketUdp.send.mockImplementationOnce((buf, port, addr, cb) => {
      finishFirst = () => realSend(buf, port, addr, cb);
    });
    const firstSend = sendDeltas(pipeline, 1);
    await until(() => typeof finishFirst === "function");

    await deliver(pipeline, nak([FIRST_SEQ]));
    expect(metrics.bandwidth.packetsOut).toBe(1);

    finishFirst();
    await firstSend;
    expect(metrics.bandwidth.packetsOut).toBe(1);
    expect(metrics.retransmissions).toBe(1);
    pipeline.stop();
  });

  test("a retransmit of a packet already sent does not count it again", async () => {
    const { pipeline, metrics } = makeClient();
    await sendDeltas(pipeline, 1);
    await deliver(pipeline, nak([FIRST_SEQ]));
    expect(metrics.bandwidth.packetsOut).toBe(1);
    expect(metrics.retransmissions).toBe(1);
    pipeline.stop();
  });
});

describe("bonding retry across a stop and restart", () => {
  const cfg = {
    primary: { address: PEER.address, port: PEER.port, interface: "192.0.2.1" },
    backup: { address: PEER.address, port: PEER.port + 1 }
  };

  function pendingInit() {
    let settle;
    const promise = new Promise((resolve, reject) => {
      settle = { resolve, reject };
    });
    return { promise, settle };
  }

  test("a retry still pending at stop schedules nothing after a restart", async () => {
    const pending = pendingInit();
    const init = jest
      .spyOn(BondingManager.prototype, "initialize")
      .mockImplementationOnce(() => pending.promise)
      .mockResolvedValue(undefined);
    const { pipeline, state } = makeClient();
    const onReady = jest.fn();
    pipeline.retryBondingInit(cfg, onReady);
    jest.advanceTimersByTime(5000);
    await flush();
    expect(init).toHaveBeenCalledTimes(1);

    pipeline.stop();
    state.stopped = false; // a restart resets the shared connection flag
    pending.settle.reject(new Error("EADDRNOTAVAIL"));
    await flush();
    jest.advanceTimersByTime(10 * 60 * 1000);
    await flush();

    expect(init).toHaveBeenCalledTimes(1);
    expect(onReady).not.toHaveBeenCalled();
    expect(pipeline.getBondingManager()).toBeNull();
  });

  test("a retry that succeeds after a stop and restart does not report ready", async () => {
    const pending = pendingInit();
    jest
      .spyOn(BondingManager.prototype, "initialize")
      .mockImplementationOnce(() => pending.promise);
    const { pipeline, state } = makeClient();
    const onReady = jest.fn();
    pipeline.retryBondingInit(cfg, onReady);
    jest.advanceTimersByTime(5000);
    await flush();

    pipeline.stop();
    state.stopped = false;
    pending.settle.resolve();
    await flush();

    expect(onReady).not.toHaveBeenCalled();
    expect(pipeline.getBondingManager()).toBeNull();
  });
});

describe("ACK silence is measured from the oldest packet waiting, not a quiet period", () => {
  test("the first packet after a long quiet period does not trigger a re-handshake", async () => {
    const { pipeline, sent } = makeClient();
    await pipeline.sendHello(PEER.address, PEER.port);
    await answerHello(pipeline, sent, FIRST_SEQ - 1); // handshake confirmed
    mono += 60000; // nothing to send for a minute
    await sendDeltas(pipeline, 1);
    const hellosBefore = helloPayloads(sent).length;

    tick(pipeline);
    expect(helloPayloads(sent).length).toBe(hellosBefore);

    // Still unanswered 31 s later, with traffic continuing (the first packet
    // has expired by now, which does not restart the wait): now it is silence.
    mono += 31000;
    await sendDeltas(pipeline, 1);
    tick(pipeline);
    expect(helloPayloads(sent).length).toBe(hellosBefore + 1);
    pipeline.stop();
  });

  test("a force drain does not take the first packet after a long quiet period", async () => {
    const { pipeline } = makeClient({
      reliability: { forceDrainAfterAckIdle: true, forceDrainAfterMs: 45000 }
    });
    await deliver(pipeline, ack(FIRST_SEQ - 1));
    mono += 60000;
    await sendDeltas(pipeline, 1);
    expect(pipeline.getRetransmitQueue().getSize()).toBe(1);

    mono += 46000;
    tick(pipeline);
    expect(pipeline.getRetransmitQueue().getSize()).toBe(0);
    pipeline.stop();
  });
});
