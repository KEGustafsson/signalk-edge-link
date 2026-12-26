"use strict";

/**
 * Packet capture records peers in the pcap, captures client retransmits and
 * inbound control packets, and can be cleared through the management API.
 */

const { createPipeline } = require("../../lib/pipeline-factory");
const createMetrics = require("../../lib/metrics");
const { PacketBuilder, PacketParser, PacketType } = require("../../lib/packet");
const { PacketCapture } = require("../../lib/packet-capture");
const createRoutes = require("../../lib/routes");
const { makeRouter, invoke, makeReq } = require("../helpers/route-harness");

const SECRET_KEY = "12345678901234567890123456789012";

/** Walk pcap records and return each record's 20-byte pseudo-header and payload. */
function readRecords(pcap) {
  const records = [];
  let offset = 24;
  while (offset < pcap.length) {
    const length = pcap.readUInt32LE(offset + 8);
    const data = pcap.subarray(offset + 16, offset + 16 + length);
    records.push({ header: data.subarray(0, 20), payload: data.subarray(20) });
    offset += 16 + length;
  }
  return records;
}

describe("pcap pseudo-header", () => {
  test("records direction, address family, port and address", () => {
    const capture = new PacketCapture({ enabled: true });
    capture.capture(Buffer.from("a"), "send", { address: "192.0.2.10", port: 4446 });
    capture.capture(Buffer.from("b"), "recv", { address: "2001:db8::1", port: 50000 });
    capture.capture(Buffer.from("c"), "recv", { address: "::ffff:198.51.100.3", port: 7 });
    capture.capture(Buffer.from("d"), "send");

    const [v4, v6, mapped, none] = readRecords(capture.exportPcap());

    expect(v4.header[0]).toBe(0);
    expect(v4.header[1]).toBe(4);
    expect(v4.header.readUInt16BE(2)).toBe(4446);
    expect([...v4.header.subarray(4, 8)]).toEqual([192, 0, 2, 10]);
    expect(v4.payload.toString()).toBe("a");

    expect(v6.header[0]).toBe(1);
    expect(v6.header[1]).toBe(6);
    expect(v6.header.readUInt16BE(2)).toBe(50000);
    expect(v6.header.subarray(4, 20).toString("hex")).toBe("20010db8000000000000000000000001");

    expect(mapped.header[1]).toBe(4);
    expect([...mapped.header.subarray(4, 8)]).toEqual([198, 51, 100, 3]);

    expect(none.header[1]).toBe(0);
    expect(none.header.readUInt16BE(2)).toBe(0);
    expect(none.payload.toString()).toBe("d");
  });

  test("a null peer does not throw", () => {
    const capture = new PacketCapture({ enabled: true });
    expect(() => capture.capture(Buffer.from("x"), "send", null)).not.toThrow();
    expect(capture.getStats().buffered).toBe(1);
  });
});

describe("client pipeline capture", () => {
  function makeClient() {
    const app = {
      debug: jest.fn(),
      error: jest.fn(),
      handleMessage: jest.fn(),
      setPluginStatus: jest.fn(),
      setProviderStatus: jest.fn()
    };
    const state = {
      options: {
        secretKey: SECRET_KEY,
        udpAddress: "127.0.0.1",
        udpPort: 12345,
        protocolVersion: 3,
        useMsgpack: false,
        usePathDictionary: false,
        initialSequence: 0,
        reliability: {},
        congestionControl: {}
      },
      // The PacketBuilders here have the same, as a server has it from the HELLO.
      connectionEpoch: 0,
      deltaTimerTime: 1000,
      instanceId: null,
      avgBytesPerDelta: 200,
      maxDeltasPerBatch: 5,
      lastPacketTime: 0,
      readyToSend: false,
      socketUdp: { send: jest.fn((buf, port, addr, cb) => cb && cb(null)) }
    };
    const pipeline = createPipeline(2, "client", app, state, createMetrics());
    const packetCapture = new PacketCapture({ enabled: true });
    pipeline.setMonitoring({ packetCapture });
    return { pipeline, packetCapture };
  }

  test("an inbound NAK and the retransmit it triggers are both captured", async () => {
    const { pipeline, packetCapture } = makeClient();
    const delta = { context: "vessels.self", updates: [{ values: [{ path: "a", value: 1 }] }] };
    await pipeline.sendDelta([delta], SECRET_KEY, "127.0.0.1", 12345);
    expect(packetCapture.packets.map((p) => p.direction)).toEqual(["send"]);

    const nak = new PacketBuilder({
      protocolVersion: 3,
      secretKey: SECRET_KEY,
      initialSequence: 1
    }).buildNAKPacket([0]);
    await pipeline.handleControlPacket(nak, { address: "127.0.0.1", port: 12345 });

    const parser = new PacketParser({ secretKey: SECRET_KEY });
    const captured = packetCapture.packets.map((p) => ({
      direction: p.direction,
      type: parser.parseHeader(p.data).type,
      port: p.port
    }));
    expect(captured).toEqual([
      { direction: "send", type: PacketType.DATA, port: 12345 },
      { direction: "recv", type: PacketType.NAK, port: 12345 },
      { direction: "send", type: PacketType.DATA, port: 12345 }
    ]);
  });
});

describe("POST /capture/clear", () => {
  function setup(packetCapture, configuration = {}) {
    const bundle = {
      id: "boat",
      name: "boat",
      state: { isServerMode: false, options: {}, deltas: [], monitoring: { packetCapture } },
      metricsApi: { metrics: {} }
    };
    const app = {
      debug: jest.fn(),
      error: jest.fn(),
      readPluginOptions: () => ({ configuration })
    };
    const router = makeRouter();
    createRoutes(
      app,
      { get: () => bundle, getFirst: () => bundle, getAll: () => [bundle] },
      {}
    ).registerWithRouter(router);
    return router.routes.get("POST /capture/clear");
  }

  test("empties the buffer and keeps capture running", async () => {
    const packetCapture = new PacketCapture({ enabled: true });
    packetCapture.capture(Buffer.from("x"), "send");
    const route = setup(packetCapture);

    const res = await invoke(route, makeReq(undefined, { headers: {} }));

    expect(res.statusCode).toBe(200);
    expect(res.body).toMatchObject({ success: true, enabled: true, buffered: 0, captured: 0 });
    expect(packetCapture.packets).toHaveLength(0);
  });

  test("refuses a cross-site form post", async () => {
    const packetCapture = new PacketCapture({ enabled: true });
    packetCapture.capture(Buffer.from("x"), "send");
    const route = setup(packetCapture);

    const res = await invoke(
      route,
      makeReq(undefined, { headers: { "sec-fetch-site": "cross-site" } })
    );

    expect(res.statusCode).toBe(403);
    expect(packetCapture.packets).toHaveLength(1);
  });

  test("requires the management token when one is configured", async () => {
    const packetCapture = new PacketCapture({ enabled: true });
    packetCapture.capture(Buffer.from("x"), "send");
    const route = setup(packetCapture, { managementApiToken: "secret-token" });

    const res = await invoke(route, makeReq(undefined, { headers: {} }));

    expect(res.statusCode).toBe(401);
    expect(packetCapture.packets).toHaveLength(1);
  });
});
