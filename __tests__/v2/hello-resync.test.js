"use strict";

/**
 * HELLO `resync` from the real client to the real server.
 *
 * After a bonding link switch the client re-handshakes on the new link with
 * `resync: true`. The server session behind that link may still expect a
 * sequence from before the last switch, while the packets in between were
 * delivered and acknowledged on the other link. Without the server side of
 * `resync` that session NAKed them, counted them lost, gave up on them and
 * asked for a full status replay, and its stale dedup cache could expand a
 * sentinel to a value from before the switch.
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

function makePair(options = {}, overrides = {}) {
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
    instanceId: "client-resync",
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
  const serverState = {
    instanceId: "server-resync",
    options: { ...shared, reliability: { nakTimeout: 10 } },
    socketUdp: { send: jest.fn((_p, _port, _addr, cb) => cb && cb(null)) }
  };
  const server = createPipelineV2Server(serverApp, serverState, createMetrics());
  return { wire, client, clientState, server, serverApp, serverState };
}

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

/** Deliver every packet on the wire to the server from `link`, then clear it. */
async function deliverAll(pair, link) {
  for (const packet of pair.wire) {
    await pair.server.receivePacket(packet, secretKey, link);
  }
  pair.wire.length = 0;
}

async function send(pair, sog) {
  await pair.client.sendDelta([delta(sog)], secretKey, SERVER.address, SERVER.port);
}

/** Acknowledge everything up to `seq` to the client, as the server would. */
async function ackClient(pair, seq) {
  const ack = new PacketBuilder({ protocolVersion: 3, secretKey }).buildACKPacket(seq);
  await pair.client.handleControlPacket(ack, { ...SERVER, family: "IPv4", size: ack.length });
}

/** Server packets of `type` sent to `link`. */
function sentTo(pair, link, type) {
  return pair.serverState.socketUdp.send.mock.calls.filter(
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

describe("HELLO resync after a bonding link switch", () => {
  let pair;

  beforeEach(() => {
    jest.useFakeTimers({ doNotFake: ["nextTick", "setImmediate", "queueMicrotask"] });
  });

  afterEach(() => {
    pair.client.stop();
    pair.server.stop();
    pair.clientState.stopped = true;
    jest.useRealTimers();
  });

  test.each([
    ["", 0],
    [", also after a restart with the clock set back", 60 * 60 * 1000]
  ])("the primary session does not NAK packets delivered on the backup%s", async (_, back) => {
    pair = makePair({}, { connectionEpoch: 2 });
    const earlier = new PacketBuilder({ protocolVersion: 3, secretKey, initialSequence: 1 });
    const packet = earlier.buildHelloPacket({ instanceId: "client-resync", epoch: 1 });
    await pair.server.receivePacket(packet, secretKey, PRIMARY);
    jest.setSystemTime(Date.now() - back);
    await pair.client.sendHello(SERVER.address, SERVER.port);
    await deliverAll(pair, PRIMARY);
    await send(pair, 1);
    await deliverAll(pair, PRIMARY);

    // Failover: the next four packets go over the backup and are ACKed there.
    for (let sog = 2; sog <= 5; sog++) {
      await send(pair, sog);
    }
    await deliverAll(pair, BACKUP);
    await ackClient(pair, FIRST_SEQ + 4);

    // Failback: resync HELLO and the next packet on the primary again.
    await pair.client.resyncAfterLinkSwitch(SERVER.address, SERVER.port);
    await send(pair, 6);
    await deliverAll(pair, PRIMARY);

    // Run the NAK rounds out (nakTimeout 10 ms).
    for (let round = 0; round < 10; round++) {
      jest.advanceTimersByTime(10);
      await flush();
    }

    expect(sentTo(pair, PRIMARY, PacketType.NAK)).toHaveLength(0);
    expect(sentTo(pair, PRIMARY, PacketType.FULL_STATUS_REQUEST)).toHaveLength(0);
    expect(sogValues(pair)).toEqual([1, 2, 3, 4, 5, 6]);
  });

  /**
   * Lose `lost` packets with the primary link, fail over to the backup, whose
   * session is new to the server, and run the recovery burst out. The resync
   * HELLO carries the next sequence; the burst resends the lost packets, all
   * below it. Returns the values the server dispatched.
   */
  async function failoverAfterLosing(lost) {
    pair = makePair();
    await pair.client.sendHello(SERVER.address, SERVER.port);
    await deliverAll(pair, PRIMARY);
    await send(pair, 1);
    await deliverAll(pair, PRIMARY);
    await ackClient(pair, FIRST_SEQ);
    for (let sog = 2; sog <= lost + 1; sog++) {
      await send(pair, sog);
    }
    pair.wire.length = 0;

    await pair.client.resyncAfterLinkSwitch(SERVER.address, SERVER.port);
    await deliverAll(pair, BACKUP);
    for (let round = 0; round < 2000 && sogValues(pair).length < lost + 1; round++) {
      jest.advanceTimersByTime(250);
      await flush();
      await deliverAll(pair, BACKUP);
    }
    return sogValues(pair);
  }

  test("a packet lost on the old link is delivered by the recovery burst on a new session", async () => {
    // Most of them more than 100 below the HELLO sequence: further behind
    // than a tracker seeded from it accepts.
    const values = await failoverAfterLosing(120);
    expect(values).toEqual(Array.from({ length: 121 }, (_, i) => i + 1));
  });

  test("a backlog further behind the resync HELLO than the replay window is delivered", async () => {
    // More than 1024 below the HELLO sequence: a replay window seeded from it
    // would refuse them.
    const values = await failoverAfterLosing(1100);
    expect(values).toEqual(Array.from({ length: 1101 }, (_, i) => i + 1));
  });

  test("a sentinel after the resync is never expanded to a value from before it", async () => {
    pair = makePair({ useValueDedup: true });
    await pair.client.sendHello(SERVER.address, SERVER.port);
    await deliverAll(pair, PRIMARY);
    await send(pair, 1);
    await deliverAll(pair, PRIMARY);
    await ackClient(pair, FIRST_SEQ);

    // Over the backup the value changes; then the client fails back.
    await send(pair, 2);
    await deliverAll(pair, BACKUP);
    await ackClient(pair, FIRST_SEQ + 1);
    await pair.client.resyncAfterLinkSwitch(SERVER.address, SERVER.port);
    await deliverAll(pair, PRIMARY);

    // The client restarted its baseline, so it sends 2 in full, then a
    // sentinel for it. The full value is lost on the primary.
    await send(pair, 2);
    pair.wire.length = 0;
    await send(pair, 2);
    await deliverAll(pair, PRIMARY);

    // Before the switch the primary session held 1; it must not appear again.
    expect(sogValues(pair)).toEqual([1, 2]);
    expect(sentTo(pair, PRIMARY, PacketType.FULL_STATUS_REQUEST)).toHaveLength(1);
  });

  test("a sentinel after a client restart is never expanded to a value from before it", async () => {
    // A restarted client (higher epoch) has no dedup baseline, whether or not
    // its HELLO also asks for a resync, so the session's cache must go too.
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

    // Restart: a new pipeline with a higher epoch and a new sequence space,
    // on the same link, re-handshaking with resync as after a link switch.
    pair.client.stop();
    pair.clientState.connectionEpoch = 2000;
    pair.clientState.options = { ...pair.clientState.options, initialSequence: 500 };
    pair.client = createPipelineV2Client(
      { debug: jest.fn(), error: jest.fn(), handleMessage: jest.fn() },
      pair.clientState,
      createMetrics()
    );
    await pair.client.resyncAfterLinkSwitch(SERVER.address, SERVER.port);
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

  test("a resync re-arms the missing-baseline request the session already used", async () => {
    pair = makePair({ useValueDedup: true });
    await pair.client.sendHello(SERVER.address, SERVER.port);
    await deliverAll(pair, PRIMARY);

    // Spend the session's one missing-baseline request: the absolute value
    // is lost and its sentinel arrives first.
    await send(pair, 1);
    pair.wire.length = 0;
    await send(pair, 1);
    await deliverAll(pair, PRIMARY);
    expect(sentTo(pair, PRIMARY, PacketType.FULL_STATUS_REQUEST)).toHaveLength(1);

    // After an accepted resync the same loss must be able to ask again.
    await pair.client.resyncAfterLinkSwitch(SERVER.address, SERVER.port);
    await deliverAll(pair, PRIMARY);
    await send(pair, 2);
    pair.wire.length = 0;
    await send(pair, 2);
    await deliverAll(pair, PRIMARY);

    expect(sogValues(pair)).toEqual([]);
    expect(sentTo(pair, PRIMARY, PacketType.FULL_STATUS_REQUEST)).toHaveLength(2);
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

  test.each([
    ["", 0],
    [", also after many other clients at its address", 20]
  ])("a copied resync HELLO does not reset the session again%s", async (_, others) => {
    pair = makePair();
    await pair.client.sendHello(SERVER.address, SERVER.port);
    await deliverAll(pair, PRIMARY);
    await pair.client.resyncAfterLinkSwitch(SERVER.address, SERVER.port);
    const resyncHello = pair.wire[pair.wire.length - 1];
    await deliverAll(pair, PRIMARY);

    await send(pair, 1);
    await deliverAll(pair, PRIMARY);
    await send(pair, 2);
    await send(pair, 3);
    // Packet 2 is lost; packet 3 shows the gap.
    pair.wire.shift();
    await deliverAll(pair, PRIMARY);

    for (let i = 0; i < others; i++) {
      const name = `other-${i}`;
      const other = new PacketBuilder({ protocolVersion: 3, secretKey });
      const packet = other.buildHelloPacket({ clientId: name, instanceId: name, epoch: 1 });
      await pair.server.receivePacket(packet, secretKey, PRIMARY);
    }
    // A copy of the earlier resync HELLO must not wipe that gap.
    await pair.server.receivePacket(resyncHello, secretKey, PRIMARY);
    for (let round = 0; round < 10; round++) {
      jest.advanceTimersByTime(10);
      await flush();
    }

    expect(sentTo(pair, PRIMARY, PacketType.NAK).length).toBeGreaterThan(0);
  });
});
