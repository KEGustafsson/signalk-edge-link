"use strict";

/**
 * End-to-end integration test for the v3 DATA path.
 *
 * Runs the REAL client pipeline (sendDelta → sanitize → dedup → compact →
 * path-dictionary → serialize → compress → encrypt → buildDataPacket) against
 * the REAL server pipeline (receivePacket → parse → decrypt → decompress →
 * decode → dispatch), piping the emitted bytes straight back in-process.
 *
 * The pre-existing "e2e" suites (`__tests__/integration/e2e-pipeline.test.js`,
 * `__tests__/full-pipeline.test.js`) define their own private
 * compress→encrypt→buildDataPacket helpers and never call the shipped sender at
 * all. Inverting the real pipeline's compress/encrypt order, changing the
 * brotli parameters, or dropping the `compressed` flag would leave those green
 * while every deployed peer stopped decoding. This test exercises the shipped
 * code path, mirroring what `meta-end-to-end.test.js` already does for METADATA.
 */

const { createPipelineV2Client } = require("../../lib/pipeline-v2-client");
const pipelineV2Server = require("../../lib/pipeline-v2-server");
const { greet } = require("../helpers/greet");

const started = [];

/** It is stopped after the test. Else it goes on asking for what it is missing. */
function createPipelineV2Server(...args) {
  const server = pipelineV2Server.createPipelineV2Server(...args);
  started.push(server);
  return server;
}

afterEach(() => started.splice(0).forEach((server) => server.stop()));

const secretKey = "12345678901234567890123456789012";

function makeMetricsApi() {
  const metrics = {
    startedAt: performance.now(),
    deltasSent: 0,
    deltasReceived: 0,
    udpRetries: 0,
    udpSendErrors: 0,
    duplicatePackets: 0,
    rateLimitedPackets: 0,
    malformedPackets: 0,
    rtt: 0,
    jitter: 0,
    queueDepth: 0,
    retransmissions: 0,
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

  const clientApp = { debug: jest.fn(), error: jest.fn(), handleMessage: jest.fn() };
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
  const client = createPipelineV2Client(clientApp, clientState, makeMetricsApi());

  const serverApp = { debug: jest.fn(), error: jest.fn(), handleMessage: jest.fn() };
  const serverState = {
    instanceId: "server-1",
    options: { ...sharedOptions, reliability: { nakTimeout: 10 } },
    socketUdp: { send: jest.fn((_p, _port, _addr, cb) => cb && cb(null)) }
  };
  const serverMetrics = makeMetricsApi();
  const server = createPipelineV2Server(serverApp, serverState, serverMetrics);
  void greet(server, client.getPacketBuilder(), rinfo);

  return { wire, client, clientState, server, serverApp, serverState, serverMetrics };
}

const rinfo = { address: "10.0.0.5", port: 33100 };

async function deliver(server, wire) {
  for (const packet of wire) {
    await server.receivePacket(packet, secretKey, rinfo);
  }
  wire.length = 0;
}

function sampleDelta(value) {
  return {
    context: "vessels.self",
    updates: [
      {
        $source: "test.source",
        timestamp: "2026-07-26T00:00:00.000Z",
        values: [
          { path: "navigation.speedOverGround", value },
          { path: "navigation.position", value: { latitude: 60.1 + value, longitude: 24.9 } }
        ]
      }
    ]
  };
}

/** Collect the delta objects the server dispatched into Signal K. */
function dispatched(serverApp) {
  return serverApp.handleMessage.mock.calls.map((call) => call[call.length - 1]);
}

describe("v3 DATA end-to-end (real client pipeline → real server pipeline)", () => {
  // Each variant flips a codec that changes the wire encoding, so a mismatch
  // between the sender's flags and the receiver's decode path fails here.
  const variants = [
    { name: "json baseline", options: {} },
    { name: "msgpack", options: { useMsgpack: true } },
    { name: "path dictionary", options: { usePathDictionary: true } },
    { name: "compact deltas", options: { useCompactDeltas: true } },
    { name: "value dedup", options: { useValueDedup: true } },
    {
      name: "all codecs enabled",
      options: {
        useMsgpack: true,
        usePathDictionary: true,
        useCompactDeltas: true,
        useValueDedup: true
      }
    }
  ];

  for (const variant of variants) {
    test(`round-trips a delta with ${variant.name}`, async () => {
      const { wire, client, server, serverApp } = makeWiredPair(variant.options);

      await client.sendDelta([sampleDelta(4.2)], secretKey, "127.0.0.1", 9200);
      expect(wire.length).toBeGreaterThan(0);

      await deliver(server, wire);

      const received = dispatched(serverApp);
      expect(received.length).toBeGreaterThan(0);

      const delta = received[0];
      expect(delta.context).toBe("vessels.self");
      const values = delta.updates.flatMap((u) => u.values);
      const sog = values.find((v) => v.path === "navigation.speedOverGround");
      expect(sog).toBeDefined();
      expect(sog.value).toBeCloseTo(4.2, 6);

      const position = values.find((v) => v.path === "navigation.position");
      expect(position).toBeDefined();
      expect(position.value.latitude).toBeCloseTo(64.3, 6);
      expect(position.value.longitude).toBeCloseTo(24.9, 6);
    });
  }

  test("round-trips a multi-delta batch preserving order and values", async () => {
    const { wire, client, server, serverApp } = makeWiredPair();

    const batch = [sampleDelta(1), sampleDelta(2), sampleDelta(3)];
    await client.sendDelta(batch, secretKey, "127.0.0.1", 9200);
    await deliver(server, wire);

    const sogValues = dispatched(serverApp)
      .flatMap((d) => d.updates.flatMap((u) => u.values))
      .filter((v) => v.path === "navigation.speedOverGround")
      .map((v) => v.value);

    expect(sogValues).toEqual([1, 2, 3]);
  });

  test("a sentinel with no baseline triggers a one-shot full-status request", async () => {
    // Regression: the client's dedup cache has no TTL, so after a server
    // restart every stable path kept arriving as a sentinel the new session
    // could not expand — silently absent from the tree until the value
    // actually changed. The server must ask for a full replay instead.
    const { wire, client, server, serverApp, serverState } = makeWiredPair({
      useValueDedup: true
    });

    // Prime the client's cache, then send the same values again so the second
    // packet carries dup sentinels.
    await client.sendDelta([sampleDelta(4.2)], secretKey, "127.0.0.1", 9200);
    await client.sendDelta([sampleDelta(4.2)], secretKey, "127.0.0.1", 9200);
    expect(wire.length).toBe(2);

    // Simulate a restarted server: deliver only the sentinel-bearing packet.
    const sentinelPacket = wire[1];
    await server.receivePacket(sentinelPacket, secretKey, rinfo);

    // The unexpandable values are dropped, not injected as raw sentinels…
    for (const delta of dispatched(serverApp)) {
      for (const v of delta.updates.flatMap((u) => u.values)) {
        expect(JSON.stringify(v.value)).not.toContain('"$$"');
      }
    }
    // …and exactly one FULL_STATUS_REQUEST (0x08) goes back to the client.
    const controlTypes = serverState.socketUdp.send.mock.calls.map((c) => c[0][3]);
    expect(controlTypes.filter((t) => t === 0x08)).toHaveLength(1);

    // A second sentinel-only packet does not re-request.
    await client.sendDelta([sampleDelta(4.2)], secretKey, "127.0.0.1", 9200);
    await server.receivePacket(wire[2], secretKey, rinfo);
    const typesAfter = serverState.socketUdp.send.mock.calls.map((c) => c[0][3]);
    expect(typesAfter.filter((t) => t === 0x08)).toHaveLength(1);

    // It does after the clock was set back: else the server would wait until it has caught up.
    const clock = jest.spyOn(Date, "now").mockReturnValue(Date.now() - 3600_000);
    await client.sendDelta([sampleDelta(4.2)], secretKey, "127.0.0.1", 9200);
    await server.receivePacket(wire[3], secretKey, rinfo);
    clock.mockRestore();
    const typesLater = serverState.socketUdp.send.mock.calls.map((c) => c[0][3]);
    expect(typesLater.filter((t) => t === 0x08)).toHaveLength(2);
  });

  describe("abandoned gaps", () => {
    // NAK rounds run on fake timers so the test does not depend on how long
    // the process sleeps. setImmediate stays real: there is one request for
    // each turn of the event loop that gives up on something.
    const flush = async () => {
      for (let i = 0; i < 5; i++) {
        await new Promise((resolve) => setImmediate(resolve));
      }
    };

    /** Send `count` deltas, deliver only `delivered`, and run the NAK rounds
     *  out. Returns the number of FULL_STATUS_REQUESTs the server sent. */
    async function abandonGaps(count, delivered) {
      jest.useFakeTimers({ doNotFake: ["nextTick", "setImmediate", "queueMicrotask"] });
      const { wire, client, clientState, server, serverState, serverMetrics } = makeWiredPair();
      try {
        for (let value = 1; value <= count; value++) {
          await client.sendDelta([sampleDelta(value)], secretKey, "127.0.0.1", 9200);
        }
        expect(wire.length).toBe(count);
        const requests = () =>
          serverState.socketUdp.send.mock.calls.filter((c) => c[0][3] === 0x08).length;

        // The other packets are lost, and so are the NAKs the server sends.
        for (const i of delivered) {
          await server.receivePacket(wire[i], secretKey, rinfo);
        }
        await flush();
        expect(requests()).toBe(0);

        // Five NAK rounds backed off from nakTimeout 10 ms (10, 20, 40, 80,
        // 160 ms apart), then the gap is abandoned. The client is in contact.
        for (let round = 0; round < 40; round++) {
          jest.advanceTimersByTime(10);
          // The request goes out at once when the server gives up.
          expect(requests() > 0).toBe((serverMetrics.metrics.abandonedSequences ?? 0) > 0);
          const heartbeat = client.getPacketBuilder().buildHeartbeatPacket();
          await server.receivePacket(heartbeat, secretKey, rinfo);
          await flush();
        }
        return requests();
      } finally {
        client.stop();
        server.stop();
        clientState.stopped = true;
        jest.useRealTimers();
      }
    }

    test("an abandoned gap asks the client to resend its state", async () => {
      // Regression: when every NAK for a packet is lost, the server gives up
      // on it and the cumulative ACK moves past it, so the client treats it
      // as delivered. Its values are missing on the server, and a later dedup
      // sentinel would expand to the value before them, so the server asks
      // the client to clear its baseline and replay.
      expect(await abandonGaps(3, [0, 2])).toBe(1);
    });

    test("one loss burst sends one request, not one per lost packet", async () => {
      expect(await abandonGaps(12, [0, 11])).toBe(1);
    });
  });

  describe("structured source references", () => {
    const { createSourceRegistry } = require("../../lib/source-replication");
    const A = { label: "gw", type: "NMEA2000", src: "3", pgn: 129025 };
    const B = { label: "gw", type: "NMEA2000", src: "3", pgn: 129026 };

    function sourced(source, value) {
      const d = sampleDelta(value);
      d.updates[0].source = source;
      return d;
    }

    function setup() {
      const pair = makeWiredPair({ useMsgpack: true });
      pair.serverState.sourceRegistry = createSourceRegistry({ debug: jest.fn() });
      const record = () =>
        pair.serverState.sourceRegistry
          .snapshot()
          .sources.find((r) => r.raw.$source === "test.source");
      const requests = () =>
        pair.serverState.socketUdp.send.mock.calls.filter((c) => c[0][3] === 0x08);
      const send = async (source, value) => {
        await pair.client.sendDelta([sourced(source, value)], secretKey, "127.0.0.1", 9200);
        return pair.wire.splice(0);
      };
      return { ...pair, record, requests, send };
    }

    test("a repeated source crosses as a reference and is restored exactly", async () => {
      const { server, serverApp, record, requests, send } = setup();
      for (const packet of [...(await send(A, 1)), ...(await send(A, 2))]) {
        await server.receivePacket(packet, secretKey, rinfo);
      }
      expect(record().raw.source).toEqual(A);
      expect(requests()).toHaveLength(0);
      expect(dispatched(serverApp)).toHaveLength(2);
    });

    test("a batch with an unknown reference still records a source object it carries", async () => {
      // One delta: an update referring to A, whose object was lost, then an
      // update with the same $source carrying B. Only the first is unknown.
      const { client, server, record, wire } = setup();
      await client.sendDelta([sourced(A, 1)], secretKey, "127.0.0.1", 9200);
      wire.length = 0; // lost
      const batch = sourced(A, 2);
      batch.updates.push(sourced(B, 3).updates[0]);
      await client.sendDelta([batch], secretKey, "127.0.0.1", 9200);
      await deliver(server, wire);
      expect(record().raw.source).toEqual(B);
    });

    test("a lost source and a lost request never resolve to the previous source", async () => {
      // CodeRabbit regression: the packet that carried B is lost, the server
      // never NAKs it in time (or every NAK is lost), and the cumulative ACK
      // moves past it. The client then sends B only by reference.
      const { client, server, serverApp, serverMetrics, record, requests, send } = setup();
      for (const packet of await send(A, 1)) {
        await server.receivePacket(packet, secretKey, rinfo);
      }
      const recordWithA = record();
      expect(recordWithA.raw.source).toEqual(A);

      await send(B, 2); // lost
      const now = Date.now();
      const clock = jest.spyOn(Date, "now").mockReturnValue(now);
      try {
        for (const packet of await send(B, 3)) {
          await server.receivePacket(packet, secretKey, rinfo);
        }
        // The values still reach Signal K, but the update is not attributed
        // to A: the registry is left as it was, and B is requested.
        expect(dispatched(serverApp).map((d) => d.updates[0].values[0].value)).toEqual([1, 3]);
        expect(record()).toEqual(recordWithA);
        expect(requests()).toHaveLength(1);

        // That request is lost too. While references to B keep arriving, the
        // request is repeated once the rate limit allows.
        for (const packet of await send(B, 4)) {
          await server.receivePacket(packet, secretKey, rinfo);
        }
        expect(requests()).toHaveLength(1);
        clock.mockReturnValue(now + 1000);
        for (const packet of await send(B, 5)) {
          await server.receivePacket(packet, secretKey, rinfo);
        }
        expect(requests()).toHaveLength(2);
        expect(record()).toEqual(recordWithA);
        expect(serverMetrics.metrics.unknownSourceRefs).toBe(3);

        // Also if the clock is set back meanwhile. The packet in which the client then sends B
        // itself is lost.
        clock.mockReturnValue(now - 3600_000);
        await send(B, 5.4);
        for (const packet of await send(B, 5.5)) {
          await server.receivePacket(packet, secretKey, rinfo);
        }
        expect(requests()).toHaveLength(3);
      } finally {
        clock.mockRestore();
      }

      // The repeated request arrives: the next update carries B itself.
      const request = requests()[1][0];
      await client.handleControlPacket(request, { address: "127.0.0.1", port: 9200 });
      for (const packet of await send(B, 6)) {
        await server.receivePacket(packet, secretKey, rinfo);
      }
      expect(record().raw.source).toEqual(B);
    });
  });

  test("a server configured with a different key decodes nothing", async () => {
    const { wire, client } = makeWiredPair();
    await client.sendDelta([sampleDelta(9)], secretKey, "127.0.0.1", 9200);
    expect(wire.length).toBeGreaterThan(0);

    const otherKey = "abcdefghijklmnopqrstuvwxyz012345";
    const serverApp = { debug: jest.fn(), error: jest.fn(), handleMessage: jest.fn() };
    const server = createPipelineV2Server(
      serverApp,
      {
        instanceId: "server-2",
        options: { secretKey: otherKey, udpPort: 9200, protocolVersion: 3 },
        socketUdp: { send: jest.fn((_p, _port, _addr, cb) => cb && cb(null)) }
      },
      makeMetricsApi()
    );

    for (const packet of wire) {
      await server.receivePacket(packet, otherKey, rinfo);
    }

    // Confidentiality: the payload is AEAD-protected, so a wrong key yields no
    // dispatched deltas rather than garbage.
    expect(serverApp.handleMessage).not.toHaveBeenCalled();
  });

  test("a truncated datagram is rejected without dispatching", async () => {
    const { wire, client, server, serverApp } = makeWiredPair();
    await client.sendDelta([sampleDelta(5)], secretKey, "127.0.0.1", 9200);

    const truncated = wire.map((p) => p.subarray(0, Math.max(15, p.length - 5)));
    wire.length = 0;
    for (const packet of truncated) {
      await server.receivePacket(packet, secretKey, rinfo);
    }

    expect(serverApp.handleMessage).not.toHaveBeenCalled();
  });
});
