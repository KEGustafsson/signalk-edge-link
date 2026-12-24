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
const { PacketType } = require("../../lib/packet");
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
  cumulus: { mmsi: "230000013", name: "Cumulus" }
};

let boats;
let inFlight;
let server;
/** While true, the answers of the server get lost. */
let deaf;
/** An address that a copy of each packet of the boats comes from before the packet itself. */
let outrun;
/** Where the server cannot send anything to. */
let unreachable;
/** What the server sent, and where to. */
let answers;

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
      if (`${address}:${port}` === unreachable) {
        done?.(new Error("EHOSTUNREACH"));
        return;
      }
      if (boat && !deaf) {
        inFlight.push(boat.pipeline.handleControlPacket(Buffer.from(packet), HUB));
      }
      done?.(null);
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
  unreachable = null;
  deaf = false;
  outrun = null;
});

afterEach(() => {
  Object.values(boats).forEach(({ pipeline }) => pipeline.stop());
  server.pipeline.stop();
  // Not even for a run that is not in use.
  expect(jest.getTimerCount()).toBe(0);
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
    ["port", { ...SPOT, port: 1001 }],
    ["address", ELSEWHERE]
  ])("nothing is lost when the network gives the boat another %s", async (_what, place) => {
    await start("aurora", 2000, SPOT, options);
    await sail("aurora", 3);
    const [name] = peers();
    boats.aurora.at = place;
    await sail("aurora", 5);
    expect(received("aurora")).toHaveLength(8);
    expect(addresses()).toEqual([`${place.address}:${place.port}`]);
    expect(peers()).toEqual([name]);
    expect(boats.aurora.metrics.linkStatus.state).toBe("connected");
    // What it sent from there counts once as well.
    boats.aurora.sent.forEach((copy) => [SPOT, place].forEach((from) => arriveAt(from, copy)));
    await settle();
    expect(received("aurora")).toHaveLength(8);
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
    // Nor when that is so from its first HELLO on. It still learns what arrived.
    await start("borealis", 3000, ELSEWHERE, options);
    await sail("borealis", 3);
    expect(boats.borealis.metrics.queueDepth).toBe(0);
    outrun = null;
    await sail("borealis", 5);
    expect(received("borealis")).toHaveLength(8);
    expect(addresses()).toEqual(["10.0.0.1:1000", "10.0.0.2:2000"]);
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
    // Without an answer, its HELLO comes again.
    await sail("borealis", 10);
    expect(peers()).toEqual(["Borealis", "Aurora"]);
    expect(received("borealis")).toHaveLength(11);
    expect(recorded("borealis", PacketType.HELLO)).toHaveLength(2);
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

  test("two boats with such a version can have the same numbers", async () => {
    const options = { initialSequence: 0 };
    await start("aurora", 0, SPOT, options);
    await sail("aurora", 5);
    // Its HELLO gets lost, and what it sent until the other one is behind.
    await start("borealis", 0, null, options);
    await sail("borealis", 5);
    boats.borealis.at = ELSEWHERE;
    await sail("borealis", 8);
    await sail("aurora", 3);
    expect([received("aurora").length, received("borealis").length]).toEqual([8, 8]);
    expect(addresses().sort()).toEqual(["10.0.0.1:1000", "10.0.0.2:2000"]);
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
      await start("aurora", 1000 + run, { ...ELSEWHERE, port: 2000 + run });
      boats.aurora.at = { ...SPOT, port: 1000 + run };
      await sail("aurora", 4);
      expect(expectedFrom(boats.aurora.at)).toBe(nextOf("aurora"));
      leave("aurora");
    }
    expect(addresses()).toEqual(Array.from({ length: 7 }, (_, run) => `10.0.0.1:${1000 + run}`));
  });

  test("a boat that only gets another port takes no session from the others there", async () => {
    for (let run = 0; run < 5; run++) {
      boats.aurora?.pipeline.stop();
      await start("aurora", 1000 + run, { ...SPOT, port: 1000 + run });
    }
    boats.aurora.at = { ...SPOT, port: 2000 };
    await sail("aurora", 4);
    expect(addresses()).toEqual([1000, 1001, 1002, 1003, 2000].map((port) => `10.0.0.1:${port}`));
  });

  test("a boat that the server does not know takes no session from them", async () => {
    for (let port = 1; port <= 5; port++) {
      await start("cumulus", 1000 + port, { ...SPOT, port });
      leave("cumulus");
    }
    const before = addresses();
    await start("aurora", 2000, null);
    boats.aurora.at = { ...SPOT, port: 6 };
    await describePaths("aurora", ["depth"]);
    await sail("aurora", 1);
    expect(described()).toEqual(["depth"]);
    expect(addresses()).toEqual([...before, "10.0.0.1:6"]);
  });

  test("a boat's metadata is not taken for that of one that is about to leave its address", async () => {
    await start("aurora", 2000, SPOT);
    await sail("aurora", 2);
    await describePaths("aurora", ["depth", "speed"]);
    await start("borealis", 3000, ELSEWHERE);
    boats.aurora.at = FAR;
    boats.borealis.at = SPOT;
    await sail("borealis", 1);
    await sendValue("aurora");
    await settle();
    expect(addresses()).not.toContain("10.0.0.66:6666");
    await describePaths("borealis", ["wind"]);
    expect(described()).toEqual(["depth", "speed", "wind"]);
  });

  test("a boat keeps its session among them when its metadata comes from there first", async () => {
    for (let run = 0; run < 5; run++) {
      boats.borealis?.pipeline.stop();
      await start("borealis", 1000 + run, { ...SPOT, port: 1000 + run });
    }
    await start("aurora", 2000, ELSEWHERE);
    await sail("aurora", 2);
    boats.aurora.at = { ...SPOT, port: 2000 };
    await describePaths("aurora", ["depth"]);
    await sail("aurora", 4);
    expect(addresses()).toContain("10.0.0.1:2000");
    const texts = server.app.debug.mock.calls.map(([text]) => text);
    const isNew = (text) => /new client session: 10.0.0.2:2000/.test(text);
    expect(texts.filter(isNew)).toHaveLength(1);
  });

  test("it does not get the fleet data meant for the last boat", async () => {
    const fleet = { fleetSharing: { enabled: true } };
    server.pipeline.stop();
    startServer(fleet);
    await start("aurora", 3000, SPOT, fleet);
    await start("cumulus", 4000, ELSEWHERE, fleet);
    await sail("cumulus", 2);
    await fleetDelivers("cumulus", "aurora");
    leave("aurora");
    await start("borealis", 1000, SPOT, fleet);
    await sail("borealis", 1);
    await sail("cumulus", 30);
    await fleetDelivers("cumulus", "borealis");
    expect(boats.borealis.metrics.fleet.rejectedPackets).toBe(0);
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
    const options = { useValueDedup: true };
    startServer(options);
    const sendState = async (state) => {
      const values = [{ path: "navigation.state", value: `aurora-${state}` }];
      const delta = { context: "vessels.urn:mrn:imo:mmsi:230000011", updates: [{ values }] };
      await boats.aurora.pipeline.sendDelta([delta], SECRET_KEY, HUB.address, HUB.port);
      await settle();
      await pass(1);
    };
    await start("aurora", 1000, null, { ...options, initialSequence: 5000 + ahead });
    await sendState("moored");
    const old = recorded("aurora", PacketType.DATA).pop();
    leave("aurora");
    await start("aurora", 2000, SPOT, { ...options, initialSequence: 5000 });
    await sendState("sailing");
    await sendState("sailing");
    arriveAt(FAR, old);
    await settle();
    for (let i = 0; i < 10; i++) {
      await sendState("sailing");
    }
    const states = received("aurora");
    expect(states.filter((state) => state === "aurora-moored").length).toBeLessThanOrEqual(6);
    expect(states.pop()).toBe("aurora-sailing");
  });

  test("does not stop the boat when the run that it is of had the boat's numbers", async () => {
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

  test("does not keep the answers of the server from the boat", async () => {
    startServer();
    const packets = await unheard("borealis", 3000, {}, 40);
    await start("aurora", 2000, SPOT);
    // Each arrives right after one of the boat, before the server acknowledges that.
    await sail("aurora", 40, (i) => arriveAt(SPOT, packets[i]));
    expect(boats.aurora.metrics.linkStatus.state).toBe("connected");
    expect(recorded("aurora", PacketType.HELLO)).toHaveLength(1);
    expect(boats.aurora.metrics.retransmissions ?? 0).toBe(0);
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

  test("goes on when the network gives the boat another port", async () => {
    boats.aurora.at = { ...SPOT, port: 1001 };
    await sail("aurora", 4);
    await sail("borealis", 1);
    await bothDeliver();
    afterOneHello();
    expect(dataTo(boats.aurora.at).length).toBeGreaterThan(0);
  });

  test("brings what got lost while the port changed, also if nothing new follows", async () => {
    boats.aurora.at = null;
    await sail("borealis", 3);
    boats.aurora.at = { ...SPOT, port: 1001 };
    await sail("aurora", 1);
    await pass(5);
    expect(received("borealis", boats.aurora).pop()).toBe("borealis-4");
    afterOneHello();
  });

  test("goes on where the boat's packets come from, also if from two addresses in turn", async () => {
    for (let i = 0; i < 12; i++) {
      boats.aurora.at = { ...SPOT, port: 1001 + (i % 2) };
      await sail("aurora", 1);
    }
    expect(["10.0.0.1:1001", "10.0.0.1:1002"]).toContain(addresses().pop());
    await bothDeliver();
    afterOneHello();
  });

  test("goes on at once where two others were just now", async () => {
    const at = { ...SPOT, port: 1001 };
    for (const epoch of [4000, 5000]) {
      await start("cumulus", epoch, at, fleet);
      await sail("cumulus", 1);
      leave("cumulus");
    }
    boats.aurora.at = at;
    await sail("aurora", 4);
    expect(received("aurora")).toHaveLength(boats.aurora.count);
    expect(addresses()).not.toContain("10.0.0.1:1000");
    await bothDeliver();
    afterOneHello();
  });

  test("goes on at once at a new port also after an outage of many packets", async () => {
    boats.aurora.at = null;
    await sail("borealis", 100);
    boats.aurora.at = { ...SPOT, port: 1001 };
    await sail("aurora", 1);
    await sail("borealis", 4);
    expect(received("borealis", boats.aurora)).toContain("borealis-103");
  });

  test.each([
    ["its data", PacketType.DATA, () => sail("borealis", 1)],
    ["its data, with no fleet data for it,", PacketType.DATA, () => pass(1)],
    ["what it has reported", PacketType.FLEET_ACK, () => sail("borealis", 1)]
  ])(
    "goes on at a boat's new port while copies of %s come from the old one",
    async (_, type, go) => {
      const [copy] = recorded("aurora", type).slice(-1);
      boats.aurora.at = { ...SPOT, port: 1001 };
      const isThere = [];
      for (let i = 0; i < 20; i++) {
        await sendValue("aurora");
        arriveAt(SPOT, type === PacketType.DATA ? recorded("aurora", type).pop() : copy);
        await go();
        isThere.push(addresses().includes("10.0.0.1:1001"));
      }
      // Once it is there, it stays.
      expect(isThere.slice(0, 3)).toContain(true);
      expect(isThere.slice(2)).not.toContain(false);
      await bothDeliver();
      afterOneHello();
    }
  );

  test("goes on where a silent boat gets it, though its packet came from elsewhere", async () => {
    boats.aurora.at = null;
    await sail("aurora", 1);
    boats.aurora.at = SPOT;
    arriveAt(FAR, recorded("aurora", PacketType.DATA).pop());
    await sail("borealis", 8);
    await fleetDelivers("borealis", "aurora");
    expect(dataTo(FAR)).toEqual([]);
  });

  test("goes on at a boat's new port though copies from elsewhere are faster", async () => {
    const acknowledged = recorded("aurora", PacketType.FLEET_ACK);
    expect(acknowledged.length).toBeGreaterThan(0);
    outrun = FAR;
    boats.aurora.at = { ...SPOT, port: 1001 };
    for (let i = 0; i < 15; i++) {
      await sendValue("aurora");
      acknowledged.forEach((copy) => arriveAt(FAR, copy));
      await sail("borealis", 1);
    }
    await bothDeliver();
    afterOneHello();
    expect(addresses()).toContain("10.0.0.1:1001");
  });

  test("goes on at a boat's new port though somebody at the old one is faster", async () => {
    outrun = SPOT;
    boats.aurora.at = { ...SPOT, port: 1001 };
    for (let i = 0; i < 10; i++) {
      await sendValue("aurora");
      await sail("borealis", 1);
    }
    expect(addresses()).toContain("10.0.0.1:1001");
    await bothDeliver();
    afterOneHello();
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

  test("counts no conflict when a boat restarts at its address", async () => {
    leave("aurora");
    await start("aurora", 2001, SPOT, fleet);
    boats.aurora.count = 100;
    await sail("aurora", 1);
    await sail("borealis", 1);
    await bothDeliver();
    expect(server.metrics.fleet.identityConflicts).toBe(0);
  });

  test("shows contact with a boat that only receives", async () => {
    await sail("aurora", 20);
    const senders = listLinkPeers({ pipelineServer: server.pipeline });
    const { lastSeenMs } = senders.find(({ name }) => name === "Borealis");
    expect(lastSeenMs).toBeLessThanOrEqual(2 * SECOND);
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

  test("sends nothing new to an address before the boat has got something there", async () => {
    boats.aurora.at = null;
    await sail("aurora", 1);
    const [unknown] = recorded("aurora", PacketType.DATA).slice(-1);
    await sail("borealis", 2);
    arriveAt(FAR, unknown);
    await pass(3);
    expect(addresses()).toContain("10.0.0.66:6666");
    // Somebody sends copies of what the boat has acknowledged.
    const copies = recorded("aurora", PacketType.FLEET_ACK);
    expect(copies.length).toBeGreaterThan(0);
    await sail("borealis", 10, () => copies.forEach((copy) => arriveAt(FAR, copy)));
    expect(new Set(dataTo(FAR)).size).toBeLessThanOrEqual(3);
    // The boat itself does get there.
    boats.aurora.at = { address: "10.0.0.7", port: 7000 };
    await sail("aurora", 4);
    await sail("borealis", 5);
    await bothDeliver();
  });
});

test("somebody who sends a HELLO again and again from two ports does not get more for it", async () => {
  const fleet = { fleetSharing: { enabled: true } };
  startServer(fleet);
  await start("borealis", 3000, ELSEWHERE, fleet);
  await sail("borealis", 2);
  const [hello] = await unheard("cumulus", 1000, fleet);
  answers = [];
  const ports = new Set();
  for (let second = 0; second < 300; second++) {
    // From where the server does not send to yet, so that it goes there.
    const isAtFirst = addresses().includes(`${FAR.address}:1`);
    ports.add(isAtFirst);
    arriveAt({ ...FAR, port: isAtFirst ? 2 : 1 }, hello);
    if (second % 20 === 0) {
      await sendValue("borealis");
    }
    await pass(1);
  }
  expect(ports.size).toBe(2);
  const isThere = ({ to }) => to.startsWith(FAR.address);
  const count = (type) =>
    answers.filter((answer) => isThere(answer) && answer.type === type).length;
  // One each 20 s, and repeats of it.
  expect(count(PacketType.HELLO_ACK)).toBeLessThanOrEqual(20);
  expect(count(PacketType.FLEET_DATA)).toBeLessThanOrEqual(4 * 16);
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

  test("keeps its session at a new address, also for what it sends besides its data", async () => {
    startServer();
    await start("aurora", 2000, SPOT);
    await sail("aurora", 1);
    boats.aurora.at = ELSEWHERE;
    await sendValue("aurora");
    await describePaths("aurora", ["depth"]);
    await sail("aurora", 3);
    expect(described()).toEqual(["depth"]);
    const created = server.app.debug.mock.calls.filter(([text]) => /new client sess/.test(text));
    expect(created).toHaveLength(1);
  });

  // The server asks it at once, and again.
  test.each([
    ["and the server seldom sends anything", false, { reliability: { ackInterval: 5000 } }],
    ["also if the question got lost", true, {}]
  ])("with fleet sharing stays where it answers, %s", async (_, isLost, options) => {
    const fleetSharing = { enabled: true, batchIntervalMs: 10_000 };
    startServer({ fleetSharing, ...options });
    await start("aurora", 2000, SPOT, { fleetSharing: { enabled: true } });
    await sail("aurora", 2);
    boats.aurora.at = null;
    await sail("aurora", 1);
    boats.aurora.at = SPOT;
    deaf = isLost;
    arriveAt(FAR, recorded("aurora", PacketType.DATA).pop());
    await settle();
    deaf = false;
    await pass(10);
    expect(addresses()).toEqual(["10.0.0.1:1000"]);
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

  test.each([
    ["", false, 8],
    // Then the server does not know what the boat waits for, until it asks again.
    [", also if its next HELLO gets lost", true, 70],
    [", also if its port changes again every 30 s then", true, 70, 30]
  ])(
    "gets fleet data though the answer to its first HELLO went to its last port%s",
    async (...row) => {
      const [, isLost, within, every = Infinity] = row;
      const fleet = { fleetSharing: { enabled: true } };
      startServer(fleet);
      await start("borealis", 3000, ELSEWHERE, fleet);
      deaf = true;
      await start("aurora", 2000, SPOT, fleet);
      boats.aurora.at = isLost ? null : { ...SPOT, port: 1001 };
      await pass(1);
      deaf = false;
      boats.aurora.at = { ...SPOT, port: 1001 };
      for (let i = 0; i < within; i++) {
        boats.aurora.at = { ...SPOT, port: 1001 + Math.floor(i / every) };
        await sendValue("aurora");
        await sail("borealis", 1);
      }
      expect(received("borealis", boats.aurora)).toContain(`borealis-${within - 2}`);
    }
  );

  test("keeps its rate in the fleet when its port changes", async () => {
    const fleet = { fleetSharing: { enabled: true } };
    startServer(fleet);
    await start("borealis", 3000, ELSEWHERE, fleet);
    await start("aurora", 2000, SPOT, fleet);
    await sail("aurora", 2);
    await sail("borealis", 12);
    boats.aurora.at = { ...SPOT, port: 1001 };
    // The server has sent some to the last port meanwhile.
    await sail("aurora", 6);
    expect(server.metrics.fleet).toMatchObject({ rateBackoffs: 0, minRateFactor: 1 });
  });

  describe("is asked for all its values", () => {
    const requests = () =>
      answers
        .filter(({ type }) => type === PacketType.FULL_STATUS_REQUEST)
        .map(({ to }) => to)
        .sort();
    const askedAt = async () => {
      answers = [];
      server.pipeline.requestFullStatusFromAllClients();
      await settle();
      return requests();
    };

    test("also when a recorded packet of another one has just come from its address", async () => {
      startServer();
      await unheard("borealis", 3000);
      await start("aurora", 2000, SPOT);
      await sail("aurora", 2);
      arriveAt(SPOT, recorded("borealis", PacketType.DATA)[0]);
      await settle();
      expect(await askedAt()).toEqual(["10.0.0.1:1000"]);
    });

    test("also while it moves and another one is where it was, but not when it has left", async () => {
      startServer();
      await start("aurora", 2000, SPOT);
      await sail("aurora", 2);
      boats.aurora.at = ELSEWHERE;
      await sendValue("aurora");
      await settle();
      await start("borealis", 3000, SPOT);
      expect(await askedAt()).toEqual(["10.0.0.1:1000", "10.0.0.2:2000"]);
      leave("borealis");
      await pass(1);
      await start("cumulus", 4000, SPOT);
      expect(await askedAt()).toEqual(["10.0.0.1:1000", "10.0.0.2:2000"]);
    });

    describe("later, if the server waits for its HELLO", () => {
      const NEXT = { ...SPOT, port: 1001 };
      const sayHello = () => boats.aurora.pipeline.sendHello(HUB.address, HUB.port);

      test.each([
        ["with that", sayHello],
        [
          "with its data after the wait",
          async () => {
            boats.aurora.at = null;
            await pass(10);
            boats.aurora.at = SPOT;
            await sendValue("aurora");
          }
        ]
      ])("%s", async (_, goOn) => {
        startServer();
        await start("borealis", 3000, NEXT);
        await start("aurora", 2000, null);
        boats.aurora.at = SPOT;
        await sendValue("aurora");
        await settle();
        expect(await askedAt()).toEqual(["10.0.0.1:1001"]);
        await goOn();
        await settle();
        expect(requests()).toEqual(["10.0.0.1:1000", "10.0.0.1:1001"]);
        await sendValue("aurora");
        await settle();
        expect(requests()).toHaveLength(2);
      });

      test.each([
        ["", 0, ["10.0.0.1:1000"]],
        [", after an outage", 400, []]
      ])("also if only that tells that it has moved%s", async (_, seconds, first) => {
        const options = { authenticatedHeaders: false };
        startServer(options);
        await start("aurora", 2000, SPOT, options);
        await sail("aurora", 2);
        boats.aurora.at = null;
        await pass(seconds);
        boats.aurora.at = NEXT;
        await sendValue("aurora");
        await settle();
        expect(await askedAt()).toEqual(first);
        await sayHello();
        await settle();
        expect(requests()).toContain("10.0.0.1:1001");
      });
    });

    test("with its next data, if somebody has just sent a newer HELLO from its address", async () => {
      startServer();
      await start("aurora", 2000, SPOT);
      await pass(1);
      const [hello] = await unheard("borealis", 3000);
      arriveAt(SPOT, hello);
      await settle();
      expect(await askedAt()).toHaveLength(1);
      await sendValue("aurora");
      await settle();
      expect(requests()).toHaveLength(2);
    });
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

  test.each([
    ["", null],
    [", also if nothing can be sent to the old one", "10.0.0.1:1000"]
  ])("is asked for what got lost right after its address changed%s", async (_, place) => {
    startServer();
    await start("aurora", 2000, SPOT);
    await sail("aurora", 2);
    unreachable = place;
    for (const at of [ELSEWHERE, null, ELSEWHERE]) {
      boats.aurora.at = at;
      await sendValue("aurora");
      await settle();
    }
    await pass(1);
    expect(received("aurora")).toHaveLength(5);
    expect(addresses()).toEqual(["10.0.0.1:1000"]);
    const said = server.app.debug.mock.calls.flat();
    const failure = "[v2-server] cannot send to 10.0.0.1:1000: EHOSTUNREACH";
    expect(said.includes(failure)).toBe(place !== null);
    expect(server.app.error.mock.calls.flat().filter((text) => /NAK/.test(text))).toEqual([]);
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
      expect(addresses()).toEqual([`${place.address}:${place.port}`]);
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

    test("counts for no other boat that had these numbers", async () => {
      startServer();
      await start("borealis", 5000, ELSEWHERE, { initialSequence: 6000 });
      await sail("borealis", 3);
      await start("aurora", 2000, SPOT, { initialSequence: 1000 });
      const place = { ...SPOT, port: 1001 };
      await beAway(20, 5000, place);
      await sail("aurora", 3);
      expect(received("aurora")).toHaveLength(3);
      expect(expectedFrom(place)).toBe(nextOf("aurora"));
      expect(expectedFrom(ELSEWHERE)).toBe(nextOf("borealis"));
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
    expect(addresses()).toEqual(["10.0.0.2:2000", "10.0.0.1:1001"]);
    expect(expectedFrom(boats.aurora.at)).toBe(nextOf("aurora"));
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
