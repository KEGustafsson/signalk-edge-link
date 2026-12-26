"use strict";

/**
 * A client that goes on over another link, with the real client and server.
 *
 * After a bonding failover or failback, its packets come from another address, and usually they
 * go to another server connection: one for each link. That does not know what has arrived over
 * the other link, but it is not lost. What did get lost there comes over the new one.
 */

const createMetrics = require("../../lib/metrics");
const { createPipelineV2Client } = require("../../lib/pipeline-v2-client");
const { createPipelineV2Server } = require("../../lib/pipeline-v2-server");
const { PacketBuilder, PacketType } = require("../../lib/packet");

const secretKey = "12345678901234567890123456789012";
const SERVER = { address: "127.0.0.1", port: 9200 };
const FIRST_SEQ = 100;
// The two client links as the server sees them.
const PRIMARY = { address: "10.0.0.5", port: 33100 };
const BACKUP = { address: "10.0.0.6", port: 33200 };

/** `connections`: whether the links end at one server connection, or each at its own. */
function makePair(options = {}, overrides = {}, connections = 1) {
  const wire = [];
  const shared = {
    secretKey,
    udpAddress: SERVER.address,
    udpPort: SERVER.port,
    protocolVersion: 3,
    initialSequence: FIRST_SEQ,
    ...options
  };
  const clientState = {
    instanceId: "client-1",
    options: shared,
    socketUdp: {
      send: jest.fn((pkt, _port, _addr, cb) => {
        wire.push(Buffer.from(pkt));
        if (cb) {
          cb(null);
        }
      })
    },
    deltaTimerTime: 1000,
    avgBytesPerDelta: 100,
    maxDeltasPerBatch: 10,
    stopped: false,
    ...overrides
  };
  const clientApp = { debug: jest.fn(), error: jest.fn(), handleMessage: jest.fn() };
  const client = createPipelineV2Client(clientApp, clientState, createMetrics());

  const serverApp = { debug: jest.fn(), error: jest.fn(), handleMessage: jest.fn() };
  // They all write into the same Signal K, and here they share the socket.
  const socketUdp = { send: jest.fn((_p, _port, _addr, cb) => cb && cb(null)) };
  const servers = Array.from({ length: connections }, (_, i) => {
    const state = {
      instanceId: `server-${i + 1}`,
      options: { ...shared, reliability: { nakTimeout: 10 } },
      socketUdp
    };
    const metricsApi = createMetrics();
    return {
      metrics: metricsApi.metrics,
      pipeline: createPipelineV2Server(serverApp, state, metricsApi)
    };
  });
  return { wire, client, clientState, servers, serverApp, socketUdp, answers: 0 };
}

/** The server connection at the end of a link. */
const serverOf = ({ servers }, link) =>
  link === BACKUP ? servers[servers.length - 1] : servers[0];

function delta(sog) {
  return {
    context: "vessels.self",
    updates: [
      {
        $source: "test.source",
        timestamp: "2026-07-26T00:00:00.000Z",
        values: [{ path: "navigation.speedOverGround", value: sog }]
      }
    ]
  };
}

const flush = async () => {
  for (let i = 0; i < 5; i++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
};

/** Deliver every packet on the wire to the server from `link`, and the ACKs that it answers with. */
async function deliverAll(pair, link) {
  for (const packet of pair.wire.splice(0)) {
    await serverOf(pair, link).pipeline.receivePacket(packet, secretKey, link);
  }
  const { calls } = pair.socketUdp.send.mock;
  for (; pair.answers < calls.length; pair.answers++) {
    const [packet, port, address] = calls[pair.answers];
    if (packet[3] === PacketType.ACK && address === link.address && port === link.port) {
      await pair.client.handleControlPacket(packet, SERVER);
    }
  }
}

async function send(pair, sog) {
  await pair.client.sendDelta([delta(sog)], secretKey, SERVER.address, SERVER.port);
}

/** Acknowledge everything up to `seq` to the client, as the server would. */
async function ackClient(pair, seq) {
  const { _connectionEpoch: connectionEpoch } = pair.client.getPacketBuilder();
  const ack = new PacketBuilder({
    secretKey,
    connectionEpoch,
    initialSequence: 1
  }).buildACKPacket(seq);
  await pair.client.handleControlPacket(ack, { ...SERVER, family: "IPv4", size: ack.length });
}

/** Server packets of `type` sent to `link`. */
function sentTo(pair, link, type) {
  return pair.socketUdp.send.mock.calls.filter(
    (c) => c[0][3] === type && c[2] === link.address && c[1] === link.port
  );
}

function sogValues(pair) {
  return pair.serverApp.handleMessage.mock.calls
    .map((call) => call[call.length - 1])
    .flatMap((d) => d.updates.flatMap((u) => u.values))
    .filter((v) => v.path === "navigation.speedOverGround")
    .map((v) => v.value);
}

describe("after a bonding link switch", () => {
  let pair;

  beforeEach(() => {
    jest.useFakeTimers({ doNotFake: ["nextTick", "setImmediate", "queueMicrotask"] });
  });

  afterEach(() => {
    pair.client.stop();
    pair.servers.forEach(({ pipeline }) => pipeline.stop());
    pair.clientState.stopped = true;
    jest.useRealTimers();
  });

  /** Failover or failback: the client goes on over `link` with what it sends from now on. */
  const switchLink = () => pair.client.resyncAfterLinkSwitch(SERVER.address, SERVER.port);

  /** Run the NAK rounds out (nakTimeout 10 ms). */
  async function waitForNaks() {
    for (let round = 0; round < 10; round++) {
      jest.advanceTimersByTime(10);
      await flush();
    }
  }

  describe.each([
    ["one server connection", 1],
    ["a server connection for each link", 2]
  ])("with %s", (_, connections) => {
    test("nothing is missed on one link that has arrived over the other", async () => {
      pair = makePair({}, {}, connections);
      await pair.client.sendHello(SERVER.address, SERVER.port);
      await send(pair, 1);
      await deliverAll(pair, PRIMARY);

      // Failover: the next four packets go over the backup and are ACKed there.
      await switchLink();
      for (let sog = 2; sog <= 5; sog++) {
        await send(pair, sog);
      }
      await deliverAll(pair, BACKUP);
      await ackClient(pair, FIRST_SEQ + 4);

      // Failback: the first HELLO gets lost, so the next one has to say it again.
      await switchLink();
      pair.wire.length = 0;
      jest.advanceTimersByTime(1000);
      await flush();
      await send(pair, 6);
      await deliverAll(pair, PRIMARY);
      await waitForNaks();

      expect(sentTo(pair, PRIMARY, PacketType.NAK)).toHaveLength(0);
      expect(sentTo(pair, PRIMARY, PacketType.FULL_STATUS_REQUEST)).toHaveLength(0);
      expect(sogValues(pair)).toEqual([1, 2, 3, 4, 5, 6]);
      const { metrics, pipeline } = serverOf(pair, PRIMARY);
      expect(metrics.abandonedSequences ?? 0).toBe(0);
      expect(pipeline.getMetrics().sessions).toMatchObject([
        { address: "10.0.0.5:33100", expectedSeq: FIRST_SEQ + 6 }
      ]);
    });

    test("no loss is reported for what went over the other link", async () => {
      pair = makePair({}, {}, connections);
      const { metrics, pipeline } = serverOf(pair, PRIMARY);
      pipeline.startMetricsPublishing();
      await pair.client.sendHello(SERVER.address, SERVER.port);
      await send(pair, 1);
      await deliverAll(pair, PRIMARY);
      await switchLink();
      for (let sog = 2; sog <= 50; sog++) {
        await send(pair, sog);
      }
      await deliverAll(pair, BACKUP);
      await ackClient(pair, FIRST_SEQ + 49);
      await switchLink();
      await send(pair, 51);
      await deliverAll(pair, PRIMARY);
      jest.advanceTimersByTime(1000);
      expect(metrics.packetLoss).toBe(0);
    });

    // The last ones are more than the server tracks at a time.
    test.each([
      [1, "come over the new one"],
      [120, "come over the new one"],
      [120, "come over the new one, also if the first HELLO gets lost there"],
      [1100, "come over the new one"]
    ])("%d packets lost on the old link %s", async (lost, how) => {
      pair = makePair({}, {}, connections);
      await pair.client.sendHello(SERVER.address, SERVER.port);
      await send(pair, 1);
      await deliverAll(pair, PRIMARY);
      await ackClient(pair, FIRST_SEQ);
      for (let sog = 2; sog <= lost + 1; sog++) {
        await send(pair, sog);
      }
      pair.wire.length = 0;

      await switchLink();
      if (how.includes("HELLO")) {
        pair.wire.length = 0;
        await send(pair, lost + 2);
        await deliverAll(pair, BACKUP);
        lost++;
        jest.advanceTimersByTime(1000);
        await flush();
      }
      // The recovery burst sends them again once the server has answered.
      await deliverAll(pair, BACKUP);
      for (let round = 0; round < 2000 && sogValues(pair).length < lost + 1; round++) {
        jest.advanceTimersByTime(250);
        await flush();
        await deliverAll(pair, BACKUP);
      }
      expect(sogValues(pair)).toEqual(Array.from({ length: lost + 1 }, (_value, i) => i + 1));
    });

    test("a value is sent in full after a switch, and then by a sentinel again", async () => {
      pair = makePair({ useValueDedup: true }, {}, connections);
      await pair.client.sendHello(SERVER.address, SERVER.port);
      await send(pair, 1);
      await deliverAll(pair, PRIMARY);
      await ackClient(pair, FIRST_SEQ);

      // Over the backup the value changes; then the client fails back.
      await switchLink();
      await send(pair, 2);
      await deliverAll(pair, BACKUP);
      await ackClient(pair, FIRST_SEQ + 1);
      await switchLink();
      await send(pair, 2);
      await send(pair, 2);
      await deliverAll(pair, PRIMARY);
      expect(sogValues(pair)).toEqual([1, 2, 2, 2]);
      expect(sentTo(pair, PRIMARY, PacketType.FULL_STATUS_REQUEST)).toHaveLength(0);

      // The next one is lost, so its sentinel must not stand for the last value.
      await send(pair, 3);
      pair.wire.length = 0;
      await send(pair, 3);
      await deliverAll(pair, PRIMARY);
      expect(sogValues(pair)).toEqual([1, 2, 2, 2]);
      expect(sentTo(pair, PRIMARY, PacketType.FULL_STATUS_REQUEST)).toHaveLength(1);
    });

    test("nor for what the server connection had last if the full value went over the other link", async () => {
      pair = makePair({ useValueDedup: true }, {}, connections);
      await pair.client.sendHello(SERVER.address, SERVER.port);
      await send(pair, 1);
      await deliverAll(pair, PRIMARY);
      await ackClient(pair, FIRST_SEQ);
      await switchLink();
      await send(pair, 2);
      await deliverAll(pair, BACKUP);
      await ackClient(pair, FIRST_SEQ + 1);
      // The sentinel for 2 is lost there, and comes again after the failback.
      await send(pair, 2);
      pair.wire.length = 0;
      await switchLink();
      await deliverAll(pair, PRIMARY);
      jest.advanceTimersByTime(250);
      await flush();
      expect(pair.wire).toHaveLength(1);
      await deliverAll(pair, PRIMARY);
      expect(sogValues(pair)).toEqual(connections === 1 ? [1, 2, 2] : [1, 2]);
    });

    test("the source of a value is sent in full again, so the server need not ask for it", async () => {
      const source = { label: "gps", type: "NMEA2000", src: "3", pgn: 129026 };
      const sendWithSource = (sog) => {
        const { context, updates } = delta(sog);
        const withSource = { context, updates: [{ ...updates[0], source }] };
        return pair.client.sendDelta([withSource], secretKey, SERVER.address, SERVER.port);
      };
      pair = makePair({}, {}, connections);
      await pair.client.sendHello(SERVER.address, SERVER.port);
      await sendWithSource(1);
      await deliverAll(pair, PRIMARY);
      await ackClient(pair, FIRST_SEQ);
      await switchLink();
      await sendWithSource(2);
      await deliverAll(pair, BACKUP);
      expect(sogValues(pair)).toEqual([1, 2]);
      expect(sentTo(pair, BACKUP, PacketType.FULL_STATUS_REQUEST)).toHaveLength(0);
    });

    test("a value is not held back because of one that went over the last link", async () => {
      const pathThrottle = { "navigation.speedOverGround": { minIntervalMs: 60_000 } };
      pair = makePair({ pathThrottle }, {}, connections);
      await pair.client.sendHello(SERVER.address, SERVER.port);
      await send(pair, 1);
      await send(pair, 2);
      await deliverAll(pair, PRIMARY);
      expect(sogValues(pair)).toEqual([1]);
      await switchLink();
      await send(pair, 3);
      await deliverAll(pair, BACKUP);
      expect(sogValues(pair)).toEqual([1, 3]);
    });

    test("nor for one from before the switch if the full value is lost", async () => {
      pair = makePair({ useValueDedup: true }, {}, connections);
      await pair.client.sendHello(SERVER.address, SERVER.port);
      await send(pair, 1);
      await deliverAll(pair, PRIMARY);
      await ackClient(pair, FIRST_SEQ);
      await switchLink();
      await send(pair, 2);
      await deliverAll(pair, BACKUP);
      await ackClient(pair, FIRST_SEQ + 1);
      await switchLink();
      await deliverAll(pair, PRIMARY);
      await send(pair, 2);
      pair.wire.length = 0;
      await send(pair, 2);
      await deliverAll(pair, PRIMARY);
      // Before the switch the primary session held 1; it must not appear again.
      expect(sogValues(pair)).toEqual([1, 2]);
      expect(sentTo(pair, PRIMARY, PacketType.FULL_STATUS_REQUEST)).toHaveLength(1);
    });
  });

  test("a sentinel after a client restart is never expanded to a value from before it", async () => {
    // A restarted client has no dedup baseline, so the server's must go too.
    pair = makePair({ useValueDedup: true });
    pair.client.stop();
    pair.clientState.connectionEpoch = 1000;
    pair.client = createPipelineV2Client(
      { debug: jest.fn(), error: jest.fn(), handleMessage: jest.fn() },
      pair.clientState,
      createMetrics()
    );
    await pair.client.sendHello(SERVER.address, SERVER.port);
    await deliverAll(pair, PRIMARY);
    await send(pair, 1);
    await deliverAll(pair, PRIMARY);
    await ackClient(pair, FIRST_SEQ);

    // Restart: a new pipeline with a higher epoch and a new sequence space, on
    // the same link.
    pair.client.stop();
    pair.clientState.connectionEpoch = 2000;
    pair.clientState.options = { ...pair.clientState.options, initialSequence: 500 };
    pair.client = createPipelineV2Client(
      { debug: jest.fn(), error: jest.fn(), handleMessage: jest.fn() },
      pair.clientState,
      createMetrics()
    );
    await pair.client.sendHello(SERVER.address, SERVER.port);
    await deliverAll(pair, PRIMARY);

    // The new client sends 1 in full, then a sentinel for it; the full value
    // is lost, so the sentinel must not expand to the old session's 1.
    await send(pair, 1);
    pair.wire.length = 0;
    await send(pair, 1);
    await deliverAll(pair, PRIMARY);

    expect(sogValues(pair)).toEqual([1]);
    expect(sentTo(pair, PRIMARY, PacketType.FULL_STATUS_REQUEST)).toHaveLength(1);
  });

  test("the eager full-status request does not use up the missing-baseline request", async () => {
    pair = makePair({ useValueDedup: true, requestFullStatusOnRestart: true });
    // The HELLO makes the server send its eager request; this harness never
    // delivers server packets to the client, so that request is lost.
    await pair.client.sendHello(SERVER.address, SERVER.port);
    await deliverAll(pair, PRIMARY);
    expect(sentTo(pair, PRIMARY, PacketType.FULL_STATUS_REQUEST)).toHaveLength(1);

    // The absolute value is lost too, so its sentinel finds no baseline and
    // must still be able to ask.
    await send(pair, 1);
    pair.wire.length = 0;
    await send(pair, 1);
    await deliverAll(pair, PRIMARY);

    expect(sogValues(pair)).toEqual([]);
    expect(sentTo(pair, PRIMARY, PacketType.FULL_STATUS_REQUEST)).toHaveLength(2);
  });

  test("a copy of an earlier HELLO from the old link does not take the client back there", async () => {
    pair = makePair();
    await pair.client.sendHello(SERVER.address, SERVER.port);
    const copy = Buffer.from(pair.wire[0]);
    await deliverAll(pair, PRIMARY);
    await switchLink();
    await deliverAll(pair, BACKUP);

    const { pipeline } = serverOf(pair, PRIMARY);
    await pipeline.receivePacket(copy, secretKey, PRIMARY);
    await send(pair, 1);
    await deliverAll(pair, BACKUP);

    expect(sogValues(pair)).toEqual([1]);
    expect(pipeline.getMetrics().sessions).toMatchObject([{ address: "10.0.0.6:33200" }]);
  });
});
