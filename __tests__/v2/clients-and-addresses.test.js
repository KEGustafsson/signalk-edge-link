"use strict";

/**
 * Clients and addresses, with real client and server pipelines on a simulated network. A client
 * gets another address, or one that another client had. Or somebody who listens sends copies of
 * what the clients have sent, from the address of a client or from elsewhere.
 *
 * Whatever happens, each value of a client arrives, and arrives once.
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
const SPOT = { address: "10.0.0.1", port: 1000 };
const OTHER_PORT = { address: "10.0.0.1", port: 1001 };
const ELSEWHERE = { address: "10.0.0.2", port: 2000 };
/** Somebody who listens sends copies from here. */
const FAR = { address: "10.0.0.66", port: 6666 };
const SECOND = 1000;
/** Within this time, a client whose packets are not acknowledged has said HELLO again. */
const NOTICES = 6;

/** What Signal K knows about the vessel that each one is on. */
const VESSELS = {
  hub: { mmsi: "230000010", name: "Hub" },
  aurora: { mmsi: "230000011", name: "Aurora" },
  borealis: { mmsi: "230000012", name: "Borealis" },
  cumulus: { mmsi: "230000013", name: "Cumulus" }
};
const vesselOf = (name) =>
  VESSELS[name] ?? { mmsi: `2310${name.replace(/\D/g, "").padStart(5, "0")}`, name };
const contextOf = (name) => `vessels.urn:mrn:imo:mmsi:${vesselOf(name).mmsi}`;

let boats;
let server;
/** What Signal K at the server has got, over all of its starts. */
let passedOn;
/** What the server has sent, and where to. */
let answers;
/** While true, the answers of the server get lost. */
let deaf;
/** Where a copy of each packet comes from before the packet itself. */
let outrun;
let inFlight;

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

const arriveAt = (place, packet) => {
  inFlight.push(server.pipeline.receivePacket(Buffer.from(packet), SECRET_KEY, { ...place }));
};

/** `deltas` gets what the pipeline passes on to its Signal K. */
function pipelineFor(role, options, deltas, vessel, send) {
  const subscribers = [];
  const app = {
    debug: jest.fn(),
    error: jest.fn(),
    handleMessage: (_id, delta) => {
      deltas.push(delta);
      subscribers.forEach((onDelta) => onDelta(delta));
    },
    subscriptionmanager: {
      subscribe: (_what, _unsubscribes, _onError, onDelta) => subscribers.push(onDelta)
    },
    getSelfPath: (path) => vessel[path]
  };
  const { connectionEpoch, ...rest } = options;
  const state = {
    options: { secretKey: SECRET_KEY, protocolVersion: 3, reliability: {}, ...rest },
    deltaTimerTime: SECOND,
    instanceId: role === "client" ? "shore" : null,
    connectionEpoch,
    socketUdp: { send }
  };
  const metricsApi = createMetrics();
  const pipeline = createPipeline(3, role, app, state, metricsApi);
  return { app, metrics: metricsApi.metrics, pipeline };
}

function startServer(options = {}) {
  const send = (packet, port, address, done) => {
    answers.push({ to: `${address}:${port}`, type: packet[3], packet: Buffer.from(packet) });
    const boat = Object.values(boats).find(({ at }) => at?.address === address && at.port === port);
    if (boat && !deaf) {
      inFlight.push(boat.pipeline.handleControlPacket(Buffer.from(packet), HUB));
    }
    done?.(null);
  };
  server = pipelineFor("server", { udpPort: HUB.port, ...options }, passedOn, VESSELS.hub, send);
  server.pipeline.startACKTimer();
}

/** Start the client of a boat at `at`; null while it has no connection. */
async function start(name, epoch, at, options = {}) {
  // Also what its last start has sent, if it has restarted.
  const boat = { at, sent: [], count: boats[name]?.count ?? 0, deltas: [] };
  const send = (packet, _port, _address, done) => {
    boat.sent.push(Buffer.from(packet));
    if (boat.at) {
      if (outrun) {
        arriveAt(outrun, packet);
      }
      arriveAt(boat.at, packet);
    }
    done?.(null);
  };
  const where = { udpAddress: HUB.address, udpPort: HUB.port, congestionControl: {} };
  const all = { ...where, connectionEpoch: epoch, ...options };
  Object.assign(boat, pipelineFor("client", all, boat.deltas, vesselOf(name), send));
  boats[name] = boat;
  boat.pipeline.startMetricsPublishing();
  await boat.pipeline.sendHello(HUB.address, HUB.port);
  await settle();
  return boat;
}

/** The boat is gone, or its client restarts. */
function leave(name) {
  boats[name].at = null;
  boats[name].pipeline.stop();
}

async function pass(seconds) {
  for (let i = 0; i < seconds; i++) {
    jest.advanceTimersByTime(SECOND);
    await settle();
  }
}

async function sendValue(name) {
  const boat = boats[name];
  const values = [{ path: "navigation.log", value: `${name}-${boat.count++}` }];
  const delta = { context: contextOf(name), updates: [{ values }] };
  await boat.pipeline.sendDelta([delta], SECRET_KEY, HUB.address, HUB.port);
  await settle();
}

/** Let time pass while boats send a value each second. */
async function sail(names, seconds, eachSecond = () => {}) {
  for (let i = 0; i < seconds; i++) {
    for (const name of [names].flat()) {
      await sendValue(name);
    }
    eachSecond(i);
    await settle();
    await pass(1);
  }
}

/** The values of a boat among deltas, in the order in which it sent them. */
const valuesOf = (name, deltas = passedOn) =>
  deltas
    .flatMap(({ updates }) => updates)
    .flatMap(({ values = [] }) => values)
    .filter(({ value }) => String(value).startsWith(`${name}-`))
    .map(({ value }) => Number(value.split("-").pop()))
    .sort((a, b) => a - b);

/** Every value of a boat has arrived once, and the boat knows. */
function expectNothingLost(name) {
  const { count, metrics, pipeline } = boats[name];
  expect(valuesOf(name)).toEqual(Array.from({ length: count }, (_, i) => i));
  expect(pipeline.getRetransmitQueue().getSize()).toBe(0);
  expect(metrics.linkStatus.state).toBe("connected");
}

const recorded = (name, type) => boats[name].sent.filter((packet) => packet[3] === type);
const sentTo = ({ address, port }, wanted) =>
  answers.filter(({ to, type }) => to === `${address}:${port}` && type === wanted);
const addresses = () => server.pipeline.getMetrics().sessions.map(({ address }) => address);
const peers = () => listLinkPeers({ pipelineServer: server.pipeline }).map(({ name }) => name);

/** What a boat sends while it has no connection. The server has never had these packets. */
async function unheard(name, epoch, options, seconds = 2) {
  const { sent } = await start(name, epoch, null, options);
  await sail(name, seconds);
  leave(name);
  delete boats[name];
  return sent;
}

beforeEach(() => {
  jest.useFakeTimers({ doNotFake: ["nextTick", "setImmediate", "queueMicrotask"] });
  boats = {};
  passedOn = [];
  answers = [];
  deaf = false;
  outrun = null;
  inFlight = [];
});

afterEach(() => {
  Object.values(boats).forEach(({ pipeline }) => pipeline.stop());
  server.pipeline.stop();
  // Nothing goes on.
  expect(jest.getTimerCount()).toBe(0);
  jest.useRealTimers();
});

describe("a boat", () => {
  beforeEach(() => startServer());

  test("can say the same several times", async () => {
    await start("aurora", 2000, SPOT);
    const entry = { context: contextOf("aurora"), path: "depth", meta: { units: "m" } };
    for (let i = 0; i < 3; i++) {
      await boats.aurora.pipeline.sendHello(HUB.address, HUB.port);
      await boats.aurora.pipeline.sendMetadata(
        [entry],
        "snapshot",
        SECRET_KEY,
        HUB.address,
        HUB.port
      );
      await sail("aurora", 1);
    }
    expect(server.metrics.replayedPackets).toBe(0);
    const described = passedOn.flatMap(({ updates }) => updates).flatMap(({ meta = [] }) => meta);
    expect(described).toHaveLength(3);
    expectNothingLost("aurora");
  });

  test.each([
    ["port", OTHER_PORT],
    ["address", ELSEWHERE]
  ])("goes on when the network gives it another %s, also with copies around", async (_, place) => {
    await start("aurora", 2000, SPOT);
    await sail("aurora", 3);
    boats.aurora.at = place;
    await sail("aurora", NOTICES);
    expect(addresses()).toEqual([`${place.address}:${place.port}`]);
    for (const from of [SPOT, place, FAR]) {
      boats.aurora.sent.forEach((copy) => arriveAt(from, copy));
      await settle();
    }
    await sail("aurora", NOTICES);
    expectNothingLost("aurora");
    expect(addresses()).toEqual([`${place.address}:${place.port}`]);
    expect(peers()).toEqual(["Aurora"]);
  });

  test("goes on when its first HELLO got lost", async () => {
    await start("aurora", 2000, null);
    boats.aurora.at = SPOT;
    await sail("aurora", 4);
    expect(recorded("aurora", PacketType.HELLO)).toHaveLength(2);
    expectNothingLost("aurora");
  });

  test("goes on when the answers get lost for a while", async () => {
    await start("aurora", 2000, SPOT);
    await sail("aurora", 3);
    deaf = true;
    await sail("aurora", 20);
    deaf = false;
    await sail("aurora", NOTICES);
    expectNothingLost("aurora");
  });

  test("goes on when it restarts, wherever it is then", async () => {
    await start("aurora", 1000, SPOT);
    for (const [i, place] of [SPOT, OTHER_PORT, ELSEWHERE, SPOT].entries()) {
      await sail("aurora", 3);
      leave("aurora");
      await start("aurora", 1001 + i, place);
      expect(addresses()).toEqual([`${place.address}:${place.port}`]);
    }
    await sail("aurora", 3);
    expectNothingLost("aurora");
  });
});

describe("boats", () => {
  // The epoch says nothing about others: the boat that comes later can have the lower one.
  test.each([
    ["later", 3000],
    ["earlier", 1000]
  ])("get the address of one that started %s", async (_, epoch) => {
    startServer();
    for (let i = 0; i < 6; i++) {
      await start("aurora", 2000 + i, SPOT);
      await sail("aurora", 3);
      leave("aurora");
      await start("borealis", epoch + i, SPOT);
      await sail("borealis", 3);
      expectNothingLost("borealis");
      leave("borealis");
    }
  });

  test("can swap their addresses, also if they have the same sequence numbers", async () => {
    startServer();
    await start("aurora", 2000, SPOT, { initialSequence: 1000 });
    await start("borealis", 1000, ELSEWHERE, { initialSequence: 1000 });
    await sail(["aurora", "borealis"], 3);
    // Neither knows. They notice the silence, one after the other.
    boats.aurora.at = ELSEWHERE;
    boats.borealis.at = SPOT;
    await sail(["aurora", "borealis"], 2 * NOTICES);
    expectNothingLost("aurora");
    expectNothingLost("borealis");
    expect(addresses().sort()).toEqual(["10.0.0.1:1000", "10.0.0.2:2000"]);
  });

  test("are not disturbed by what the last one at their address has sent", async () => {
    startServer();
    await start("aurora", 2000, SPOT);
    await sail("aurora", 2);
    boats.aurora.at = null;
    await sail("aurora", 2);
    const late = boats.aurora.sent;
    leave("aurora");
    await start("borealis", 3000, SPOT);
    await sail("borealis", 5, (i) => late[late.length - 1 - i] && arriveAt(SPOT, late.at(-1 - i)));
    expectNothingLost("borealis");
    expect(boats.borealis.metrics.retransmissions ?? 0).toBe(0);
  });

  test("all go on when the server restarts, many of them behind one router", async () => {
    startServer();
    const names = Array.from({ length: 20 }, (_, i) => `boat${i}`);
    for (const [i, name] of names.entries()) {
      await start(name, 1000 + i, { ...SPOT, port: 5000 + i });
    }
    await sail(names, 2);
    server.pipeline.stop();
    startServer();
    await sail(names, NOTICES);
    names.forEach(expectNothingLost);
    expect(addresses()).toHaveLength(20);
  });
});

describe("somebody who sends copies", () => {
  test("stops nothing with them, and those that have arrived count for nothing", async () => {
    startServer();
    const copies = [];
    // Of the boat itself, from the same address and others.
    for (let i = 0; i < 6; i++) {
      await start("aurora", 1000 + i, i % 2 ? SPOT : { ...SPOT, port: 3000 + i });
      await sail("aurora", 2);
      copies.push(...boats.aurora.sent);
      leave("aurora");
    }
    // Of another one that is on its way.
    await start("borealis", 3000, ELSEWHERE);
    await sail("borealis", 5);
    copies.push(...boats.borealis.sent);
    // And some that the server never got.
    for (let i = 0; i < 6; i++) {
      copies.push(...(await unheard("cumulus", 4000 + i)));
    }
    await start("aurora", 2000, SPOT);
    await sail(["aurora", "borealis"], 40, (i) => {
      const some = copies.filter((_copy, n) => n % 7 === i % 7);
      [...some, ...boats.aurora.sent.slice(-3)].forEach((copy) => arriveAt(SPOT, copy));
    });
    expectNothingLost("aurora");
    expectNothingLost("borealis");
  });

  test("cannot get the answers where the boat was before", async () => {
    startServer();
    await start("aurora", 2000, SPOT);
    await sail("aurora", 3);
    const copies = [...boats.aurora.sent];
    boats.aurora.at = ELSEWHERE;
    await sail("aurora", NOTICES);
    answers = [];
    await sail("aurora", 4, () => copies.forEach((copy) => arriveAt(SPOT, copy)));
    expect(answers.filter(({ to }) => to === "10.0.0.1:1000")).toEqual([]);
    expectNothingLost("aurora");
  });

  test("gets them only while they are faster than the boat, and learns nothing by it", async () => {
    startServer();
    outrun = FAR;
    await start("aurora", 2000, SPOT);
    await sail("aurora", 10);
    expect(sentTo(FAR, PacketType.ACK).length).toBeGreaterThan(0);
    // The boat only does not know that its values have arrived.
    expect(valuesOf("aurora")).toHaveLength(10);
    outrun = null;
    await sail("aurora", NOTICES);
    expectNothingLost("aurora");
    expect(addresses()).toEqual(["10.0.0.1:1000"]);
  });

  test("shows a wrong boat until the next packet of the right one at most", async () => {
    startServer();
    await start("aurora", 2000, SPOT);
    await sail("aurora", 3);
    const [hello] = await unheard("cumulus", 4000);
    arriveAt(SPOT, hello);
    await settle();
    expect(peers()[0]).toBe("Cumulus");
    await pass(1);
    await sail("aurora", 1);
    expect(peers()[0]).toBe("Aurora");
    expectNothingLost("aurora");
  });
});

describe("the fleet", () => {
  const fleet = { fleetSharing: { enabled: true } };
  const fleetDataTo = (place) => sentTo(place, PacketType.FLEET_DATA);
  const newest = (name, at) => valuesOf(name, boats[at].deltas).pop();
  /** Both boats get what the other one sends, soon. */
  async function expectBothGetIt() {
    await sail(["aurora", "borealis"], 3);
    expect(newest("aurora", "borealis")).toBeGreaterThanOrEqual(boats.aurora.count - 3);
    expect(newest("borealis", "aurora")).toBeGreaterThanOrEqual(boats.borealis.count - 3);
    expect(server.metrics.fleet).toMatchObject({ members: 2, originDrops: 0 });
  }

  beforeEach(async () => {
    startServer(fleet);
    await start("borealis", 3000, ELSEWHERE, fleet);
    await start("aurora", 2000, SPOT, fleet);
    await expectBothGetIt();
  });

  test("goes on when the network gives a boat another port", async () => {
    boats.aurora.at = OTHER_PORT;
    await sail(["aurora", "borealis"], NOTICES);
    await expectBothGetIt();
    expectNothingLost("aurora");
    answers = [];
    await sail("borealis", 2);
    expect(fleetDataTo(SPOT)).toEqual([]);
  });

  test("goes on when a boat restarts at another port and its first HELLO gets lost", async () => {
    leave("aurora");
    await start("aurora", 2001, null, fleet);
    boats.aurora.at = OTHER_PORT;
    await sail("aurora", 4);
    expectNothingLost("aurora");
    await expectBothGetIt();
  });

  test("goes on when the server restarts", async () => {
    server.pipeline.stop();
    startServer(fleet);
    await sail(["aurora", "borealis"], NOTICES);
    await expectBothGetIt();
    expectNothingLost("aurora");
    expectNothingLost("borealis");
  });

  test("goes on for boats that send nothing, also with their clocks set back", async () => {
    server.pipeline.stop();
    startServer(fleet);
    jest.setSystemTime(Date.now() - 3600 * SECOND);
    // They ask again when they have got nothing for a minute.
    await pass(65);
    expect(server.metrics.fleet.members).toBe(2);
    await expectBothGetIt();
  });

  test.each([
    ["at its address", SPOT, 0],
    ["at another port", OTHER_PORT, 0],
    ["with its clock set back", OTHER_PORT, 3600]
  ])("ends for a boat that restarts without it %s", async (_, place, behind) => {
    const before = boats.aurora.count;
    leave("aurora");
    const now = Date.now();
    jest.setSystemTime(now - behind * SECOND);
    await start("aurora", 2001, place);
    jest.setSystemTime(now);
    answers = [];
    await sail(["aurora", "borealis"], 5);
    // The server takes its data, and passes nothing on in either direction.
    expectNothingLost("aurora");
    expect([...fleetDataTo(SPOT), ...fleetDataTo(place)]).toEqual([]);
    expect(newest("aurora", "borealis")).toBeLessThan(before);
    expect(server.metrics.fleet.members).toBe(1);
  });

  test("sends nothing for a boat to the one that has its address now", async () => {
    deaf = true;
    await sail("borealis", 2);
    deaf = false;
    const { packet } = fleetDataTo(SPOT).pop();
    // What the boat says about the lost packet comes when it has left.
    const nak = boats.aurora.pipeline
      .getPacketBuilder()
      .buildFleetNakPacket(packet.readUInt32BE(15), [packet.readUInt32BE(5)]);
    leave("aurora");
    await start("cumulus", 4000, SPOT);
    answers = [];
    arriveAt(SPOT, nak);
    await sail("borealis", 3);
    expect(fleetDataTo(SPOT)).toEqual([]);
  });

  test("goes on whatever recorded HELLOs come from the address of a boat", async () => {
    const hellos = [];
    for (let i = 0; i < 300; i++) {
      hellos.push((await unheard("cumulus", 1000 + i, fleet, 0))[0]);
    }
    for (let i = 0; i < hellos.length; i += 60) {
      hellos.slice(i, i + 60).forEach((hello) => arriveAt(SPOT, hello));
      await settle();
      expect(addresses().length).toBeLessThanOrEqual(3);
      await sail(["aurora", "borealis"], 1);
    }
    await sail(["aurora", "borealis"], 2 * NOTICES);
    expectNothingLost("aurora");
    expectNothingLost("borealis");
    // The boat asks again when it has got nothing for a minute.
    await pass(65);
    expect(newest("borealis", "aurora")).toBe(boats.borealis.count - 1);
  });
});
