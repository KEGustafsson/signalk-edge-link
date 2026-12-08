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

  test("legacy flat config with serverType: false starts a client", async () => {
    await plugin.start({
      serverType: false,
      udpPort: 4581,
      udpAddress: "127.0.0.1",
      secretKey: KEY,
      protocolVersion: 3
    });

    expect(app.setPluginError).not.toHaveBeenCalledWith("No connections configured");
    expect(app.error).not.toHaveBeenCalledWith(
      expect.stringContaining("No connections configured")
    );
    expect(plugin._currentOptions.serverType).toBe("client");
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
    } finally {
      manager.stop();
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
      "0/1 active — c1: subscription.json invalid or unreadable — nothing is being sent"
    );
  });
});
