"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const createRoutes = require("../lib/routes");
const { AlertManager } = require("../src/domain/monitoring/alert-manager");
const { validateRuntimeConfigBody } = require("../src/routes/config-validation");
const { makeRouter, invoke, makeReq } = require("./helpers/route-harness");

function setup(bundle) {
  const app = { debug: jest.fn(), error: jest.fn(), handleMessage: jest.fn() };
  const registry = {
    get: (id) => (id === bundle.id ? bundle : null),
    getFirst: () => bundle,
    getAll: () => [bundle]
  };
  const router = makeRouter();
  createRoutes(app, registry, {}).registerWithRouter(router);
  return { router, app };
}

function clientBundle(statePatch = {}) {
  return {
    id: "boat",
    name: "boat",
    state: { isServerMode: false, options: {}, deltas: [], ...statePatch },
    metricsApi: { metrics: {} }
  };
}

describe("POST /monitoring/alerts uses connection-validation ranges", () => {
  test.each([
    [{ metric: "packetLoss", critical: 5 }, "alertThresholds.packetLoss.critical"],
    [{ metric: "rtt", warning: 0 }, "alertThresholds.rtt.warning must be > 0"]
  ])("%j is rejected", async (body, message) => {
    const alertManager = new AlertManager({ handleMessage: jest.fn(), error: jest.fn() }, {});
    const bundle = clientBundle({ monitoring: { alertManager } });
    const { router } = setup(bundle);

    const res = await invoke(router.routes.get("POST /monitoring/alerts"), makeReq(body));

    expect(res.statusCode).toBe(400);
    expect(res.body.error).toContain(message);
    expect(bundle.state.options.alertThresholds).toBeUndefined();
  });

  test("an in-range value is still accepted", async () => {
    const alertManager = new AlertManager({ handleMessage: jest.fn(), error: jest.fn() }, {});
    const bundle = clientBundle({ monitoring: { alertManager } });
    const { router } = setup(bundle);

    const res = await invoke(
      router.routes.get("POST /monitoring/alerts"),
      makeReq({ metric: "packetLoss", warning: 0.05, critical: 0.2 })
    );

    expect(res.statusCode).toBe(200);
    expect(alertManager.thresholds.packetLoss).toEqual({ warning: 0.05, critical: 0.2 });
  });
});

describe("POST /bonding uses bonding.failover ranges", () => {
  test("heartbeatTimeout 0 is rejected and nothing is applied", async () => {
    const failoverThresholds = { heartbeatTimeout: 5000 };
    const bundle = clientBundle({
      pipeline: { getBondingManager: () => ({ failoverThresholds }) }
    });
    const { router } = setup(bundle);

    const res = await invoke(router.routes.get("POST /bonding"), makeReq({ heartbeatTimeout: 0 }));

    expect(res.statusCode).toBe(400);
    expect(res.body.error).toBe("heartbeatTimeout must be a number between 1000 and 30000");
    expect(failoverThresholds.heartbeatTimeout).toBe(5000);
  });
});

describe("sentence_filter.json body", () => {
  test("requires the excludedSentences array the reload handler reads", () => {
    expect(validateRuntimeConfigBody("sentence_filter.json", {})).toBe(
      "excludedSentences must be an array"
    );
    expect(validateRuntimeConfigBody("sentence_filter.json", { excludedSentences: [] })).toBeNull();
  });
});

describe("GET config file routes", () => {
  let dir;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "edge-link-config-get-"));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function bundleWithFiles() {
    return clientBundle({
      deltaTimerFile: path.join(dir, "delta_timer.json"),
      subscriptionFile: path.join(dir, "subscription.json"),
      sentenceFilterFile: path.join(dir, "sentence_filter.json")
    });
  }

  test.each([
    ["GET /config/:filename", { filename: "delta_timer.json" }],
    ["GET /connections/:id/config/:filename", { id: "boat", filename: "delta_timer.json" }]
  ])("%s returns 500 for a corrupt file", async (route, params) => {
    fs.writeFileSync(path.join(dir, "delta_timer.json"), "{ not json");
    const { router, app } = setup(bundleWithFiles());

    const res = await invoke(router.routes.get(route), makeReq({}, { params }));

    expect(res.statusCode).toBe(500);
    expect(res.body).toEqual({ error: "Failed to read configuration file" });
    expect(app.error).toHaveBeenCalled();
  });

  test.each([
    ["GET /config/:filename", { filename: "delta_timer.json" }],
    ["GET /connections/:id/config/:filename", { id: "boat", filename: "delta_timer.json" }]
  ])("%s returns {} for a file not written yet", async (route, params) => {
    const { router } = setup(bundleWithFiles());

    const res = await invoke(router.routes.get(route), makeReq({}, { params }));

    expect(res.statusCode).toBe(200);
    expect(res.body).toBe("{}");
  });
});
