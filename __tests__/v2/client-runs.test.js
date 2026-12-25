"use strict";

/**
 * Clients and addresses: a client gets another address or one that another client had,
 * or somebody sends recorded packets, from the address of a client or from elsewhere.
 * Real client and server pipelines; the "network" decides who has an address.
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
const { HELLO_REHANDSHAKE_ACK_IDLE_MS } = require("../../lib/foundation/constants");
const { HEADER_SIZE, PacketType } = require("../../lib/packet");
const { createPipeline } = require("../../lib/pipeline-factory");
const { listLinkPeers } = require("../../lib/routes/link-health");

const SECRET_KEY = "12345678901234567890123456789012";
const HUB = { address: "10.0.0.250", port: 4446 };
const SPOT = { address: "10.0.0.1", port: 1000 };
const ELSEWHERE = { address: "10.0.0.2", port: 2000 };
/** Somebody who listens sends copies from here. */
const FAR = { address: "10.0.0.66", port: 6666 };
const SECOND = 1000;

/** What Signal K knows about the vessel that each one is on. */
const VESSELS = {
  hub: { mmsi: "230000010", name: "Hub" },
  aurora: { mmsi: "230000011", name: "Aurora" },
  borealis: { mmsi: "230000012", name: "Borealis" },
  cumulus: { mmsi: "230000013", name: "Cumulus" },
  // The second client on the first boat.
  spare: { mmsi: "230000011", name: "Aurora" }
};

let boats;
let inFlight;
let server;
/** While true, the answers of the server get lost. */
let deaf;
/** An address that a copy of each packet of the boats comes from before the packet itself. */
let outrun;
/** While true, the HELLOs of the boats get lost. Clients before 4.1 say only one. */
let mute;
/** While true, the socket of the server never ends sending fleet data. */
let stuck;
/** What the server sent, and where to. */
let answers;
/** How many ACKs came to a boat that has not sent what they acknowledge, and may. */
let foreignAcks;
let allowedForeignAcks;
/** For tests with two runs that have nearly the same sequences, so one can take the other's. */
const NEAR_SEQUENCES = 3;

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

function pipelineFor(role, options, send, vessel = {}) {
  const subscribers = [];
  const app = {
    debug: jest.fn(),
    error: jest.fn(),
    handleMessage: jest.fn((_id, delta) => subscribers.forEach((onDelta) => onDelta(delta))),
    subscriptionmanager: {
      subscribe: (_what, _unsubscribes, _onError, onDelta) => subscribers.push(onDelta)
    },
    getSelfPath: (path) => vessel[path]
  };
  const metricsApi = createMetrics();
  const { instanceId = null, connectionEpoch, ...rest } = options;
  const state = {
    options: { secretKey: SECRET_KEY, protocolVersion: 3, reliability: {}, ...rest },
    deltaTimerTime: SECOND,
    instanceId,
    connectionEpoch,
    socketUdp: { send }
  };
  const pipeline = createPipeline(3, role, app, state, metricsApi);
  return { app, metrics: metricsApi.metrics, pipeline };
}

/** Whether a boat has sent what the server acknowledges, or is about to. */
function isOwnAck({ pipeline, first }, packet) {
  const sent = pipeline.getPacketBuilder().getCurrentSequence() - first;
  return (packet.readUInt32BE(15) + 1 - first) >>> 0 <= sent >>> 0;
}

const arriveAt = (address, packet) => {
  inFlight.push(server.pipeline.receivePacket(Buffer.from(packet), SECRET_KEY, { ...address }));
};

function startServer(options = {}) {
  server = pipelineFor(
    "server",
    { udpPort: HUB.port, ...options },
    (packet, port, address, done) => {
      answers.push({ to: `${address}:${port}`, type: packet[3], packet: Buffer.from(packet) });
      const boat = Object.values(boats).find(
        ({ at }) => at && at.address === address && at.port === port
      );
      if (boat && packet[3] === PacketType.ACK && !isOwnAck(boat, packet)) {
        foreignAcks++;
      }
      if (boat && !deaf) {
        inFlight.push(boat.pipeline.handleControlPacket(Buffer.from(packet), HUB));
      }
      if (!stuck || packet[3] !== PacketType.FLEET_DATA) {
        done?.(null);
      }
    },
    VESSELS.hub
  );
  server.pipeline.startACKTimer();
}

/** Start a boat's client at `at`. It records what it sends, like someone who listens. */
async function start(name, epoch, at, options = {}) {
  const boat = { at, sent: [], count: 0 };
  Object.assign(
    boat,
    pipelineFor(
      "client",
      {
        udpAddress: HUB.address,
        udpPort: HUB.port,
        congestionControl: {},
        instanceId: "shore",
        connectionEpoch: epoch,
        ...options
      },
      (packet, _port, _address, done) => {
        boat.sent.push(Buffer.from(packet));
        const isLost = packet[3] === PacketType.DATA && packet.readUInt32BE(5) === boat.loses;
        if (isLost || (mute && packet[3] === PacketType.HELLO)) {
          done?.(null);
          return;
        }
        if (outrun) {
          arriveAt(outrun, packet);
        }
        if (boat.at) {
          arriveAt(boat.at, packet);
        }
        done?.(null);
      },
      options.anonymous ? undefined : VESSELS[name]
    )
  );
  boats[name] = boat;
  const builder = boat.pipeline.getPacketBuilder();
  boat.first = builder.getCurrentSequence();
  if (options.clockBehind) {
    const { buildHelloPacket } = builder;
    builder.buildHelloPacket = (...args) => {
      const time = Date.now() - options.clockBehind * SECOND;
      const clock = jest.spyOn(Date, "now").mockReturnValue(time);
      const packet = buildHelloPacket.apply(builder, args);
      clock.mockRestore();
      return packet;
    };
  }
  boat.pipeline.startMetricsPublishing();
  await boat.pipeline.sendHello(HUB.address, HUB.port);
  await settle();
  return boat;
}

function leave(name) {
  boats[name].at = null;
  boats[name].pipeline.stop();
}

/** Let time pass. */
async function pass(seconds) {
  for (let i = 0; i < seconds; i++) {
    jest.advanceTimersByTime(SECOND);
    await settle();
  }
}

function sendValue(name) {
  const { count, pipeline } = boats[name];
  boats[name].count++;
  const values = [{ path: "navigation.log", value: `${name}-${count}` }];
  const context = `vessels.urn:mrn:imo:mmsi:${VESSELS[name].mmsi}`;
  const delta = { context, updates: [{ values }] };
  return pipeline.sendDelta([delta], SECRET_KEY, HUB.address, HUB.port);
}

/** Send a value that can be the same as the last one, and let a second pass. */
async function sendState(name, state) {
  const values = [{ path: "navigation.state", value: `${name}-${state}` }];
  const context = `vessels.urn:mrn:imo:mmsi:${VESSELS[name].mmsi}`;
  const delta = { context, updates: [{ values }] };
  await boats[name].pipeline.sendDelta([delta], SECRET_KEY, HUB.address, HUB.port);
  await settle();
  await pass(1);
}

/** Let time pass while the boat sends a value each second. Returns how many it sent. */
async function sail(name, seconds, eachSecond = () => {}) {
  for (let i = 0; i < seconds; i++) {
    await sendValue(name);
    eachSecond(i);
    await settle();
    await pass(1);
  }
  return seconds;
}

/** The boat's values that reached the server, or another boat through it, in order. */
const received = (name, at = server) =>
  at.app.handleMessage.mock.calls
    .flatMap(([, delta]) => delta.updates)
    .flatMap(({ values = [] }) => values.map(({ value }) => value))
    .filter((value) => String(value).startsWith(name));

/** Send metadata of these paths, each in a packet of its own. Returns the paths. */
async function describePaths(name, paths, units = "m", context = "vessels.self") {
  for (const path of paths) {
    const entry = { context, path, meta: { units } };
    const { pipeline } = boats[name];
    await pipeline.sendMetadata([entry], "snapshot", SECRET_KEY, HUB.address, HUB.port);
    await settle();
  }
  return paths;
}

/** The paths whose metadata reached the server, in order, and the last units of one. */
const metadata = () =>
  server.app.handleMessage.mock.calls
    .flatMap(([, delta]) => delta.updates)
    .flatMap(({ meta = [] }) => meta);
const described = () => metadata().map(({ path }) => path);
const unitsOf = (path) =>
  metadata()
    .filter((entry) => entry.path === path)
    .pop()?.value.units;

/** Let time pass until a boat has got the newest value of another one through the fleet. */
async function fleetDelivers(name, to) {
  const newest = `${name}-${boats[name].count - 1}`;
  const last = () => received(name, boats[to]).pop();
  for (let i = 0; i < 60 && last() !== newest; i++) {
    await pass(1);
  }
  expect(last()).toBe(newest);
}

const recorded = (name, type) => boats[name].sent.filter((packet) => packet[3] === type);
const peers = () => listLinkPeers({ pipelineServer: server.pipeline }).map(({ name }) => name);

/** Whether the server has sent such a packet to a place. */
const isSentTo = ({ address, port }, wanted) =>
  answers.some(({ to, type }) => to === `${address}:${port}` && type === wanted);

/** Where the server has asked for the full state. */
const askedAt = () =>
  answers.filter(({ type }) => type === PacketType.FULL_STATUS_REQUEST).map(({ to }) => to);

/** Where the server sends to the boats that are there. */
const addresses = () => server.pipeline.getMetrics().sessions.map(({ address }) => address);

/** The DATA that the server expects next from an address, and that a boat sends next. */
const expectedFrom = ({ address, port }) =>
  server.pipeline.getMetrics().sessions.find((s) => s.address === `${address}:${port}`).expectedSeq;
const nextOf = (name) => boats[name].pipeline.getPacketBuilder().getCurrentSequence();

/** What a boat sends while the server cannot hear it. For the server these are no copies. */
async function unheard(name, epoch, options, seconds = 2) {
  const { sent } = await start(name, epoch, null, options);
  await sail(name, seconds);
  leave(name);
  return sent;
}

beforeEach(() => {
  jest.useFakeTimers({ doNotFake: ["nextTick", "setImmediate", "queueMicrotask"] });
  boats = {};
  inFlight = [];
  answers = [];
  foreignAcks = 0;
  allowedForeignAcks = 0;
  deaf = false;
  outrun = null;
  mute = false;
  stuck = false;
});

afterEach(() => {
  Object.values(boats).forEach(({ pipeline }) => pipeline.stop());
  server.pipeline.stop();
  // Not even for a run that is not in use.
  expect(jest.getTimerCount()).toBe(0);
  // Clients before 4.5 drop what has not arrived then.
  expect(foreignAcks).toBeLessThanOrEqual(allowedForeignAcks);
  jest.useRealTimers();
});

const PROTECTION = [
  ["", {}],
  [" with epoch-bound packets", { epochBoundAuth: true }]
];
/** With the vessel in the HELLO, and as clients up to 4.5 send it. */
const VERSIONS = [
  ["", {}],
  [" that do not say which boat they are on", { anonymous: true }]
];
const CASES = PROTECTION.flatMap(([how, protection]) =>
  VERSIONS.map(([who, version]) => [`${who}${how}`, { ...protection, ...version }])
);

describe.each(CASES)("clients%s", (_, options) => {
  beforeEach(() => startServer(options));

  test("what a boat repeats is no copy", async () => {
    await start("aurora", 2000, SPOT, options);
    for (let i = 0; i < 3; i++) {
      await boats.aurora.pipeline.sendHello(HUB.address, HUB.port);
      await describePaths("aurora", ["depth"]);
      await sail("aurora", 1);
    }
    expect(server.metrics.replayedPackets ?? 0).toBe(0);
    expect(described()).toEqual(["depth", "depth", "depth"]);
    expect(received("aurora")).toHaveLength(3);
  });

  // Its number of the start says nothing: the boat that comes later can have the lower one.
  test.each([
    ["later", 3000],
    ["earlier", 1000]
  ])("a boat started %s gets the address of another one", async (_when, epoch) => {
    // The sequences start at random numbers.
    for (let run = 0; run < 6; run++) {
      await start("aurora", 2000 + run, SPOT, options);
      await sail("aurora", 3);
      leave("aurora");
      await start("borealis", epoch + run, SPOT, options);
      const before = received("borealis").length;
      const sent = await sail("borealis", 5);
      expect(received("borealis")).toHaveLength(before + sent);
      leave("borealis");
    }
  });

  test("recorded packets stop nothing, and those that arrived count once", async () => {
    const copies = [];
    // Of the boat itself, from the same address and others.
    for (let run = 0; run < 6; run++) {
      await start("aurora", 1000 + run, run % 2 ? SPOT : { ...SPOT, port: 3000 + run }, options);
      await sail("aurora", 2);
      copies.push(...boats.aurora.sent);
      leave("aurora");
    }
    // Of another one that is on its way.
    await start("borealis", 3000, ELSEWHERE, options);
    await sail("borealis", 5);
    copies.push(...boats.borealis.sent);
    // And some that the server never got.
    for (let run = 0; run < 6; run++) {
      copies.push(...(await unheard("cumulus", 4000 + run, options)));
    }
    const past = received("aurora").length;
    await start("aurora", 2000, SPOT, options);
    boats.aurora.count = 100;
    const sent = await sail("aurora", 40, (i) => {
      const some = copies.filter((_copy, n) => n % 7 === i % 7);
      [...some, ...boats.aurora.sent.slice(-3)].forEach((copy) => arriveAt(SPOT, copy));
    });
    expect(received("aurora")).toHaveLength(past + sent);
    expect(received("aurora").slice(past)).toEqual(
      Array.from({ length: sent }, (_value, i) => `aurora-${100 + i}`)
    );
    expect(boats.aurora.metrics.linkStatus.state).toBe("connected");
    expect(received("borealis")).toHaveLength(5);
  });

  test.each([
    ["port", { ...SPOT, port: 1001 }, false],
    ["address", ELSEWHERE, true]
  ])("nothing is lost when the network gives the boat another %s", async (_, place, isAnswered) => {
    await start("aurora", 2000, SPOT, options);
    await sail("aurora", 3);
    const [name] = peers();
    boats.aurora.at = place;
    answers = [];
    await sail("aurora", 5);
    expect(received("aurora")).toHaveLength(8);
    // Else it says hello again, and gets the answers there.
    expect(isSentTo(place, PacketType.ACK)).toBe(isAnswered);
    await sail("aurora", HELLO_REHANDSHAKE_ACK_IDLE_MS / SECOND);
    expect(boats.aurora.metrics.linkStatus.state).toBe("connected");
    expect(boats.aurora.metrics.queueDepth).toBe(0);
    expect(peers()).toEqual([name]);
    // What it sent from there counts once as well.
    boats.aurora.sent.forEach((copy) => [SPOT, place].forEach((from) => arriveAt(from, copy)));
    await settle();
    expect(received("aurora")).toHaveLength(boats.aurora.count);
  });

  test("a boat's first HELLO comes again if it got lost, also behind the same router", async () => {
    await start("aurora", 2000, SPOT, options);
    await start("borealis", 3000, null, options);
    boats.borealis.at = { ...SPOT, port: 1001 };
    await sail("borealis", 4);
    expect(recorded("borealis", PacketType.HELLO)).toHaveLength(2);
    // A bound packet from before it cannot be verified.
    expect(received("borealis").slice(-3)).toEqual([1, 2, 3].map((i) => `borealis-${i}`));
    expect(boats.borealis.metrics.queueDepth).toBe(0);
  });

  test("the server goes on where the boat is, though copies come from where it was", async () => {
    await start("aurora", 2000, SPOT, options);
    await sail("aurora", 3);
    const copies = [...boats.aurora.sent];
    boats.aurora.at = ELSEWHERE;
    await boats.aurora.pipeline.sendHello(HUB.address, HUB.port);
    await sail("aurora", 4, () => copies.forEach((copy) => arriveAt(SPOT, copy)));
    expect(addresses()).toEqual(["10.0.0.2:2000"]);
    expect(received("aurora")).toHaveLength(7);
  });

  test("nothing is lost when copies from elsewhere are faster than the boat itself", async () => {
    await start("aurora", 2000, SPOT, options);
    outrun = FAR;
    await sail("aurora", 10);
    expect(received("aurora")).toHaveLength(10);
    // The server goes on answering where the boat is.
    expect(addresses()).toEqual(["10.0.0.1:1000"]);
    expect(boats.aurora.metrics.linkStatus.state).toBe("connected");
    expect(boats.aurora.metrics.retransmissions ?? 0).toBe(0);
    // When that is so from its first HELLO on, it does as soon as a packet is not outrun.
    await start("borealis", 3000, ELSEWHERE, options);
    await sail("borealis", 3);
    outrun = null;
    await sail("borealis", 3);
    expect(received("borealis")).toHaveLength(6);
    expect(boats.borealis.metrics.queueDepth).toBe(0);
    expect(boats.borealis.metrics.linkStatus.state).toBe("connected");
  });

  test("the address changes hands and back while both boats are on their way", async () => {
    await start("aurora", 2000, SPOT, options);
    await sail("aurora", 3);
    await start("borealis", 1000, ELSEWHERE, options);
    await sail("borealis", 3);
    // The mobile network swaps them. Neither knows; they notice the silence.
    boats.aurora.at = ELSEWHERE;
    boats.borealis.at = SPOT;
    const wait = HELLO_REHANDSHAKE_ACK_IDLE_MS / SECOND + 5;
    for (let i = 0; i < wait; i++) {
      await sail("aurora", 1);
      await sail("borealis", 1);
    }
    const before = [received("aurora").length, received("borealis").length];
    await sail("aurora", 5);
    await sail("borealis", 5);
    expect([received("aurora").length, received("borealis").length]).toEqual([
      before[0] + 5,
      before[1] + 5
    ]);
  });
});

describe("when the network gives an address to another boat", () => {
  beforeEach(() => startServer());

  test("its first HELLO can get lost", async () => {
    await start("aurora", 3000, SPOT);
    await sail("aurora", 3);
    leave("aurora");
    await start("borealis", 1000, null);
    boats.borealis.at = SPOT;
    await sendValue("borealis");
    await settle();
    // Its data does not count as that of the last boat.
    expect(peers()).toEqual([null, "Aurora"]);
    // It says hello again every five minutes, if it gets answers meanwhile.
    boats.borealis.pipeline.startHeartbeat(HUB.address, HUB.port, { heartbeatInterval: 25_000 });
    await sail("borealis", 5 * 60 + 25);
    expect(peers()).toContain("Borealis");
    expect(received("borealis")).toHaveLength(boats.borealis.count);
    expect(server.metrics.naksSent).toBe(0);
  });

  test("its first HELLO can get lost while the last boat goes on sending from elsewhere", async () => {
    await start("aurora", 2000, SPOT);
    await sail("aurora", 3);
    boats.aurora.at = ELSEWHERE;
    await sail("aurora", 1);
    await start("borealis", 3000, null);
    boats.borealis.at = SPOT;
    for (let i = 0; i < 20; i++) {
      await sendValue("aurora");
      await sail("borealis", 1);
    }
    expect([received("aurora").length, received("borealis").length]).toEqual([24, 20]);
  });

  test("it can be a boat with a version before 3.0, whose HELLO names no run", async () => {
    await start("aurora", 3000, SPOT);
    await sail("aurora", 3);
    const old = recorded("aurora", PacketType.DATA);
    leave("aurora");
    // Such a client counts from 0 at every start. This one has been sending for a while.
    await start("borealis", 0, SPOT, { initialSequence: 5000 });
    await sail("borealis", 5);
    expect(received("borealis")).toHaveLength(5);
    // Nor can it be used to replay what the last boat sent.
    old.forEach((packet) => arriveAt(SPOT, packet));
    await settle();
    expect(received("aurora")).toHaveLength(3);
    await sail("borealis", 5);
    expect(received("borealis")).toHaveLength(10);
    // It does not say either that it restarted.
    const paths = await describePaths("borealis", ["first", "second"]);
    leave("borealis");
    await start("borealis", 0, SPOT, { initialSequence: 0 });
    paths.push(...(await describePaths("borealis", ["third"])));
    expect(described()).toEqual(paths);
    const before = received("borealis").length;
    await sail("borealis", 5);
    expect(received("borealis")).toHaveLength(before + 5);
  });

  test("boats with such a version can have the same numbers", async () => {
    const options = { initialSequence: 0 };
    await start("cumulus", 0, { address: "10.0.0.3", port: 3000 }, options);
    await sail("cumulus", 13);
    await start("aurora", 0, SPOT, options);
    await sail("aurora", 5);
    // Its HELLO gets lost, and what it sent until the other one is behind.
    await start("borealis", 0, null, options);
    await sail("borealis", 5);
    boats.borealis.at = ELSEWHERE;
    await sail("borealis", 8);
    await sail("aurora", 3);
    expect([received("aurora").length, received("borealis").length]).toEqual([8, 8]);
    expect(addresses().sort()).toEqual(["10.0.0.1:1000", "10.0.0.2:2000", "10.0.0.3:3000"]);
  });

  test("a copy does not stand for a new packet of such a boat with the same number", async () => {
    const options = { initialSequence: 0 };
    await start("borealis", 0, ELSEWHERE, options);
    await sail("borealis", 5);
    const copies = recorded("borealis", PacketType.DATA).slice(2);
    leave("borealis");
    await start("borealis", 0, SPOT, options);
    await sail("borealis", 5, (i) => i === 0 && copies.forEach((copy) => arriveAt(SPOT, copy)));
    expect(received("borealis")).toHaveLength(10);
  });

  test.each([
    ["", {}],
    [", in a fleet", { fleetSharing: { enabled: true } }]
  ])("it gets its ACKs, though the last boat's heartbeats still come%s", async (_, fleet) => {
    server.pipeline.stop();
    startServer(fleet);
    await start("aurora", 3000, SPOT, fleet);
    await sail("aurora", 2);
    const heartbeat = boats.aurora.pipeline.getPacketBuilder().buildHeartbeatPacket();
    leave("aurora");
    await pass(16);
    await start("borealis", 1000, SPOT, { ...fleet, clockBehind: 3600 });
    answers = [];
    await sail("borealis", 140, () => arriveAt(SPOT, heartbeat));
    // Its clock is behind, so the HELLO of the last boat seems to be the later one.
    expect(isSentTo(SPOT, PacketType.ACK)).toBe(false);
    await sail("borealis", 20, () => arriveAt(SPOT, heartbeat));
    expect(isSentTo(SPOT, PacketType.ACK)).toBe(true);
    expect(received("borealis")).toHaveLength(160);
  });

  test("the boats that had it take no session from others behind the same IP address", async () => {
    await start("borealis", 5000, { ...SPOT, port: 1001 });
    for (let run = 0; run < 10; run++) {
      await start("aurora", 1000 + run, SPOT);
      await sail("aurora", 2);
      leave("aurora");
    }
    expect(addresses()).toEqual(["10.0.0.1:1001", "10.0.0.1:1000"]);
    await pass(6 * 60);
    expect(addresses()).toEqual([]);
  });

  test("boats behind one IP address do not take their sessions from each other", async () => {
    for (let run = 0; run < 7; run++) {
      const place = { ...SPOT, port: 1000 + run };
      await start("aurora", 1000 + run, place);
      await sail("aurora", 4);
      expect(expectedFrom(place)).toBe(nextOf("aurora"));
      leave("aurora");
    }
    expect(addresses()).toEqual(Array.from({ length: 7 }, (_, run) => `10.0.0.1:${1000 + run}`));
  });

  test("the server takes nothing of a boat there that it does not know before its HELLO", async () => {
    await start("aurora", 2000, SPOT);
    await start("borealis", 3000, null);
    boats.borealis.at = { ...SPOT, port: 1001 };
    await describePaths("borealis", ["depth"]);
    await sendValue("borealis");
    await settle();
    expect(described()).toEqual([]);
    expect(received("borealis")).toEqual([]);
    expect(addresses()).toEqual(["10.0.0.1:1000"]);
    await boats.borealis.pipeline.sendHello(HUB.address, HUB.port);
    await describePaths("borealis", ["speed"]);
    await sail("borealis", 1);
    expect(described()).toEqual(["speed"]);
    expect(received("borealis")).toEqual(["borealis-1"]);
  });

  test.each([
    ["", 0, true],
    [", also if its clock is behind", 3600, true],
    [", also if its clock is behind and it has no fleet sharing", 3600, false]
  ])("it does not get the last boat's fleet data%s", async (_, clockBehind, isMember) => {
    const fleet = { fleetSharing: { enabled: true } };
    server.pipeline.stop();
    startServer(fleet);
    await start("aurora", 3000, SPOT, fleet);
    await start("cumulus", 4000, ELSEWHERE, fleet);
    await sail("cumulus", 2);
    await fleetDelivers("cumulus", "aurora");
    leave("aurora");
    await pass(1);
    await start("borealis", 1000, SPOT, { ...(isMember && fleet), clockBehind });
    // Without fleet sharing, it takes until nothing has come from the last boat for 15 seconds.
    await sail("borealis", isMember ? 1 : 17);
    answers = [];
    await sail("cumulus", 30);
    if (isMember) {
      await fleetDelivers("cumulus", "borealis");
      expect(boats.borealis.metrics.fleet.rejectedPackets).toBe(0);
    }
    // It does not go there again either when the boat moves on.
    boats.borealis.at = FAR;
    await boats.borealis.pipeline.sendHello(HUB.address, HUB.port);
    await sail("cumulus", 1);
    answers = isMember ? [] : answers;
    await sail("cumulus", 10);
    expect(isSentTo(SPOT, PacketType.FLEET_DATA)).toBe(false);
  });

  test("nor more than single packets of it as long as its client has not confirmed its own stream", async () => {
    const fleet = { fleetSharing: { enabled: true } };
    const streams = () =>
      answers
        .filter(({ to, type }) => to === "10.0.0.1:1000" && type === PacketType.FLEET_DATA)
        .map(({ packet }) => packet.readUInt32BE(HEADER_SIZE));
    server.pipeline.stop();
    startServer(fleet);
    await start("aurora", 3000, SPOT, fleet);
    await start("cumulus", 4000, ELSEWHERE, fleet);
    await sail("cumulus", 2);
    await fleetDelivers("cumulus", "aurora");
    const [last] = streams();
    leave("aurora");
    await pass(1);
    // One of 4.4.0-beta.1 does that with its first FLEET_DATA. Here it gets nothing.
    deaf = true;
    await start("borealis", 1000, SPOT, { ...fleet, clockBehind: 3600 });
    answers = [];
    await sail("cumulus", 19);
    // One packet, and that three times more, because the last boat does not acknowledge it.
    expect(streams().filter((stream) => stream === last)).toHaveLength(4);
  });
});

describe("a recorded packet that has arrived", () => {
  test.each(PROTECTION)("does not count again from any address,%s", async (_, options) => {
    startServer(options);
    await start("aurora", 2000, SPOT, options);
    await sail("aurora", 5);
    await describePaths("aurora", ["depth"]);
    const copies = boats.aurora.sent;
    const places = [SPOT, { address: "10.0.0.8", port: 8000 }, { ...SPOT, port: 1001 }];
    for (const place of places) {
      copies.forEach((copy) => arriveAt(place, copy));
      await settle();
    }
    // Without the HELLO before it.
    copies.slice(1).forEach((copy) => arriveAt({ address: "10.0.0.9", port: 9000 }, copy));
    await settle();
    expect(received("aurora")).toHaveLength(5);
    expect(described()).toEqual(["depth"]);
    await sail("aurora", 5);
    expect(received("aurora")).toHaveLength(10);
  });

  test.each(PROTECTION)(
    "does not count again after a HELLO that comes late,%s",
    async (_, options) => {
      startServer(options);
      await start("aurora", 2000, SPOT, options);
      await sail("aurora", 1);
      boats.aurora.at = null;
      await boats.aurora.pipeline.sendHello(HUB.address, HUB.port);
      const late = recorded("aurora", PacketType.HELLO).pop();
      boats.aurora.at = SPOT;
      // More than what is told apart by its place in a window.
      for (let i = 0; i < 100; i++) {
        await Promise.all(Array.from({ length: 12 }, () => sendValue("aurora")));
        await settle();
        await pass(1);
      }
      const copies = recorded("aurora", PacketType.DATA);
      arriveAt(SPOT, late);
      for (let i = 0; i < copies.length; i += 150) {
        copies.slice(i, i + 150).forEach((copy) => arriveAt(SPOT, copy));
        await settle();
        await pass(1);
      }
      expect(received("aurora")).toHaveLength(1201);
      await sail("aurora", 3);
      expect(received("aurora")).toHaveLength(1204);
    }
  );

  test("does not take the server's acknowledgements from the boat", async () => {
    startServer();
    await start("aurora", 2000, SPOT);
    for (let i = 0; i < 60; i++) {
      if (i % 2 === 0) {
        await sendValue("aurora");
        await settle();
      }
      // Also before the server acknowledges it.
      arriveAt(FAR, recorded("aurora", PacketType.DATA).pop());
      await settle();
      jest.advanceTimersByTime(SECOND / 2);
      await settle();
    }
    const own = answers.filter(({ to, type }) => to === "10.0.0.1:1000" && type === PacketType.ACK);
    expect(own.length).toBeGreaterThanOrEqual(30);
  });

  test("does not put an earlier run in use", async () => {
    const fleet = { fleetSharing: { enabled: true } };
    startServer(fleet);
    await start("borealis", 1000, SPOT, { ...fleet, initialSequence: 1000 });
    await sail("borealis", 3);
    leave("borealis");
    await pass(6 * 60);
    // It goes on just ahead of where the last boat was.
    await start("aurora", 2000, SPOT, { ...fleet, initialSequence: 1100 });
    await sail("aurora", 3);
    arriveAt(SPOT, recorded("aurora", PacketType.DATA).pop());
    await settle();
    expect(peers()[0]).toBe("Aurora");
    await sail("aurora", 5);
    expect(received("aurora")).toHaveLength(8);
  });
});

test("what the last boat sent does not bring it back when packets are bound to a run", async () => {
  const options = { epochBoundAuth: true };
  startServer(options);
  await start("borealis", 1000, SPOT, options);
  await sail("borealis", 2);
  await describePaths("borealis", ["depth"]);
  const copies = boats.borealis.sent;
  leave("borealis");
  await start("aurora", 2000, SPOT, options);
  await sail("aurora", 2);
  for (const copy of copies) {
    arriveAt(SPOT, copy);
    await settle();
    expect(expectedFrom(SPOT)).toBe(nextOf("aurora"));
  }
  expect(received("borealis")).toHaveLength(2);
});

describe("a recorded packet that the server never got", () => {
  test("does not take the server's answers away from the boat", async () => {
    startServer();
    await start("aurora", 2000, SPOT);
    await sail("aurora", 2);
    boats.aurora.at = null;
    await sail("aurora", 1);
    boats.aurora.at = SPOT;
    arriveAt(FAR, recorded("aurora", PacketType.DATA).pop());
    await sail("aurora", 5, () => expect(addresses()).toEqual(["10.0.0.1:1000"]));
    expect(addresses()).toEqual(["10.0.0.1:1000"]);
    expect(received("aurora")).toHaveLength(8);
  });

  test("does not count for a boat that cannot have got that far", async () => {
    startServer();
    const other = { initialSequence: 105_000 };
    const packets = (await unheard("cumulus", 1000, other, 3)).slice(1);
    await start("aurora", 2000, SPOT, { initialSequence: 5000 });
    await sail("aurora", 2);
    const [first, ...next] = packets.filter((packet) => packet[3] === PacketType.DATA);
    arriveAt(SPOT, first);
    await settle();
    // Else these would seem to be of the boat at a new address, as it is silent now.
    next.forEach((packet) => arriveAt(FAR, packet));
    await pass(3);
    expect(addresses()).toEqual(expect.arrayContaining(["10.0.0.1:1000", "10.0.0.66:6666"]));
    await sail("aurora", 1);
    expect(peers()).toContain("Aurora");
    expect(expectedFrom(SPOT)).toBe(nextOf("aurora"));
  });

  describe.each([
    ["the boat's address", SPOT],
    ["elsewhere", FAR]
  ])("and comes from %s", (_place, place) => {
    const nextOnes = Array.from({ length: 20 }, (_, i) => i);

    // The boat sends one packet a second, and is at 5002 then.
    test.each([
      ["just ahead", [5]],
      ["ahead", [1000]],
      ["far ahead", [1500]],
      ["very far ahead", [9000]],
      ["each further ahead than the last one", [1000, 2000, 3000, 4000]],
      ["the boat's next ones", nextOnes],
      ["the boat's next ones and more ahead", [...nextOnes, 1000, 2000]]
    ])("stops nothing of the boat, with sequences %s", async (_, aheads) => {
      allowedForeignAcks = NEAR_SEQUENCES;
      startServer();
      await start("cumulus", 1000, null);
      for (const ahead of aheads) {
        boats.cumulus.pipeline.getPacketBuilder().setSequence(5002 + ahead);
        await sendValue("cumulus");
      }
      leave("cumulus");
      await start("aurora", 2000, SPOT, { initialSequence: 5000 });
      await sail("aurora", 2);
      recorded("cumulus", PacketType.DATA).forEach((packet) => arriveAt(place, packet));
      await sail("aurora", 30);
      expect(received("aurora")).toHaveLength(32);
      expect(boats.aurora.metrics.linkStatus.state).toBe("connected");
      expect(boats.aurora.metrics.queueDepth).toBeLessThanOrEqual(1);
      expect(expectedFrom(SPOT)).toBe(nextOf("aurora"));
    });
  });

  // The boat gets to that sequence before the server gives up those between, or after.
  test.each([
    ["shortly before", 3],
    ["long before", 10]
  ])("does not leave its value in place of one that the boat refers to %s", async (_, ahead) => {
    allowedForeignAcks = NEAR_SEQUENCES;
    const options = { useValueDedup: true };
    startServer(options);
    await start("aurora", 1000, null, { ...options, initialSequence: 5000 + ahead });
    await sendState("aurora", "moored");
    const old = recorded("aurora", PacketType.DATA).pop();
    leave("aurora");
    await start("aurora", 2000, SPOT, { ...options, initialSequence: 5000 });
    await sendState("aurora", "sailing");
    await sendState("aurora", "sailing");
    arriveAt(FAR, old);
    await settle();
    for (let i = 0; i < 10; i++) {
      await sendState("aurora", "sailing");
    }
    const states = received("aurora");
    expect(states.filter((state) => state === "aurora-moored").length).toBeLessThanOrEqual(6);
    expect(states.pop()).toBe("aurora-sailing");
  });

  test("does not stop the boat when the run that it is of had the boat's numbers", async () => {
    allowedForeignAcks = NEAR_SEQUENCES;
    startServer();
    await start("borealis", 1000, ELSEWHERE);
    // From 1000 to 3000, many of which got lost.
    for (const sequence of [1000, 2000, 3000]) {
      boats.borealis.pipeline.getPacketBuilder().setSequence(sequence);
      await sail("borealis", 1);
    }
    boats.borealis.at = null;
    await sail("borealis", 1);
    leave("borealis");
    await start("aurora", 2000, SPOT, { initialSequence: 1010 });
    await sail("aurora", 1);
    arriveAt(SPOT, recorded("borealis", PacketType.DATA).pop());
    await settle();
    await sail("aurora", 10);
    expect(received("aurora")).toHaveLength(11);
  });

  test("does not keep the boat from sending a lost packet again", async () => {
    startServer();
    const [hello] = await unheard("borealis", 3000);
    await start("aurora", 2000, SPOT);
    await sail("aurora", 2);
    boats.aurora.at = null;
    await sail("aurora", 1);
    boats.aurora.at = SPOT;
    await sail("aurora", 1, () => arriveAt(SPOT, hello));
    // The server asks for it while the run of the other boat is in use there.
    await pass(1);
    expect(received("aurora")).toHaveLength(4);
  });

  test("leaves nothing running when the server stops", async () => {
    startServer();
    const [hello] = await unheard("borealis", 3000);
    await start("aurora", 2000, SPOT);
    boats.aurora.at = null;
    await sendValue("aurora");
    boats.aurora.at = SPOT;
    await sendValue("aurora");
    await settle();
    // The server waits for the lost packet, and another run was heard there since.
    arriveAt(SPOT, hello);
    await settle();
    expect(jest.getTimerCount()).toBeGreaterThan(0);
  });

  test("does not keep the answers of the server from the boat, unless it is a HELLO", async () => {
    startServer();
    const sent = await unheard("borealis", 3000, {}, 40);
    const packets = sent.filter((packet) => packet[3] !== PacketType.HELLO);
    await start("aurora", 2000, SPOT);
    // Each arrives right after one of the boat, before the server acknowledges that.
    await sail("aurora", 40, (i) => arriveAt(SPOT, packets[i]));
    expect(boats.aurora.metrics.linkStatus.state).toBe("connected");
    expect(recorded("aurora", PacketType.HELLO)).toHaveLength(1);
    expect(boats.aurora.metrics.retransmissions ?? 0).toBe(0);
  });

  test("keeps the ACKs from the boat until its next HELLO if it is one", async () => {
    startServer();
    const [hello] = await unheard("borealis", 3000);
    await start("aurora", 2000, SPOT);
    arriveAt(SPOT, hello);
    await sail("aurora", 20);
    expect(received("aurora")).toHaveLength(20);
    expect(boats.aurora.metrics.queueDepth).toBe(20);
    await sail("aurora", 20);
    expect(received("aurora")).toHaveLength(40);
    expect(boats.aurora.metrics.queueDepth).toBe(0);
    expect(boats.aurora.metrics.linkStatus.state).toBe("connected");
  });

  test("does not disturb the fleet", async () => {
    const fleet = { fleetSharing: { enabled: true } };
    startServer(fleet);
    const packets = [];
    for (let run = 0; run < 5; run++) {
      packets.push(await unheard("cumulus", 4000 + run, fleet));
    }
    await start("borealis", 3000, ELSEWHERE, fleet);
    await start("aurora", 2000, SPOT, fleet);
    await sail("aurora", 5, (i) => packets[i].forEach((packet) => arriveAt(SPOT, packet)));
    await sail("borealis", 1);
    // One of the boat itself, from elsewhere.
    arriveAt(SPOT, (await unheard("cumulus", 5000, fleet))[0]);
    await settle();
    arriveAt({ address: "10.0.0.9", port: 9000 }, recorded("aurora", PacketType.HELLO)[0]);
    await settle();
    // Each boat still gets the data of the other one, in the stream that it had.
    await sail("aurora", 2);
    await fleetDelivers("aurora", "borealis");
    await fleetDelivers("borealis", "aurora");
    expect(received("aurora")).toHaveLength(7);
    expect(recorded("aurora", PacketType.HELLO)).toHaveLength(1);
    expect(server.metrics.fleet.originDrops).toBe(0);
  });

  test("does not bring the boat's vessel back to the address that it has left", async () => {
    const fleet = { fleetSharing: { enabled: true } };
    startServer(fleet);
    const [hello] = await unheard("cumulus", 4000, fleet);
    await start("borealis", 3000, { address: "10.0.0.3", port: 3000 }, fleet);
    await start("aurora", 2000, SPOT, fleet);
    await sail("aurora", 2);
    boats.aurora.at = null;
    await sail("aurora", 1);
    arriveAt(SPOT, hello);
    await settle();
    boats.aurora.at = ELSEWHERE;
    await boats.aurora.pipeline.sendHello(HUB.address, HUB.port);
    await settle();
    arriveAt(SPOT, recorded("aurora", PacketType.DATA).pop());
    await settle();
    await sail("borealis", 1);
    await sail("aurora", 2);
    await fleetDelivers("aurora", "borealis");
    await fleetDelivers("borealis", "aurora");
    // That packet counts for the boat, wherever it comes from.
    expect(received("aurora")).toHaveLength(5);
    expect(server.metrics.fleet.originDrops).toBe(0);
  });

  test("does not hide the boat's own run behind many others when packets are bound", async () => {
    const options = { epochBoundAuth: true };
    startServer(options);
    await start("aurora", 2000, SPOT, options);
    await sail("aurora", 2);
    for (let run = 0; run < 6; run++) {
      const [hello] = await unheard("cumulus", 4000 + run, options);
      arriveAt(SPOT, hello);
      await settle();
    }
    await sail("aurora", 3);
    expect(received("aurora")).toHaveLength(5);
  });

  test("stops metadata until the next HELLO at most", async () => {
    startServer();
    await start("borealis", 1000, null);
    await describePaths(
      "borealis",
      Array.from({ length: 20 }, (_, i) => `old.${i}`)
    );
    const ahead = recorded("borealis", PacketType.METADATA).pop();
    await start("aurora", 2000, SPOT);
    await describePaths("aurora", ["new.0"]);
    arriveAt(SPOT, ahead);
    await settle();
    await describePaths("aurora", ["new.1"]);
    await boats.aurora.pipeline.sendHello(HUB.address, HUB.port);
    await settle();
    await describePaths("aurora", ["new.2"]);
    expect(described()).toEqual(["new.0", "old.19", "new.2"]);
  });

  test("does not count as that of a boat that has only been heard there", async () => {
    startServer();
    await start("aurora", 2000, SPOT);
    boats.aurora.at = ELSEWHERE;
    await sail("aurora", 2);
    const [hello] = await unheard("cumulus", 4000);
    arriveAt(ELSEWHERE, hello);
    await settle();
    await sail("aurora", 3);
    expect(received("aurora")).toHaveLength(5);
    expect(boats.aurora.metrics.linkStatus.state).toBe("connected");
  });

  test("does not stop metadata when packets are bound to a run", async () => {
    const options = { epochBoundAuth: true };
    startServer(options);
    await start("borealis", 1000, null, options);
    const old = Array.from({ length: 20 }, (_, i) => `old.${i}`);
    await describePaths("borealis", old);
    const [hello] = recorded("borealis", PacketType.HELLO);
    const ahead = recorded("borealis", PacketType.METADATA).pop();
    await start("aurora", 2000, SPOT, options);
    await describePaths("aurora", ["new.0"]);
    for (const packet of [hello, ahead]) {
      arriveAt(SPOT, packet);
      await settle();
    }
    await describePaths("aurora", ["new.1"]);
    expect(described()).toEqual(["new.0", "old.19", "new.1"]);
  });

  test.each([
    ["", {}, 0],
    [" after a HELLO when packets are bound to a run", { epochBoundAuth: true }, 1]
  ])("does not put older metadata in place of newer%s", async (_, options, hellos) => {
    startServer(options);
    await start("aurora", 2000, SPOT, options);
    await describePaths("aurora", ["depth"], "ft");
    boats.aurora.at = null;
    await describePaths("aurora", ["depth"], "fathom");
    boats.aurora.at = SPOT;
    await describePaths("aurora", ["depth"], "m");
    for (let i = 0; i < hellos; i++) {
      await boats.aurora.pipeline.sendHello(HUB.address, HUB.port);
    }
    await settle();
    arriveAt(SPOT, recorded("aurora", PacketType.METADATA)[1]);
    await settle();
    expect(unitsOf("depth")).toBe("m");
  });
});

describe("the fleet", () => {
  const fleet = { fleetSharing: { enabled: true } };
  let past;
  const dataTo = ({ address, port }) =>
    answers
      .filter(({ to, type }) => to === `${address}:${port}` && type === PacketType.FLEET_DATA)
      .map(({ packet }) => packet.readUInt32BE(5));
  const bothDeliver = async () => {
    await fleetDelivers("aurora", "borealis");
    await fleetDelivers("borealis", "aurora");
    expect(server.metrics.fleet.originDrops).toBe(0);
  };
  /** Not only since the boat has greeted the server again. */
  const afterOneHello = () => expect(recorded("aurora", PacketType.HELLO)).toHaveLength(1);

  beforeEach(async () => {
    startServer(fleet);
    past = [];
    for (let run = 0; run < 3; run++) {
      past.push((await unheard("cumulus", 1000 + run, fleet))[0]);
    }
    await start("borealis", 3000, ELSEWHERE, fleet);
    await start("aurora", 2000, SPOT, fleet);
    await sail("aurora", 2);
    await sail("borealis", 2);
    await bothDeliver();
  });

  test("goes on when copies from elsewhere are faster than the boat itself", async () => {
    outrun = FAR;
    await sail("aurora", 5);
    await sail("borealis", 5);
    await bothDeliver();
    afterOneHello();
    expect(dataTo(FAR)).toEqual([]);
  });

  test("takes the boat's metadata from the boat, though a copy from elsewhere was faster", async () => {
    outrun = FAR;
    await describePaths("aurora", ["depth"], "m", "vessels.urn:mrn:imo:mmsi:230000011");
    expect(described()).toEqual(["depth"]);
  });

  test("takes the data of a boat that restarts, also if its first HELLO gets lost", async () => {
    leave("aurora");
    server.app.handleMessage.mockClear();
    await start("aurora", 2001, null, fleet);
    // A client has another port at every start.
    boats.aurora.at = { ...SPOT, port: 1001 };
    await sail("aurora", 10);
    // Until the server has its HELLO, the vessel belongs to the last run.
    expect(received("aurora").length).toBeGreaterThanOrEqual(8);
    expect(recorded("aurora", PacketType.HELLO)).toHaveLength(2);
    await sail("borealis", 1);
    await fleetDelivers("aurora", "borealis");
    await fleetDelivers("borealis", "aurora");
  });

  test("does not get the data of a boat that restarts without fleet sharing", async () => {
    leave("aurora");
    [server, boats.borealis].forEach(({ app }) => app.handleMessage.mockClear());
    await start("aurora", 2001, SPOT);
    await sail("aurora", 3);
    await pass(3);
    expect(received("aurora")).toHaveLength(3);
    expect(received("aurora", boats.borealis)).toEqual([]);
  });

  test("lets others send the data of a boat 5 minutes after it left, though it cannot send itself", async () => {
    await start("cumulus", 4000, FAR);
    const copies = async (value) => {
      const context = `vessels.urn:mrn:imo:mmsi:${VESSELS.aurora.mmsi}`;
      const delta = { context, updates: [{ values: [{ path: "navigation.state", value }] }] };
      await boats.cumulus.pipeline.sendDelta([delta], SECRET_KEY, HUB.address, HUB.port);
      await settle();
      return received("aurora").filter((received) => received === value).length;
    };
    stuck = true;
    await sail("aurora", 1);
    leave("aurora");
    await pass(290);
    expect(await copies("aurora-copy-1")).toBe(0);
    await pass(15);
    expect(await copies("aurora-copy-2")).toBe(1);
  });

  test("does not take a boat's metadata from before its restart", async () => {
    server.pipeline.stop();
    const bound = { ...fleet, epochBoundAuth: true };
    const context = "vessels.urn:mrn:imo:mmsi:230000011";
    startServer(bound);
    leave("aurora");
    await start("aurora", 2000, SPOT, bound);
    await sail("aurora", 1);
    boats.aurora.at = null;
    await describePaths("aurora", ["depth"], "ft", context);
    const late = recorded("aurora", PacketType.METADATA).pop();
    leave("aurora");
    await start("aurora", 2001, SPOT, bound);
    await describePaths("aurora", ["depth"], "m", context);
    arriveAt(SPOT, late);
    await settle();
    expect(unitsOf("depth")).toBe("m");
  });

  test("goes on with its next HELLO when the network gives the boat another port", async () => {
    boats.aurora.at = { ...SPOT, port: 1001 };
    for (let i = 0; i < HELLO_REHANDSHAKE_ACK_IDLE_MS / SECOND; i++) {
      await sendValue("aurora");
      await sail("borealis", 1);
    }
    await pass(5);
    await sail("borealis", 1);
    await bothDeliver();
    expect(addresses()).toEqual(["10.0.0.2:2000", "10.0.0.1:1001"]);
    expect(dataTo(boats.aurora.at).length).toBeGreaterThan(0);
    // After an ACK, it would say hello once more, and wait for the answer to that.
    const types = answers.filter(({ to }) => to === "10.0.0.1:1001").map(({ type }) => type);
    expect(types.indexOf(PacketType.HELLO_ACK)).toBeLessThan(types.indexOf(PacketType.ACK));
  });

  test("goes on where a silent boat gets it, though its packet came from elsewhere", async () => {
    boats.aurora.at = null;
    await sail("aurora", 1);
    boats.aurora.at = SPOT;
    arriveAt(FAR, recorded("aurora", PacketType.DATA).pop());
    await sail("borealis", 8);
    await fleetDelivers("borealis", "aurora");
    expect(dataTo(FAR)).toEqual([]);
  });

  test("goes on for a boat that only receives, though a copy of its HELLO was faster", async () => {
    outrun = FAR;
    await boats.aurora.pipeline.sendHello(HUB.address, HUB.port);
    await settle();
    outrun = null;
    await sail("borealis", 5);
    await fleetDelivers("borealis", "aurora");
    expect(dataTo(FAR)).toEqual([]);
  });

  test("goes on for a boat that sends, though its last HELLO came from elsewhere only", async () => {
    boats.aurora.at = null;
    await boats.aurora.pipeline.sendHello(HUB.address, HUB.port);
    boats.aurora.at = SPOT;
    arriveAt(FAR, recorded("aurora", PacketType.HELLO).pop());
    // It says hello again after a minute without fleet data.
    for (let i = 0; i < 65; i++) {
      await sendValue("aurora");
      await sail("borealis", 1);
    }
    await bothDeliver();
    expect(addresses()).toContain("10.0.0.1:1000");
  });

  test("goes on for a boat that sends nothing, after recorded packets came from there", async () => {
    past.forEach((hello) => arriveAt(SPOT, hello));
    await pass(10);
    await sail("borealis", 2);
    await bothDeliver();
    afterOneHello();
  });

  test("goes on with the boat's next data after a HELLO from just now came from there", async () => {
    // The other boat greets every five minutes. This one got lost on its way.
    const [hello] = await unheard("cumulus", 5000, fleet);
    arriveAt(SPOT, hello);
    await settle();
    await sail("aurora", 1);
    await sail("borealis", 2);
    await bothDeliver();
    afterOneHello();
  });

  test("sends nothing again where another boat is by now", async () => {
    deaf = true;
    await sail("borealis", 1);
    deaf = false;
    // What the boat says about the lost packet comes when it has left.
    const { packet } = answers.filter(({ type }) => type === PacketType.FLEET_DATA).pop();
    const builder = boats.aurora.pipeline.getPacketBuilder();
    const nak = builder.buildFleetNakPacket(packet.readUInt32BE(15), [packet.readUInt32BE(5)]);
    leave("aurora");
    await start("cumulus", 4000, SPOT, fleet);
    answers = [];
    arriveAt(SPOT, nak);
    await settle();
    expect(dataTo(SPOT)).toEqual([]);
  });

  test("sends nothing where another boat gets the address while a packet is encoded", async () => {
    const [hello] = await unheard("cumulus", 4000, fleet);
    await sendValue("borealis");
    await settle();
    answers = [];
    jest.advanceTimersByTime(SECOND);
    arriveAt(SPOT, hello);
    await settle();
    expect(dataTo(SPOT)).toEqual([]);
    // It goes on when the boat is heard there again.
    await sail("aurora", 2);
    await fleetDelivers("borealis", "aurora");
  });

  test("counts no conflict when a boat restarts at its address", async () => {
    leave("aurora");
    await start("aurora", 2001, SPOT, fleet);
    boats.aurora.count = 100;
    await sail("aurora", 1);
    await sail("borealis", 1);
    await bothDeliver();
    expect(server.metrics.fleet.identityConflicts).toBe(0);
  });

  test("goes on after more packets at once than the server takes", async () => {
    await Promise.all(Array.from({ length: 1500 }, () => sendValue("aurora")));
    await settle();
    expect(server.metrics.rateLimitedPackets).toBeGreaterThan(0);
    await pass(1);
    await sail("aurora", 3);
    await sail("borealis", 1);
    await bothDeliver();
    afterOneHello();
    expect(peers()).toEqual(expect.arrayContaining(["Aurora", "Borealis"]));
  });
});

describe("somebody who sends many packets", () => {
  test("takes nothing from the boat's own limit", async () => {
    startServer();
    await start("aurora", 2000, SPOT);
    await sail("aurora", 5);
    const copies = recorded("aurora", PacketType.DATA);
    for (let i = 0; i < 3; i++) {
      // With a new one first, as if the boat had got another address.
      boats.aurora.at = null;
      await sendValue("aurora");
      arriveAt(FAR, recorded("aurora", PacketType.DATA).pop());
      for (let n = 0; n < 1000; n++) {
        arriveAt(FAR, copies[n % copies.length]);
      }
      await settle();
      boats.aurora.at = SPOT;
      await sail("aurora", 1);
    }
    expect(server.metrics.rateLimitedPackets).toBeGreaterThan(0);
    expect(received("aurora")).toHaveLength(11);
    expect(boats.aurora.metrics.retransmissions ?? 0).toBe(0);
  });

  test.each(PROTECTION)("gets one session beside that of the boat at most%s", async (_, how) => {
    const fleet = { fleetSharing: { enabled: true }, ...how };
    startServer(fleet);
    const hellos = [];
    for (let run = 0; run < 300; run++) {
      hellos.push((await unheard("cumulus", 1000 + run, fleet, 0))[0]);
    }
    await pass(1);
    await start("borealis", 3000, ELSEWHERE, fleet);
    await start("aurora", 2000, SPOT, fleet);
    await sail("aurora", 1);
    for (let i = 0; i < hellos.length; i += 60) {
      hellos.slice(i, i + 60).forEach((hello) => arriveAt(SPOT, hello));
      await settle();
      expect(server.pipeline.getMetrics().totalSessions).toBeLessThanOrEqual(3);
      await sail("aurora", 1);
    }
    expect(received("aurora")).toHaveLength(6);
    await fleetDelivers("aurora", "borealis");
    // The server has not forgotten the other boat either, which was silent.
    await sail("borealis", 1);
    await fleetDelivers("borealis", "aurora");
    expect(server.metrics.fleet.originDrops).toBe(0);
  });
});

describe("a boat", () => {
  test.each([
    ["after a recorded one came from there", SPOT],
    ["at a new address", { ...SPOT, port: 1001 }]
  ])("learns that its last packet arrived, also %s", async (_, place) => {
    startServer();
    const [hello] = await unheard("borealis", 1000);
    await start("aurora", 2000, SPOT);
    await sail("aurora", 2);
    deaf = true;
    await sail("aurora", 1);
    deaf = false;
    arriveAt(SPOT, hello);
    await settle();
    boats.aurora.at = place;
    // It sends nothing until it notices that it gets no answer.
    await pass(HELLO_REHANDSHAKE_ACK_IDLE_MS / SECOND + 5);
    expect(boats.aurora.metrics.queueDepth).toBe(0);
    await sail("aurora", 2);
    expect(boats.aurora.metrics.linkStatus.state).toBe("connected");
  });

  test("is not taken for another one with numbers close to its own", async () => {
    startServer();
    await start("borealis", 3000, ELSEWHERE, { initialSequence: 1000 });
    await start("aurora", 2000, SPOT, { initialSequence: 1500 });
    for (let i = 0; i < 5; i++) {
      await sail("aurora", 1);
      await sail("borealis", 1);
    }
    expect([received("aurora").length, received("borealis").length]).toEqual([5, 5]);
    expect(expectedFrom(SPOT)).toBe(nextOf("aurora"));
    expect(expectedFrom(ELSEWHERE)).toBe(nextOf("borealis"));
  });

  test("is not taken for another one there after somebody else has used its number", async () => {
    startServer();
    const old = await unheard("cumulus", 1000, { initialSequence: 1500 }, 1);
    await start("borealis", 3000, ELSEWHERE, { initialSequence: 1000 });
    await start("aurora", 2000, SPOT, { initialSequence: 1500 });
    arriveAt(
      FAR,
      old.find((packet) => packet[3] === PacketType.DATA)
    );
    await sail("aurora", 3);
    expect(expectedFrom(SPOT)).toBe(nextOf("aurora"));
    expect(expectedFrom(ELSEWHERE)).toBe(nextOf("borealis"));
    expect(server.metrics.naksSent).toBe(0);
  });

  test("counts before its HELLO, though another one has had its numbers", async () => {
    startServer();
    await start("borealis", 3000, ELSEWHERE, { initialSequence: 1000 });
    await sail("borealis", 5);
    await start("aurora", 2000, null, { initialSequence: 1001 });
    boats.aurora.at = SPOT;
    await sail("aurora", 3);
    expect(received("aurora")).toHaveLength(3);
    expect(addresses()).toEqual(["10.0.0.2:2000", "10.0.0.1:1000"]);
  });

  test("goes on before its HELLO, though another one can have got that far", async () => {
    startServer();
    await start("aurora", 2000, null, { initialSequence: 6000 });
    boats.aurora.at = SPOT;
    await sail("aurora", 2);
    await start("borealis", 3000, ELSEWHERE, { initialSequence: 1000 });
    await sail("aurora", 2);
    expect(expectedFrom(SPOT)).toBe(nextOf("aurora"));
    expect(expectedFrom(ELSEWHERE)).toBe(nextOf("borealis"));
  });

  test("is not asked again for what has overtaken its first HELLO and data", async () => {
    startServer();
    await start("aurora", 2000, null);
    await sendValue("aurora");
    await sendValue("aurora");
    const [first, second] = recorded("aurora", PacketType.DATA);
    for (const packet of [second, recorded("aurora", PacketType.HELLO)[0], first]) {
      arriveAt(SPOT, packet);
      await settle();
    }
    boats.aurora.at = SPOT;
    await sail("aurora", 3);
    expect(received("aurora")).toHaveLength(5);
    expect(server.metrics.naksSent).toBe(0);
    expect(expectedFrom(SPOT)).toBe(nextOf("aurora"));
  });

  test("is not taken for the one that has got as far as it when it is at its address", async () => {
    const third = { ...ELSEWHERE, port: 2001 };
    startServer();
    await start("borealis", 3000, ELSEWHERE, { initialSequence: 1000 });
    await sail("borealis", 10);
    await start("aurora", 2000, SPOT, { initialSequence: 1000 });
    await start("cumulus", 4000, third, { initialSequence: 1003 });
    boats.aurora.at = null;
    await sail("aurora", 3);
    boats.aurora.at = SPOT;
    await sail("aurora", 2);
    expect(received("aurora")).toHaveLength(5);
    expect(expectedFrom(SPOT)).toBe(nextOf("aurora"));
    expect(expectedFrom(third)).toBe(nextOf("cumulus"));
  });

  test("stays where it is when a copy of its HELLO was faster", async () => {
    startServer();
    await start("aurora", 2000, SPOT);
    await sail("aurora", 2);
    outrun = FAR;
    await boats.aurora.pipeline.sendHello(HUB.address, HUB.port);
    await settle();
    outrun = null;
    await pass(5);
    expect(addresses()).toEqual(["10.0.0.1:1000"]);
  });

  test("gets an answer to its HELLO at a new address, also before its first data", async () => {
    startServer();
    await start("aurora", 2000, SPOT);
    boats.aurora.at = ELSEWHERE;
    await boats.aurora.pipeline.sendHello(HUB.address, HUB.port);
    await settle();
    expect(answers.filter(({ to }) => to === "10.0.0.2:2000")).not.toEqual([]);
    await pass(3);
    expect(addresses()).toEqual(["10.0.0.2:2000"]);
  });

  test("is asked for its state with its next packet after a recorded one of another boat", async () => {
    startServer();
    await unheard("borealis", 3000);
    await start("aurora", 2000, SPOT);
    await sail("aurora", 2);
    arriveAt(SPOT, recorded("borealis", PacketType.DATA)[0]);
    await settle();
    server.pipeline.requestFullStatusFromAllClients();
    await settle();
    expect(isSentTo(SPOT, PacketType.FULL_STATUS_REQUEST)).toBe(false);
    await sail("aurora", 1);
    expect(isSentTo(SPOT, PacketType.FULL_STATUS_REQUEST)).toBe(true);
  });

  test("is not asked again for what came from its new address before its HELLO", async () => {
    // Only the HELLO tells whose that is.
    const options = { authenticatedHeaders: false };
    startServer(options);
    await start("aurora", 2000, SPOT, options);
    await sail("aurora", 3);
    boats.aurora.at = ELSEWHERE;
    await sail("aurora", 5);
    await boats.aurora.pipeline.sendHello(HUB.address, HUB.port);
    await settle();
    await sail("aurora", 5);
    expect(received("aurora")).toHaveLength(13);
    expect(server.metrics.naksSent).toBe(0);
    expect(expectedFrom(ELSEWHERE)).toBe(nextOf("aurora"));
  });

  test("has lost nothing, however much came from its new address before its HELLO", async () => {
    const options = { authenticatedHeaders: false };
    startServer(options);
    server.pipeline.startMetricsPublishing();
    await start("aurora", 2000, SPOT, options);
    await sail("aurora", 2);
    boats.aurora.at = ELSEWHERE;
    // More than a session remembers.
    for (let second = 0; second < 8; second++) {
      for (let n = 0; n < 150; n++) {
        await sendValue("aurora");
      }
      await settle();
      await pass(1);
    }
    await boats.aurora.pipeline.sendHello(HUB.address, HUB.port);
    await settle();
    const losses = [];
    await sail("aurora", 3, () => losses.push(server.metrics.packetLoss));
    expect(received("aurora")).toHaveLength(1205);
    expect([...losses, server.metrics.packetLoss]).toEqual([0, 0, 0, 0]);
  });

  test.each([
    ["before", SPOT],
    ["while", ELSEWHERE]
  ])("is asked for what got lost %s it moved, also if no more data follows", async (_, next) => {
    // Only the HELLO tells that it has.
    const options = { authenticatedHeaders: false };
    startServer(options);
    await start("aurora", 2000, SPOT, options);
    await sail("aurora", 2);
    for (const at of [null, next, ELSEWHERE]) {
      boats.aurora.at = at;
      await sendValue("aurora");
      await settle();
    }
    await boats.aurora.pipeline.sendHello(HUB.address, HUB.port);
    await settle();
    await pass(1);
    expect(received("aurora").sort()).toEqual([0, 1, 2, 3, 4].map((n) => `aurora-${n}`));
  });

  test("is asked for its first data if that got lost, also after another boat", async () => {
    startServer();
    await start("borealis", 3000, SPOT);
    await sail("borealis", 2);
    leave("borealis");
    await start("aurora", 2000, SPOT);
    boats.aurora.at = null;
    await sendValue("aurora");
    boats.aurora.at = SPOT;
    await sail("aurora", 2);
    expect(received("aurora").sort()).toEqual(["aurora-0", "aurora-1", "aurora-2"]);
  });

  test("can restart at its address with numbers that it has used before", async () => {
    startServer();
    await start("aurora", 1000, SPOT, { initialSequence: 1000 });
    await sail("aurora", 30);
    leave("aurora");
    await start("aurora", 2000, SPOT, { initialSequence: 1010 });
    // The first one gets lost, so the next one is not the one that is expected.
    boats.aurora.at = null;
    await sendValue("aurora");
    boats.aurora.at = SPOT;
    await sail("aurora", 30);
    expect(received("aurora")).toHaveLength(61);
  });

  test("is asked for what got lost right after its address changed", async () => {
    startServer();
    await start("aurora", 2000, SPOT);
    await sail("aurora", 2);
    for (const at of [ELSEWHERE, null, ELSEWHERE]) {
      boats.aurora.at = at;
      await sendValue("aurora");
      await settle();
    }
    await pass(1);
    expect(received("aurora")).toHaveLength(5);
  });

  test("is still asked for what got lost before, when only its next HELLO tells where it is", async () => {
    const options = { authenticatedHeaders: false };
    startServer(options);
    await start("aurora", 2000, SPOT, options);
    for (const at of [null, SPOT, ELSEWHERE]) {
      boats.aurora.at = at;
      await sendValue("aurora");
      await settle();
    }
    await boats.aurora.pipeline.sendHello(HUB.address, HUB.port);
    await settle();
    await pass(1);
    expect(received("aurora")).toHaveLength(3);
    expect(boats.aurora.metrics.queueDepth).toBe(0);
  });

  describe("whose HELLO tells that data from a new address is its own", () => {
    const options = { authenticatedHeaders: false, useValueDedup: true };
    const sayHelloElsewhere = async () => {
      await boats.aurora.pipeline.sendHello(HUB.address, HUB.port);
      await settle();
    };

    beforeEach(async () => {
      startServer(options);
      await start("aurora", 2000, SPOT, options);
    });

    test("is not asked again for what the server has given up", async () => {
      await sail("aurora", 2);
      boats.aurora.loses = nextOf("aurora");
      await sail("aurora", 10);
      const { naksSent } = server.metrics;
      expect(naksSent).toBeGreaterThan(0);
      boats.aurora.at = ELSEWHERE;
      await sail("aurora", 1);
      await sayHelloElsewhere();
      await sail("aurora", 3);
      expect(server.metrics.naksSent).toBe(naksSent);
      expect(received("aurora")).toHaveLength(15);
    });

    test("does not get a value from before the change back", async () => {
      await sendState("aurora", "moored");
      boats.aurora.at = ELSEWHERE;
      await sendState("aurora", "sailing");
      await sayHelloElsewhere();
      // It sends only that this is the same as the last one.
      await sendState("aurora", "sailing");
      expect(received("aurora").filter((state) => state === "aurora-moored")).toHaveLength(1);
      expect(received("aurora").pop()).toBe("aurora-sailing");
    });
  });

  describe("whose router gives it another port", () => {
    const next = { ...SPOT, port: 1001 };

    beforeEach(async () => {
      startServer();
      await start("aurora", 2000, SPOT);
      await sail("aurora", 2);
    });

    test("is asked for what got lost after its HELLO, if another one has its last port", async () => {
      boats.aurora.at = next;
      await sail("aurora", 1);
      await start("borealis", 3000, SPOT);
      for (const at of [null, next, next, next, next, next]) {
        boats.aurora.at = at;
        await sail("aurora", 1);
      }
      await boats.aurora.pipeline.sendHello(HUB.address, HUB.port);
      await settle();
      await sail("aurora", 2);
      expect(received("aurora")).toHaveLength(11);
      expect(boats.aurora.metrics.queueDepth).toBe(0);
    });

    test("does not have to send everything again because one packet got lost", async () => {
      for (let i = 0; i < 400; i++) {
        boats.aurora.at = i === 0 ? null : next;
        await sendValue("aurora");
        await settle();
        jest.advanceTimersByTime(100);
        await settle();
      }
      const { retransmissions = 0, packetsAbandoned = 0 } = boats.aurora.metrics;
      expect(received("aurora").length).toBeGreaterThanOrEqual(401);
      expect(packetsAbandoned).toBe(0);
      expect(retransmissions).toBeLessThan(50);
    });
  });

  test("is asked for a lost packet, though a recorded one came from another port", async () => {
    startServer();
    await start("aurora", 2000, SPOT);
    await sail("aurora", 2);
    for (const at of [null, SPOT, null, SPOT]) {
      boats.aurora.at = at;
      await sendValue("aurora");
      await settle();
    }
    arriveAt({ ...SPOT, port: 1001 }, recorded("aurora", PacketType.DATA)[2]);
    await settle();
    await pass(2);
    expect(received("aurora")).toHaveLength(6);
  });

  test("is asked for its first data after a HELLO that starts its window anew", async () => {
    const options = { authenticatedHeaders: false };
    startServer(options);
    await start("aurora", 2000, SPOT, options);
    await sail("aurora", 2);
    boats.aurora.at = null;
    // More got lost than the window holds.
    const builder = boats.aurora.pipeline.getPacketBuilder();
    builder.setSequence(builder.getCurrentSequence() + 2000);
    await boats.aurora.pipeline.sendHello(HUB.address, HUB.port);
    await sendValue("aurora");
    boats.aurora.at = ELSEWHERE;
    await sendValue("aurora");
    await settle();
    // Only now, the HELLO arrives.
    arriveAt(ELSEWHERE, recorded("aurora", PacketType.HELLO).pop());
    await settle();
    await sail("aurora", 4);
    expect(received("aurora")).toHaveLength(8);
  });

  test("loses nothing when it is back at an address that it had before", async () => {
    startServer();
    await start("aurora", 2000, SPOT);
    await sail("aurora", 2);
    boats.aurora.at = ELSEWHERE;
    await boats.aurora.pipeline.sendHello(HUB.address, HUB.port);
    await sail("aurora", 2);
    for (const at of [SPOT, null, SPOT]) {
      boats.aurora.at = at;
      await sail("aurora", 1);
    }
    await pass(1);
    expect(received("aurora")).toHaveLength(7);
    expect(boats.aurora.metrics.queueDepth).toBe(0);
  });

  test("still gets its answers when another one says hello from its new IP address", async () => {
    startServer();
    await start("aurora", 2000, SPOT);
    await sail("aurora", 2);
    boats.aurora.at = ELSEWHERE;
    await sail("aurora", 2);
    await start("borealis", 3000, { ...ELSEWHERE, port: 2001 });
    answers = [];
    await sail("aurora", 2);
    expect(isSentTo(ELSEWHERE, PacketType.ACK)).toBe(true);
  });

  test("still gets its own ACKs only when a packet of an unknown boat comes from its new IP address", async () => {
    startServer();
    const recordedOnes = await unheard("cumulus", 4000);
    await start("aurora", 2000, SPOT);
    boats.aurora.at = ELSEWHERE;
    await sail("aurora", 2);
    arriveAt(ELSEWHERE, recordedOnes.pop());
    await settle();
    await pass(2);
    await sail("aurora", 1);
    expect(boats.aurora.metrics.queueDepth).toBe(0);
  });

  test("gets no ACK for a packet of an unknown boat from its address while it only sends heartbeats", async () => {
    startServer();
    const [, packet] = await unheard("cumulus", 4000);
    await start("aurora", 2000, SPOT);
    await sail("aurora", 1);
    boats.aurora.pipeline.startHeartbeat(HUB.address, HUB.port, { heartbeatInterval: 25_000 });
    await pass(200);
    arriveAt(SPOT, packet);
    await settle();
    await pass(2);
    expect(received("cumulus")).toHaveLength(1);
  });

  test("gets its ACKs where a boat was long ago, also if somebody is faster with copies", async () => {
    startServer();
    await start("cumulus", 1000, SPOT);
    leave("cumulus");
    await pass(400);
    await start("aurora", 2000, SPOT);
    outrun = FAR;
    await sail("aurora", 5);
    expect(boats.aurora.metrics.queueDepth).toBe(0);
  });

  test("gets its ACKs with its next HELLO when two boats have swapped their addresses", async () => {
    startServer();
    await start("aurora", 2000, SPOT);
    await start("borealis", 3000, ELSEWHERE);
    boats.aurora.at = ELSEWHERE;
    boats.borealis.at = SPOT;
    for (let i = 0; i < 20; i++) {
      await sail("aurora", 1);
      await sail("borealis", 1);
    }
    const names = ["aurora", "borealis"];
    expect(names.map((name) => boats[name].metrics.queueDepth)).toEqual([0, 0]);
    expect(names.map((name) => received(name).length)).toEqual([20, 20]);
  });

  test("gets its ACKs with its next HELLO when it is back and the one that was there has moved on", async () => {
    startServer();
    await start("aurora", 2000, SPOT);
    boats.aurora.at = null;
    await start("borealis", 3000, SPOT);
    boats.borealis.at = ELSEWHERE;
    await sail("borealis", 2);
    boats.aurora.at = SPOT;
    await sail("aurora", 40);
    expect(boats.aurora.metrics.queueDepth).toBe(0);
    expect(received("aurora")).toHaveLength(40);
  });

  test.each([
    ["is gone", null],
    ["has moved on", { address: "10.0.0.3", port: 3000 }]
  ])(
    "gets its ACKs with its next HELLO where a client on the same boat was that %s",
    async (_, next) => {
      startServer();
      await start("aurora", 2000, ELSEWHERE);
      await pass(1);
      await start("spare", 3000, SPOT, { instanceId: "spare" });
      await sail("spare", 1);
      boats.spare.at = next;
      await sail("spare", 1);
      boats.aurora.at = SPOT;
      for (let i = 0; i < 40; i++) {
        await sendValue("spare");
        await sail("aurora", 1);
      }
      expect(boats.aurora.metrics.queueDepth).toBe(0);
    }
  );

  test("gets nothing of the last boat there that is late, though its own data came from elsewhere since", async () => {
    startServer();
    await start("aurora", 2000, SPOT);
    await sail("aurora", 2);
    boats.aurora.at = null;
    await sendValue("aurora");
    await start("borealis", 3000, SPOT);
    boats.borealis.at = ELSEWHERE;
    await sail("borealis", 1);
    // Its first way still works.
    boats.borealis.at = SPOT;
    answers = [];
    arriveAt(SPOT, recorded("aurora", PacketType.DATA).pop());
    await settle();
    server.pipeline.requestFullStatusFromAllClients();
    await pass(5);
    expect(received("aurora")).toHaveLength(3);
    expect(isSentTo(SPOT, PacketType.ACK)).toBe(false);
    expect(isSentTo(SPOT, PacketType.FULL_STATUS_REQUEST)).toBe(false);
  });

  test("gets no answers any more where another one is by now", async () => {
    startServer();
    await start("aurora", 2000, SPOT);
    await sail("aurora", 2);
    boats.aurora.at = ELSEWHERE;
    await sail("aurora", 1);
    await pass(1);
    await start("borealis", 3000, SPOT);
    answers = [];
    await sail("aurora", 5);
    expect(isSentTo(ELSEWHERE, PacketType.ACK)).toBe(true);
    expect(isSentTo(SPOT, PacketType.ACK)).toBe(false);
    expect(server.pipeline.getMetrics().totalSessions).toBe(2);
  });

  test("loses nothing at the very address of a boat that is gone", async () => {
    startServer();
    await start("borealis", 3000, ELSEWHERE);
    await sail("borealis", 2);
    leave("borealis");
    await start("aurora", 2000, SPOT);
    await sail("aurora", 2);
    for (const at of [ELSEWHERE, null, ELSEWHERE]) {
      boats.aurora.at = at;
      await sail("aurora", 2);
    }
    expect(received("aurora")).toHaveLength(8);
    // The ACK waits, as the other one could still be there.
    expect(boats.aurora.metrics.queueDepth).toBeGreaterThan(0);
    await sail("aurora", 30);
    expect(boats.aurora.metrics.queueDepth).toBe(0);
  });

  // As clients before 4.1. What it sends shows that it is there, and not the other one.
  test("gets its ACKs there in the end if it never says hello again", async () => {
    startServer();
    await start("borealis", 3000, ELSEWHERE);
    leave("borealis");
    await start("aurora", 2000, SPOT);
    boats.aurora.pipeline.startHeartbeat(HUB.address, HUB.port, { heartbeatInterval: 25_000 });
    mute = true;
    boats.aurora.at = ELSEWHERE;
    await sail("aurora", 160);
    expect(received("aurora")).toHaveLength(160);
    expect(boats.aurora.metrics.queueDepth).toBe(0);
  });

  test("gets its ACKs there in the end if its clock is behind", async () => {
    startServer();
    await start("borealis", 3000, ELSEWHERE);
    leave("borealis");
    const now = Date.now();
    const clock = jest.spyOn(Date, "now").mockReturnValue(now - 600_000);
    const [hello] = (await start("aurora", 2000, null)).sent;
    clock.mockRestore();
    boats.aurora.at = ELSEWHERE;
    arriveAt(ELSEWHERE, hello);
    await settle();
    mute = true;
    await sail("aurora", 160);
    expect(received("aurora")).toHaveLength(160);
    expect(boats.aurora.metrics.queueDepth).toBe(0);
  });

  test("gets its ACKs there in the end if the clock of the server is set back", async () => {
    startServer();
    await start("borealis", 3000, ELSEWHERE);
    await start("aurora", 2000, SPOT);
    leave("borealis");
    jest.setSystemTime(Date.now() - 3600 * SECOND);
    mute = true;
    boats.aurora.at = ELSEWHERE;
    await sail("aurora", 160);
    expect(received("aurora")).toHaveLength(160);
    expect(boats.aurora.metrics.queueDepth).toBe(0);
  });

  test("gets no ACK of the last boat there after an outage in which the server hears nobody", async () => {
    startServer();
    await start("aurora", 2000, SPOT);
    await sail("aurora", 2);
    leave("aurora");
    await start("borealis", 3000, SPOT);
    await sail("borealis", 5);
    boats.borealis.at = null;
    await sail("borealis", 160);
    boats.borealis.at = SPOT;
    await pass(1);
    expect(boats.borealis.metrics.queueDepth).toBeGreaterThan(0);
  });

  test("gets its ACKs there in the end if the last boat only sends from elsewhere again", async () => {
    startServer();
    await start("borealis", 3000, { address: "10.0.0.3", port: 3000 });
    await pass(1);
    await start("aurora", 2000, SPOT);
    boats.aurora.at = ELSEWHERE;
    await sail("aurora", 1);
    boats.aurora.at = SPOT;
    boats.aurora.pipeline.startHeartbeat(HUB.address, HUB.port, { heartbeatInterval: 25_000 });
    mute = true;
    boats.borealis.at = ELSEWHERE;
    await sail("borealis", 160);
    expect(received("borealis")).toHaveLength(160);
    expect(boats.borealis.metrics.queueDepth).toBe(0);
  });

  test("gets no ACK of the last boat there when the server gives up what that one had lost", async () => {
    startServer();
    await start("aurora", 2000, SPOT);
    await sail("aurora", 2);
    boats.aurora.loses = nextOf("aurora");
    await sendValue("aurora");
    await sendValue("aurora");
    await settle();
    // The server acknowledges what came before that.
    jest.advanceTimersByTime(150);
    await settle();
    leave("aurora");
    mute = true;
    await start("borealis", 3000, SPOT);
    await sail("borealis", 10);
    expect(received("borealis")).toHaveLength(10);
  });

  test.each([
    ["though its clock is behind", (hello) => hello],
    ["though its HELLO got lost", () => null]
  ])("gets no ACK of the last boat there for what that has just sent, %s", async (_, arrives) => {
    startServer();
    await start("aurora", 2000, SPOT);
    const now = Date.now();
    const clock = jest.spyOn(Date, "now").mockReturnValue(now - 600_000);
    const [hello] = (await start("borealis", 3000, null)).sent;
    clock.mockRestore();
    await sail("aurora", 1);
    // The server has not acknowledged this one yet when the other boat gets the address.
    await sendValue("aurora");
    await settle();
    leave("aurora");
    boats.borealis.at = SPOT;
    const packet = arrives(hello);
    if (packet) {
      arriveAt(SPOT, packet);
    }
    mute = true;
    await sail("borealis", 3);
    expect(received("borealis")).toHaveLength(3);
  });

  test("gets no ACK of the last boat there for a packet of that one that is late", async () => {
    startServer();
    await start("aurora", 2000, SPOT);
    await sail("aurora", 1);
    boats.aurora.at = null;
    await sendValue("aurora");
    const now = Date.now();
    const clock = jest.spyOn(Date, "now").mockReturnValue(now - 600_000);
    const [hello] = (await start("borealis", 3000, null)).sent;
    clock.mockRestore();
    boats.borealis.at = SPOT;
    arriveAt(SPOT, hello);
    await settle();
    arriveAt(SPOT, recorded("aurora", PacketType.DATA).pop());
    await settle();
    await pass(2);
    expect(received("aurora")).toHaveLength(2);
  });

  test("gets no ACK of the last boat there for a recorded heartbeat, though its HELLO got lost", async () => {
    startServer();
    await start("aurora", 2000, SPOT);
    await sail("aurora", 1);
    boats.aurora.pipeline.startHeartbeat(HUB.address, HUB.port, { heartbeatInterval: 25_000 });
    await pass(25);
    leave("aurora");
    mute = true;
    await start("borealis", 3000, SPOT);
    await sail("borealis", 1);
    arriveAt(SPOT, recorded("aurora", PacketType.HEARTBEAT).pop());
    await settle();
    await pass(3);
    expect(received("borealis")).toHaveLength(1);
  });

  test("gets no ACK of the last boat there while somebody is faster with copies", async () => {
    startServer();
    await start("aurora", 2000, SPOT);
    await sail("aurora", 2);
    leave("aurora");
    await start("borealis", 3000, SPOT);
    outrun = FAR;
    await sail("borealis", 5);
    expect(boats.borealis.metrics.queueDepth).toBe(0);
  });

  test("gets no ACK of a boat that has left a while ago, though the server has not heard it yet", async () => {
    startServer();
    await start("aurora", 2000, SPOT);
    boats.aurora.at = ELSEWHERE;
    await sail("aurora", 2);
    leave("aurora");
    await pass(20);
    mute = true;
    await start("borealis", 3000, ELSEWHERE);
    // Not for a copy from anywhere either.
    arriveAt(FAR, recorded("aurora", PacketType.DATA)[0]);
    await settle();
    server.pipeline.requestFullStatusFromAllClients();
    await pass(60);
    expect(isSentTo(ELSEWHERE, PacketType.FULL_STATUS_REQUEST)).toBe(false);
  });

  test("gets the last ACK again with a heartbeat if it was lost a while ago", async () => {
    startServer();
    await start("aurora", 2000, SPOT);
    await sail("aurora", 1);
    boats.aurora.pipeline.startHeartbeat(HUB.address, HUB.port, { heartbeatInterval: 25_000 });
    deaf = true;
    await sail("aurora", 1);
    await pass(10);
    answers = [];
    await pass(2);
    expect(isSentTo(SPOT, PacketType.ACK)).toBe(true);
    await pass(8);
    deaf = false;
    answers = [];
    await pass(2);
    expect(isSentTo(SPOT, PacketType.ACK)).toBe(false);
    await pass(5);
    expect(isSentTo(SPOT, PacketType.ACK)).toBe(true);
    expect(boats.aurora.metrics.linkStatus.state).toBe("connected");
  });

  test.each([
    ["its address", SPOT],
    ["its new IP address", ELSEWHERE]
  ])(
    "gets the last ACK at once for what it sends again from %s after a while",
    async (_, place) => {
      startServer();
      await start("aurora", 2000, SPOT);
      boats.aurora.at = place;
      await sail("aurora", 1);
      await pass(20);
      answers = [];
      arriveAt(place, recorded("aurora", PacketType.DATA)[0]);
      await settle();
      expect(isSentTo(place, PacketType.ACK)).toBe(true);
    }
  );

  test("gets no ACK of the last boat there when it is back and somebody is faster with copies", async () => {
    startServer();
    await start("borealis", 3000, SPOT);
    boats.borealis.at = null;
    await start("aurora", 2000, SPOT);
    await sail("aurora", 2);
    leave("aurora");
    boats.borealis.at = SPOT;
    outrun = FAR;
    await sail("borealis", 1);
    // Until the server has heard it, it cannot know.
    allowedForeignAcks = foreignAcks;
    await sail("borealis", 5);
  });

  test.each([
    ["", 0],
    [", also if somebody else has long had its last one", 160]
  ])(
    "gets no ACK of another one that was heard once from its new IP address%s",
    async (_, time) => {
      startServer();
      await start("cumulus", 1000, { address: "10.0.0.3", port: 3000 });
      boats.cumulus.at = null;
      await sendValue("cumulus");
      await start("aurora", 2000, SPOT);
      if (time) {
        boats.aurora.at = null;
        await pass(1);
        await start("borealis", 3000, SPOT);
        await sail("borealis", time);
      }
      boats.aurora.at = ELSEWHERE;
      await sail("aurora", 2);
      arriveAt(ELSEWHERE, recorded("cumulus", PacketType.DATA)[0]);
      await settle();
      await pass(2);
      expect(received("cumulus")).toHaveLength(1);
    }
  );

  test.each([
    ["", ELSEWHERE, false],
    [", where that one was before", SPOT, true]
  ])(
    "gets no ACK of another one with nearly the same numbers before its own HELLO%s",
    async (_, at, isGone) => {
      startServer();
      await start("aurora", 2000, SPOT, { initialSequence: 5000 });
      await sail("aurora", 10);
      if (isGone) {
        leave("aurora");
        await pass(16);
      }
      await start("borealis", 3000, null, { initialSequence: 4980 });
      boats.borealis.at = at;
      await sail("borealis", 5);
      expect(received("borealis")).toHaveLength(5);
    }
  );

  test.each([
    ["", 22],
    [", also after a long time", 172]
  ])(
    "gets no ACK of the one that was there meanwhile once its first heartbeat comes from there%s",
    async (_, time) => {
      startServer();
      await start("borealis", 3000, SPOT);
      boats.borealis.pipeline.startHeartbeat(HUB.address, HUB.port, { heartbeatInterval: 25_000 });
      boats.borealis.at = null;
      await start("aurora", 2000, SPOT);
      await sail("aurora", time);
      leave("aurora");
      boats.borealis.at = SPOT;
      await pass(4);
      // Before that, the server cannot know.
      allowedForeignAcks = foreignAcks;
      await pass(10);
    }
  );

  test("gets no ACK for what another one sends again from elsewhere", async () => {
    startServer();
    await start("aurora", 2000, SPOT);
    await start("borealis", 3000, { address: "10.0.0.3", port: 3000 });
    await sail("aurora", 1);
    deaf = true;
    await sail("aurora", 1);
    deaf = false;
    boats.aurora.at = null;
    boats.borealis.at = SPOT;
    await sail("borealis", 1);
    arriveAt(ELSEWHERE, recorded("aurora", PacketType.DATA).pop());
    await settle();
    expect(received("borealis")).toHaveLength(1);
  });

  test("does not get the answers of one that has only been heard at its address", async () => {
    startServer();
    await start("aurora", 2000, SPOT);
    boats.aurora.at = ELSEWHERE;
    await sail("aurora", 2);
    leave("aurora");
    await start("borealis", 3000, ELSEWHERE);
    await sail("borealis", 2);
    answers = [];
    await pass(5);
    const acked = answers
      .filter(({ to, type }) => to === "10.0.0.2:2000" && type === PacketType.ACK)
      .map(({ packet }) => packet.readUInt32BE(15));
    expect(new Set(acked)).toEqual(new Set([nextOf("borealis") - 1]));
  });

  test("does not get older metadata in place of newer before the server knows it", async () => {
    startServer();
    await start("aurora", 2000, null);
    await describePaths("aurora", ["depth"], "ft");
    await describePaths("aurora", ["depth"], "m");
    const [older, newer] = recorded("aurora", PacketType.METADATA);
    for (const packet of [newer, older]) {
      arriveAt(SPOT, packet);
      await settle();
    }
    expect(unitsOf("depth")).toBe("m");
  });

  test("can send metadata from a new address at once when packets are bound to a run", async () => {
    const options = { epochBoundAuth: true };
    startServer(options);
    await start("aurora", 2000, SPOT, options);
    boats.aurora.at = ELSEWHERE;
    await sail("aurora", 1);
    await describePaths("aurora", ["depth"]);
    expect(described()).toEqual(["depth"]);
  });

  test("is asked for its metadata again when it says hello from another address", async () => {
    startServer();
    await start("aurora", 2000, SPOT);
    await sail("aurora", 2);
    const next = { ...SPOT, port: 1001 };
    boats.aurora.at = next;
    // The server does not take it from there yet.
    await describePaths("aurora", ["depth"]);
    expect(described()).toEqual([]);
    await boats.aurora.pipeline.sendHello(HUB.address, HUB.port);
    await settle();
    expect(isSentTo(next, PacketType.META_REQUEST)).toBe(true);
  });

  test.each([
    ["another server asks for that", {}, () => server.pipeline.requestFullStatusFromAllClients()],
    ["its session starts anew", { requestFullStatusOnRestart: true }, () => {}]
  ])(
    "is asked for its state at its next HELLO if %s while it cannot be reached",
    async (_, options, ask) => {
      startServer(options);
      await start("aurora", 2000, SPOT);
      await sail("aurora", 2);
      boats.aurora.at = null;
      await pass(400);
      await start("borealis", 3000, SPOT);
      const next = { ...SPOT, port: 1001 };
      const asked = () =>
        answers.filter(
          ({ to, type }) =>
            to === `${next.address}:${next.port}` && type === PacketType.FULL_STATUS_REQUEST
        ).length;
      mute = true;
      boats.aurora.at = next;
      await sail("aurora", 1);
      ask();
      await settle();
      expect(asked()).toBe(0);
      mute = false;
      for (let i = 0; i < 2; i++) {
        await boats.aurora.pipeline.sendHello(HUB.address, HUB.port);
        await settle();
      }
      expect(asked()).toBe(1);
    }
  );

  test("is asked for its state then as soon as its data comes from where the server answers", async () => {
    startServer();
    await start("aurora", 2000, SPOT);
    await sail("aurora", 2);
    boats.aurora.at = null;
    await start("borealis", 3000, SPOT);
    server.pipeline.requestFullStatusFromAllClients();
    await settle();
    boats.aurora.at = ELSEWHERE;
    await sail("aurora", 3);
    expect(askedAt()).toEqual(["10.0.0.1:1000", "10.0.0.2:2000"]);
  });

  test.each([
    ["a heartbeat", () => pass(25)],
    ["what it has sent before", () => arriveAt(SPOT, recorded("aurora", PacketType.DATA)[0])]
  ])(
    "is asked for its state then as soon as %s comes from where the server answers",
    async (_, hear) => {
      startServer();
      await start("aurora", 2000, SPOT);
      await sail("aurora", 1);
      boats.aurora.pipeline.startHeartbeat(HUB.address, HUB.port, { heartbeatInterval: 25_000 });
      boats.aurora.at = null;
      await start("borealis", 3000, SPOT);
      server.pipeline.requestFullStatusFromAllClients();
      await settle();
      boats.borealis.at = ELSEWHERE;
      await boats.borealis.pipeline.sendHello(HUB.address, HUB.port);
      await settle();
      answers = [];
      boats.aurora.at = SPOT;
      await hear();
      await settle();
      expect(isSentTo(SPOT, PacketType.FULL_STATUS_REQUEST)).toBe(true);
    }
  );

  test.each([
    ["heartbeats", () => pass(5)],
    ["what it has sent before", () => arriveAt(SPOT, recorded("aurora", PacketType.DATA)[0])]
  ])("is asked for it back at the address of its last HELLO, with %s only", async (_, hear) => {
    startServer();
    await start("aurora", 2000, SPOT);
    boats.aurora.at = ELSEWHERE;
    await sail("aurora", 1);
    boats.aurora.pipeline.startHeartbeat(HUB.address, HUB.port, { heartbeatInterval: 25_000 });
    boats.aurora.at = null;
    await pass(20);
    server.pipeline.requestFullStatusFromAllClients();
    await settle();
    expect(askedAt()).toEqual([]);
    boats.aurora.at = SPOT;
    await hear();
    await settle();
    // It has not been heard elsewhere for a while.
    expect(askedAt()).toEqual(["10.0.0.1:1000"]);
  });

  test("is asked for it with its next packet if another one is where its last data came from", async () => {
    startServer();
    await start("aurora", 2000, SPOT);
    await sail("aurora", 1);
    await start("borealis", 3000, ELSEWHERE);
    boats.aurora.at = null;
    await sendValue("aurora");
    arriveAt(ELSEWHERE, recorded("aurora", PacketType.DATA).pop());
    await settle();
    server.pipeline.requestFullStatusFromAllClients();
    await settle();
    expect(askedAt()).toEqual([]);
    boats.aurora.at = SPOT;
    await sendValue("aurora");
    await settle();
    expect(askedAt()).toEqual(["10.0.0.1:1000"]);
  });

  test("is asked for it at once where its last heartbeat came from", async () => {
    startServer();
    await start("aurora", 2000, SPOT);
    boats.aurora.at = ELSEWHERE;
    await sail("aurora", 1);
    boats.aurora.pipeline.startHeartbeat(HUB.address, HUB.port, { heartbeatInterval: 25_000 });
    boats.aurora.at = SPOT;
    await pass(26);
    server.pipeline.requestFullStatusFromAllClients();
    await settle();
    expect(askedAt()).toEqual(["10.0.0.1:1000"]);
  });

  test("is asked for it where its data comes from, though a heartbeat of before arrives late", async () => {
    startServer();
    await start("aurora", 2000, SPOT);
    boats.aurora.pipeline.startHeartbeat(HUB.address, HUB.port, { heartbeatInterval: 25_000 });
    await pass(25);
    boats.aurora.at = ELSEWHERE;
    await sail("aurora", 1);
    arriveAt(SPOT, recorded("aurora", PacketType.HEARTBEAT)[0]);
    await settle();
    server.pipeline.requestFullStatusFromAllClients();
    await settle();
    expect(isSentTo(ELSEWHERE, PacketType.FULL_STATUS_REQUEST)).toBe(true);
  });

  test("is asked for it in its next session if it has lost the one in which it could not be", async () => {
    startServer();
    await start("aurora", 2000, SPOT);
    await sail("aurora", 1);
    boats.aurora.at = null;
    await pass(20);
    server.pipeline.requestFullStatusFromAllClients();
    // The session ends after 5 minutes.
    await pass(320);
    expect(server.pipeline.getMetrics().totalSessions).toBe(0);
    answers = [];
    boats.aurora.at = SPOT;
    mute = true;
    await sail("aurora", 1);
    expect(askedAt()).toEqual(["10.0.0.1:1000"]);
  });

  test.each([
    ["", 0],
    [", though much that it has sent since got lost", 80_000]
  ])(
    "is asked for it with its first HELLO at a server if it could not be before%s",
    async (_, lost) => {
      startServer();
      await start("aurora", 2000, null);
      boats.aurora.at = SPOT;
      await sail("aurora", 1);
      boats.aurora.at = null;
      const builder = boats.aurora.pipeline.getPacketBuilder();
      builder.setSequence(builder.getCurrentSequence() + lost);
      await pass(20);
      server.pipeline.requestFullStatusFromAllClients();
      await settle();
      expect(askedAt()).toEqual([]);
      boats.aurora.at = SPOT;
      await boats.aurora.pipeline.sendHello(HUB.address, HUB.port);
      await settle();
      expect(askedAt()).toEqual(["10.0.0.1:1000"]);
    }
  );

  test("is still asked for it after a copy of its DATA has come from elsewhere", async () => {
    startServer();
    await start("aurora", 2000, SPOT);
    await sail("aurora", 1);
    await pass(20);
    server.pipeline.requestFullStatusFromAllClients();
    arriveAt(FAR, recorded("aurora", PacketType.DATA)[0]);
    await settle();
    expect(askedAt()).toEqual([]);
    await sail("aurora", 1);
    expect(askedAt()).toEqual(["10.0.0.1:1000"]);
  });

  test("is asked for it in the end if another one has said hello at its address and moved on", async () => {
    startServer();
    await start("aurora", 2000, SPOT);
    await sail("aurora", 1);
    boats.aurora.pipeline.startHeartbeat(HUB.address, HUB.port, { heartbeatInterval: 25_000 });
    boats.aurora.at = null;
    await start("borealis", 3000, SPOT);
    boats.borealis.at = ELSEWHERE;
    await sail("borealis", 1);
    boats.aurora.at = SPOT;
    server.pipeline.requestFullStatusFromAllClients();
    answers = [];
    await sail("borealis", 200);
    expect(askedAt()).toEqual(["10.0.0.1:1000"]);
  });

  test("is not asked for it at an address that it has left, where the server has not heard another one yet", async () => {
    startServer();
    await start("aurora", 2000, SPOT);
    boats.aurora.at = ELSEWHERE;
    await sail("aurora", 20);
    mute = true;
    await start("borealis", 3000, SPOT);
    server.pipeline.requestFullStatusFromAllClients();
    await settle();
    expect(askedAt()).toEqual(["10.0.0.2:2000"]);
  });

  test("is not asked for the state of an unknown one elsewhere that has nearly the same numbers", async () => {
    startServer();
    await start("borealis", 3000, null, { initialSequence: 5000 });
    boats.borealis.at = ELSEWHERE;
    await sail("borealis", 3);
    await pass(20);
    server.pipeline.requestFullStatusFromAllClients();
    await start("aurora", 2000, SPOT, { initialSequence: 5000 + NEAR_SEQUENCES });
    expect(askedAt()).toEqual([]);
    boats.borealis.pipeline.startHeartbeat(HUB.address, HUB.port, { heartbeatInterval: 25_000 });
    await pass(25);
    expect(askedAt()).toEqual(["10.0.0.2:2000"]);
  });

  test("is still asked for its own state if it says hello where an unknown one was", async () => {
    startServer();
    await start("aurora", 2000, SPOT);
    await pass(20);
    server.pipeline.requestFullStatusFromAllClients();
    await start("borealis", 3000, null);
    boats.borealis.at = ELSEWHERE;
    await sail("borealis", 1);
    boats.borealis.at = null;
    expect(askedAt()).toEqual([]);
    boats.aurora.at = ELSEWHERE;
    await boats.aurora.pipeline.sendHello(HUB.address, HUB.port);
    await settle();
    expect(askedAt()).toEqual(["10.0.0.2:2000"]);
  });

  test("is not asked for the state of an unknown one whose place it has", async () => {
    startServer();
    await start("aurora", 2000, null);
    boats.aurora.at = SPOT;
    await sail("aurora", 1);
    boats.aurora.at = null;
    await pass(20);
    server.pipeline.requestFullStatusFromAllClients();
    boats.aurora.at = SPOT;
    await boats.aurora.pipeline.sendHello(HUB.address, HUB.port);
    await settle();
    expect(askedAt()).toEqual(["10.0.0.1:1000"]);
    leave("aurora");
    mute = true;
    await start("borealis", 3000, SPOT);
    answers = [];
    await sail("borealis", 160);
    expect(askedAt()).toEqual([]);
  });

  test("is asked for it again if it could only be at an address where it is not", async () => {
    startServer();
    await start("borealis", 3000, ELSEWHERE);
    await start("aurora", 2000, SPOT);
    boats.borealis.at = null;
    boats.aurora.at = ELSEWHERE;
    await sail("aurora", 1);
    server.pipeline.requestFullStatusFromAllClients();
    await settle();
    expect(isSentTo(SPOT, PacketType.FULL_STATUS_REQUEST)).toBe(false);
    await boats.aurora.pipeline.sendHello(HUB.address, HUB.port);
    await settle();
    expect(askedAt()).toEqual(["10.0.0.2:2000"]);
  });

  test("is asked for its state also if somebody is faster with copies", async () => {
    startServer();
    await start("aurora", 2000, SPOT);
    outrun = FAR;
    await sail("aurora", 2);
    server.pipeline.requestFullStatusFromAllClients();
    await settle();
    expect(isSentTo(SPOT, PacketType.FULL_STATUS_REQUEST)).toBe(true);
  });

  test("is asked for it where it has just said hello, though only a copy of its DATA arrived", async () => {
    startServer();
    await start("aurora", 2000, SPOT);
    await pass(20);
    boats.aurora.at = ELSEWHERE;
    await boats.aurora.pipeline.sendHello(HUB.address, HUB.port);
    await settle();
    boats.aurora.at = null;
    outrun = FAR;
    await sail("aurora", 1);
    server.pipeline.requestFullStatusFromAllClients();
    await settle();
    expect(isSentTo(ELSEWHERE, PacketType.FULL_STATUS_REQUEST)).toBe(true);
  });

  test("is not asked for it at an address where one that has not said hello is by now", async () => {
    startServer();
    await start("aurora", 2000, SPOT);
    boats.aurora.at = ELSEWHERE;
    await sail("aurora", 1);
    mute = true;
    await start("borealis", 3000, SPOT);
    await sail("borealis", 1);
    await sail("aurora", 1);
    answers = [];
    server.pipeline.requestFullStatusFromAllClients();
    await settle();
    expect(askedAt()).toEqual(["10.0.0.2:2000"]);
    mute = false;
    await boats.borealis.pipeline.sendHello(HUB.address, HUB.port);
    await settle();
    expect(askedAt()).toEqual(["10.0.0.2:2000", "10.0.0.1:1000"]);
  });

  test("is not asked for it at an address where another one has been silent for long", async () => {
    startServer();
    await start("aurora", 2000, SPOT);
    boats.aurora.at = ELSEWHERE;
    await start("borealis", 3000, SPOT);
    await sail("aurora", 160);
    answers = [];
    server.pipeline.requestFullStatusFromAllClients();
    await settle();
    expect(askedAt()).toEqual(["10.0.0.2:2000"]);
  });

  test("is not asked for the state of another one that is late there", async () => {
    startServer();
    await start("aurora", 2000, SPOT);
    await sail("aurora", 2);
    boats.aurora.at = null;
    await sendValue("aurora");
    boats.aurora.at = SPOT;
    await start("borealis", 3000, ELSEWHERE);
    answers = [];
    arriveAt(ELSEWHERE, recorded("aurora", PacketType.DATA).pop());
    await settle();
    server.pipeline.requestFullStatusFromAllClients();
    await sail("aurora", 1);
    expect(askedAt()).toEqual(["10.0.0.1:1000"]);
    // Its own one waits for its next packet.
    await sail("borealis", 1);
    expect(askedAt()).toEqual(["10.0.0.1:1000", "10.0.0.2:2000"]);
  });

  // As clients before 4.1.
  test.each([
    ["at another IP address", ELSEWHERE, 60, 0],
    ["at its address after a long outage", SPOT, 400, 80_000]
  ])("that never says hello again is served %s", async (_, place, seconds, packets) => {
    startServer();
    await start("aurora", 2000, SPOT);
    await sail("aurora", 3);
    mute = true;
    boats.aurora.at = null;
    const builder = boats.aurora.pipeline.getPacketBuilder();
    builder.setSequence(builder.getCurrentSequence() + packets);
    await pass(seconds);
    for (let i = 0; i < 40; i++) {
      boats.aurora.at = i % 10 === 5 ? null : place;
      await sail("aurora", 1);
    }
    await pass(5);
    expect(received("aurora")).toHaveLength(43);
    expect(boats.aurora.metrics.queueDepth).toBe(0);
  });

  test("is asked for what got lost just before its first HELLO after a restart of the server", async () => {
    startServer();
    await start("aurora", 2000, SPOT);
    await sail("aurora", 2);
    server.pipeline.stop();
    startServer();
    for (const at of [SPOT, null, SPOT]) {
      boats.aurora.at = at;
      await sendValue("aurora");
      await settle();
    }
    await boats.aurora.pipeline.sendHello(HUB.address, HUB.port);
    await settle();
    await pass(1);
    expect(received("aurora")).toEqual(["aurora-2", "aurora-4", "aurora-3"]);
    expect(boats.aurora.metrics.queueDepth).toBe(0);
  });

  test("is still asked for it if another boat says hello with nearly the same sequence", async () => {
    allowedForeignAcks = NEAR_SEQUENCES;
    startServer();
    await start("aurora", 2000, SPOT);
    server.pipeline.stop();
    startServer();
    for (const at of [SPOT, null, SPOT]) {
      boats.aurora.at = at;
      await sendValue("aurora");
      await settle();
    }
    await start("borealis", 3000, ELSEWHERE, { initialSequence: nextOf("aurora") });
    await pass(1);
    expect(received("aurora")).toEqual(["aurora-0", "aurora-2", "aurora-1"]);
  });

  test("is asked for one of the last before that, also if the others came in the wrong order", async () => {
    startServer();
    await start("aurora", 2000, null);
    for (let i = 0; i < 3; i++) {
      await sendValue("aurora");
    }
    const [first, , third] = recorded("aurora", PacketType.DATA);
    await boats.aurora.pipeline.sendHello(HUB.address, HUB.port);
    boats.aurora.at = SPOT;
    for (const packet of [third, first, recorded("aurora", PacketType.HELLO).pop()]) {
      arriveAt(SPOT, packet);
      await settle();
    }
    await pass(1);
    expect(received("aurora").sort()).toEqual(["aurora-0", "aurora-1", "aurora-2"]);
  });

  test("goes on in one session after its first HELLO after a restart of the server", async () => {
    startServer();
    await start("aurora", 2000, SPOT);
    await sail("aurora", 2);
    server.pipeline.stop();
    startServer();
    await sail("aurora", 3);
    for (let i = 0; i < 3; i++) {
      await boats.aurora.pipeline.sendHello(HUB.address, HUB.port);
      await sail("aurora", 1);
    }
    const created = server.app.debug.mock.calls.filter(([text]) => /new client sess/.test(text));
    // That from before the HELLO, and its own.
    expect(created).toHaveLength(2);
    expect(received("aurora")).toHaveLength(6);
    expect(server.metrics.naksSent).toBe(0);
  });

  test("is not asked for what has overtaken its first HELLO after a restart of the server", async () => {
    startServer();
    await start("aurora", 2000, SPOT);
    await sail("aurora", 2);
    server.pipeline.stop();
    startServer();
    await sail("aurora", 1);
    boats.aurora.at = null;
    await boats.aurora.pipeline.sendHello(HUB.address, HUB.port);
    boats.aurora.at = SPOT;
    await sendValue("aurora");
    await settle();
    arriveAt(SPOT, recorded("aurora", PacketType.HELLO).pop());
    await settle();
    await sail("aurora", 2);
    expect(received("aurora")).toHaveLength(4);
    expect(server.metrics.naksSent).toBe(0);
  });

  test("gets its answers at once where it is after a restart of the server", async () => {
    startServer();
    await start("aurora", 2000, SPOT);
    await sail("aurora", 2);
    server.pipeline.stop();
    startServer();
    await sail("aurora", 2);
    // Before it has said hello.
    boats.aurora.at = ELSEWHERE;
    await sail("aurora", 2);
    expect(boats.aurora.metrics.queueDepth).toBe(0);
    expect(received("aurora")).toHaveLength(4);
  });

  describe("after an outage of many packets", () => {
    /** Let the boat be away for so long, and get on by so many packets meanwhile. */
    const beAway = async (seconds, packets, place = SPOT) => {
      const builder = boats.aurora.pipeline.getPacketBuilder();
      boats.aurora.at = null;
      builder.setSequence(builder.getCurrentSequence() + packets);
      await pass(seconds);
      boats.aurora.at = place;
    };

    test.each([
      ["its address", SPOT],
      ["a new address", ELSEWHERE]
    ])("goes on at %s", async (_, place) => {
      startServer();
      await start("aurora", 2000, SPOT);
      await sail("aurora", 3);
      await beAway(20, 20_000, place);
      await sail("aurora", 5);
      expect(received("aurora")).toHaveLength(8);
    });

    test("is known again when it says hello, if it was too many to tell before", async () => {
      startServer();
      await start("aurora", 2000, SPOT);
      await sail("aurora", 3);
      await beAway(100, 100_000, ELSEWHERE);
      await sail("aurora", 3);
      expect(addresses()).toEqual(["10.0.0.1:1000", "10.0.0.2:2000"]);
      await boats.aurora.pipeline.sendHello(HUB.address, HUB.port);
      await sail("aurora", 3);
      expect(received("aurora")).toHaveLength(9);
      expect(addresses()).toEqual(["10.0.0.2:2000"]);
    });

    test("goes on after its HELLO if another boat had these numbers", async () => {
      startServer();
      await start("borealis", 5000, ELSEWHERE, { initialSequence: 6000 });
      await sail("borealis", 3);
      await start("aurora", 2000, SPOT, { initialSequence: 1000 });
      await beAway(20, 5000);
      await boats.aurora.pipeline.sendHello(HUB.address, HUB.port);
      await sail("aurora", 5);
      expect(received("aurora")).toHaveLength(5);
    });
  });

  test("keeps its run when many addresses greeted since it started", async () => {
    startServer();
    await start("aurora", 2000, SPOT);
    await start("borealis", 3000, { ...ELSEWHERE, port: 10_000 });
    for (let i = 1; i <= 300; i++) {
      boats.borealis.at = { ...ELSEWHERE, port: 10_000 + i };
      await boats.borealis.pipeline.sendHello(HUB.address, HUB.port);
      if (i % 50 === 0) {
        await sail("aurora", 1);
      }
    }
    const [hello] = await unheard("cumulus", 4000);
    arriveAt(SPOT, hello);
    await settle();
    await sail("aurora", 3);
    expect(received("aurora")).toHaveLength(9);
    expect(peers()[0]).toBe("Aurora");
    // What it sent is still known.
    boats.aurora.sent.forEach((copy) => arriveAt(SPOT, copy));
    await settle();
    expect(received("aurora")).toHaveLength(9);
  });

  test("can turn fleet sharing off and restart at the same address", async () => {
    const fleet = { fleetSharing: { enabled: true } };
    startServer(fleet);
    await start("aurora", 1000, SPOT, fleet);
    await sail("aurora", 3);
    leave("aurora");
    await start("aurora", 2000, SPOT);
    await sail("aurora", 5);
    expect(received("aurora")).toHaveLength(8);
  });

  test("gets no more fleet data then, also if its clock was set back", async () => {
    const fleet = { fleetSharing: { enabled: true } };
    startServer(fleet);
    await start("cumulus", 3000, ELSEWHERE, fleet);
    await start("aurora", 1000, SPOT, fleet);
    await sail("cumulus", 2);
    await fleetDelivers("cumulus", "aurora");
    leave("aurora");
    const now = Date.now();
    jest.setSystemTime(now - 3600 * SECOND);
    await start("aurora", 2000, SPOT);
    jest.setSystemTime(now);
    await sail("aurora", 1);
    answers = [];
    await sail("cumulus", 5);
    const fleetData = answers.filter(({ type }) => type === PacketType.FLEET_DATA);
    expect(fleetData.filter(({ to }) => to === "10.0.0.1:1000")).toEqual([]);
  });

  test("is not taken for another one that had its numbers when its address changes", async () => {
    startServer();
    await start("borealis", 3000, ELSEWHERE, { initialSequence: 1000 });
    await sail("borealis", 20);
    await start("aurora", 2000, SPOT, { initialSequence: 1000 });
    await sail("aurora", 5);
    boats.aurora.at = { ...SPOT, port: 1001 };
    await sail("aurora", 5);
    expect(received("aurora")).toHaveLength(10);
    expect(expectedFrom(SPOT)).toBe(nextOf("aurora"));
  });

  test("can start in the same millisecond as another one", async () => {
    startServer();
    // The numbers of the second are just before those of the first.
    const now = Date.now();
    await start("aurora", now, SPOT, { initialSequence: 9_000_000 });
    await start("borealis", now, ELSEWHERE, { initialSequence: 1_000_000 });
    await sail("aurora", 3);
    await sail("borealis", 3);
    expect(received("aurora")).toHaveLength(3);
    expect(received("borealis")).toHaveLength(3);
    expect(peers()).toEqual(["Borealis", "Aurora"]);
  });

  test("changes its link: what arrived over the first one counts once and is acknowledged", async () => {
    startServer();
    await start("aurora", 2000, SPOT);
    await sail("aurora", 2);
    boats.aurora.at = null;
    await sail("aurora", 1);
    // The next one arrives, but not the answer.
    boats.aurora.at = SPOT;
    deaf = true;
    await sail("aurora", 1);
    deaf = false;
    boats.aurora.at = ELSEWHERE;
    await boats.aurora.pipeline.sendHello(HUB.address, HUB.port, { resync: true });
    const resent = recorded("aurora", PacketType.DATA).slice(-2);
    resent.forEach((packet) => arriveAt(ELSEWHERE, packet));
    await settle();
    await pass(1);
    expect(received("aurora").sort()).toEqual(["aurora-0", "aurora-1", "aurora-2", "aurora-3"]);
    expect(boats.aurora.metrics.queueDepth).toBe(0);
  });
});

describe("a boat that changes its link", () => {
  const missing = () => {
    const got = new Set(received("aurora"));
    return Array.from({ length: boats.aurora.count }, (_, i) => `aurora-${i}`).filter(
      (value) => !got.has(value)
    );
  };

  beforeEach(async () => {
    startServer();
    await start("aurora", 2000, SPOT);
    await sail("aurora", 2);
    boats.aurora.at = null;
  });

  test("is asked for what gets lost of those that it sends again after a long outage", async () => {
    // It has the last 50 only. Some of them would still fit into the server's window.
    const builder = boats.aurora.pipeline.getPacketBuilder();
    builder.setSequence(builder.getCurrentSequence() + 1000);
    for (let i = 0; i < 50; i++) {
      await sendValue("aurora");
    }
    boats.aurora.at = ELSEWHERE;
    await boats.aurora.pipeline.sendHello(HUB.address, HUB.port, { resync: true });
    const resent = recorded("aurora", PacketType.DATA).slice(-50);
    resent.filter((_, i) => i !== 10).forEach((packet) => arriveAt(ELSEWHERE, packet));
    await settle();
    server.pipeline.startMetricsPublishing();
    const losses = [];
    await sail("aurora", 2, () => losses.push(server.metrics.packetLoss));
    expect(missing()).toEqual([]);
    // What got lost in the outage does not count.
    expect(Math.max(...losses, server.metrics.packetLoss)).toBeLessThan(0.1);
    expect(boats.aurora.metrics.queueDepth).toBe(0);
  });

  test("is asked for what got lost among those that have overtaken its HELLO", async () => {
    await boats.aurora.pipeline.sendHello(HUB.address, HUB.port, { resync: true });
    for (const at of [ELSEWHERE, null, ELSEWHERE]) {
      boats.aurora.at = at;
      await sendValue("aurora");
      await settle();
    }
    arriveAt(ELSEWHERE, recorded("aurora", PacketType.HELLO).pop());
    await settle();
    await pass(1);
    expect(missing()).toEqual([]);
    expect(boats.aurora.metrics.queueDepth).toBe(0);
  });
});

describe("what the dashboard shows", () => {
  beforeEach(() => startServer());

  test("the sequence number is that of the boat's newest run", async () => {
    server.pipeline.startMetricsPublishing();
    for (const epoch of [1000, 2000]) {
      if (boats.aurora) {
        leave("aurora");
      }
      await start("aurora", epoch, SPOT);
      await sail("aurora", 3);
    }
    await pass(2);
    const published = server.app.handleMessage.mock.calls
      .flatMap(([, delta]) => delta.updates)
      .flatMap(({ values = [] }) => values)
      .filter(({ path }) => path === "networking.edgeLink.sequenceNumber");
    expect(published.pop().value).toBe(nextOf("aurora"));
  });

  test("the sequence number is that of the boat that came last, also in the same instant", async () => {
    await start("aurora", 2000, SPOT);
    leave("aurora");
    await start("borealis", 3000, SPOT);
    expect(expectedFrom(SPOT)).toBe(nextOf("borealis"));
  });

  test("a recorded HELLO shows a wrong boat until the next data at most", async () => {
    await start("borealis", 3000, ELSEWHERE);
    await start("aurora", 2000, SPOT);
    await sail("aurora", 3);
    // It has arrived before, from the other boat.
    arriveAt(SPOT, recorded("borealis", PacketType.HELLO)[0]);
    await settle();
    expect(peers()).toEqual(["Aurora", "Borealis"]);
    // This one has not.
    const [hello] = await unheard("cumulus", 4000);
    arriveAt(SPOT, hello);
    await settle();
    expect(peers()[0]).toBe("Cumulus");
    await sail("aurora", 1);
    expect(peers()[0]).toBe("Aurora");
    expect(expectedFrom(SPOT)).toBe(nextOf("aurora"));
  });
});
