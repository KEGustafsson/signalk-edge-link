"use strict";

/**
 * Value validation across the real v3 client → server pipeline: the sender
 * sanitizes in sendDelta, the receiver sanitizes again before dispatch, so a
 * value shape survives only if both sides accept it.
 */

const { createPipelineV2Client } = require("../../lib/pipeline-v2-client");
const { createPipelineV2Server } = require("../../lib/pipeline-v2-server");
const { greet } = require("../helpers/greet");
const { sanitizeDeltaForSignalK } = require("../../lib/delta-sanitizer");
const { dispatchReceivedDeltas } = require("../../src/transport/pipeline/v1-helpers");

const secretKey = "12345678901234567890123456789012";
const rinfo = { address: "10.0.0.5", port: 33100 };

function makeMetricsApi() {
  const metrics = {
    startedAt: performance.now(),
    deltasSent: 0,
    deltasReceived: 0,
    smartBatching: {
      avgBytesPerDelta: 0,
      maxDeltasPerBatch: 0,
      oversizedPackets: 0,
      earlySends: 0,
      timerSends: 0
    },
    bandwidth: {
      packetsOut: 0,
      packetsIn: 0,
      bytesOut: 0,
      bytesIn: 0,
      bytesOutRaw: 0,
      bytesInRaw: 0,
      lastBytesOut: 0,
      lastBytesIn: 0,
      lastRateCalcTime: Date.now(),
      rateOut: 0,
      rateIn: 0,
      compressionRatio: 1,
      history: { toArray: () => [] }
    }
  };
  return {
    metrics,
    recordError: jest.fn(),
    trackPathStats: jest.fn(),
    updateBandwidthRates: jest.fn()
  };
}

function makeWiredPair(options = {}) {
  const wire = [];
  const sharedOptions = {
    secretKey,
    udpPort: 9200,
    udpAddress: "127.0.0.1",
    protocolVersion: 3,
    stretchAsciiKey: false,
    ...options
  };
  const clientState = {
    instanceId: "client-1",
    options: sharedOptions,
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
    stopped: false
  };
  const client = createPipelineV2Client(
    { debug: jest.fn(), error: jest.fn(), handleMessage: jest.fn() },
    clientState,
    makeMetricsApi()
  );
  const serverApp = { debug: jest.fn(), error: jest.fn(), handleMessage: jest.fn() };
  const server = createPipelineV2Server(
    serverApp,
    {
      instanceId: "server-1",
      options: { ...sharedOptions, reliability: { nakTimeout: 10 } },
      socketUdp: { send: jest.fn((_p, _port, _addr, cb) => cb && cb(null)) }
    },
    makeMetricsApi()
  );
  void greet(server, client.getPacketBuilder(), rinfo);
  return { wire, client, server, serverApp };
}

async function roundTrip(options, deltas) {
  const { wire, client, server, serverApp } = makeWiredPair(options);
  await client.sendDelta(deltas, secretKey, "127.0.0.1", 9200);
  for (const packet of wire) {
    await server.receivePacket(packet, secretKey, rinfo);
  }
  return serverApp.handleMessage.mock.calls
    .map((call) => call[call.length - 1])
    .flatMap((d) => d.updates.flatMap((u) => u.values));
}

const variants = [
  { name: "json", options: {} },
  { name: "msgpack", options: { useMsgpack: true } },
  { name: "path dictionary", options: { usePathDictionary: true } },
  {
    name: "all codecs",
    options: {
      useMsgpack: true,
      usePathDictionary: true,
      useCompactDeltas: true,
      useValueDedup: true
    }
  }
];

function rootAttributeDelta() {
  return {
    context: "vessels.urn:mrn:imo:mmsi:230099999",
    updates: [
      {
        $source: "ais.AI",
        timestamp: "2026-07-26T00:00:00.000Z",
        values: [
          { path: "", value: { name: "ARABELLA", mmsi: "230099999" } },
          { path: "", value: { communication: { callsignVhf: "OJAB" } } }
        ]
      }
    ]
  };
}

describe('Signal K root-attribute values (path "")', () => {
  for (const variant of variants) {
    test(`survive send and receive sanitize with ${variant.name}`, async () => {
      const outbound = sanitizeDeltaForSignalK(rootAttributeDelta());
      expect(outbound).not.toBeNull();
      const values = await roundTrip(variant.options, [outbound]);
      expect(values).toEqual([
        { path: "", value: { name: "ARABELLA", mmsi: "230099999" } },
        { path: "", value: { communication: { callsignVhf: "OJAB" } } }
      ]);
    });
  }

  test("survive the v1 receive path", () => {
    const app = { debug: jest.fn(), error: jest.fn(), handleMessage: jest.fn() };
    const metrics = { deltasReceived: 0 };
    dispatchReceivedDeltas(app, metrics, jest.fn(), [rootAttributeDelta()], 100);
    expect(app.handleMessage).toHaveBeenCalledTimes(1);
    const dispatched = app.handleMessage.mock.calls[0][1];
    expect(dispatched.updates[0].values).toHaveLength(2);
    expect(dispatched.updates[0].values[0].path).toBe("");
  });

  test("an empty path with a scalar or array value is still dropped", () => {
    expect(
      sanitizeDeltaForSignalK({
        context: "vessels.self",
        updates: [
          {
            values: [
              { path: "", value: 2 },
              { path: "", value: [1] }
            ]
          }
        ]
      })
    ).toBeNull();
  });
});

describe("non-finite numbers are delivered identically on every encoding", () => {
  for (const variant of variants) {
    test(`NaN/Infinity become null with ${variant.name}`, async () => {
      const values = await roundTrip(variant.options, [
        {
          context: "vessels.self",
          updates: [
            {
              $source: "test.source",
              timestamp: "2026-07-26T00:00:00.000Z",
              values: [
                { path: "environment.depth.belowKeel", value: NaN },
                { path: "navigation.position", value: { latitude: Infinity, longitude: 24.9 } }
              ]
            }
          ]
        }
      ]);
      expect(values).toEqual([
        { path: "environment.depth.belowKeel", value: null },
        { path: "navigation.position", value: { latitude: null, longitude: 24.9 } }
      ]);
    });
  }
});
