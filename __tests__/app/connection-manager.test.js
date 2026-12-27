/* eslint-disable no-undef */

jest.mock("ping-monitor", () =>
  jest.fn().mockImplementation(() => ({
    on: jest.fn(),
    stop: jest.fn()
  }))
);

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { saveConfigFile } = require("../../lib/foundation/config-io");
const createPlugin = require("../../lib/index");

const KEY = "12345678901234567890123456789012";

function makeApp(dataDir) {
  return {
    debug: jest.fn(),
    error: jest.fn(),
    setPluginStatus: jest.fn(),
    setPluginError: jest.fn(),
    getSelfPath: jest.fn(() => "123456789"),
    handleMessage: jest.fn(),
    getDataDirPath: jest.fn(() => dataDir),
    subscriptionmanager: { subscribe: jest.fn() },
    reportOutputMessages: jest.fn()
  };
}

describe("connection manager", () => {
  let dataDir;
  let app;
  let plugin;

  beforeEach(() => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "skel-cm-"));
    app = makeApp(dataDir);
    plugin = createPlugin(app);
  });

  afterEach(async () => {
    plugin.stop();
    await new Promise((resolve) => setTimeout(resolve, 50));
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  test("after the install, the plugin is on and waits for a connection, without an error", async () => {
    await plugin.start({}, jest.fn());
    expect(app.setPluginStatus).toHaveBeenLastCalledWith("No connection is set up yet");
    expect(app.setPluginError).not.toHaveBeenCalled();
    expect(app.error).not.toHaveBeenCalled();
  });

  test("a damaged list of connections is an error", async () => {
    await plugin.start({ connections: { name: "Shore" } });
    expect(app.setPluginError).toHaveBeenCalledWith(expect.stringContaining("not a list"));
    expect(app.error).toHaveBeenCalledWith(expect.stringContaining("not a list"));
  });

  test("legacy flat config with serverType: false starts a client", async () => {
    await plugin.start({
      serverType: false,
      udpPort: 4581,
      udpAddress: "127.0.0.1",
      secretKey: KEY,
      protocolVersion: 3
    });

    expect(app.setPluginStatus).not.toHaveBeenCalledWith("No connection is set up yet");
    expect(plugin._currentOptions.serverType).toBe("client");
  });

  test("a failed start keeps its cause as status and lastError", async () => {
    const dgram = require("node:dgram");
    const realCreateSocket = dgram.createSocket;
    const spy = jest.spyOn(dgram, "createSocket").mockImplementation((...args) => {
      const real = realCreateSocket(...args);
      const origBind = real.bind.bind(real);
      real.bind = (port, ...rest) => {
        if (port !== 4590) {
          return origBind(port, ...rest);
        }
        process.nextTick(() => {
          const err = new Error("bind EADDRINUSE 0.0.0.0:4590");
          err.code = "EADDRINUSE";
          real.emit("error", err);
        });
        return real;
      };
      return real;
    });
    const { createConnectionManager } = require("../../lib/app/connection-manager");
    const manager = createConnectionManager({
      app,
      pluginId: "test",
      setStatus: app.setPluginStatus,
      setError: app.setPluginError
    });
    try {
      await manager.start({
        connections: [
          { name: "srv", serverType: "server", udpPort: 4590, secretKey: KEY, protocolVersion: 3 },
          {
            name: "cli",
            serverType: "client",
            udpPort: 4591,
            udpAddress: "127.0.0.1",
            secretKey: KEY,
            protocolVersion: 3
          }
        ]
      });

      const cause = "Failed to start – port 4590 already in use";
      expect(app.setPluginStatus).toHaveBeenLastCalledWith(`1/2 active — srv: ${cause}`);
      const srv = manager.registry.get("srv");
      expect(srv.state.instanceStatus).toBe(cause);
      expect(srv.metricsApi.metrics.lastError).toBe(cause);
    } finally {
      manager.stop();
      spy.mockRestore();
    }
  });

  test("a retried start reports its own failure, not the previous attempt's", async () => {
    const { createConnection } = require("../../lib/app/connection");
    const failures = ["disk A unavailable", "disk B unavailable"];
    app.getDataDirPath = jest.fn(() => {
      throw new Error(failures.shift());
    });
    const conn = createConnection(
      app,
      {
        name: "cli",
        serverType: "client",
        udpPort: 4594,
        udpAddress: "127.0.0.1",
        secretKey: KEY,
        protocolVersion: 3
      },
      "cli",
      "test",
      jest.fn()
    );

    await expect(conn.start()).rejects.toThrow("disk A unavailable");
    expect(conn.getStatus()).toEqual({
      text: "Failed to start: disk A unavailable",
      healthy: false
    });

    await expect(conn.start()).rejects.toThrow("disk B unavailable");
    expect(conn.getStatus()).toEqual({
      text: "Failed to start: disk B unavailable",
      healthy: false
    });
    expect(conn.getMetricsApi().metrics.lastError).toBe("Failed to start: disk B unavailable");
  });

  test("stopping the plugin does not report a plugin error", async () => {
    await plugin.start({
      connections: [
        {
          name: "c1",
          serverType: "client",
          udpPort: 4592,
          udpAddress: "127.0.0.1",
          secretKey: KEY,
          protocolVersion: 3
        }
      ]
    });
    app.setPluginError.mockClear();
    app.setPluginStatus.mockClear();

    plugin.stop();

    expect(app.setPluginError).not.toHaveBeenCalled();
    expect(app.setPluginStatus).toHaveBeenCalledTimes(1);
    expect(app.setPluginStatus).toHaveBeenCalledWith("Stopped");
  });

  test("an invalid connection is registered unhealthy while the others start", async () => {
    const { createConnectionManager } = require("../../lib/app/connection-manager");
    const manager = createConnectionManager({
      app,
      pluginId: "test",
      setStatus: app.setPluginStatus,
      setError: app.setPluginError
    });
    try {
      await manager.start({
        connections: [
          { name: "bad", serverType: "server", udpPort: 80, secretKey: KEY, protocolVersion: 3 },
          { name: "srv", serverType: "server", udpPort: 4593, secretKey: KEY, protocolVersion: 3 }
        ]
      });

      const cause =
        "Configuration error: connections[0].udpPort must be an integer between 1024 and 65535";
      expect(manager.registry.getAll().map((b) => b.id)).toEqual(["bad", "srv"]);
      const bad = manager.registry.get("bad");
      expect(bad.state.instanceStatus).toBe(cause);
      expect(bad.state.isHealthy).toBe(false);
      expect(bad.state.socketUdp).toBeNull();
      expect(bad.metricsApi.metrics.lastError).toBe(cause);
      expect(manager.registry.get("srv").state.isHealthy).toBe(true);
      expect(app.setPluginStatus).toHaveBeenLastCalledWith(`1/2 active — bad: ${cause}`);
    } finally {
      manager.stop();
    }
  });

  test("an invalid v1 entry with an unprintable name does not stop the others", async () => {
    const { createConnectionManager } = require("../../lib/app/connection-manager");
    const manager = createConnectionManager({
      app,
      pluginId: "test",
      setStatus: app.setPluginStatus,
      setError: app.setPluginError
    });
    try {
      await manager.start({
        connections: [
          { name: { toString: null }, serverType: "server", udpPort: 4594, secretKey: KEY },
          { name: "srv", serverType: "server", udpPort: 4595, secretKey: KEY, protocolVersion: 3 }
        ]
      });

      expect(manager.registry.get("srv").state.isHealthy).toBe(true);
      expect(manager.registry.get("connection").state.isHealthy).toBe(false);
    } finally {
      manager.stop();
    }
  });

  test("a duplicate connectionId is registered invalid while the first starts", async () => {
    const { createConnectionManager } = require("../../lib/app/connection-manager");
    const manager = createConnectionManager({
      app,
      pluginId: "test",
      setStatus: app.setPluginStatus,
      setError: app.setPluginError
    });
    const client = (name, udpPort, connectionId) => ({
      name,
      connectionId,
      serverType: "client",
      udpPort,
      udpAddress: "127.0.0.1",
      secretKey: KEY,
      protocolVersion: 3
    });
    try {
      await manager.start({
        connections: [client("a", 4594, "shared"), client("b", 4595, " shared ")]
      });

      const cause =
        "Configuration error: connections[1].connectionId 'shared' duplicates connections[0]; " +
        "give it a unique connectionId";
      const a = manager.registry.get("a");
      const b = manager.registry.get("b");
      expect(a.state.isHealthy).toBe(true);
      expect(a.state.runtimeDir).toBe(path.join(dataDir, "instances", "id_shared"));
      expect(b.state.instanceStatus).toBe(cause);
      expect(b.state.isHealthy).toBe(false);
      expect(b.state.runtimeDir).toBeFalsy();
      expect(app.setPluginStatus).toHaveBeenLastCalledWith(`1/2 active — b: ${cause}`);
    } finally {
      manager.stop();
    }
  });

  test("reloadRuntimeFile applies a saved runtime file without the watcher", async () => {
    const { createConnectionManager } = require("../../lib/app/connection-manager");
    const manager = createConnectionManager({
      app,
      pluginId: "test",
      setStatus: app.setPluginStatus,
      setError: app.setPluginError
    });
    try {
      await manager.start({
        connections: [
          {
            name: "c1",
            serverType: "client",
            udpPort: 4583,
            udpAddress: "127.0.0.1",
            secretKey: KEY,
            protocolVersion: 3
          }
        ]
      });
      const bundle = manager.registry.get("c1");
      expect(bundle.state.deltaTimerTime).toBe(1000);

      fs.writeFileSync(bundle.state.deltaTimerFile, JSON.stringify({ deltaTimer: 250 }));
      await expect(bundle.reloadRuntimeFile("delta_timer.json")).resolves.toBe(true);
      expect(bundle.state.deltaTimerTime).toBe(250);

      await expect(bundle.reloadRuntimeFile("other.json")).resolves.toBe(false);

      // A save asks for what it has written. An editor can have written after it.
      const contents = {
        "delta_timer.json": [{ deltaTimer: 300 }, { deltaTimer: 250 }],
        "sentence_filter.json": [{ excludedSentences: ["GSV"] }, { excludedSentences: [] }],
        "subscription.json": [
          { context: "*", subscribe: [{ path: "navigation.position" }] },
          { context: "*", subscribe: [{ path: "*" }] }
        ]
      };
      for (const [name, [saved, edited]] of Object.entries(contents)) {
        const file = path.join(bundle.state.runtimeDir, name);
        await saveConfigFile(file, saved);
        await expect(bundle.reloadRuntimeFile(name, saved)).resolves.toBe(true);
        fs.writeFileSync(file, JSON.stringify(edited));
        await expect(bundle.reloadRuntimeFile(name, saved)).resolves.toBe(false);
      }
      expect(bundle.state.deltaTimerTime).toBe(250);

      // A stop while the files are read leaves them unused.
      fs.writeFileSync(bundle.state.deltaTimerFile, JSON.stringify({ deltaTimer: 500 }));
      const names = ["delta_timer.json", "sentence_filter.json", "subscription.json"];
      const reloads = names.map((name) => bundle.reloadRuntimeFile(name));
      manager.stop();
      await expect(Promise.all(reloads)).resolves.toEqual([false, false, false]);
      expect(bundle.state.deltaTimerTime).toBe(250);
    } finally {
      manager.stop();
    }
  });

  test("a socket error during start is reported ahead of a failed subscription load", async () => {
    fs.mkdirSync(path.join(dataDir, "instances", "cli"), { recursive: true });
    fs.writeFileSync(path.join(dataDir, "instances", "cli", "subscription.json"), "{ broken");
    const dgram = require("node:dgram");
    const realCreateSocket = dgram.createSocket;
    const spy = jest.spyOn(dgram, "createSocket").mockImplementation((...args) => {
      const real = realCreateSocket(...args);
      // The first send (HELLO) is followed by a socket error while starting.
      const send = real.send.bind(real);
      let failed = false;
      real.send = (...sendArgs) => {
        const result = send(...sendArgs);
        if (!failed) {
          failed = true;
          process.nextTick(() => real.emit("error", new Error("send ENETUNREACH")));
        }
        return result;
      };
      return real;
    });
    const { createConnection } = require("../../lib/app/connection");
    const conn = createConnection(
      app,
      {
        name: "cli",
        serverType: "client",
        udpPort: 4595,
        udpAddress: "127.0.0.1",
        secretKey: KEY,
        protocolVersion: 3
      },
      "cli",
      "test",
      jest.fn()
    );
    try {
      await expect(conn.start()).rejects.toThrow("send ENETUNREACH");
      expect(conn.getStatus()).toEqual({
        text: "Failed to start: send ENETUNREACH",
        healthy: false
      });
      expect(conn.getMetricsApi().metrics.lastError).toBe("Failed to start: send ENETUNREACH");
    } finally {
      conn.stop();
      spy.mockRestore();
    }
  });

  test("a corrupt subscription.json at start leaves the client unhealthy", async () => {
    fs.mkdirSync(path.join(dataDir, "instances", "c1"), { recursive: true });
    fs.writeFileSync(path.join(dataDir, "instances", "c1", "subscription.json"), "{ broken");

    await plugin.start({
      connections: [
        {
          name: "c1",
          serverType: "client",
          udpPort: 4582,
          udpAddress: "127.0.0.1",
          secretKey: KEY,
          protocolVersion: 3
        }
      ]
    });

    expect(app.subscriptionmanager.subscribe).not.toHaveBeenCalled();
    expect(app.setPluginError).toHaveBeenLastCalledWith(
      "0/1 active — c1: subscription.json invalid or unreadable — no live updates are subscribed"
    );
  });
});
