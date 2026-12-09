"use strict";

/** I2: the client advertises its path dictionary identifier in HELLO. */

const { createPipeline } = require("../../lib/pipeline-factory");
const createMetrics = require("../../lib/metrics");
const { PacketParser } = require("../../lib/packet");
const { PATH_DICTIONARY_ID } = require("../../lib/pathDictionary");

const SECRET_KEY = "12345678901234567890123456789012";

async function helloBody(usePathDictionary) {
  const app = { debug: jest.fn(), error: jest.fn(), handleMessage: jest.fn() };
  const state = {
    options: {
      secretKey: SECRET_KEY,
      udpAddress: "127.0.0.1",
      udpPort: 12345,
      protocolVersion: 3,
      usePathDictionary,
      reliability: {},
      congestionControl: {}
    },
    deltaTimerTime: 1000,
    instanceId: null,
    socketUdp: { send: jest.fn((buf, port, addr, cb) => cb && cb(null)) }
  };
  const pipeline = createPipeline(2, "client", app, state, createMetrics());
  await pipeline.sendHello("127.0.0.1", 12345);
  pipeline.stop?.();
  const packet = state.socketUdp.send.mock.calls[0][0];
  const parsed = new PacketParser({ secretKey: SECRET_KEY }).parseHeader(packet, {
    secretKey: SECRET_KEY
  });
  return JSON.parse(parsed.payload.toString());
}

describe("HELLO pathDictionary field", () => {
  test("is sent with the local table identifier when paths are dictionary-encoded", async () => {
    expect((await helloBody(true)).pathDictionary).toBe(PATH_DICTIONARY_ID);
  });

  test("is omitted when the path dictionary is off", async () => {
    expect((await helloBody(false)).pathDictionary).toBeUndefined();
  });
});
