"use strict";

/**
 * Only Signal K's own route can turn a plugin on. So the web pages have the first save checked
 * here (`?firstSave=check`) and store it there.
 */

const createRoutes = require("../lib/routes");
const { makeRouter, invoke, makeReq } = require("./helpers/route-harness");

const KEY = "0123456789abcdef0123456789abcdef";
const connection = {
  name: "boat",
  serverType: "client",
  udpPort: 4446,
  udpAddress: "10.0.0.2",
  protocolVersion: 3,
  secretKey: KEY
};

/** Save while the plugin is not running. `options` is what Signal K has stored for it. */
async function save(options, { query = { firstSave: "check" }, udpPort = 4446 } = {}) {
  const app = {
    debug: jest.fn(),
    error: jest.fn(),
    readPluginOptions: () => options,
    savePluginOptions: jest.fn((_configuration, done) => done(null))
  };
  const registry = { get: () => null, getFirst: () => null, getAll: () => [] };
  const router = makeRouter();
  createRoutes(app, registry, { _currentOptions: null }).registerWithRouter(router);
  const res = await invoke(
    router.routes.get("POST /plugin-config"),
    makeReq(
      { connections: [{ ...connection, udpPort }] },
      { query, headers: { "content-type": "application/json" } }
    )
  );
  return { res, saves: app.savePluginOptions.mock.calls.length };
}

test("on a new install, a page gets its first save checked and not stored", async () => {
  const { res, saves } = await save({});
  expect(res.statusCode).toBe(200);
  expect(res.body).toEqual({
    success: true,
    firstSave: true,
    managementTokenFromEnvironment: false
  });
  expect(saves).toBe(0);
});

test("a mistake in the first save is refused", async () => {
  const { res, saves } = await save({}, { udpPort: 80 });
  expect(res.statusCode).toBe(400);
  expect(res.body.error).toMatch(/udpPort/);
  expect(saves).toBe(0);
});

test.each([
  ["of a script on a new install", {}, {}],
  ["when something is stored", { configuration: { connections: [connection] } }, undefined],
  ["when the plugin was switched off", { enabled: false }, undefined]
])("a save %s is stored here", async (_name, options, query) => {
  const { res, saves } = await save(options, query && { query });
  expect(res.body).toMatchObject({ success: true, restarting: false });
  expect(res.body).not.toHaveProperty("firstSave");
  expect(saves).toBe(1);
});
