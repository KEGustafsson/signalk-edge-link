"use strict";

/**
 * A server that does not answer: it has restarted, or it does not know whose packets come from
 * the client's new address. The client says HELLO again after 5 seconds of silence, and sends
 * what was not acknowledged. Real client and server pipelines.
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
const { listLinkPeers } = require("../../lib/routes/link-health");

const SECRET_KEY = "12345678901234567890123456789012";
const HUB = { address: "10.0.0.250", port: 4446 };
const SECOND = 1000;

/** Where the boat is on the network. Null while it has none. */
let place;
/** Where it was before, if what the server sends there still arrives. */
let lastPlace;
let client;
let server;
/** What the server has passed on, over all of its starts. */
let received;
/** The time of each HELLO of the boat, in seconds. */
let hellos;
/** How many of the next ones get lost, and of the next DATA packets. */
let lost;
/** The network drops what is longer. */
let longest;
/** What the boat says about its link. */
let linkStatus;
/** The ACKs that the server has sent. */
let acks;
let inFlight;
let value;

const now = () => performance.now() / SECOND;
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

function pipelineFor(role, options, send) {
  const app = {
    debug: jest.fn(),
    error: jest.fn(),
    // Not what the pipelines report about the link.
    handleMessage: (_id, { updates }) =>
      updates
        .flatMap(({ values = [] }) => values)
        .filter(({ path }) => path === "a.b")
        .forEach((entry) => received.push(entry.value)),
    getSelfPath: (path) => ({ mmsi: "230000011", name: "Aurora" })[path]
  };
  const state = {
    options: { secretKey: SECRET_KEY, protocolVersion: 3, reliability: {}, ...options },
    deltaTimerTime: SECOND,
    instanceId: role === "client" ? "home" : null,
    socketUdp: { send }
  };
  const metricsApi = createMetrics();
  if (role === "client") {
    linkStatus = () => metricsApi.metrics.linkStatus;
  }
  return createPipeline(3, role, app, state, metricsApi);
}

async function startBoat(options = {}) {
  client = pipelineFor(
    "client",
    { udpAddress: HUB.address, udpPort: HUB.port, congestionControl: {}, ...options },
    (packet, _port, _address, done) => {
      const type = packet[3];
      if (type === PacketType.HELLO) {
        hellos.push(now());
      }
      if (place && lost[type] > 0) {
        lost[type]--;
      } else if (place && packet.length <= longest) {
        inFlight.push(server.receivePacket(Buffer.from(packet), SECRET_KEY, { ...place }));
      }
      done?.(null);
    }
  );
  client.startMetricsPublishing();
  await client.sendHello(HUB.address, HUB.port);
}

function startServer() {
  server = pipelineFor("server", { udpPort: HUB.port }, (packet, port, address, done) => {
    if (packet[3] === PacketType.ACK) {
      acks.push(Buffer.from(packet));
    }
    if ([place, lastPlace].some((at) => address === at?.address && port === at.port)) {
      inFlight.push(client.handleControlPacket(Buffer.from(packet), HUB));
    }
    done?.(null);
  });
  server.startACKTimer();
}

/** Let time pass. The boat sends a value each second, unless it is idle. */
async function sail(seconds, { idle = false } = {}) {
  for (let i = 0; i < seconds; i++) {
    if (!idle) {
      const values = [{ path: "a.b", value: ++value }];
      await client.sendDelta(
        [{ context: "vessels.self", updates: [{ values }] }],
        SECRET_KEY,
        HUB.address,
        HUB.port
      );
    }
    await settle();
    // The server acknowledges every 100 ms.
    for (let step = 0; step < 10; step++) {
      jest.advanceTimersByTime(SECOND / 10);
      await settle();
    }
  }
}

const all = () => Array.from({ length: value }, (_, i) => i + 1);
const inOrder = () => [...received].sort((a, b) => a - b);

beforeEach(async () => {
  jest.useFakeTimers({ doNotFake: ["nextTick", "setImmediate", "queueMicrotask"] });
  place = { address: "10.0.0.1", port: 1000 };
  received = [];
  hellos = [];
  lastPlace = null;
  lost = { [PacketType.HELLO]: 0, [PacketType.DATA]: 0 };
  acks = [];
  inFlight = [];
  value = 0;
  longest = Infinity;
  startServer();
  await startBoat();
  await sail(5);
  hellos = [];
});

afterEach(() => {
  client.stop();
  server.stop();
  jest.useRealTimers();
});

test("no value is lost when the server restarts, and none arrives twice", async () => {
  server.stop();
  startServer();
  await sail(4);
  expect(received).toHaveLength(5);
  // The next seconds bring the HELLO, and with it all that waits.
  await sail(4);
  expect(inOrder()).toEqual(all());
  expect(peers()).toMatchObject([{ name: "Aurora" }]);
});

test("nor when the clock of the boat is set back meanwhile", async () => {
  jest.setSystemTime(Date.now() - 3600 * SECOND);
  server.stop();
  startServer();
  await sail(8);
  expect(inOrder()).toEqual(all());
});

test.each([
  ["another port", { address: "10.0.0.1", port: 1001 }],
  ["another address", { address: "10.9.9.9", port: 1000 }]
])("nor when the router gives the boat %s", async (_, next) => {
  place = next;
  await sail(8);
  expect(inOrder()).toEqual(all());
  expect(server.getMetrics().sessions).toMatchObject([
    { address: `${next.address}:${next.port}`, instanceId: "home@10.0.0.1:1000" }
  ]);
  expect(peers()).toMatchObject([{ name: "Aurora" }]);
});

test("nor when the last ACK still arrives where the boat was before", async () => {
  lastPlace = place;
  place = { address: "10.9.9.9", port: 2000 };
  await sail(8);
  expect(inOrder()).toEqual(all());
});

test("nor when somebody repeats that ACK after the server has restarted", async () => {
  const ack = acks.at(-1);
  server.stop();
  startServer();
  for (let i = 0; i < 8; i++) {
    await client.handleControlPacket(ack, HUB);
    await sail(1);
  }
  expect(inOrder()).toEqual(all());
});

test("nor when a packet arrives before the HELLO, and is the last one for now", async () => {
  server.stop();
  startServer();
  await sail(1);
  await client.sendHello(HUB.address, HUB.port);
  await sail(8, { idle: true });
  expect(inOrder()).toEqual(all());
});

test("nor when a packet gets lost just before an outage", async () => {
  lost[PacketType.DATA] = 1;
  await sail(2);
  const { ...here } = place;
  place = null;
  await sail(10);
  place = here;
  await sail(10);
  expect(inOrder()).toEqual(all());
});

test("nor when the HELLO is too long for the network, because of a filter for fleet data", async () => {
  client.stop();
  longest = 1232;
  const allow = Array.from({ length: 24 }, (_, i) => `environment.sensor${i}.pressure`);
  await startBoat({ fleetSharing: { enabled: true, pathFilter: { allow } } });
  await sail(8);
  expect(inOrder()).toEqual(all());
  // That one got lost. So a shorter one follows, and then the long one again: it can get through,
  // and without it, the boat gets no fleet data.
  expect(hellos.map((time) => Math.round(time - hellos[0]))).toEqual([0, 1, 1]);
});

test("with a forced drain of the queue after five seconds, the boat says HELLO again as well", async () => {
  client.stop();
  await startBoat({ reliability: { forceDrainAfterAckIdle: true, forceDrainAfterMs: 5000 } });
  await sail(5);
  server.stop();
  startServer();
  await sail(8);
  // What was in the queue is gone. All that comes after it arrives.
  received = [];
  await sail(5);
  expect(inOrder()).toEqual(all().slice(-5));
});

// The server remembers a session for five minutes.
test.each([[60], [420]])(
  "after an outage of %d seconds, the server asks for what has changed meanwhile",
  async (seconds) => {
    const asked = jest.fn();
    client.setFullStatusRequestHandler(asked);
    place = null;
    await sail(seconds);
    expect(asked).not.toHaveBeenCalled();
    place = { address: "10.9.9.9", port: 2000 };
    await sail(10);
    expect(asked).toHaveBeenCalledTimes(1);
  }
);

test("a HELLO that gets lost is repeated a second later", async () => {
  server.stop();
  startServer();
  lost[PacketType.HELLO] = 1;
  await sail(8);
  expect(hellos.length).toBeGreaterThan(1);
  expect(hellos[1] - hellos[0]).toBeCloseTo(1);
  expect(inOrder()).toEqual(all());
});

test("after an outage, the server knows the boat within five seconds", async () => {
  place = null;
  await sail(120);
  // In the end once every five seconds.
  const gaps = hellos.slice(1).map((time, i) => time - hellos[i]);
  expect(Math.max(...gaps)).toBeCloseTo(5);
  expect(gaps.slice(-10).map(Math.round)).toEqual(Array(10).fill(5));
  server.stop();
  startServer();
  place = { address: "10.9.9.9", port: 2000 };
  await sail(6);
  expect(peers()).toMatchObject([{ name: "Aurora" }]);
  // What is still in the queue of the boat arrives, in order, and then what is new.
  const [first] = received.slice(5);
  expect(received.slice(5).sort((a, b) => a - b)).toEqual(all().slice(first - 1));
  expect(first).toBeLessThanOrEqual(value - 6 - 15);
});

test("a boat that gets its answers says HELLO only every five minutes", async () => {
  await sail(120);
  expect(hellos).toEqual([]);
});

test("an idle boat waits for nothing, so it is not in a hurry", async () => {
  server.stop();
  startServer();
  await sail(120, { idle: true });
  expect(hellos).toEqual([]);
});

test("a boat that has stopped says nothing any more", async () => {
  place = null;
  await sail(10);
  expect(hellos.length).toBeGreaterThan(0);
  client.stop();
  hellos = [];
  jest.advanceTimersByTime(120 * SECOND);
  await settle();
  expect(hellos).toEqual([]);
});

describe("a server that gets no DATA, but answers", () => {
  // As with a tunnel that only lets small packets through.
  beforeEach(() => {
    lost[PacketType.DATA] = Infinity;
  });

  test("gets no more HELLOs than a silent one", async () => {
    await sail(60);
    expect(hellos.length).toBeGreaterThan(8);
    expect(hellos.length).toBeLessThan(13);
  });

  test("does not make the boat believe that its data arrives", async () => {
    await sail(60);
    expect(linkStatus().state).toBe("silent");
    client.stop();
    await startBoat();
    await sail(60);
    expect(linkStatus().state).toBe("unacknowledged");
  });
});
