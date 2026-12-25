"use strict";

/**
 * The clocks are set back by an hour while clients and a server are connected.
 * Nothing may wait until they have caught up. Real client and server pipelines.
 */

// The time is simulated, so it does not wait for what another thread does.
jest.mock("zlib", () => {
  const zlib = jest.requireActual("zlib");
  return {
    ...zlib,
    brotliCompress: (data, options, done) =>
      setImmediate(done, null, zlib.brotliCompressSync(data, options))
  };
});

const createMetrics = require("../../lib/metrics");
const { PacketType } = require("../../lib/packet");
const { createPipeline } = require("../../lib/pipeline-factory");

const SECRET_KEY = "12345678901234567890123456789012";
const HUB = { address: "10.0.0.250", port: 4446 };
const HOUR = 3600_000;
/** More than one side takes in a second. */
const MANY = 250;

const VESSELS = {
  hub: { mmsi: "230000010", name: "Hub" },
  aurora: { mmsi: "230000011", name: "Aurora" },
  borealis: { mmsi: "230000012", name: "Borealis" }
};

let boats;
let server;
let inFlight;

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

function pipelineFor(role, vessel, options, send) {
  const subscribers = [];
  const app = {
    debug: jest.fn(),
    error: jest.fn(),
    handleMessage: jest.fn((_id, delta) => subscribers.forEach((onDelta) => onDelta(delta))),
    subscriptionmanager: {
      subscribe: (_what, _unsubscribes, _onError, onDelta) => subscribers.push(onDelta)
    },
    getSelfPath: (path) => VESSELS[vessel][path]
  };
  const metricsApi = createMetrics();
  const { connectionEpoch, ...rest } = options;
  const state = {
    options: {
      secretKey: SECRET_KEY,
      protocolVersion: 3,
      fleetSharing: { enabled: true },
      ...rest
    },
    deltaTimerTime: 1000,
    instanceId: null,
    connectionEpoch,
    socketUdp: {
      send: (packet, port, address, done) => {
        send(Buffer.from(packet), { address, port });
        done?.(null);
      }
    }
  };
  return { app, pipeline: createPipeline(3, role, app, state, metricsApi), sent: 0 };
}

async function start(name, epoch, at) {
  const options = { udpAddress: HUB.address, udpPort: HUB.port, connectionEpoch: epoch };
  const boat = pipelineFor("client", name, options, (packet) => {
    boat.acks += packet[3] === PacketType.FLEET_ACK ? 1 : 0;
    inFlight.push(server.pipeline.receivePacket(packet, SECRET_KEY, at));
  });
  Object.assign(boat, { at, acks: 0 });
  boats[name] = boat;
  await boat.pipeline.sendHello(HUB.address, HUB.port);
  await settle();
}

/** Let time pass while each boat sends a value each second. */
async function sail(seconds) {
  for (let i = 0; i < seconds; i++) {
    for (const [name, boat] of Object.entries(boats)) {
      const values = [{ path: "navigation.log", value: `${name}-${boat.sent++}` }];
      const context = `vessels.urn:mrn:imo:mmsi:${VESSELS[name].mmsi}`;
      const delta = { context, updates: [{ timestamp: new Date().toISOString(), values }] };
      await boat.pipeline.sendDelta([delta], SECRET_KEY, HUB.address, HUB.port);
    }
    await settle();
    jest.advanceTimersByTime(1000);
    await settle();
  }
}

/** How many values of a boat have reached another side. */
const received = (name, at) =>
  at.app.handleMessage.mock.calls
    .flatMap(([, delta]) => delta.updates)
    .flatMap(({ values = [] }) => values)
    .filter(({ value }) => String(value).startsWith(name)).length;

beforeEach(async () => {
  jest.useFakeTimers({ doNotFake: ["nextTick", "setImmediate", "queueMicrotask"] });
  boats = {};
  inFlight = [];
  server = pipelineFor("server", "hub", { udpPort: HUB.port }, (packet, { address }) => {
    const boat = Object.values(boats).find(({ at }) => at.address === address);
    if (boat) {
      inFlight.push(boat.pipeline.handleControlPacket(packet, HUB));
    }
  });
  server.pipeline.startACKTimer();
  await start("aurora", 1000, { address: "10.0.0.1", port: 1000 });
  await start("borealis", 2000, { address: "10.0.0.2", port: 2000 });
  await sail(2);
  jest.setSystemTime(Date.now() - HOUR);
});

afterEach(() => {
  Object.values(boats).forEach(({ pipeline }) => pipeline.stop());
  server.pipeline.stop();
  jest.useRealTimers();
});

test("the data of each boat still reaches the server, and after a minute the other boat", async () => {
  await sail(MANY);
  for (const [name, other] of [
    ["aurora", "borealis"],
    ["borealis", "aurora"]
  ]) {
    expect(received(name, server)).toBe(MANY + 2);
    // For a minute, an older value can be late.
    expect(received(name, boats[other])).toBeGreaterThan(MANY - 60);
    expect(boats[name].acks).toBeGreaterThan(MANY);
  }
});
