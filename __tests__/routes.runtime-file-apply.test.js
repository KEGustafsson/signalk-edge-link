"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const createRoutes = require("../lib/routes");
const { makeRouter, invoke, makeReq } = require("./helpers/route-harness");

function setup(bundles) {
  const app = { debug: jest.fn(), error: jest.fn(), handleMessage: jest.fn() };
  const registry = {
    get: (id) => bundles.find((b) => b.id === id) || null,
    getFirst: () => bundles[0],
    getAll: () => bundles
  };
  const router = makeRouter();
  createRoutes(app, registry, {}).registerWithRouter(router);
  return router;
}

function clientBundle(id, dir, extra = {}) {
  return {
    id,
    name: id,
    state: {
      isServerMode: false,
      options: {},
      deltas: [],
      subscriptionFile: dir ? path.join(dir, "subscription.json") : null,
      deltaTimerFile: dir ? path.join(dir, "delta_timer.json") : null,
      sentenceFilterFile: dir ? path.join(dir, "sentence_filter.json") : null
    },
    metricsApi: { metrics: {} },
    ...extra
  };
}

const body = { context: "vessels.self", subscribe: [{ path: "navigation.position" }] };

describe("a saved runtime file is applied to the running connection", () => {
  let dir;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "edge-link-apply-"));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("POST /connections/:id/config/:filename reloads the file", async () => {
    const reloadRuntimeFile = jest.fn().mockResolvedValue(true);
    const router = setup([clientBundle("boat", dir, { reloadRuntimeFile })]);

    const res = await invoke(
      router.routes.get("POST /connections/:id/config/:filename"),
      makeReq(body, { params: { id: "boat", filename: "subscription.json" } })
    );

    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({ success: true, applied: true });
    expect(reloadRuntimeFile).toHaveBeenCalledWith("subscription.json");
  });

  test("POST /config/:filename reports applied: false when the reload fails", async () => {
    const reloadRuntimeFile = jest.fn().mockRejectedValue(new Error("boom"));
    const router = setup([clientBundle("boat", dir, { reloadRuntimeFile })]);

    const res = await invoke(
      router.routes.get("POST /config/:filename"),
      makeReq(body, { params: { filename: "subscription.json" } })
    );

    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({ success: true, applied: false });
  });

  test("the legacy routes skip a client registered with a configuration error", async () => {
    const reloadRuntimeFile = jest.fn().mockResolvedValue(true);
    const invalid = clientBundle("broken", null);
    const router = setup([invalid, clientBundle("boat", dir, { reloadRuntimeFile })]);

    const res = await invoke(
      router.routes.get("POST /config/:filename"),
      makeReq(body, { params: { filename: "subscription.json" } })
    );

    expect(res.statusCode).toBe(200);
    expect(reloadRuntimeFile).toHaveBeenCalledWith("subscription.json");
  });
});
