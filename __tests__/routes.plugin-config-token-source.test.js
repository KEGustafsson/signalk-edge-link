"use strict";

/**
 * POST /plugin-config reports whether SIGNALK_EDGE_LINK_MANAGEMENT_TOKEN is
 * set, and whether the plugin is switched off. The web panel stores a newly
 * saved managementApiToken in the browser only when the server will enforce it:
 * the environment variable wins, and so do the options of a running plugin.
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
  const pluginRef = { _currentOptions: null, ...pluginRefExtras };
  createRoutes(app, registry, pluginRef).registerWithRouter(router);
  return { router, app, pluginRef };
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

describe("POST /plugin-config says which management token counts:", () => {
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

  // The answers to requests without a token, with the old and with the new one.
  const OLD_COUNTS = [401, 200, 401];
  const NEW_COUNTS = [401, 401, 200];
  const live = { managementApiToken: "old-token" };
  test.each([
    [
      "is switched off",
      { _currentOptions: null },
      { success: true, restarting: false, switchedOff: true },
      /turn on "Enabled"/,
      NEW_COUNTS
    ],
    [
      "restarts",
      { _currentOptions: live, _restartPlugin: "stores and stops" },
      { success: true, restarting: true, switchedOff: false },
      /Plugin restarting/,
      NEW_COUNTS
    ],
    [
      "goes on because the disk is full",
      { _currentOptions: live, _restartPlugin: "only logs" },
      { success: false, error: "Failed to save configuration" },
      undefined,
      OLD_COUNTS
    ],
    [
      "goes on although it is stored",
      { _currentOptions: live, _restartPlugin: "only stores" },
      { success: true, restarting: false, switchedOff: false },
      /Restart plugin to apply/,
      OLD_COUNTS
    ],
    [
      "has no restart handler",
      { _currentOptions: live },
      { success: true, restarting: false, switchedOff: false },
      /Restart plugin to apply/,
      OLD_COUNTS
    ]
  ])(
    "a plugin that %s after the save says so, and which token counts",
    async (_name, state, expected, message, statuses) => {
      const { router, app, pluginRef } = setup(state);
      let configuration = { connections: [connection], managementApiToken: "old-token" };
      app.readPluginOptions = () => ({ configuration });
      app.savePluginOptions = (saved, done) => {
        configuration = saved;
        done(null);
      };
      // Signal K's own handler. When it returns, the plugin has stopped; it starts again later.
      if (state._restartPlugin) {
        pluginRef._restartPlugin = (saved) => {
          if (state._restartPlugin.includes("stores")) {
            configuration = saved;
          }
          if (state._restartPlugin.includes("stops")) {
            pluginRef._currentOptions = null;
          }
        };
      }
      const { statusCode, body } = await save(router, { authorization: "Bearer old-token" });
      expect(statusCode).toBe(expected.success ? 200 : 500);
      expect(body).toMatchObject(expected);
      expect(body.message ?? "").toMatch(message ?? "");
      const answers = ["", "Bearer old-token", "Bearer new-token"].map((authorization) =>
        invoke(
          router.routes.get("GET /plugin-config"),
          makeReq(undefined, { headers: { authorization } })
        )
      );
      expect((await Promise.all(answers)).map((res) => res.statusCode)).toEqual(statuses);
    }
  );
});
