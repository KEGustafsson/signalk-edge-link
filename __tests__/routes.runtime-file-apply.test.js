"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createConnectionManager } = require("../lib/app/connection-manager");
const createRoutes = require("../lib/routes");
const { makeRouter, invoke, makeReq } = require("./helpers/route-harness");

function setup(bundles) {
  const app = { debug: jest.fn(), error: jest.fn(), handleMessage: jest.fn() };
  // Like the real one, it makes a new bundle each time.
  const viewOf = (bundle) => (bundle ? { ...bundle } : null);
  const registry = {
    get: (id) => viewOf(bundles.find((b) => b.id === id)),
    getFirst: () => viewOf(bundles[0]),
    getAll: () => bundles.map(viewOf)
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
    expect(reloadRuntimeFile).toHaveBeenCalledWith("subscription.json", body);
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

  describe.each([
    ["/connections/:id/config/:filename", { id: "boat", filename: "delta_timer.json" }],
    ["/config/:filename", { filename: "delta_timer.json" }]
  ])("%s", (route, params) => {
    const call = (router, method, content, headers = {}) =>
      invoke(
        router.routes.get(`${method} ${route}`),
        makeReq(content, {
          params,
          headers: { "content-type": "application/json", ...headers }
        })
      );
    const onDisk = () => JSON.parse(fs.readFileSync(path.join(dir, "delta_timer.json"), "utf8"));

    test("a save is applied to a connection that really runs", async () => {
      const app = {
        debug: jest.fn(),
        error: jest.fn(),
        handleMessage: jest.fn(),
        reportOutputMessages: jest.fn(),
        getSelfPath: jest.fn(),
        getDataDirPath: () => dir,
        subscriptionmanager: { subscribe: jest.fn() }
      };
      const manager = createConnectionManager({ app, pluginId: "test", setStatus: jest.fn() });
      const client = { serverType: "client", udpAddress: "127.0.0.1", udpPort: 4599 };
      const secretKey = "12345678901234567890123456789012";
      const router = makeRouter();
      createRoutes(app, manager.registry, {}).registerWithRouter(router);
      try {
        await manager.start({
          connections: [{ name: "boat", ...client, secretKey, protocolVersion: 3 }]
        });
        const { state } = manager.registry.get("boat");
        const read = (await call(router, "GET")).headers.etag;
        const res = await call(router, "POST", { deltaTimer: 2000 }, { "if-match": read });
        expect([res.statusCode, res.body]).toEqual([200, { success: true, applied: true }]);
        expect(state.deltaTimerTime).toBe(2000);
      } finally {
        manager.stop();
      }
    });

    test("a save of a version that is no longer there is refused", async () => {
      const router = setup([clientBundle("boat", dir)]);
      const read = (await call(router, "GET")).headers.etag;
      const first = await call(router, "POST", { deltaTimer: 2000 }, { "if-match": read });
      expect(first.statusCode).toBe(200);

      const late = await call(router, "POST", { deltaTimer: 9000 }, { "if-match": read });
      expect(late.statusCode).toBe(412);
      expect(late.body.error).toMatch(/changed after you opened it/);
      expect(onDisk()).toEqual({ deltaTimer: 2000 });

      // The tag of the save is that of the next read; a proxy may weaken it.
      const tag = first.headers.etag;
      expect((await call(router, "GET")).headers.etag).toBe(tag);
      const next = await call(router, "POST", { deltaTimer: 3000 }, { "if-match": `W/${tag}` });
      expect(next.statusCode).toBe(200);
      expect(onDisk()).toEqual({ deltaTimer: 3000 });
    });

    test("of two saves of the same version at once, one is refused", async () => {
      const router = setup([clientBundle("boat", dir)]);
      const read = (await call(router, "GET")).headers.etag;
      const results = await Promise.all(
        [2000, 3000].map((deltaTimer) => call(router, "POST", { deltaTimer }, { "if-match": read }))
      );
      expect(results.map((res) => res.statusCode)).toEqual([200, 412]);
      expect(onDisk()).toEqual({ deltaTimer: 2000 });
    });

    test("of two saves at once, each is applied before the next replaces the file", async () => {
      const applied = [];
      const reloadRuntimeFile = async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        applied.push(onDisk());
        return true;
      };
      const router = setup([clientBundle("boat", dir, { reloadRuntimeFile })]);
      const saves = [{ deltaTimer: 2000 }, { deltaTimer: 3000 }];
      const results = await Promise.all(saves.map((content) => call(router, "POST", content)));
      expect(results.map((res) => res.body)).toEqual([
        { success: true, applied: true },
        { success: true, applied: true }
      ]);
      expect(applied).toEqual(saves);
      expect((await call(router, "GET")).headers.etag).toBe(results[1].headers.etag);
    });

    describe("a save that waits for another one", () => {
      const save = (router) =>
        Promise.all([2000, 3000].map((deltaTimer) => call(router, "POST", { deltaTimer })));

      test.each([
        ["is gone", () => []],
        ["was restarted", (reloadRuntimeFile) => [clientBundle("boat", dir, { reloadRuntimeFile })]]
      ])("is refused when its connection %s", async (_, after) => {
        const reload = jest.fn().mockResolvedValue(true);
        const first = clientBundle("boat", dir, {
          reloadRuntimeFile: async () => {
            bundles.splice(0, 1, ...after(reload));
            return true;
          }
        });
        const bundles = [first];
        const results = await save(setup(bundles));
        expect(results.map((res) => res.statusCode)).toEqual([200, 409]);
        expect(results[1].body.error).toMatch(/stopped or restarted before this could be saved/);
        expect(onDisk()).toEqual({ deltaTimer: 2000 });
        expect(reload).not.toHaveBeenCalled();
      });
    });

    test("a broken file can be repaired, also with a version that was read before", async () => {
      const router = setup([clientBundle("boat", dir)]);
      const read = (await call(router, "GET")).headers.etag;
      fs.writeFileSync(path.join(dir, "delta_timer.json"), '{ "deltaTimer": ');
      const res = await call(router, "POST", { deltaTimer: 2000 }, { "if-match": read });
      expect(res.statusCode).toBe(200);
      expect(onDisk()).toEqual({ deltaTimer: 2000 });
    });

    // Also when the file holds the submitted content again afterwards.
    test("a save counts as applied only if the connection uses what was submitted", async () => {
      const router = setup([clientBundle("boat", dir, { reloadRuntimeFile: async () => false })]);
      const res = await call(router, "POST", { deltaTimer: 2000 });
      expect(res.body).toEqual({ success: true, applied: false });
      expect(onDisk()).toEqual({ deltaTimer: 2000 });
    });

    test("a save does not count as applied when an editor changed the file meanwhile", async () => {
      const edited = { deltaTimer: 5000 };
      const reloadRuntimeFile = async (_name, content) => {
        fs.writeFileSync(path.join(dir, "delta_timer.json"), JSON.stringify(edited));
        return content.deltaTimer === edited.deltaTimer;
      };
      const router = setup([clientBundle("boat", dir, { reloadRuntimeFile })]);
      const res = await call(router, "POST", { deltaTimer: 2000 });
      expect(res.body).toEqual({ success: true, applied: false });
      // Its version is that of the save, so the next one does not undo the edit.
      const next = await call(
        router,
        "POST",
        { deltaTimer: 3000 },
        { "if-match": res.headers.etag }
      );
      expect(next.statusCode).toBe(412);
      expect(onDisk()).toEqual(edited);
    });

    test("a save without a version replaces what is there", async () => {
      const router = setup([clientBundle("boat", dir)]);
      await call(router, "POST", { deltaTimer: 2000 });
      expect((await call(router, "POST", { deltaTimer: 3000 })).statusCode).toBe(200);
      expect(onDisk()).toEqual({ deltaTimer: 3000 });
    });
  });

  test("a version read from one connection does not fit another with the same content", async () => {
    const [first, second] = ["first", "second"].map((id) => {
      fs.mkdirSync(path.join(dir, id));
      return clientBundle(id, path.join(dir, id));
    });
    const bundles = [first, second];
    const router = setup(bundles);
    const call = (method, content, headers) =>
      invoke(
        router.routes.get(`${method} /config/:filename`),
        makeReq(content, { params: { filename: "delta_timer.json" }, headers })
      );
    const read = (await call("GET")).headers.etag;
    // The route serves the first client, and that is another one now.
    bundles.shift();
    const headers = { "content-type": "application/json", "if-match": read };
    expect((await call("POST", { deltaTimer: 2000 }, headers)).statusCode).toBe(412);
    expect(fs.existsSync(second.state.deltaTimerFile)).toBe(false);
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
    expect(reloadRuntimeFile).toHaveBeenCalledWith("subscription.json", body);
  });
});
