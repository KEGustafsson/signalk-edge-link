"use strict";

/**
 * Client and server need the same version from 5.0.0 on. With an older one at the other end no
 * data gets through, and the operator has to see why. The packets are of version 4.5.0.
 */

const { recentLinkEvent } = require("../../lib/foundation/link-events");
const createMetrics = require("../../lib/metrics");
const { PacketBuilder } = require("../../lib/packet");
const { createPipeline } = require("../../lib/pipeline-factory");
const { buildLinkHealth } = require("../../lib/routes/link-health");

const KEY = "12345678901234567890123456789012";
const OTHER_KEY = "abcdefghijklmnopqrstuvwxyz012345";
const BOAT = { address: "10.0.0.1", port: 1000 };
const HUB = { address: "10.0.0.250", port: 4446 };

const OLD = {
  HELLO:
    "534b03050000000064000000cd4a0b7b2270726f746f636f6c56657273696f6e223a332c22636c69656e744964223a22626f6174222c2274696d657374616d70223a313736363730303030303030302c226361706162696c6974696573223a5b22636f6d7072657373696f6e222c22656e6372797074696f6e222c2272656c696162696c697479222c2261757468656e746963617465642d636f6e74726f6c225d2c22696e7374616e63654964223a22626f6174222c2265706f6368223a313736363639393939393030307deee4122ab9149a2aac0ee3e9e3c9a123",
  DATA: "534b030113000000640000007f1e1de17549657457ea1850169d15c477142977a46f28cfc72aafbf581d2a09f0d0ed73e53e69f5a6bb79adae2a9a25d76a02eade512568abd545793f8f58f798df7483d7fa65f7a003649aba07cc03e4e5ea882197c4fd9e6cc2672988ad0bb26c4812702ad8695415ca4668868cde16fe1a6a8d1a58e8abfa432e203deca4a410",
  ACK: "534b0302000000006500000014a6f4000000640a2b1d189317b4f10cd63bdd3ca8b63e",
  META_REQUEST: "534b030700000000650000001024009dedeb90b8399e075b265ea72f7e1742"
};
const old = (type) => Buffer.from(OLD[type], "hex");

let pipeline;

function start(role, secretKey = KEY) {
  const metricsApi = createMetrics();
  const app = { debug: jest.fn(), error: jest.fn(), handleMessage: jest.fn() };
  const send = jest.fn((_packet, _port, _address, done) => done?.(null));
  const options = {
    secretKey,
    udpAddress: HUB.address,
    udpPort: HUB.port,
    protocolVersion: 3,
    initialSequence: 100,
    reliability: {}
  };
  const state = { options, socketUdp: { send }, instanceId: null, deltaTimerTime: 1000 };
  Object.assign(state, { isServerMode: role === "server", isHealthy: true });
  pipeline = createPipeline(3, role, app, state, metricsApi);
  return {
    app,
    send,
    metrics: metricsApi.metrics,
    noted: (event) => recentLinkEvent(metricsApi.metrics, event, 60_000, 1) !== null,
    errors: () => app.error.mock.calls.map(([message]) => message),
    /** What the dashboard says. */
    findings: () => buildLinkHealth({ state, metricsApi }, { packetLoss: 0 }).findings
  };
}

afterEach(() => {
  pipeline.stop();
  jest.useRealTimers();
});

describe("a server and an old client", () => {
  test("refuses what it sends, gives no answer, and names the reason", async () => {
    const { app, send, metrics, noted, errors } = start("server");
    await pipeline.receivePacket(old("HELLO"), KEY, BOAT);
    await pipeline.receivePacket(old("DATA"), KEY, BOAT);

    expect(app.handleMessage).not.toHaveBeenCalled();
    // An ACK would tell it that its data has arrived.
    expect(send).not.toHaveBeenCalled();
    expect(pipeline.getMetrics().totalSessions).toBe(0);
    expect(metrics.epochAuthMismatches).toBe(2);
    expect(noted("refused-version")).toBe(true);
    expect(noted("refused-key")).toBe(false);
    expect(errors()).toEqual([expect.stringMatching(/10\.0\.0\.1:1000.*version before 5\.0\.0/)]);
  });

  test("says so once a minute, however much it sends", async () => {
    jest.useFakeTimers();
    const { metrics, errors } = start("server");
    for (let i = 0; i < 100; i++) {
      await pipeline.receivePacket(old("DATA"), KEY, BOAT);
    }
    expect(metrics.epochAuthMismatches).toBe(100);
    expect(errors()).toHaveLength(1);
    jest.advanceTimersByTime(60_000);
    await pipeline.receivePacket(old("DATA"), KEY, BOAT);
    expect(errors()).toHaveLength(2);
  });

  test("the dashboard says it as well, once it is no single packet", async () => {
    const { findings } = start("server");
    for (let i = 0; i < 3; i++) {
      await pipeline.receivePacket(old("HELLO"), KEY, BOAT);
    }
    expect(findings()).toMatchObject([{ code: "version-mismatch", severity: "down" }]);
  });

  test("finds another key first: then nothing tells the version", async () => {
    const { noted } = start("server", OTHER_KEY);
    await pipeline.receivePacket(old("HELLO"), OTHER_KEY, BOAT);
    expect(noted("refused-key")).toBe(true);
    // Nobody has checked who sent this one.
    await pipeline.receivePacket(old("DATA"), OTHER_KEY, BOAT);
    expect(noted("refused-version")).toBe(false);
  });
});

describe("a client and an old server", () => {
  test.each(["ACK", "META_REQUEST"])(
    "does not follow its %s, and notes the reason",
    async (type) => {
      const { metrics, noted } = start("client");
      const onRequest = jest.fn();
      pipeline.setMetaRequestHandler(onRequest);
      const values = [{ path: "navigation.speedOverGround", value: 3.5 }];
      await pipeline.sendDelta(
        [{ context: "vessels.self", updates: [{ values }] }],
        KEY,
        HUB.address,
        HUB.port
      );

      await pipeline.handleControlPacket(old(type), HUB);

      expect(pipeline.getRetransmitQueue().getSize()).toBe(1);
      expect(onRequest).not.toHaveBeenCalled();
      expect(noted("reply-version")).toBe(true);
      expect(noted("reply-unreadable")).toBe(false);
      expect(metrics.malformedPackets).toBe(1);
    }
  );

  // With `epochBoundAuth` on, its packets are bound to the client, too. It numbers them all 0.
  test("does not follow them either if they are bound", async () => {
    const { noted } = start("client");
    const onRequest = jest.fn();
    pipeline.setMetaRequestHandler(onRequest);
    const { _connectionEpoch: connectionEpoch } = pipeline.getPacketBuilder();
    const bound = new PacketBuilder({ secretKey: KEY, connectionEpoch });
    await pipeline.handleControlPacket(bound.buildMetaRequestPacket(), HUB);
    expect(onRequest).not.toHaveBeenCalled();
    expect(noted("reply-version")).toBe(true);
    bound.setSequence(1);
    await pipeline.handleControlPacket(bound.buildMetaRequestPacket(), HUB);
    expect(onRequest).toHaveBeenCalledTimes(1);
  });

  test("the dashboard says it as well", async () => {
    const { metrics, findings } = start("client");
    for (let i = 0; i < 3; i++) {
      await pipeline.handleControlPacket(old("ACK"), HUB);
    }
    metrics.linkStatus = { state: "unanswered", message: "Waiting for server" };
    metrics.startedAt -= 60_000;
    expect(findings()).toMatchObject([{ code: "version-mismatch", severity: "down" }]);
  });
});
