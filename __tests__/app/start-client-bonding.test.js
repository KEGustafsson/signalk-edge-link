"use strict";

/**
 * Client start-up with bonding (review items F4, F26b, I3): a failed bonding
 * initialisation is retried instead of leaving the client single-link for the
 * session, a link switch re-sends HELLO with `resync: true`, and the status
 * reads "Waiting for server" until the server answers.
 */

jest.mock("ping-monitor", () =>
  jest.fn().mockImplementation(() => ({ on: jest.fn(), stop: jest.fn() }))
);

const path = require("path");
const EventEmitter = require("events");
const dgram = require("dgram");
const { createConnection } = require("../../lib/app/connection");
const { BondingManager } = require("../../lib/bonding");
const { PacketParser, PacketType } = require("../../lib/packet");

const SECRET = "6162636465666768696a6b6c6d6e6f707172737475767778797a313233343536";

function makeApp() {
  const app = {
    debug: jest.fn(),
    error: jest.fn(),
    setPluginStatus: jest.fn(),
    setProviderStatus: jest.fn(),
    getSelfPath: jest.fn(() => "123456789"),
    handleMessage: jest.fn(),
    reportOutputMessages: jest.fn(),
    getDataDirPath: jest.fn(() =>
      path.join(
        process.cwd(),
        "__tests__",
        "temp",
        "start-client-bonding-" + Math.random().toString(36).slice(2)
      )
    ),
    subscriptionmanager: {
      subscribe: jest.fn((_sub, unsubs) => {
        unsubs.push(() => {});
      })
    }
  };
  return app;
}

function makeSocket() {
  const emitter = new EventEmitter();
  const sent = [];
  const socket = {
    sent,
    on: jest.fn((event, handler) => {
      emitter.on(event, handler);
      return socket;
    }),
    once: jest.fn((event, handler) => {
      emitter.once(event, handler);
      return socket;
    }),
    removeListener: jest.fn(() => socket),
    removeAllListeners: jest.fn(() => socket),
    close: jest.fn(),
    bind: jest.fn(() => socket),
    send: jest.fn((message, _port, _host, cb) => {
      sent.push(Buffer.from(message));
      if (typeof cb === "function") {
        cb(null);
      }
      return true;
    })
  };
  return socket;
}

function helloPayloads(socket) {
  const parser = new PacketParser({ secretKey: SECRET });
  return socket.sent
    .map((buf) => {
      try {
        return parser.parseHeader(buf);
      } catch {
        return null;
      }
    })
    .filter((p) => p && p.type === PacketType.HELLO)
    .map((p) => JSON.parse(p.payload.toString()));
}

describe("client start-up with bonding", () => {
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  test("retries a failed bonding start and resyncs on each link change", async () => {
    jest.useFakeTimers({ doNotFake: ["nextTick", "setImmediate", "queueMicrotask"] });
    const socket = makeSocket();
    jest.spyOn(dgram, "createSocket").mockReturnValue(socket);
    const init = jest
      .spyOn(BondingManager.prototype, "initialize")
      .mockRejectedValueOnce(new Error("bind EADDRNOTAVAIL 192.0.2.1"))
      .mockResolvedValue(undefined);
    jest.spyOn(BondingManager.prototype, "getActiveDestination").mockReturnValue({
      socket,
      address: "127.0.0.1",
      port: 14446
    });

    const inst = createConnection(
      makeApp(),
      {
        name: "bonded-client",
        serverType: "client",
        udpPort: 14446,
        udpAddress: "127.0.0.1",
        secretKey: SECRET,
        protocolVersion: 3,
        helloMessageSender: 60,
        bonding: {
          enabled: true,
          mode: "main-backup",
          primary: { address: "127.0.0.1", port: 14446, interface: "192.0.2.1" },
          backup: { address: "127.0.0.1", port: 14447 }
        }
      },
      "bonded-client",
      "plugin",
      jest.fn()
    );

    try {
      await inst.start();
      const state = inst.getState();
      expect(state.instanceStatus).toBe("Waiting for server");
      expect(state.pipeline.getBondingManager()).toBeNull();

      await jest.advanceTimersByTimeAsync(5000);

      expect(init).toHaveBeenCalledTimes(2);
      const manager = state.pipeline.getBondingManager();
      expect(manager).not.toBeNull();
      let hellos = helloPayloads(socket);
      expect(hellos[hellos.length - 1].resync).toBe(true);

      // A failover registered by the late start also resyncs.
      const before = hellos.length;
      manager.failover();
      await jest.advanceTimersByTimeAsync(0);
      hellos = helloPayloads(socket);
      expect(hellos.length).toBeGreaterThan(before);
      expect(hellos[hellos.length - 1].resync).toBe(true);
    } finally {
      inst.stop();
    }
  });
});
