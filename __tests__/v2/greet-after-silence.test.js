"use strict";

/**
 * A client introduces itself again when the server answers after a silence, so
 * the server knows at once who is back. Real client and server pipelines.
 */

const createMetrics = require("../../lib/metrics");
const { HELLO_AFTER_SILENCE_MS } = require("../../lib/foundation/constants");
const { PacketBuilder, PacketParser, PacketType } = require("../../lib/packet");
const { createPipeline } = require("../../lib/pipeline-factory");
const { listLinkPeers } = require("../../lib/routes/link-health");

const SECRET_KEY = "12345678901234567890123456789012";
const HUB = { address: "10.0.0.250", port: 4446 };
const SECOND = 1000;
const MINUTE = 60 * SECOND;

let boat;
let client;
let server;
let online;
let lostHellos;
let hellos;
let inFlight;

const parser = new PacketParser({ secretKey: SECRET_KEY });
const peers = () => listLinkPeers({ pipelineServer: server });
/** Wait until every packet has arrived and been read, and nothing was sent in answer. */
async function settle() {
  for (let quiet = 0; quiet < 5; quiet++) {
    await new Promise((resolve) => setImmediate(resolve));
    const packets = inFlight.splice(0);
    if (packets.length > 0) {
      await Promise.all(packets);
      quiet = 0;
    }
  }
}

const app = () => ({
  debug: jest.fn(),
  error: jest.fn(),
  handleMessage: jest.fn(),
  getSelfPath: (path) => ({ mmsi: "230000011", name: "Aurora" })[path]
});
const pipelineFor = (role, options, send) =>
  createPipeline(
    3,
    role,
    app(),
    {
      options: { secretKey: SECRET_KEY, protocolVersion: 3, reliability: {}, ...options },
      deltaTimerTime: 1000,
      instanceId: role === "client" ? "home" : null,
      socketUdp: { send }
    },
    createMetrics()
  );

/** Let time pass while the boat sends a value every ten seconds. */
async function sail(ms) {
  for (let left = ms; left > 0; left -= 10 * SECOND) {
    const delta = {
      context: "vessels.self",
      updates: [{ values: [{ path: "a.b", value: left }] }]
    };
    await client.sendDelta([delta], SECRET_KEY, HUB.address, HUB.port);
    await settle();
    jest.advanceTimersByTime(10 * SECOND);
    await settle();
  }
}

function startServer() {
  const started = pipelineFor("server", { udpPort: HUB.port }, (packet, port, _address, done) => {
    if (online && port === boat.port) {
      inFlight.push(client.handleControlPacket(Buffer.from(packet), HUB));
    }
    done?.(null);
  });
  started.startACKTimer();
  return started;
}

beforeEach(async () => {
  jest.useFakeTimers({ doNotFake: ["nextTick", "setImmediate", "queueMicrotask"] });
  boat = { address: "10.0.0.1", port: 1000 };
  online = true;
  hellos = 0;
  lostHellos = 0;
  inFlight = [];
  client = pipelineFor(
    "client",
    { udpAddress: HUB.address, udpPort: HUB.port, congestionControl: {} },
    (packet, _port, _address, done) => {
      const isHello = packet[3] === PacketType.HELLO;
      if (isHello) {
        hellos++;
      }
      if (isHello && online && lostHellos > 0) {
        lostHellos--;
      } else if (online) {
        inFlight.push(server.receivePacket(Buffer.from(packet), SECRET_KEY, { ...boat }));
      }
      done?.(null);
    }
  );
  server = startServer();
  await client.sendHello(HUB.address, HUB.port);
  await sail(20 * SECOND);
  hellos = 0;
});

afterEach(() => {
  client.stop();
  server.stop();
  jest.useRealTimers();
});

test("a boat is listed once, by name, right after a long outage", async () => {
  expect(peers()).toMatchObject([{ name: "Aurora" }]);
  online = false;
  await sail(7 * MINUTE);
  expect(server.getMetrics().sessions).toEqual([]);
  online = true;
  await sail(20 * SECOND);
  expect(peers()).toMatchObject([{ name: "Aurora" }]);
  expect(peers()[0].lastSeenMs).toBeLessThanOrEqual(10 * SECOND);
});

test("a boat is listed once, by name, right after its address changed", async () => {
  online = false;
  await sail(10 * SECOND);
  boat = { address: "10.9.9.9", port: 2000 };
  online = true;
  await sail(20 * SECOND);
  // The same session: its data tells the server who it is.
  expect(server.getMetrics().sessions).toMatchObject([{ address: "10.9.9.9:2000" }]);
  expect(peers()).toMatchObject([{ name: "Aurora" }]);
  expect(peers()[0].lastSeenMs).toBeLessThanOrEqual(10 * SECOND);
});

test("the introduction is repeated soon, in case it got lost", async () => {
  online = false;
  await sail(10 * SECOND);
  server.stop();
  server = startServer();
  online = true;
  lostHellos = 1;
  await sail(20 * SECOND);
  // The server was restarted meanwhile, so its data does not tell who it is.
  expect(peers()).toMatchObject([{ name: null }]);
  await sail(30 * SECOND);
  expect(peers()).toMatchObject([{ name: "Aurora" }]);
  // Once, and without the help of heartbeats, which can be minutes apart.
  hellos = 0;
  await sail(4 * MINUTE);
  expect(hellos).toBe(0);
});

test("a client that is stopped does not repeat its introduction", async () => {
  online = false;
  await sail(10 * SECOND);
  online = true;
  await sail(10 * SECOND);
  expect(hellos).toBeGreaterThan(0);
  client.stop();
  hellos = 0;
  jest.advanceTimersByTime(2 * MINUTE);
  await settle();
  expect(hellos).toBe(0);
});

test("an answer that arrives after the stop is not followed by an introduction", async () => {
  online = false;
  await sail(10 * SECOND);
  const ack = new PacketBuilder({ protocolVersion: 3, secretKey: SECRET_KEY }).buildACKPacket(
    client.getPacketBuilder().getCurrentSequence() - 1
  );
  client.stop();
  hellos = 0;
  const timers = jest.getTimerCount();
  await client.handleControlPacket(ack, HUB);
  expect(client.getRetransmitQueue().getSize()).toBe(0);
  expect(hellos).toBe(0);
  expect(jest.getTimerCount()).toBe(timers);
});

test("a boat that gets its answers in time does not repeat its introduction", async () => {
  await sail(2 * MINUTE);
  expect(hellos).toBe(0);
});

test("an ACK for something never sent does not count as an answer", async () => {
  online = false;
  await sail(2 * HELLO_AFTER_SILENCE_MS);
  hellos = 0;
  const ack = new PacketBuilder({ protocolVersion: 3, secretKey: SECRET_KEY }).buildACKPacket(
    0x7fffffff
  );
  expect(parser.parseHeader(ack).type).toBe(PacketType.ACK);
  await client.handleControlPacket(ack, HUB);
  expect(hellos).toBe(0);
});
