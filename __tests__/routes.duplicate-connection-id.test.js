"use strict";

const createRoutes = require("../lib/routes");
const { makeRouter, invoke, makeReq } = require("./helpers/route-harness");

const KEY_A = "0123456789abcdef0123456789abcdef";
const KEY_B = "fedcba9876543210fedcba9876543210";

function client(id, name, port, secretKey) {
  return {
    connectionId: id,
    name,
    serverType: "client",
    udpPort: port,
    udpAddress: "10.0.0.2",
    protocolVersion: 3,
    secretKey
  };
}

function setup(persisted, currentOptions = null) {
  const restart = jest.fn(() => Promise.resolve());
  const app = {
    debug: jest.fn(),
    error: jest.fn(),
    readPluginOptions: () => ({ configuration: persisted }),
    savePluginOptions: (config, done) => done(null)
  };
  const registry = { get: () => null, getFirst: () => null, getAll: () => [] };
  const router = makeRouter();
  createRoutes(app, registry, {
    _restartPlugin: restart,
    _currentOptions: currentOptions
  }).registerWithRouter(router);
  return { router, restart };
}

describe("duplicate connectionId", () => {
  test("POST /plugin-config rejects a request with two connections sharing an id", async () => {
    const { router, restart } = setup({ connections: [client("skel-a", "boat", 4446, KEY_A)] });

    const res = await invoke(
      router.routes.get("POST /plugin-config"),
      makeReq({
        connections: [
          client("skel-a", "boat", 4446, "[redacted]"),
          client("skel-a", "boat copy", 4447, "[redacted]")
        ]
      })
    );

    expect(res.statusCode).toBe(400);
    expect(res.body.error).toContain(
      "connections[0] and connections[1] share connectionId 'skel-a'"
    );
    expect(restart).not.toHaveBeenCalled();
  });

  test("POST /plugin-config still restores redacted keys for distinct ids", async () => {
    const { router, restart } = setup({
      connections: [client("skel-a", "boat", 4446, KEY_A), client("skel-b", "tender", 4447, KEY_B)]
    });

    const res = await invoke(
      router.routes.get("POST /plugin-config"),
      makeReq({
        connections: [
          client("skel-a", "boat", 4446, "[redacted]"),
          client("skel-b", "tender", 4447, "[redacted]")
        ]
      })
    );

    expect(res.statusCode).toBe(200);
    expect(restart.mock.calls[0][0].connections.map((c) => c.secretKey)).toEqual([KEY_A, KEY_B]);
  });

  test("a stored duplicate with the same key no longer blocks saving the survivor", async () => {
    const { router, restart } = setup({
      connections: [client("skel-a", "boat", 4446, KEY_A), client("skel-a", "boat", 4447, KEY_A)]
    });

    const res = await invoke(
      router.routes.get("POST /plugin-config"),
      makeReq({ connections: [client("skel-a", "boat", 4446, "[redacted]")] })
    );

    expect(res.statusCode).toBe(200);
    expect(restart.mock.calls[0][0].connections[0].secretKey).toBe(KEY_A);
  });

  test("POST /instances rejects a connectionId already in use", async () => {
    const existing = client("skel-a", "boat", 4446, KEY_A);
    const { router, restart } = setup({ connections: [existing] }, { connections: [existing] });

    const res = await invoke(
      router.routes.get("POST /instances"),
      makeReq(client("skel-a", "copy", 4447, KEY_B))
    );

    expect(res.statusCode).toBe(400);
    expect(res.body.error).toContain("share connectionId 'skel-a'");
    expect(restart).not.toHaveBeenCalled();
  });
});
