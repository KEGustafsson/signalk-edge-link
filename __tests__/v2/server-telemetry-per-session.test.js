"use strict";

/**
 * I8: on a server with several clients each session keeps its own reported
 * telemetry; the single-slot fields describe the named owner.
 */

const zlib = require("zlib");
const { promisify } = require("util");
const { PacketBuilder, PacketType } = require("../../lib/packet");
const { encryptBinary } = require("../../lib/crypto");
const { encodeSenderIdentity } = require("../../lib/codec/sender-identity");
const createMetrics = require("../../lib/metrics");
const { createPipeline } = require("../../lib/pipeline-factory");
const { listLinkPeers } = require("../../lib/routes/link-health");
const { REMOTE_TELEMETRY_TTL_MS } = require("../../lib/foundation/constants");

const SECRET_KEY = "12345678901234567890123456789012";
const brotliCompressAsync = promisify(zlib.brotliCompress);

async function report(pipeline, rinfo, name, rtt, extra = [], only = null) {
  const hello = new PacketBuilder({
    protocolVersion: 3,
    secretKey: SECRET_KEY,
    initialSequence: 100
  }).buildHelloPacket({ clientId: name, instanceId: name });
  await pipeline.receivePacket(hello, SECRET_KEY, rinfo);
  const delta = [
    {
      context: "vessels.self",
      updates: [
        {
          source: { label: "signalk-edge-link-client-telemetry", type: "plugin" },
          timestamp: new Date().toISOString(),
          values: only ?? [
            { path: "networking.edgeLink.rtt", value: rtt },
            { path: "networking.edgeLink.packetLoss", value: 0.01 },
            ...extra
          ]
        }
      ]
    }
  ];
  const compressed = await brotliCompressAsync(Buffer.from(JSON.stringify(delta)));
  const data = new PacketBuilder({
    protocolVersion: 3,
    secretKey: SECRET_KEY,
    initialSequence: 100
  }).buildDataPacket(encryptBinary(compressed, SECRET_KEY), { compressed: true, encrypted: true });
  await pipeline.receivePacket(data, SECRET_KEY, rinfo);
}

test("each session reports its own telemetry; the slot names its owner", async () => {
  const app = { debug: jest.fn(), error: jest.fn(), handleMessage: jest.fn() };
  const state = {
    options: {
      secretKey: SECRET_KEY,
      udpPort: 12345,
      protocolVersion: 3,
      authenticatedHeaders: false,
      reliability: {}
    },
    socketUdp: { send: (b, p, a, cb) => cb && cb(null) },
    instanceId: null
  };
  const metricsApi = createMetrics();
  const pipeline = createPipeline(2, "server", app, state, metricsApi);
  const a = { address: "10.0.0.1", port: 1000 };
  const b = { address: "10.0.0.2", port: 2000 };

  await report(pipeline, a, "alpha", 40);
  await report(pipeline, b, "bravo", 900);

  const m = pipeline.getMetrics();
  const byAddress = Object.fromEntries(m.sessions.map((s) => [s.address, s]));
  expect(byAddress["10.0.0.1:1000"].remoteTelemetry.rtt).toBe(40);
  expect(byAddress["10.0.0.2:2000"].remoteTelemetry.rtt).toBe(900);
  expect(byAddress["10.0.0.2:2000"].clientId).toBe("bravo");
  expect(m.telemetryOwner).toBe("10.0.0.1:1000");
  expect(metricsApi.metrics.remoteNetworkQuality.rtt).toBe(40);

  // The client's RTT spaces that session's NAK retries (first session = alpha).
  expect(pipeline.getSequenceTracker().rttEstimate).toBe(40);
  pipeline.stop();
});

test("a new owner's report does not keep the previous owner's fields", async () => {
  const app = { debug: jest.fn(), error: jest.fn(), handleMessage: jest.fn() };
  const state = {
    options: {
      secretKey: SECRET_KEY,
      udpPort: 12345,
      protocolVersion: 3,
      authenticatedHeaders: false,
      reliability: {}
    },
    socketUdp: { send: (b, p, a, cb) => cb && cb(null) },
    instanceId: null
  };
  const metricsApi = createMetrics();
  const pipeline = createPipeline(2, "server", app, state, metricsApi);
  const clock = jest.spyOn(Date, "now").mockReturnValue(1_000_000);
  try {
    await report(pipeline, { address: "10.0.0.1", port: 1000 }, "alpha", 40, [
      { path: "networking.edgeLink.jitter", value: 7 }
    ]);
    // Alpha goes quiet past the slot's TTL; bravo has not timed jitter yet.
    clock.mockReturnValue(1_060_000);
    await report(pipeline, { address: "10.0.0.2", port: 2000 }, "bravo", 900);

    expect(pipeline.getMetrics().telemetryOwner).toBe("10.0.0.2:2000");
    expect(metricsApi.metrics.remoteNetworkQuality.rtt).toBe(900);
    expect(metricsApi.metrics.remoteNetworkQuality.jitter).toBeUndefined();
    expect(metricsApi.metrics.jitter).toBeUndefined();
  } finally {
    clock.mockRestore();
    pipeline.stop();
  }
});

test("a report with no accepted value does not take or refresh the slot", async () => {
  const app = { debug: jest.fn(), error: jest.fn(), handleMessage: jest.fn() };
  const state = {
    options: {
      secretKey: SECRET_KEY,
      udpPort: 12345,
      protocolVersion: 3,
      authenticatedHeaders: false,
      reliability: {}
    },
    socketUdp: { send: (b, p, a, cb) => cb && cb(null) },
    instanceId: null
  };
  const metricsApi = createMetrics();
  const pipeline = createPipeline(2, "server", app, state, metricsApi);
  try {
    await report(
      pipeline,
      { address: "10.0.0.1", port: 1000 },
      "alpha",
      0,
      [],
      [{ path: "networking.edgeLink.rtt", value: -1 }]
    );
    expect(pipeline.getMetrics().telemetryOwner).toBeNull();
    expect(metricsApi.metrics.remoteNetworkQuality?.lastUpdate ?? 0).toBe(0);
  } finally {
    pipeline.stop();
  }
});

describe("when another client gets the address", () => {
  const rinfo = { address: "10.0.0.1", port: 1000 };
  let app;
  let metrics;
  let pipeline;
  let client;
  let sent;

  const hello = (name, epoch, more = {}, from = rinfo) =>
    pipeline.receivePacket(
      client.buildHelloPacket({ clientId: name, instanceId: name, epoch, ...more }),
      SECRET_KEY,
      from
    );
  const telemetryPacket = (values, from = client) => {
    const update = {
      source: { label: "signalk-edge-link-client-telemetry", type: "plugin" },
      timestamp: new Date().toISOString(),
      values: Object.entries(values).map(([name, value]) => ({
        path: `networking.edgeLink.${name}`,
        value
      }))
    };
    const delta = [{ context: "vessels.self", updates: [update] }];
    const compressed = zlib.brotliCompressSync(Buffer.from(JSON.stringify(delta)));
    return from.buildDataPacket(encryptBinary(compressed, SECRET_KEY), {
      compressed: true,
      encrypted: true
    });
  };
  /** The senders, with the values of their readings. */
  const reported = () =>
    pipeline.getMetrics().senders.map(({ rtt, packetLoss, ...sender }) => ({
      ...sender,
      rtt: rtt?.value,
      packetLoss: packetLoss?.value
    }));

  beforeEach(async () => {
    app = { debug: jest.fn(), error: jest.fn(), handleMessage: jest.fn() };
    const state = {
      options: {
        secretKey: SECRET_KEY,
        udpPort: 12345,
        protocolVersion: 3,
        authenticatedHeaders: false,
        reliability: { nakTimeout: 10 }
      },
      socketUdp: {
        send: (packet, _port, _address, done) => {
          sent.push(packet);
          done?.(null);
        }
      },
      instanceId: null
    };
    sent = [];
    const metricsApi = createMetrics();
    metrics = metricsApi.metrics;
    pipeline = createPipeline(3, "server", app, state, metricsApi);
    client = new PacketBuilder({ protocolVersion: 3, secretKey: SECRET_KEY, initialSequence: 100 });
  });

  afterEach(() => pipeline.stop());

  test.each([
    ["with", 1, 2],
    ["without", undefined, undefined]
  ])("it does not inherit the readings of the last one, %s epochs", async (_, first, second) => {
    await hello("alpha", first);
    await pipeline.receivePacket(telemetryPacket({ rtt: 42, jitter: 7 }), SECRET_KEY, rinfo);
    expect(reported()).toMatchObject([{ name: "alpha", rtt: 42 }]);
    expect(metrics.remoteNetworkQuality).toMatchObject({ rtt: 42, jitter: 7 });

    await hello("bravo", second);
    expect(reported()).toMatchObject([{ name: "bravo", rtt: undefined }]);
    expect(pipeline.getMetrics().telemetryOwner).toBeNull();
    expect(metrics.remoteNetworkQuality).toEqual({});
    expect([metrics.rtt, metrics.jitter]).toEqual([undefined, undefined]);

    await pipeline.receivePacket(telemetryPacket({ rtt: 900 }), SECRET_KEY, rinfo);
    expect(reported()).toMatchObject([{ name: "bravo", rtt: 900 }]);
    expect(metrics.remoteNetworkQuality).toEqual({ rtt: 900, lastUpdate: expect.any(Number) });
    expect([metrics.rtt, metrics.jitter]).toEqual([900, undefined]);
  });

  test.each([
    ["a new", 1, 2],
    ["the same", 1, 1],
    ["no", undefined, undefined]
  ])("nor a report that came just before it, with %s epoch", async (_, first, second) => {
    await hello("alpha", first);
    const late = pipeline.receivePacket(telemetryPacket({ rtt: 42 }), SECRET_KEY, rinfo);
    await hello("bravo", second);
    await late;
    expect(metrics.dataPacketsReceived).toBe(1);
    expect(reported()).toMatchObject([{ name: "bravo", rtt: undefined }]);
    expect(metrics.remoteNetworkQuality.rtt).toBeUndefined();
    await pipeline.receivePacket(telemetryPacket({ jitter: 7 }), SECRET_KEY, rinfo);
    expect(metrics.remoteNetworkQuality).toEqual({ jitter: 7, lastUpdate: expect.any(Number) });
  });

  test("also if that comes there from elsewhere, but not if it is only heard there", async () => {
    const elsewhere = { address: "10.0.0.2", port: 2000 };
    await hello("bravo", 1);
    await hello("alpha", 2);
    await pipeline.receivePacket(telemetryPacket({ rtt: 42 }), SECRET_KEY, rinfo);
    // The server still sends to the address that it had before alpha.
    await hello("bravo", 1, {}, elsewhere);
    expect(metrics.remoteNetworkQuality.rtt).toBe(42);
    await hello("bravo", 1);
    expect(metrics.remoteNetworkQuality).toEqual({});
    await hello("charlie", 3, {}, elsewhere);
    await hello("delta", 4);
    await pipeline.receivePacket(telemetryPacket({ rtt: 43 }), SECRET_KEY, rinfo);
    await hello("charlie", 3);
    expect(metrics.remoteNetworkQuality).toEqual({});
  });

  test("the last one keeps its readings if it goes on elsewhere", async () => {
    await hello("alpha", 1);
    await pipeline.receivePacket(telemetryPacket({ rtt: 42 }), SECRET_KEY, rinfo);
    await hello("alpha", 1, {}, { address: "10.0.0.2", port: 2000 });
    await hello("bravo", 2);
    expect(metrics.remoteNetworkQuality.rtt).toBe(42);
  });

  test("the last one keeps what it has reported itself", async () => {
    const vessel = (mmsi, name) => ({
      vessel: encodeSenderIdentity(`vessels.urn:mrn:imo:mmsi:${mmsi}`, name, SECRET_KEY)
    });
    await hello("alpha", 1, vessel("230000011", "Aurora"));
    await pipeline.receivePacket(telemetryPacket({ rtt: 42 }), SECRET_KEY, rinfo);
    await hello("bravo", 2, vessel("230000012", "Borealis"));
    expect(metrics.remoteNetworkQuality).toEqual({});
    expect(reported()).toMatchObject([
      { name: "Aurora", rtt: 42 },
      { name: "Borealis", rtt: undefined }
    ]);
  });

  test("others report as soon as the session of the last one has made room", async () => {
    // Without an epoch, the server keeps five for an IP address.
    for (let i = 0; i < 6; i++) {
      await hello(`client-${i}`, undefined, {}, { ...rinfo, port: 1000 + i });
      if (i === 0) {
        await pipeline.receivePacket(telemetryPacket({ rtt: 42 }), SECRET_KEY, rinfo);
        expect(metrics.remoteNetworkQuality.rtt).toBe(42);
      }
    }
    expect(pipeline.getMetrics().sessions).toHaveLength(5);
    expect(metrics.remoteNetworkQuality).toEqual({});
  });

  test("nor one that came before the server knew anybody there", async () => {
    const early = pipeline.receivePacket(telemetryPacket({ rtt: 42 }), SECRET_KEY, rinfo);
    await hello("bravo");
    await early;
    expect(metrics.dataPacketsReceived).toBe(1);
    expect(reported()).toMatchObject([{ name: "bravo" }]);
    expect(reported()[0].rtt).toBeUndefined();
  });

  test("data that came just before another client got the address is no contact of it", async () => {
    const clock = jest.spyOn(performance, "now").mockReturnValue(1000);
    await hello("alpha");
    const late = pipeline.receivePacket(telemetryPacket({ rtt: 42 }), SECRET_KEY, rinfo);
    clock.mockReturnValue(2000);
    await hello("bravo");
    clock.mockReturnValue(3000);
    await late;
    expect(reported()).toMatchObject([{ name: "bravo", heardAt: 2000 }]);
    clock.mockRestore();
  });

  // The HELLO can be a copy, sent by someone who does not have the key.
  test.each([
    ["the same", 2],
    ["a lower", 1],
    ["no", undefined]
  ])("a HELLO with %s epoch does not disturb the client that goes on sending", async (_, epoch) => {
    await hello("alpha", 2);
    await pipeline.receivePacket(telemetryPacket({ rtt: 600 }), SECRET_KEY, rinfo);
    const tracker = pipeline.getSequenceTracker();
    const received = metrics.dataPacketsReceived;
    const reading = pipeline.receivePacket(telemetryPacket({ rtt: 600 }), SECRET_KEY, rinfo);
    const other = new PacketBuilder({
      protocolVersion: 3,
      secretKey: SECRET_KEY,
      initialSequence: 1_000_000
    });
    const packet = other.buildHelloPacket({ clientId: "bravo", instanceId: "bravo", epoch });
    await pipeline.receivePacket(packet, SECRET_KEY, rinfo);
    expect(reported()).toMatchObject([{ name: "bravo" }]);
    // The spacing of the NAKs follows the round-trip time.
    expect(tracker.rttEstimate).toBe(600);
    await reading;
    expect(metrics.dataPacketsReceived).toBe(received + 1);
    await pipeline.receivePacket(telemetryPacket({ rtt: 600 }), SECRET_KEY, rinfo);
    expect(metrics.dataPacketsReceived).toBe(received + 2);
    expect(pipeline.getSequenceTracker()).toBe(tracker);
    expect(sent.filter((sentPacket) => sentPacket[3] === PacketType.NAK)).toEqual([]);
  });

  test("a boat that restarts takes over the readings, also when its clock was set back", async () => {
    const vessel = encodeSenderIdentity("vessels.urn:mrn:imo:mmsi:230000011", "Aurora", SECRET_KEY);
    const date = jest.spyOn(Date, "now").mockReturnValue(1_800_000_000_000);
    await hello("alpha", 1, { vessel });
    await pipeline.receivePacket(telemetryPacket({ rtt: 42, jitter: 7 }), SECRET_KEY, rinfo);
    date.mockReturnValue(1_800_000_000_000 - 3_600_000);
    client = new PacketBuilder({
      protocolVersion: 3,
      secretKey: SECRET_KEY,
      initialSequence: 9000
    });
    await hello("alpha", 2, { vessel });
    await pipeline.receivePacket(telemetryPacket({ rtt: 900 }), SECRET_KEY, rinfo);
    expect(metrics.remoteNetworkQuality).toEqual({ rtt: 900, lastUpdate: expect.any(Number) });
    date.mockRestore();
  });

  test("a recorded packet of somebody else does not take the readings of the client", async () => {
    await hello("alpha", 1);
    await pipeline.receivePacket(telemetryPacket({ rtt: 42 }), SECRET_KEY, rinfo);
    const other = new PacketBuilder({
      protocolVersion: 3,
      secretKey: SECRET_KEY,
      initialSequence: 1_000_000
    });
    const elsewhere = { address: "10.0.0.2", port: 2000 };
    await pipeline.receivePacket(telemetryPacket({ rtt: 900 }, other), SECRET_KEY, elsewhere);
    // It has a session of its own.
    expect(pipeline.getMetrics().sessions).toHaveLength(2);
    expect(metrics.remoteNetworkQuality).toMatchObject({ rtt: 42 });
    await pipeline.receivePacket(telemetryPacket({ jitter: 7 }), SECRET_KEY, rinfo);
    expect(reported()[0]).toMatchObject({ name: "alpha", rtt: 42 });
    expect(metrics.remoteNetworkQuality).toMatchObject({ rtt: 42, jitter: 7 });
  });

  test.each([
    ["with", 1],
    ["without", undefined]
  ])("a report still being read counts after a repeated greeting, %s epochs", async (_, epoch) => {
    await hello("alpha", epoch);
    const late = pipeline.receivePacket(telemetryPacket({ rtt: 42 }), SECRET_KEY, rinfo);
    await hello("alpha", epoch);
    await late;
    expect(reported()).toMatchObject([{ name: "alpha", rtt: 42 }]);
  });

  test("a boat with a new address keeps its readings until it reports from there", async () => {
    const moved = { address: "10.0.0.7", port: 1000 };
    const aurora = {
      vessel: encodeSenderIdentity("vessels.urn:mrn:imo:mmsi:230000011", "Aurora", SECRET_KEY)
    };
    const clock = jest.spyOn(performance, "now").mockReturnValue(1000);
    const at = Date.now();
    const date = jest.spyOn(Date, "now").mockReturnValue(at);
    await hello("alpha", 1, aurora);
    await pipeline.receivePacket(telemetryPacket({ packetLoss: 0.4 }), SECRET_KEY, rinfo);
    expect(reported()).toMatchObject([{ name: "Aurora", packetLoss: 0.4 }]);

    clock.mockReturnValue(2000);
    await hello("alpha", 1, aurora, moved);
    expect(reported()).toMatchObject([{ heardAt: 2000, packetLoss: 0.4 }]);
    date.mockReturnValue(at + 1000);
    await pipeline.receivePacket(telemetryPacket({ packetLoss: 0.1 }), SECRET_KEY, moved);
    expect(reported()).toMatchObject([{ name: "Aurora", packetLoss: 0.1 }]);
    clock.mockRestore();
    date.mockRestore();
  });

  test("of two reports the later one counts, also when the clock was set back between them", async () => {
    const second = { address: "10.0.0.7", port: 1000 };
    const vessel = encodeSenderIdentity("vessels.urn:mrn:imo:mmsi:230000011", "Aurora", SECRET_KEY);
    const clock = jest.spyOn(performance, "now").mockReturnValue(1000);
    const date = jest.spyOn(Date, "now").mockReturnValue(1_800_000_000_000);
    await hello("alpha", 1, { vessel });
    await hello("bravo", 2, { vessel }, second);
    await pipeline.receivePacket(telemetryPacket({ rtt: 100 }), SECRET_KEY, rinfo);
    clock.mockReturnValue(2000);
    date.mockReturnValue(1_800_000_000_000 - 3_600_000);
    await pipeline.receivePacket(telemetryPacket({ rtt: 10 }), SECRET_KEY, second);
    const peers = () => listLinkPeers({ pipelineServer: pipeline });
    expect(peers()).toEqual([{ name: "Aurora", lastSeenMs: 0, rtt: 10 }]);
    clock.mockReturnValue(20_000);
    expect(peers()).toEqual([{ name: "Aurora", lastSeenMs: 18_000 }]);
    clock.mockRestore();
    date.mockRestore();
  });

  test.each([["before"], ["after"]])(
    "a boat keeps its readings when another client on it, that came %s, only sends heartbeats",
    async (when) => {
      const other = { address: "10.0.0.7", port: 1000 };
      const vessel = encodeSenderIdentity(
        "vessels.urn:mrn:imo:mmsi:230000011",
        "Aurora",
        SECRET_KEY
      );
      const clock = jest.spyOn(performance, "now").mockReturnValue(1000);
      const clients = [
        ["alpha", 1, rinfo],
        ["bravo", 2, other]
      ];
      for (const [name, epoch, at] of when === "after" ? clients : clients.reverse()) {
        await hello(name, epoch, { vessel }, at);
      }
      await pipeline.receivePacket(telemetryPacket({ packetLoss: 0.4 }), SECRET_KEY, rinfo);
      clock.mockReturnValue(2000);
      const heartbeat = new PacketBuilder({ protocolVersion: 3, secretKey: SECRET_KEY });
      await pipeline.receivePacket(heartbeat.buildHeartbeatPacket(), SECRET_KEY, other);
      expect(reported()).toMatchObject([{ name: "Aurora", heardAt: 2000, packetLoss: 0.4 }]);
      clock.mockRestore();
    }
  );

  test("a boat that left one of two addresses keeps the readings from the other", async () => {
    const second = { address: "10.0.0.7", port: 1000 };
    const vessel = (mmsi, name) => ({
      vessel: encodeSenderIdentity(`vessels.urn:mrn:imo:mmsi:${mmsi}`, name, SECRET_KEY)
    });
    const clock = jest.spyOn(performance, "now").mockReturnValue(1000);
    await hello("alpha", 1, vessel("230000011", "Aurora"));
    await pipeline.receivePacket(telemetryPacket({ packetLoss: 0.4 }), SECRET_KEY, rinfo);
    clock.mockReturnValue(2000);
    await hello("alpha", 1, vessel("230000011", "Aurora"), second);
    clock.mockReturnValue(3000);
    await hello("bravo", 2, vessel("230000012", "Borealis"), second);
    expect(reported()).toMatchObject([
      { name: "Aurora", heardAt: 2000, packetLoss: 0.4 },
      { name: "Borealis", heardAt: 3000 }
    ]);
    clock.mockRestore();
  });

  test("a restarted boat keeps its round-trip time until it has a new one, or it is old", async () => {
    const second = { address: "10.0.0.7", port: 1000 };
    const vessel = encodeSenderIdentity("vessels.urn:mrn:imo:mmsi:230000011", "Aurora", SECRET_KEY);
    const clock = jest.spyOn(performance, "now").mockReturnValue(1000);
    const report = (readings, at) =>
      pipeline.receivePacket(telemetryPacket(readings), SECRET_KEY, at);
    const shown = () => {
      const [{ rtt, packetLoss }] = listLinkPeers({ pipelineServer: pipeline });
      return [rtt, packetLoss];
    };
    await hello("alpha", 1, { vessel });
    await report({ rtt: 42, packetLoss: 0 }, rinfo);
    clock.mockReturnValue(2000);
    await hello("alpha", 2, { vessel }, second);
    expect(shown()).toEqual([42, 0]);
    // The first report can come before an ACK has been timed.
    await report({ packetLoss: 0.1 }, second);
    expect(shown()).toEqual([42, 0.1]);
    clock.mockReturnValue(1001 + REMOTE_TELEMETRY_TTL_MS);
    expect(shown()).toEqual([undefined, 0.1]);
    await report({ rtt: 80 }, second);
    expect(shown()).toEqual([80, 0.1]);
    clock.mockRestore();
  });

  // The list goes through the sessions in the order that they were made in.
  test.each([["abc"], ["acb"], ["bac"], ["bca"], ["cab"], ["cba"]])(
    "of each reading the newest one counts, from whichever session: %s",
    async (order) => {
      const vessel = encodeSenderIdentity(
        "vessels.urn:mrn:imo:mmsi:230000011",
        "Aurora",
        SECRET_KEY
      );
      const clock = jest.spyOn(performance, "now").mockReturnValue(1000);
      const at = (name) => ({ address: "10.0.0.7", port: name.charCodeAt(0) });
      for (const [i, name] of [...order].entries()) {
        await hello(name, 1 + i, { vessel }, at(name));
      }
      const reports = [
        ["a", { rtt: 42, packetLoss: 0.3 }],
        ["b", { rtt: 80 }],
        ["a", { packetLoss: 0.2 }],
        ["c", { packetLoss: 0.1 }]
      ];
      for (const [name, readings] of reports) {
        clock.mockReturnValue(performance.now() + 1000);
        await pipeline.receivePacket(telemetryPacket(readings), SECRET_KEY, at(name));
      }
      const [{ rtt, packetLoss }] = listLinkPeers({ pipelineServer: pipeline });
      expect([rtt, packetLoss]).toEqual([80, 0.1]);
      clock.mockRestore();
    }
  );

  test("a client that learns its vessel while it runs keeps its readings", async () => {
    await hello("alpha", 1);
    const late = pipeline.receivePacket(telemetryPacket({ rtt: 42 }), SECRET_KEY, rinfo);
    const vessel = encodeSenderIdentity("vessels.urn:mrn:imo:mmsi:230000011", "Aurora", SECRET_KEY);
    await hello("alpha", 1, { vessel });
    await late;
    expect(reported()).toMatchObject([{ name: "Aurora", rtt: 42 }]);
    expect(metrics.rtt).toBe(42);
  });

  test.each([["close to"], ["far from"]])(
    "another client with the same epoch does not inherit the readings, its packets %s the last ones",
    async (where) => {
      await hello("alpha", 1);
      await pipeline.receivePacket(telemetryPacket({ rtt: 42 }), SECRET_KEY, rinfo);
      client = new PacketBuilder({
        protocolVersion: 3,
        secretKey: SECRET_KEY,
        initialSequence: where === "close to" ? 110 : 1_000_000
      });
      // A HELLO from the same millisecond is not newer.
      await new Promise((resolve) => setTimeout(resolve, 2));
      await hello("bravo", 1);
      expect(reported()).toMatchObject([{ name: "bravo", rtt: undefined }]);
      expect(metrics.rtt).toBeUndefined();
      for (const rtt of [900, 901]) {
        await pipeline.receivePacket(telemetryPacket({ rtt }), SECRET_KEY, rinfo);
        expect(reported()).toMatchObject([{ name: "bravo", rtt }]);
      }
    }
  );
});
