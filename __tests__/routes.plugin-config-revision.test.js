"use strict";

/**
 * GET /plugin-config gives the settings with a `revision`. POST refuses one that is not the
 * current one, so that a save does not undo what somebody else has saved since.
 */

const createRoutes = require("../lib/routes");
const { makeRouter, invoke, makeReq, makeRestart } = require("./helpers/route-harness");

const connection = (name, secretKey = "0123456789abcdef0123456789abcdef") => ({
  connectionId: name,
  name,
  serverType: "client",
  udpPort: 4446,
  udpAddress: "10.0.0.2",
  protocolVersion: 3,
  secretKey
});

let configuration;
let pluginRef;
let router;
beforeEach(() => {
  delete process.env.SIGNALK_EDGE_LINK_MANAGEMENT_TOKEN;
  delete process.env.SIGNALK_EDGE_LINK_REQUIRE_MANAGEMENT_TOKEN;
  configuration = { connections: [connection("first")] };
  router = makeRouter();
  const app = {
    debug: jest.fn(),
    error: jest.fn(),
    readPluginOptions: () => ({ configuration }),
    savePluginOptions: (saved, done) => {
      configuration = saved;
      done(null);
    }
  };
  const registry = { get: () => null, getFirst: () => null, getAll: () => [] };
  pluginRef = { _currentOptions: null };
  createRoutes(app, registry, pluginRef).registerWithRouter(router);
});

const read = async () =>
  (await invoke(router.routes.get("GET /plugin-config"), makeReq())).body.configuration;
const save = (body) =>
  invoke(
    router.routes.get("POST /plugin-config"),
    makeReq(body, { headers: { "content-type": "application/json" } })
  );

test("a save that would undo another one is refused, and stores nothing", async () => {
  const mine = await read();
  const theirs = await save({ connections: [connection("theirs")] });
  expect(theirs.statusCode).toBe(200);
  const stored = configuration;

  const { statusCode, body } = await save({ ...mine, connections: [connection("mine")] });
  expect(statusCode).toBe(409);
  expect(body).toEqual({ success: false, error: expect.stringMatching(/^Somebody has changed/) });
  expect(configuration).toBe(stored);
});

test("of two saves at the same moment, one is refused", async () => {
  const settings = await read();
  const answers = await Promise.all(
    ["a", "b"].map((name) => save({ ...settings, connections: [connection(name)] }))
  );
  expect(answers.map((res) => res.statusCode)).toEqual([200, 409]);
  expect(configuration.connections.map((c) => c.name)).toEqual(["a"]);
});

test.each([
  ["is switched off", {}],
  ["runs", { _currentOptions: {}, _restartPlugin: makeRestart((saved) => (configuration = saved)) }]
])(
  "a plugin that %s gives the revision for the next save, and does not store it",
  async (_, state) => {
    Object.assign(pluginRef, state);
    const settings = await read();
    const first = await save({ ...settings, connections: [connection("second")] });
    expect(first.statusCode).toBe(200);
    expect(first.body.revision).toBe((await read()).revision);
    expect(first.body.revision).not.toBe(settings.revision);
    const { revision } = first.body;
    const next = await save({ connections: [connection("third")], revision });
    expect(next.statusCode).toBe(200);
    expect(configuration).not.toHaveProperty("revision");
  }
);

test("the revision does not tell whether a secret has changed", async () => {
  const { revision } = await read();
  configuration = { connections: [connection("first", "fedcba9876543210fedcba9876543210")] };
  expect((await read()).revision).toBe(revision);
});
