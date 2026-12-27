"use strict";

/**
 * I8: on a server with several clients each session keeps its own reported
 * telemetry; the single-slot fields describe the named owner.
 */

const zlib = require("zlib");
const { promisify } = require("util");
const { PacketBuilder } = require("../../lib/packet");
const { encryptBinary } = require("../../lib/crypto");
const { encodeSenderIdentity } = require("../../lib/codec/sender-identity");
const { createPathThrottleState, throttleDelta } = require("../../lib/codec/delta-sanitizer");
const createMetrics = require("../../lib/metrics");
const { createPipeline } = require("../../lib/pipeline-factory");
const { createServerContext } = require("../../lib/transport/pipeline/reliable-server/context");
const { ingestRemoteTelemetry } = require("../../lib/transport/pipeline/reliable-server/telemetry");
const {
  publishServerMetrics
} = require("../../lib/transport/pipeline/reliable-server/metrics-publish");
const { listLinkPeers } = require("../../lib/routes/link-health");
const { REMOTE_TELEMETRY_TTL_MS } = require("../../lib/foundation/constants");

const SECRET_KEY = "12345678901234567890123456789012";
const brotliCompressAsync = promisify(zlib.brotliCompress);

async function report(pipeline, rinfo, name, rtt, extra = [], only = null) {
  const builder = new PacketBuilder({
    secretKey: SECRET_KEY,
    connectionEpoch: rinfo.port,
    initialSequence: 100
  });
  const hello = builder.buildHelloPacket({ clientId: name, instanceId: name });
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
  const data = builder.buildDataPacket(encryptBinary(compressed, SECRET_KEY), {
    compressed: true,
    encrypted: true
  });
  await pipeline.receivePacket(data, SECRET_KEY, rinfo);
}

test("each session reports its own telemetry; the slot names its owner", async () => {
  const app = { debug: jest.fn(), error: jest.fn(), handleMessage: jest.fn() };
  const state = {
    options: {
      secretKey: SECRET_KEY,
      udpPort: 12345,
      protocolVersion: 3,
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
      reliability: {}
    },
    socketUdp: { send: (b, p, a, cb) => cb && cb(null) },
    instanceId: null
  };
  const metricsApi = createMetrics();
  const pipeline = createPipeline(2, "server", app, state, metricsApi);
  const clock = jest.spyOn(performance, "now").mockReturnValue(1_000_000);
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

describe("clients and what they have reported", () => {
  const HERE = { address: "10.0.0.1", port: 1000 };
  const THERE = { address: "10.0.0.7", port: 1000 };
  const vesselOf = (mmsi, name) =>
    encodeSenderIdentity(`vessels.urn:mrn:imo:mmsi:${mmsi}`, name, SECRET_KEY);
  const AURORA = vesselOf("230000011", "Aurora");
  const BOREALIS = vesselOf("230000012", "Borealis");
  let metrics;
  let pipeline;
  /** What both clocks show: performance.now(), and the time of day. */
  let clock;
  let date;

  function telemetryPacket(builder, values) {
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
    return builder.buildDataPacket(encryptBinary(compressed, SECRET_KEY), {
      compressed: true,
      encrypted: true
    });
  }

  /** A client that says HELLO at once. */
  async function startClient(name, connectionEpoch, { at = HERE, vessel } = {}) {
    const builder = new PacketBuilder({
      secretKey: SECRET_KEY,
      connectionEpoch,
      initialSequence: 1000 * connectionEpoch
    });
    const client = {
      at,
      vessel,
      send: (packet) => pipeline.receivePacket(packet, SECRET_KEY, client.at),
      hello: () =>
        client.send(
          builder.buildHelloPacket({ clientId: name, instanceId: name, vessel: client.vessel })
        ),
      report: (values) => client.send(telemetryPacket(builder, values)),
      heartbeat: () => client.send(builder.buildHeartbeatPacket())
    };
    await client.hello();
    return client;
  }

  /** The senders, with the values of their readings. */
  const reported = () =>
    pipeline.getMetrics().senders.map(({ rtt, packetLoss, ...sender }) => ({
      ...sender,
      rtt: rtt?.value,
      packetLoss: packetLoss?.value
    }));

  beforeEach(() => {
    const app = { debug: jest.fn(), error: jest.fn(), handleMessage: jest.fn() };
    const state = {
      options: {
        secretKey: SECRET_KEY,
        udpPort: 12345,
        protocolVersion: 3,
        reliability: { nakTimeout: 10 }
      },
      socketUdp: { send: (_packet, _port, _address, done) => done?.(null) },
      instanceId: null
    };
    const metricsApi = createMetrics();
    metrics = metricsApi.metrics;
    pipeline = createPipeline(3, "server", app, state, metricsApi);
    clock = jest.spyOn(performance, "now").mockReturnValue(1000);
    date = jest.spyOn(Date, "now").mockReturnValue(1_800_000_000_000);
  });

  afterEach(() => {
    pipeline.stop();
    jest.restoreAllMocks();
  });

  test("one that gets the address of another does not inherit its readings", async () => {
    const alpha = await startClient("alpha", 1);
    await alpha.report({ rtt: 42, jitter: 7 });
    expect(reported()).toMatchObject([{ name: "alpha", rtt: 42 }]);
    expect(metrics.remoteNetworkQuality).toMatchObject({ rtt: 42, jitter: 7 });

    const bravo = await startClient("bravo", 2);
    expect(reported()).toMatchObject([{ name: "bravo", rtt: undefined }]);
    expect(pipeline.getMetrics().telemetryOwner).toBeNull();
    expect(metrics.remoteNetworkQuality).toEqual({});
    expect([metrics.rtt, metrics.jitter]).toEqual([undefined, undefined]);

    await bravo.report({ rtt: 900 });
    expect(reported()).toMatchObject([{ name: "bravo", rtt: 900 }]);
    expect(metrics.remoteNetworkQuality).toEqual({
      rtt: 900,
      lastUpdate: expect.any(Number),
      receivedAt: 1000
    });
    expect([metrics.rtt, metrics.jitter]).toEqual([900, undefined]);
  });

  test("the last one keeps its readings if it goes on elsewhere", async () => {
    const alpha = await startClient("alpha", 1);
    await alpha.report({ rtt: 42 });
    alpha.at = THERE;
    date.mockReturnValue(Date.now() + 1);
    await alpha.hello();
    await startClient("bravo", 2);
    expect(pipeline.getMetrics().telemetryOwner).toBe("10.0.0.7:1000");
    expect(metrics.remoteNetworkQuality.rtt).toBe(42);
  });

  test("one that leaves does not take the readings of another with it", async () => {
    const alpha = await startClient("alpha", 1);
    await alpha.report({ rtt: 42 });
    await startClient("bravo", 2, { at: THERE });
    // Somebody else gets its address, which ends its session.
    await startClient("charlie", 3, { at: THERE });
    expect(pipeline.getMetrics().telemetryOwner).toBe("10.0.0.1:1000");
    expect(metrics.remoteNetworkQuality.rtt).toBe(42);
  });

  test("a vessel that has left is listed with what it has reported", async () => {
    const alpha = await startClient("alpha", 1, { vessel: AURORA });
    await alpha.report({ rtt: 42 });
    await startClient("bravo", 2, { vessel: BOREALIS });
    expect(metrics.remoteNetworkQuality).toEqual({});
    expect(reported()).toMatchObject([
      { name: "Borealis", rtt: undefined },
      { name: "Aurora", rtt: 42 }
    ]);
  });

  test("a boat that restarts can report at once, also when its clock was set back", async () => {
    const before = await startClient("alpha", 1, { vessel: AURORA });
    await before.report({ rtt: 42, jitter: 7 });
    date.mockReturnValue(Date.now() - 3_600_000);
    const after = await startClient("alpha", 2, { vessel: AURORA, at: THERE });
    await after.report({ rtt: 900 });
    expect(metrics.remoteNetworkQuality).toEqual({
      rtt: 900,
      lastUpdate: expect.any(Number),
      receivedAt: 1000
    });
    expect(pipeline.getMetrics().sessions).toMatchObject([{ address: "10.0.0.7:1000" }]);
  });

  test("a restarted boat keeps its round-trip time until it has a new one, or it is old", async () => {
    const shown = () => {
      const [{ rtt, packetLoss }] = listLinkPeers({ pipelineServer: pipeline });
      return [rtt, packetLoss];
    };
    const before = await startClient("alpha", 1, { vessel: AURORA });
    await before.report({ rtt: 42, packetLoss: 0 });
    clock.mockReturnValue(2000);
    const after = await startClient("alpha", 2, { vessel: AURORA, at: THERE });
    expect(shown()).toEqual([42, 0]);
    // The first report can come before an ACK has been timed.
    await after.report({ packetLoss: 0.1 });
    expect(shown()).toEqual([42, 0.1]);
    clock.mockReturnValue(1001 + REMOTE_TELEMETRY_TTL_MS);
    expect(shown()).toEqual([undefined, 0.1]);
    await after.report({ rtt: 80 });
    expect(shown()).toEqual([80, 0.1]);
  });

  test("a boat that restarts twice keeps the newer one of each reading", async () => {
    const first = await startClient("alpha", 1, { vessel: AURORA });
    await first.report({ rtt: 42, packetLoss: 0.1 });
    clock.mockReturnValue(2000);
    const second = await startClient("alpha", 2, { vessel: AURORA });
    await second.report({ packetLoss: 0.2 });
    clock.mockReturnValue(3000);
    await startClient("alpha", 3, { vessel: AURORA });
    expect(reported()).toMatchObject([{ name: "Aurora", heardAt: 3000, rtt: 42, packetLoss: 0.2 }]);
  });

  test("a boat with a new address keeps its readings until it reports from there", async () => {
    const alpha = await startClient("alpha", 1, { vessel: AURORA });
    await alpha.report({ packetLoss: 0.4 });
    expect(reported()).toMatchObject([{ name: "Aurora", packetLoss: 0.4 }]);

    clock.mockReturnValue(2000);
    date.mockReturnValue(Date.now() + 1000);
    alpha.at = THERE;
    await alpha.hello();
    expect(reported()).toMatchObject([{ heardAt: 2000, packetLoss: 0.4 }]);
    await alpha.report({ packetLoss: 0.1 });
    expect(reported()).toMatchObject([{ name: "Aurora", packetLoss: 0.1 }]);
  });

  test("a client that learns its vessel while it runs keeps its readings", async () => {
    const alpha = await startClient("alpha", 1);
    await alpha.report({ rtt: 42 });
    alpha.vessel = AURORA;
    await alpha.hello();
    expect(reported()).toMatchObject([{ name: "Aurora", rtt: 42 }]);
    // It still is on that vessel when a HELLO does not say it.
    alpha.vessel = undefined;
    await alpha.hello();
    expect(reported()).toMatchObject([{ name: "Aurora", rtt: 42 }]);
    expect(metrics.rtt).toBe(42);
  });

  // With value dedup, one that has not changed can be missing after a lost packet.
  test("the slot keeps a reading that a report lacks, as long as its client reports", async () => {
    const alpha = await startClient("alpha", 1);
    const bravo = await startClient("bravo", 2, { at: THERE });
    await alpha.report({ rtt: 40, retransmissions: 1234 });
    for (const at of [11_000, 21_000, 22_000]) {
      clock.mockReturnValue(at);
      await alpha.report({ packetLoss: 0.1, queueDepth: at });
      await bravo.report({ rtt: 900 });
    }
    expect(metrics.remoteNetworkQuality).toEqual({
      rtt: 40,
      retransmissions: 1234,
      packetLoss: 0.1,
      queueDepth: 22_000,
      lastUpdate: expect.any(Number),
      receivedAt: 22_000
    });
    expect(metrics).toMatchObject({ rtt: 40, retransmissions: 1234, queueDepth: 22_000 });
  });

  test.each([null, "", true, "5", []])("%j is not taken for a number", async (value) => {
    const alpha = await startClient("alpha", 1);
    await alpha.report({
      rtt: value,
      jitter: value,
      packetLoss: value,
      retransmissions: value,
      queueDepth: value,
      retransmitRate: value
    });
    const { telemetryOwner, sessions } = pipeline.getMetrics();
    expect(telemetryOwner).toBeNull();
    expect(sessions[0].remoteTelemetry).toEqual({});
  });

  test("a count is shown as a whole number", async () => {
    const alpha = await startClient("alpha", 1);
    await alpha.report({ retransmissions: 2.6, queueDepth: 2.4 });
    expect(metrics.remoteNetworkQuality).toMatchObject({ retransmissions: 3, queueDepth: 2 });
    expect(metrics).toMatchObject({ retransmissions: 3, queueDepth: 2 });
  });

  test("a client that takes over the slot comes with all that it has reported", async () => {
    const alpha = await startClient("alpha", 1);
    const bravo = await startClient("bravo", 2, { at: THERE });
    await alpha.report({ rtt: 40, queueDepth: 3 });
    await bravo.report({ rtt: 900, jitter: 7, retransmissions: 1234 });
    expect(metrics.remoteNetworkQuality).toMatchObject({ rtt: 40, queueDepth: 3 });
    // Alpha reports nothing more, so its slot is free after 15 seconds.
    clock.mockReturnValue(20_000);
    await bravo.report({ packetLoss: 0.1 });
    expect(pipeline.getMetrics().telemetryOwner).toBe("10.0.0.7:1000");
    expect(metrics.remoteNetworkQuality).toEqual({
      rtt: 900,
      jitter: 7,
      retransmissions: 1234,
      packetLoss: 0.1,
      lastUpdate: expect.any(Number),
      receivedAt: 20_000
    });
    const { rtt, jitter, retransmissions, queueDepth } = metrics;
    expect([rtt, jitter, retransmissions, queueDepth]).toEqual([900, 7, 1234, undefined]);
  });

  describe("what Signal K shows", () => {
    const QUALITY = { rtt: 40, jitter: 200, packetLoss: 0.5, retransmitRate: 0.05 };
    const ALL = { ...QUALITY, retransmissions: 1234, queueDepth: 3, activeLink: "backup" };
    const NOTHING = Object.fromEntries(
      [...Object.keys(ALL), "linkQuality"].map((name) => [name, null])
    );
    let alpha;
    let bravo;
    let ctx;
    let shown;

    const report = (session, reported, throttle = (delta) => delta) => {
      const source = { label: ctx.CLIENT_TELEMETRY_SOURCE };
      const values = Object.entries(reported).map(([name, value]) => ({
        path: `networking.edgeLink.${name}`,
        value
      }));
      ingestRemoteTelemetry(ctx, throttle({ updates: [{ source, values }] }), session);
    };
    const publishAt = (at) => {
      clock.mockReturnValue(at);
      publishServerMetrics(ctx);
    };

    beforeEach(() => {
      [alpha, bravo] = ["alpha", "bravo"].map((key) => ({
        key,
        sequenceTracker: { setRttEstimate: () => {} }
      }));
      shown = {};
      const handleMessage = (_id, { updates }) => {
        for (const { path, value } of updates[0].values) {
          shown[path.replace("networking.edgeLink.", "")] = value;
        }
      };
      ctx = createServerContext({
        app: { debug: () => {}, handleMessage },
        state: { options: {}, instanceId: null },
        metricsApi: createMetrics()
      });
      report(alpha, ALL);
      publishAt(2000);
      expect(shown).toMatchObject({ ...ALL, linkQuality: 66 });
    });

    test("a client that takes over: nothing of the one before, and null for what it never reported", () => {
      // Before the server has published that Alpha is silent.
      clock.mockReturnValue(16_500);
      report(bravo, { rtt: 900 });
      publishAt(17_000);
      expect(shown).toMatchObject({ ...NOTHING, rtt: 900 });

      report(bravo, { ...ALL, jitter: 0, packetLoss: 0 });
      publishAt(18_000);
      const averages = { rtt: 470, jitter: 0, packetLoss: 0, linkQuality: 81 };
      expect(shown).toMatchObject({ ...ALL, ...averages });
    });

    test("telemetry that expired: what the server measures itself, until a client reports", () => {
      ctx.metrics.packetLoss = 0.25;
      publishAt(16_001);
      const defaults = { retransmissions: 0, queueDepth: 0, retransmitRate: 0 };
      expect(shown).toMatchObject({
        ...NOTHING,
        ...defaults,
        packetLoss: 0.25,
        activeLink: "primary"
      });

      report(bravo, { jitter: 7, packetLoss: 0 });
      publishAt(17_000);
      // Without a round-trip time, jitter says nothing.
      expect(shown).toMatchObject({ ...NOTHING, packetLoss: 0 });
    });

    test("a value that a client holds back because it has not changed still counts", () => {
      const rules = { "networking.edgeLink.packetLoss": { deadband: 0.01 } };
      const state = createPathThrottleState();
      const throttle = (delta) => throttleDelta(delta, rules, state);
      report(bravo, ALL, throttle);
      clock.mockReturnValue(16_500);
      report(bravo, ALL, throttle); // it takes over, without the packet loss
      publishAt(17_000);
      expect(shown).toMatchObject({ ...ALL, linkQuality: 66 });
    });

    test("the sequence number goes with the last session", () => {
      ctx.clientSessions.set("alpha", { lossBaseSeq: null, sequenceTracker: { expectedSeq: 5 } });
      publishAt(3000);
      expect(shown.sequenceNumber).toBe(5);
      ctx.clientSessions.clear();
      publishAt(4000);
      expect(shown.sequenceNumber).toBeNull();
    });
  });

  test("of two reports the later one counts, also when the clock was set back between them", async () => {
    const alpha = await startClient("alpha", 1, { vessel: AURORA });
    const bravo = await startClient("bravo", 2, { vessel: AURORA, at: THERE });
    await alpha.report({ rtt: 100 });
    clock.mockReturnValue(2000);
    date.mockReturnValue(Date.now() - 3_600_000);
    await bravo.report({ rtt: 10 });
    const peers = () => listLinkPeers({ pipelineServer: pipeline });
    expect(peers()).toEqual([{ name: "Aurora", lastSeenMs: 0, rtt: 10 }]);
    clock.mockReturnValue(20_000);
    expect(peers()).toEqual([{ name: "Aurora", lastSeenMs: 18_000 }]);
  });

  test.each([["before"], ["after"]])(
    "a boat keeps its readings when another client on it, that came %s, only sends heartbeats",
    async (when) => {
      const clients = {};
      const start = {
        alpha: async () => (clients.alpha = await startClient("alpha", 1, { vessel: AURORA })),
        bravo: async () =>
          (clients.bravo = await startClient("bravo", 2, { vessel: AURORA, at: THERE }))
      };
      for (const name of when === "after" ? ["alpha", "bravo"] : ["bravo", "alpha"]) {
        await start[name]();
      }
      await clients.alpha.report({ packetLoss: 0.4 });
      clock.mockReturnValue(2000);
      await clients.bravo.heartbeat();
      expect(reported()).toMatchObject([{ name: "Aurora", heardAt: 2000, packetLoss: 0.4 }]);
    }
  );

  // The list goes through the sessions in the order that they were made in.
  test.each([["abc"], ["acb"], ["bac"], ["bca"], ["cab"], ["cba"]])(
    "of each reading the newest one counts, from whichever session: %s",
    async (order) => {
      const clients = {};
      for (const [i, name] of [...order].entries()) {
        const at = { address: THERE.address, port: name.charCodeAt(0) };
        clients[name] = await startClient(name, 1 + i, { vessel: AURORA, at });
      }
      const reports = [
        ["a", { rtt: 42, packetLoss: 0.3 }],
        ["b", { rtt: 80 }],
        ["a", { packetLoss: 0.2 }],
        ["c", { packetLoss: 0.1 }]
      ];
      for (const [name, readings] of reports) {
        clock.mockReturnValue(performance.now() + 1000);
        await clients[name].report(readings);
      }
      const [{ rtt, packetLoss }] = listLinkPeers({ pipelineServer: pipeline });
      expect([rtt, packetLoss]).toEqual([80, 0.1]);
    }
  );
});
