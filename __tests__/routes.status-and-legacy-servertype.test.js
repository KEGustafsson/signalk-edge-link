"use strict";

const createMetrics = require("../lib/metrics");
const createRoutes = require("../lib/routes");
const { makeRouter, invoke, makeReq } = require("./helpers/route-harness");

function makeBundle(id, statePatch) {
  return {
    id,
    name: id,
    state: { isServerMode: false, options: {}, deltas: [], ...statePatch },
    metricsApi: createMetrics()
  };
}

const KEY = "0123456789abcdef0123456789abcdef";

describe("GET /status health", () => {
  test("uses state.isHealthy, matching GET /connections", async () => {
    const bundles = [
      makeBundle("degraded", {
        instanceStatus: "UDP socket not initialized - cannot send data",
        isHealthy: false
      }),
      makeBundle("never-started", { instanceStatus: undefined, isHealthy: false }),
      makeBundle("ok", { instanceStatus: "Connected", isHealthy: true })
    ];
    const registry = {
      get: (id) => bundles.find((b) => b.id === id) || null,
      getFirst: () => bundles[0],
      getAll: () => bundles
    };
    const router = makeRouter();
    createRoutes({ debug: jest.fn(), error: jest.fn() }, registry, {}).registerWithRouter(router);

    const status = await invoke(router.routes.get("GET /status"), makeReq());
    const connections = await invoke(router.routes.get("GET /connections"), makeReq());

    expect(status.body.instances.map((i) => i.healthy)).toEqual([false, false, true]);
    expect(status.body.healthyInstances).toBe(1);
    expect(connections.body.map((c) => c.healthy)).toEqual(
      status.body.instances.map((i) => i.healthy)
    );
  });
});

describe("legacy serverType: false (client)", () => {
  const legacyClient = {
    name: "legacy",
    serverType: false,
    udpPort: 4446,
    udpAddress: "10.0.0.2",
    protocolVersion: 3,
    secretKey: KEY
  };

  test("POST /instances keeps a legacy single-object client config", async () => {
    const restart = jest.fn(() => Promise.resolve());
    const pluginRef = { _currentOptions: { ...legacyClient }, _restartPlugin: restart };
    const registry = { get: () => null, getFirst: () => null, getAll: () => [] };
    const router = makeRouter();
    createRoutes({ debug: jest.fn(), error: jest.fn() }, registry, pluginRef).registerWithRouter(
      router
    );

    const res = await invoke(
      router.routes.get("POST /instances"),
      makeReq({
        name: "second",
        serverType: "server",
        udpPort: 4447,
        secretKey: KEY,
        protocolVersion: 3
      })
    );

    expect(res.statusCode).toBe(201);
    const saved = restart.mock.calls[0][0].connections;
    expect(saved.map((c) => c.name)).toEqual(["legacy", "second"]);
  });

  test("POST /plugin-config accepts a legacy body and restores its redacted key", async () => {
    const restart = jest.fn(() => Promise.resolve());
    const app = {
      debug: jest.fn(),
      error: jest.fn(),
      readPluginOptions: () => ({ configuration: { ...legacyClient } })
    };
    const registry = { get: () => null, getFirst: () => null, getAll: () => [] };
    const router = makeRouter();
    createRoutes(app, registry, { _restartPlugin: restart }).registerWithRouter(router);

    const res = await invoke(
      router.routes.get("POST /plugin-config"),
      makeReq({ ...legacyClient, secretKey: "[redacted]" })
    );

    expect(res.statusCode).toBe(200);
    expect(restart.mock.calls[0][0].connections[0].secretKey).toBe(KEY);
  });
});
