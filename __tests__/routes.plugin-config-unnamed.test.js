"use strict";

const createRoutes = require("../lib/routes");
const { makeRouter, invoke, makeReq } = require("./helpers/route-harness");

const KEY = "0123456789abcdef0123456789abcdef";
const unnamed = {
  serverType: "client",
  udpAddress: "127.0.0.1",
  udpPort: 4446,
  secretKey: KEY,
  protocolVersion: 3
};

/** Reads the stored configuration, changes it, and saves it as a page does. */
async function save(stored, change) {
  const restart = jest.fn(() => Promise.resolve());
  const app = {
    debug: jest.fn(),
    error: jest.fn(),
    readPluginOptions: () => ({ enabled: true, configuration: stored })
  };
  const registry = { get: () => null, getFirst: () => null, getAll: () => [] };
  const router = makeRouter();
  createRoutes(app, registry, { _restartPlugin: restart }).registerWithRouter(router);
  const { body } = await invoke(router.routes.get("GET /plugin-config"), makeReq());
  const sent = change(body.configuration);
  const res = await invoke(router.routes.get("POST /plugin-config"), makeReq(sent));
  return res.body.success ? restart.mock.calls[0][0].connections : res.body.error;
}

// The plugin runs an unnamed connection as "default" in the older layout, with one connection at
// the top level, and as "connection" in a list.
test.each([
  ["the older layout, by the settings page", unnamed, "default"],
  ["a list, by the settings page", { connections: [unnamed] }, "connection"]
])("an unnamed connection keeps its key: %s", async (_name, stored, name) => {
  const saved = await save(stored, () => ({
    connections: [{ ...unnamed, connectionId: "new", name, secretKey: "[redacted]" }]
  }));
  expect(saved).toEqual([{ ...unnamed, connectionId: "new", name }]);
});

test("a new name has to wait for the next save, or the runtime files would stay behind", async () => {
  const error = await save(unnamed, () => ({
    connections: [{ ...unnamed, connectionId: "new", name: "Boat", secretKey: "[redacted]" }]
  }));
  expect(error).toMatch(/If you gave it a new name, save it with the old one first/);
});

test("an unnamed connection keeps its key, and in the older layout its name, as it was read", async () => {
  const asRead = (configuration) => configuration;
  const id = expect.any(String);
  expect(await save(unnamed, asRead)).toEqual([{ ...unnamed, connectionId: id, name: "default" }]);
  expect(await save({ connections: [unnamed] }, asRead)).toEqual([
    { ...unnamed, connectionId: id }
  ]);
});
