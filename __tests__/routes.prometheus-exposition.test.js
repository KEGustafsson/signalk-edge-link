"use strict";

const createRoutes = require("../lib/routes");
const { makeMetricsApi } = require("./helpers/metrics-fixture");
const { makeRouter, invoke, makeReq } = require("./helpers/route-harness");

function makeBundle(id, isServerMode) {
  return {
    id,
    name: id,
    state: { instanceId: id, isServerMode, options: {}, deltas: [], readyToSend: true },
    metricsApi: makeMetricsApi()
  };
}

async function scrape(bundles) {
  const registry = {
    get: (id) => bundles.find((b) => b.id === id) || null,
    getFirst: () => bundles[0],
    getAll: () => bundles
  };
  const router = makeRouter();
  createRoutes({ debug: jest.fn(), error: jest.fn() }, registry, {}).registerWithRouter(router);
  const res = await invoke(router.routes.get("GET /prometheus"), makeReq());
  return String(res.body);
}

function familyOf(line) {
  if (line.startsWith("# ")) {
    return line.split(" ")[2];
  }
  return /^[a-zA-Z_:][a-zA-Z0-9_:]*/.exec(line)[0];
}

describe("GET /prometheus exposition", () => {
  test("every per-instance sample carries a connection label equal to instance", async () => {
    const text = await scrape([makeBundle("boat", false), makeBundle("shore", true)]);
    const samples = text.split("\n").filter((l) => l && !l.startsWith("#"));
    expect(samples.length).toBeGreaterThan(0);
    for (const line of samples) {
      const instance = /instance="([^"]*)"/.exec(line);
      const connection = /connection="([^"]*)"/.exec(line);
      expect(instance).not.toBeNull();
      expect(connection).not.toBeNull();
      expect(connection[1]).toBe(instance[1]);
    }
  });

  test("each family is one contiguous group with a single HELP and TYPE", async () => {
    const text = await scrape([makeBundle("boat", false), makeBundle("shore", false)]);
    const lines = text.split("\n").filter(Boolean);
    const seen = new Set();
    let current = null;
    for (const line of lines) {
      const family = familyOf(line);
      if (family !== current) {
        expect(seen.has(family)).toBe(false);
        seen.add(family);
        current = family;
      }
    }
    const deltasSent = lines.filter((l) => familyOf(l) === "signalk_edge_link_deltas_sent_total");
    expect(deltasSent.filter((l) => l.startsWith("# TYPE"))).toHaveLength(1);
    expect(deltasSent.filter((l) => !l.startsWith("#"))).toHaveLength(2);
  });
});
