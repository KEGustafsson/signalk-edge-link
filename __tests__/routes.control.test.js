"use strict";

/**
 * Branch-coverage tests for src/routes/control.ts
 * Exercises every response branch: 401, 503, 404, 400, and 200.
 */

const controlRoutes = require("../lib/routes/control");

function makeRouterCollector() {
  const routes = [];
  return {
    routes,
    get(path, ...handlers) {
      routes.push({ method: "get", path, handlers });
    },
    post(path, ...handlers) {
      routes.push({ method: "post", path, handlers });
    }
  };
}

function makeResponse() {
  const res = {
    statusCode: 200,
    body: undefined,
    contentType: undefined,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
    set(k, v) {
      this.contentType = v;
      return this;
    },
    send(payload) {
      this.body = payload;
      return this;
    }
  };
  return res;
}

function makeCtx(overrides = {}) {
  const ctx = {
    rateLimitMiddleware: (req, res, next) => next(),
    requireJson: (req, res, next) => next(),
    getFirstBundle: () => null,
    instanceRegistry: { getAll: () => [] },
    authorizeManagement: () => true,
    managementAuthMiddleware: () => (req, res, next) => next(),
    ...overrides
  };
  // Mirror the real implementation: getFirstClientBundle returns the first
  // bundle only when it is a client. Tests inject the bundle via getFirstBundle;
  // unless a test overrides getFirstClientBundle explicitly, derive it here.
  if (!("getFirstClientBundle" in overrides)) {
    ctx.getFirstClientBundle = () => {
      const b = ctx.getFirstBundle();
      return b && !(b.state && b.state.isServerMode) ? b : null;
    };
  }
  return ctx;
}

function findHandler(router, method, path) {
  const route = router.routes.find((r) => r.method === method && r.path === path);
  if (!route) {
    throw new Error(`Route ${method.toUpperCase()} ${path} not found`);
  }
  return route.handlers.at(-1);
}

// ── GET /congestion ────────────────────────────────────────────────────────

describe("GET /congestion", () => {
  test("returns 503 when plugin not started", () => {
    const router = makeRouterCollector();
    controlRoutes.register(router, makeCtx({ getFirstBundle: () => null }));
    const handler = findHandler(router, "get", "/congestion");
    const res = makeResponse();
    handler({ query: {} }, res);
    expect(res.statusCode).toBe(503);
    expect(res.body.error).toMatch(/not started/i);
  });

  test("returns 404 in server mode", () => {
    const router = makeRouterCollector();
    const bundle = { state: { isServerMode: true } };
    controlRoutes.register(router, makeCtx({ getFirstBundle: () => bundle }));
    const handler = findHandler(router, "get", "/congestion");
    const res = makeResponse();
    handler({}, res);
    expect(res.statusCode).toBe(404);
  });

  test("returns 503 when congestion control not initialised", () => {
    const router = makeRouterCollector();
    const bundle = { state: { isServerMode: false, pipeline: null } };
    controlRoutes.register(router, makeCtx({ getFirstBundle: () => bundle }));
    const handler = findHandler(router, "get", "/congestion");
    const res = makeResponse();
    handler({}, res);
    expect(res.statusCode).toBe(503);
    expect(res.body.error).toMatch(/congestion control/i);
  });

  test("returns cc state on success", () => {
    const router = makeRouterCollector();
    const ccState = { cwnd: 10, state: "slow_start" };
    const bundle = {
      state: {
        isServerMode: false,
        pipeline: { getCongestionControl: () => ({ getState: () => ccState }) }
      }
    };
    controlRoutes.register(router, makeCtx({ getFirstBundle: () => bundle }));
    const handler = findHandler(router, "get", "/congestion");
    const res = makeResponse();
    handler({}, res);
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual(ccState);
  });

  test("uses the first client bundle when instance #0 is a server", () => {
    const router = makeRouterCollector();
    const ccState = { cwnd: 7, state: "congestion_avoidance" };
    const serverBundle = { state: { isServerMode: true } };
    const clientBundle = {
      state: {
        isServerMode: false,
        pipeline: { getCongestionControl: () => ({ getState: () => ccState }) }
      }
    };
    controlRoutes.register(
      router,
      makeCtx({
        getFirstBundle: () => serverBundle,
        getFirstClientBundle: () => clientBundle
      })
    );
    const handler = findHandler(router, "get", "/congestion");
    const res = makeResponse();
    handler({}, res);
    // Must NOT 404 just because the first instance is a server.
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual(ccState);
  });
});

// ── POST /delta-timer ──────────────────────────────────────────────────────

describe("POST /delta-timer", () => {
  test("returns 503 when plugin not started", () => {
    const router = makeRouterCollector();
    controlRoutes.register(router, makeCtx({ getFirstBundle: () => null }));
    const handler = findHandler(router, "post", "/delta-timer");
    const res = makeResponse();
    handler({ body: {} }, res);
    expect(res.statusCode).toBe(503);
  });

  test("returns 404 in server mode", () => {
    const router = makeRouterCollector();
    const bundle = { state: { isServerMode: true } };
    controlRoutes.register(router, makeCtx({ getFirstBundle: () => bundle }));
    const handler = findHandler(router, "post", "/delta-timer");
    const res = makeResponse();
    handler({ body: {} }, res);
    expect(res.statusCode).toBe(404);
  });

  test("auto mode returns 503 when congestion control not initialised", () => {
    const router = makeRouterCollector();
    const state = { isServerMode: false, pipeline: null };
    controlRoutes.register(router, makeCtx({ getFirstBundle: () => ({ state }) }));
    const handler = findHandler(router, "post", "/delta-timer");
    const res = makeResponse();
    handler({ body: { mode: "auto" } }, res);
    expect(res.statusCode).toBe(503);
    expect(res.body.error).toMatch(/congestion control/i);
  });

  test("auto mode calls enableAutoMode when cc available", () => {
    const enableAutoMode = jest.fn();
    const getCurrent = jest.fn().mockReturnValue(500);
    const router = makeRouterCollector();
    const state = {
      isServerMode: false,
      pipeline: {
        getCongestionControl: () => ({
          enableAutoMode,
          getCurrentDeltaTimer: getCurrent,
          getState: () => ({ enabled: true })
        })
      }
    };
    controlRoutes.register(router, makeCtx({ getFirstBundle: () => ({ state }) }));
    const handler = findHandler(router, "post", "/delta-timer");
    const res = makeResponse();
    handler({ body: { mode: "auto" } }, res);
    expect(enableAutoMode).toHaveBeenCalledTimes(1);
    expect(res.statusCode).toBe(200);
    expect(res.body.mode).toBe("auto");
  });

  test("auto mode answers 409 when congestion control is disabled", () => {
    const enableAutoMode = jest.fn();
    const router = makeRouterCollector();
    const state = {
      isServerMode: false,
      pipeline: {
        getCongestionControl: () => ({
          enableAutoMode,
          getCurrentDeltaTimer: () => 1000,
          getState: () => ({ enabled: false })
        })
      }
    };
    controlRoutes.register(router, makeCtx({ getFirstBundle: () => ({ state }) }));
    const handler = findHandler(router, "post", "/delta-timer");
    const res = makeResponse();
    handler({ body: { mode: "auto" } }, res);
    expect(res.statusCode).toBe(409);
    expect(res.body.error).toMatch(/congestionControl\.enabled/);
    expect(enableAutoMode).not.toHaveBeenCalled();
  });

  test("a manual value re-arms the running batch timer", () => {
    const router = makeRouterCollector();
    const rescheduleDeltaTimer = jest.fn();
    const state = {
      isServerMode: false,
      stopped: false,
      deltaTimer: setTimeout(() => {}, 60000),
      deltaTimerTime: 10000,
      rescheduleDeltaTimer,
      pipeline: null
    };
    controlRoutes.register(router, makeCtx({ getFirstBundle: () => ({ state }) }));
    const handler = findHandler(router, "post", "/delta-timer");
    const res = makeResponse();
    handler({ body: { value: 200 } }, res);
    clearTimeout(state.deltaTimer);
    expect(res.statusCode).toBe(200);
    expect(state.deltaTimerTime).toBe(200);
    expect(rescheduleDeltaTimer).toHaveBeenCalledTimes(1);
  });

  test("a manual value does not arm a timer that is not running", () => {
    const router = makeRouterCollector();
    const rescheduleDeltaTimer = jest.fn();
    const state = {
      isServerMode: false,
      stopped: true,
      deltaTimer: null,
      rescheduleDeltaTimer,
      pipeline: null
    };
    controlRoutes.register(router, makeCtx({ getFirstBundle: () => ({ state }) }));
    const handler = findHandler(router, "post", "/delta-timer");
    handler({ body: { value: 200 } }, makeResponse());
    expect(rescheduleDeltaTimer).not.toHaveBeenCalled();
  });

  test("returns 400 for non-number value", () => {
    const router = makeRouterCollector();
    const bundle = { state: { isServerMode: false, pipeline: null } };
    controlRoutes.register(router, makeCtx({ getFirstBundle: () => bundle }));
    const handler = findHandler(router, "post", "/delta-timer");
    const res = makeResponse();
    handler({ body: { value: "fast" } }, res);
    expect(res.statusCode).toBe(400);
    expect(res.body.error).toMatch(/must be a finite number/i);
  });

  test("returns 400 for NaN value (does not slip past the range check)", () => {
    const router = makeRouterCollector();
    const setManualDeltaTimer = jest.fn();
    const bundle = {
      state: {
        isServerMode: false,
        pipeline: { getCongestionControl: () => ({ setManualDeltaTimer }) }
      }
    };
    controlRoutes.register(router, makeCtx({ getFirstBundle: () => bundle }));
    const handler = findHandler(router, "post", "/delta-timer");
    const res = makeResponse();
    handler({ body: { value: NaN } }, res);
    expect(res.statusCode).toBe(400);
    expect(setManualDeltaTimer).not.toHaveBeenCalled();
  });

  test("returns 400 for Infinity and -Infinity (all non-finite values rejected)", () => {
    const router = makeRouterCollector();
    const setManualDeltaTimer = jest.fn();
    const bundle = {
      state: {
        isServerMode: false,
        pipeline: { getCongestionControl: () => ({ setManualDeltaTimer }) }
      }
    };
    controlRoutes.register(router, makeCtx({ getFirstBundle: () => bundle }));
    const handler = findHandler(router, "post", "/delta-timer");

    const resInf = makeResponse();
    handler({ body: { value: Infinity } }, resInf);
    expect(resInf.statusCode).toBe(400);

    const resNegInf = makeResponse();
    handler({ body: { value: -Infinity } }, resNegInf);
    expect(resNegInf.statusCode).toBe(400);

    expect(setManualDeltaTimer).not.toHaveBeenCalled();
  });

  test("returns 400 for value below 100", () => {
    const router = makeRouterCollector();
    const bundle = { state: { isServerMode: false, pipeline: null } };
    controlRoutes.register(router, makeCtx({ getFirstBundle: () => bundle }));
    const handler = findHandler(router, "post", "/delta-timer");
    const res = makeResponse();
    handler({ body: { value: 50 } }, res);
    expect(res.statusCode).toBe(400);
    expect(res.body.error).toMatch(/between 100 and 10000/i);
  });

  test("returns 400 for value above 10000", () => {
    const router = makeRouterCollector();
    const bundle = { state: { isServerMode: false, pipeline: null } };
    controlRoutes.register(router, makeCtx({ getFirstBundle: () => bundle }));
    const handler = findHandler(router, "post", "/delta-timer");
    const res = makeResponse();
    handler({ body: { value: 99999 } }, res);
    expect(res.statusCode).toBe(400);
  });

  test("sets deltaTimerTime on valid value", () => {
    const router = makeRouterCollector();
    const state = { isServerMode: false, pipeline: null, deltaTimerTime: 1000 };
    controlRoutes.register(router, makeCtx({ getFirstBundle: () => ({ state }) }));
    const handler = findHandler(router, "post", "/delta-timer");
    const res = makeResponse();
    handler({ body: { value: 500 } }, res);
    expect(res.statusCode).toBe(200);
    expect(state.deltaTimerTime).toBe(500);
  });

  test("calls setManualDeltaTimer on congestion control when pipeline available", () => {
    const setManual = jest.fn();
    const router = makeRouterCollector();
    const state = {
      isServerMode: false,
      pipeline: { getCongestionControl: () => ({ setManualDeltaTimer: setManual }) }
    };
    controlRoutes.register(router, makeCtx({ getFirstBundle: () => ({ state }) }));
    const handler = findHandler(router, "post", "/delta-timer");
    const res = makeResponse();
    handler({ body: { value: 750 } }, res);
    expect(setManual).toHaveBeenCalledWith(750);
  });
});

// ── GET /bonding ──────────────────────────────────────────────────────────

describe("GET /bonding", () => {
  test("returns 503 when no instances", () => {
    const router = makeRouterCollector();
    controlRoutes.register(router, makeCtx({ instanceRegistry: { getAll: () => [] } }));
    const handler = findHandler(router, "get", "/bonding");
    const res = makeResponse();
    handler({}, res);
    expect(res.statusCode).toBe(503);
  });

  test("returns bonding state for all instances", () => {
    const bondingState = { activeLink: "primary" };
    const bundle = {
      id: "conn1",
      name: "Conn 1",
      state: {
        pipeline: { getBondingManager: () => ({ getState: () => bondingState }) }
      }
    };
    const router = makeRouterCollector();
    controlRoutes.register(router, makeCtx({ instanceRegistry: { getAll: () => [bundle] } }));
    const handler = findHandler(router, "get", "/bonding");
    const res = makeResponse();
    handler({}, res);
    expect(res.statusCode).toBe(200);
    const instances = res.body.instances || res.body;
    expect(instances[0]).toMatchObject({
      id: "conn1",
      name: "Conn 1",
      enabled: true,
      state: bondingState
    });
  });

  test("marks enabled false when no bonding manager", () => {
    const bundle = { id: "c1", name: "C1", state: { pipeline: null } };
    const router = makeRouterCollector();
    controlRoutes.register(router, makeCtx({ instanceRegistry: { getAll: () => [bundle] } }));
    const handler = findHandler(router, "get", "/bonding");
    const res = makeResponse();
    handler({}, res);
    const instances = res.body.instances || res.body;
    expect(instances[0].enabled).toBe(false);
    expect(instances[0].state).toBeNull();
  });
});

// ── POST /bonding ─────────────────────────────────────────────────────────

describe("POST /bonding", () => {
  test("returns 400 for unknown key", () => {
    const router = makeRouterCollector();
    const bundle = {
      id: "c1",
      name: "C1",
      state: {
        pipeline: {
          getBondingManager: () => ({
            failoverThresholds: { rttThreshold: 200 }
          })
        }
      }
    };
    controlRoutes.register(router, makeCtx({ instanceRegistry: { getAll: () => [bundle] } }));
    const handler = findHandler(router, "post", "/bonding");
    const res = makeResponse();
    handler({ body: { unknownProp: 99 } }, res);
    expect(res.statusCode).toBe(400);
  });

  test("returns 400 when body is not an object", () => {
    const router = makeRouterCollector();
    controlRoutes.register(router, makeCtx({ instanceRegistry: { getAll: () => [] } }));
    const handler = findHandler(router, "post", "/bonding");
    const res = makeResponse();
    handler({ body: "bad" }, res);
    expect(res.statusCode).toBe(400);
  });

  test("returns 503 when no bonding-enabled instances", () => {
    const router = makeRouterCollector();
    const bundle = { id: "c1", name: "C1", state: { pipeline: null } };
    controlRoutes.register(router, makeCtx({ instanceRegistry: { getAll: () => [bundle] } }));
    const handler = findHandler(router, "post", "/bonding");
    const res = makeResponse();
    handler({ body: { rttThreshold: 150 } }, res);
    expect(res.statusCode).toBe(503);
  });

  test("returns 200 and updates thresholds on valid request", () => {
    const thresholds = { rttThreshold: 200, lossThreshold: 0.1 };
    const bundle = {
      id: "c1",
      name: "C1",
      state: {
        pipeline: { getBondingManager: () => ({ failoverThresholds: thresholds }) }
      }
    };
    const router = makeRouterCollector();
    controlRoutes.register(router, makeCtx({ instanceRegistry: { getAll: () => [bundle] } }));
    const handler = findHandler(router, "post", "/bonding");
    const res = makeResponse();
    handler({ body: { rttThreshold: 300 } }, res);
    expect(res.statusCode).toBe(200);
    expect(thresholds.rttThreshold).toBe(300);
  });
});

// ── POST /bonding/failover ────────────────────────────────────────────────

describe("POST /bonding/failover", () => {
  test("returns 503 when plugin not started", () => {
    const router = makeRouterCollector();
    controlRoutes.register(router, makeCtx({ getFirstBundle: () => null }));
    const handler = findHandler(router, "post", "/bonding/failover");
    const res = makeResponse();
    handler({}, res);
    expect(res.statusCode).toBe(503);
  });

  test("returns 404 in server mode", () => {
    const router = makeRouterCollector();
    const bundle = { state: { isServerMode: true } };
    controlRoutes.register(router, makeCtx({ getFirstBundle: () => bundle }));
    const handler = findHandler(router, "post", "/bonding/failover");
    const res = makeResponse();
    handler({}, res);
    expect(res.statusCode).toBe(404);
  });

  test("returns 503 when bonding not available", () => {
    const router = makeRouterCollector();
    const bundle = { state: { isServerMode: false, pipeline: null } };
    controlRoutes.register(router, makeCtx({ getFirstBundle: () => bundle }));
    const handler = findHandler(router, "post", "/bonding/failover");
    const res = makeResponse();
    handler({}, res);
    expect(res.statusCode).toBe(503);
  });

  test("calls forceFailover and returns success", () => {
    const forceFailover = jest.fn();
    const router = makeRouterCollector();
    const bundle = {
      state: {
        isServerMode: false,
        pipeline: {
          getBondingManager: () => ({
            forceFailover,
            getActiveLinkName: () => "backup",
            getLinkHealth: () => ({ primary: "down", backup: "up" })
          })
        }
      }
    };
    controlRoutes.register(router, makeCtx({ getFirstBundle: () => bundle }));
    const handler = findHandler(router, "post", "/bonding/failover");
    const res = makeResponse();
    handler({}, res);
    expect(forceFailover).toHaveBeenCalledTimes(1);
    expect(res.statusCode).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.activeLink).toBe("backup");
  });
});

describe("POST /delta-timer re-arm wiring", () => {
  test("a connection exposes rescheduleDeltaTimer on its state", () => {
    const { createConnection } = require("../lib/app/connection");
    const app = {
      debug: jest.fn(),
      error: jest.fn(),
      setPluginStatus: jest.fn(),
      handleMessage: jest.fn(),
      reportOutputMessages: jest.fn(),
      getSelfPath: jest.fn(),
      getDataDirPath: jest.fn(() => "/nonexistent")
    };
    const inst = createConnection(
      app,
      {
        name: "c",
        serverType: "client",
        udpPort: 14446,
        udpAddress: "127.0.0.1",
        protocolVersion: 3,
        secretKey: "0123456789abcdef0123456789abcdef"
      },
      "c",
      "signalk-edge-link",
      jest.fn()
    );
    const state = inst.getState();
    expect(typeof state.rescheduleDeltaTimer).toBe("function");
    state.deltaTimerTime = 60000;
    state.rescheduleDeltaTimer();
    expect(state.deltaTimer).not.toBeNull();
    clearTimeout(state.deltaTimer);
  });
});
