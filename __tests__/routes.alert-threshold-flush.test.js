"use strict";

const createRoutes = require("../lib/routes");
const { AlertManager } = require("../src/domain/monitoring/alert-manager");
const { makeRouter, invoke, makeReq } = require("./helpers/route-harness");

function setup(configuration) {
  const saved = [];
  const app = {
    debug: jest.fn(),
    error: jest.fn(),
    readPluginOptions: () => ({ configuration }),
    savePluginOptions: jest.fn((config, cb) => {
      saved.push(config);
      cb(null);
    })
  };
  const bundle = {
    id: "boat",
    name: "boat",
    state: {
      isServerMode: false,
      options: {},
      deltas: [],
      monitoring: {
        alertManager: new AlertManager({ handleMessage: jest.fn(), error: jest.fn() }, {})
      }
    },
    metricsApi: { metrics: {} }
  };
  const registry = { get: () => bundle, getFirst: () => bundle, getAll: () => [bundle] };
  const router = makeRouter();
  const routes = createRoutes(app, registry, {});
  routes.registerWithRouter(router);
  const post = (body) => invoke(router.routes.get("POST /monitoring/alerts"), makeReq(body));
  return { routes, post, saved, app };
}

describe("pending alert-threshold saves", () => {
  test("are flushed on every plugin stop, not only the first", async () => {
    const { routes, post, saved } = setup({
      connections: [{ name: "boat", serverType: "client", udpPort: 4446 }]
    });

    routes.startRateLimitCleanup();
    await post({ metric: "rtt", warning: 250 });
    routes.stopRateLimitCleanup();
    expect(saved).toHaveLength(1);

    routes.startRateLimitCleanup();
    await post({ metric: "rtt", warning: 260 });
    routes.stopRateLimitCleanup();
    expect(saved).toHaveLength(2);
    expect(saved[1].connections[0].alertThresholds.rtt.warning).toBe(260);
  });

  test("are not written as a top-level key when no stored connection matches", async () => {
    const { routes, post, saved, app } = setup({
      connections: [
        { name: "renamed", serverType: "client", udpPort: 4446 },
        { name: "other", serverType: "client", udpPort: 4447 }
      ]
    });

    routes.startRateLimitCleanup();
    await post({ metric: "rtt", warning: 250 });
    routes.stopRateLimitCleanup();

    expect(saved).toHaveLength(0);
    expect(app.error).toHaveBeenCalledWith(expect.stringContaining("not persisted"));
  });
});
