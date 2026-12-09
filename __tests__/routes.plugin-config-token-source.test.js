"use strict";

/**
 * POST /plugin-config reports whether SIGNALK_EDGE_LINK_MANAGEMENT_TOKEN is
 * set. The web panel stores a newly saved managementApiToken in the browser
 * only when the server will enforce it; the environment variable wins.
 */

const createRoutes = require("../lib/routes");
const { makeRouter, invoke, makeReq } = require("./helpers/route-harness");

const ENV = "SIGNALK_EDGE_LINK_MANAGEMENT_TOKEN";
const KEY = "0123456789abcdef0123456789abcdef";

const connection = {
  connectionId: "skel-a",
  name: "boat",
  serverType: "client",
  udpPort: 4446,
  udpAddress: "10.0.0.2",
  protocolVersion: 3,
  secretKey: KEY
};

function setup(pluginRefExtras) {
  const app = {
    debug: jest.fn(),
    error: jest.fn(),
    readPluginOptions: () => ({ configuration: { connections: [connection] } })
  };
  const registry = { get: () => null, getFirst: () => null, getAll: () => [] };
  const router = makeRouter();
  createRoutes(app, registry, { _currentOptions: null, ...pluginRefExtras }).registerWithRouter(
    router
  );
  return { router, app };
}

function save(router, headers = {}) {
  return invoke(
    router.routes.get("POST /plugin-config"),
    makeReq(
      {
        connections: [{ ...connection, secretKey: "[redacted]" }],
        managementApiToken: "new-token"
      },
      { headers: { "content-type": "application/json", ...headers } }
    )
  );
}

describe("POST /plugin-config managementTokenFromEnvironment", () => {
  // Both auth variables are cleared, so a developer's environment (for
  // example SIGNALK_EDGE_LINK_REQUIRE_MANAGEMENT_TOKEN=true) cannot turn the
  // open-access saves below into a 403.
  const AUTH_ENV = [ENV, "SIGNALK_EDGE_LINK_REQUIRE_MANAGEMENT_TOKEN"];
  const savedEnv = {};
  beforeEach(() => {
    for (const name of AUTH_ENV) {
      savedEnv[name] = process.env[name];
      delete process.env[name];
    }
  });
  afterEach(() => {
    for (const name of AUTH_ENV) {
      if (savedEnv[name] === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = savedEnv[name];
      }
    }
  });

  test("is false without the environment variable", async () => {
    const { router } = setup({ _restartPlugin: jest.fn(() => Promise.resolve()) });
    const res = await save(router);
    expect(res.statusCode).toBe(200);
    expect(res.body.managementTokenFromEnvironment).toBe(false);
  });

  test("is true when the environment variable is set, without revealing it", async () => {
    process.env[ENV] = "env-secret";
    const { router } = setup({ _restartPlugin: jest.fn(() => Promise.resolve()) });
    const res = await save(router, { "x-edge-link-token": "env-secret" });
    expect(res.statusCode).toBe(200);
    expect(res.body.managementTokenFromEnvironment).toBe(true);
    expect(JSON.stringify(res.body)).not.toContain("env-secret");
  });

  test("is reported on the save-only path too", async () => {
    process.env[ENV] = "env-secret";
    const { router, app } = setup({});
    app.savePluginOptions = jest.fn((_cfg, cb) => cb(null));
    const res = await save(router, { "x-edge-link-token": "env-secret" });
    expect(res.statusCode).toBe(200);
    expect(res.body.restarting).toBe(false);
    expect(res.body.managementTokenFromEnvironment).toBe(true);
  });
});
