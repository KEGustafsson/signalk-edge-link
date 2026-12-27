"use strict";

const createRoutes = require("../lib/routes");
const { makeRouter, invoke, makeReq } = require("./helpers/route-harness");

const TOKEN = "correct-horse-battery-staple";

function setup(createRoutesFn = createRoutes) {
  const app = {
    debug: jest.fn(),
    error: jest.fn(),
    readPluginOptions: () => ({ configuration: { managementApiToken: TOKEN } })
  };
  const bundle = {
    id: "boat",
    name: "boat",
    state: { isServerMode: false, options: {}, deltas: [], isHealthy: true },
    metricsApi: { metrics: { errorCounts: {}, recentErrors: [] } }
  };
  const registry = { get: () => bundle, getFirst: () => bundle, getAll: () => [bundle] };
  const router = makeRouter();
  const routes = createRoutesFn(app, registry, {});
  routes.registerWithRouter(router);
  const status = (address, token) =>
    invoke(
      router.routes.get("GET /status"),
      makeReq(
        {},
        {
          headers: token ? { "x-edge-link-token": token } : {},
          socket: { remoteAddress: address }
        }
      )
    );
  return { app, routes, status };
}

/** createRoutes with RATE_LIMIT_MAX_KEYS lowered to `maxKeys`. */
function createRoutesWithMaxKeys(maxKeys) {
  let fn;
  jest.isolateModules(() => {
    const constants = jest.requireActual("../lib/foundation/constants");
    jest.doMock("../lib/foundation/constants", () => ({
      ...constants,
      RATE_LIMIT_MAX_KEYS: maxKeys
    }));
    fn = require("../lib/routes");
  });
  jest.dontMock("../lib/foundation/constants");
  return fn;
}

describe("management auth failure budget", () => {
  let now;
  beforeEach(() => {
    now = 5_000_000;
    jest.spyOn(performance, "now").mockImplementation(() => now);
  });
  afterEach(() => {
    jest.restoreAllMocks();
  });

  test("a source over the budget gets 429, even with the right token", async () => {
    const { status } = setup();
    for (let i = 0; i < 10; i++) {
      expect((await status("192.0.2.7", `guess-${i}`)).statusCode).toBe(401);
    }

    const blocked = await status("192.0.2.7", TOKEN);
    expect(blocked.statusCode).toBe(429);

    const other = await status("192.0.2.8", TOKEN);
    expect(other.statusCode).toBe(200);
    expect(other.body.managementAuth.byReason.auth_rate_limited).toBe(1);

    now += 60_000;
    expect((await status("192.0.2.7", TOKEN)).statusCode).toBe(200);
  });

  test.each([
    ["", 0],
    [", also if the clock is set back", -3600_000],
    [", also if the clock is set forward", 3600_000]
  ])("a lockout lasts a minute%s; so does the shared one", async (_when, step) => {
    const { status } = setup(createRoutesWithMaxKeys(1));
    const guess = async (source) => {
      for (let i = 0; i < 10; i++) {
        await status(source, `guess-${i}`);
      }
    };
    const codes = async (...sources) => {
      const answers = [];
      for (const source of sources) {
        answers.push((await status(source, TOKEN)).statusCode);
      }
      return answers;
    };
    await guess("192.0.2.1");
    await guess("192.0.2.2");
    jest.spyOn(Date, "now").mockReturnValue(Date.now() + step);
    now += 59_999;
    expect(await codes("192.0.2.1", "192.0.2.2", "192.0.2.3")).toEqual([429, 429, 429]);

    now += 1;
    expect(await codes("192.0.2.1", "192.0.2.2", "192.0.2.3")).toEqual([200, 200, 200]);
    // Another source gets the place of the one whose window is over.
    await guess("192.0.2.4");
    expect(await codes("192.0.2.4", "192.0.2.3")).toEqual([429, 200]);
  });

  test("IPv6 sources in one /64 share a budget", async () => {
    const { status } = setup();
    for (let i = 0; i < 10; i++) {
      await status(`2001:db8:1:2::${i + 1}`, `guess-${i}`);
    }
    expect((await status("2001:db8:1:2:ffff::9", TOKEN)).statusCode).toBe(429);
    expect((await status("2001:db8:1:3::1", TOKEN)).statusCode).toBe(200);
  });

  test("every spelling of an IPv4-mapped address counts as that IPv4 address", async () => {
    const { status } = setup();
    const spellings = [
      "::ffff:192.0.2.7",
      "0:0:0:0:0:ffff:192.0.2.7",
      "0:0:0:0:0:ffff:c000:207",
      "::ffff:c000:207",
      "::FFFF:C000:0207"
    ];
    for (let i = 0; i < 10; i++) {
      await status(spellings[i % spellings.length], `guess-${i}`);
    }
    for (const spelling of spellings) {
      expect((await status(spelling, TOKEN)).statusCode).toBe(429);
    }
    expect((await status("192.0.2.7", TOKEN)).statusCode).toBe(429);
    expect((await status("0:0:0:0:0:ffff:192.0.2.8", TOKEN)).statusCode).toBe(200);
    expect((await status("::ffff:c000:208", TOKEN)).statusCode).toBe(200);
  });

  test("equivalent spellings of one IPv6 /64 share a budget", async () => {
    const { status } = setup();
    for (let i = 0; i < 10; i++) {
      await status(`2001:0db8:0001:0002:0:0:0:${i + 1}`, `guess-${i}`);
    }
    expect((await status("2001:DB8:1:2::9", TOKEN)).statusCode).toBe(429);
    expect((await status("2001:db8:1:2:0:0:1.2.3.4", TOKEN)).statusCode).toBe(429);
  });

  test("a full source map never drops a budget before its window ends", async () => {
    const { status } = setup(createRoutesWithMaxKeys(3));
    for (let i = 0; i < 9; i++) {
      await status("192.0.2.1", `guess-${i}`);
    }
    for (let i = 2; i <= 9; i++) {
      await status(`192.0.2.${i}`, "guess");
    }

    await status("192.0.2.1", "guess-9");
    expect((await status("192.0.2.1", TOKEN)).statusCode).toBe(429);
  });

  test("a full source map makes room by dropping an expired budget", async () => {
    const { status } = setup(createRoutesWithMaxKeys(3));
    await status("192.0.2.1", "guess");
    now += 30_000;
    await status("192.0.2.2", "guess");
    await status("192.0.2.3", "guess");
    now += 30_000;

    for (let i = 0; i < 10; i++) {
      await status("192.0.2.4", `guess-${i}`);
    }
    expect((await status("192.0.2.4", TOKEN)).statusCode).toBe(429);
    expect((await status("203.0.113.1", TOKEN)).statusCode).toBe(200);
  });

  test("a source counted in the shared budget stays there after an entry expires", async () => {
    const { status } = setup(createRoutesWithMaxKeys(3));
    await status("192.0.2.1", "guess");
    now += 30_000;
    await status("192.0.2.2", "guess");
    await status("192.0.2.3", "guess");
    for (let i = 0; i < 9; i++) {
      await status("203.0.113.1", `guess-${i}`);
    }

    now += 30_000;
    await status("203.0.113.1", "guess-9");
    expect((await status("203.0.113.1", TOKEN)).statusCode).toBe(429);

    now += 30_000;
    expect((await status("203.0.113.1", TOKEN)).statusCode).toBe(200);
  });

  test("new sources share one budget while the source map holds only lockouts", async () => {
    const { status } = setup(createRoutesWithMaxKeys(3));
    for (const source of ["192.0.2.1", "192.0.2.2", "192.0.2.3"]) {
      for (let i = 0; i < 10; i++) {
        await status(source, `guess-${i}`);
      }
    }

    await status("192.0.2.4", "guess");
    expect((await status("192.0.2.1", TOKEN)).statusCode).toBe(429);
    expect((await status("192.0.2.4", TOKEN)).statusCode).toBe(200);

    for (let i = 1; i < 10; i++) {
      await status(`198.51.100.${i}`, `guess-${i}`);
    }
    expect((await status("203.0.113.1", TOKEN)).statusCode).toBe(429);
    expect((await status("192.0.2.1", TOKEN)).statusCode).toBe(429);

    now += 60_000;
    expect((await status("203.0.113.1", TOKEN)).statusCode).toBe(200);
    expect((await status("192.0.2.1", TOKEN)).statusCode).toBe(200);
  });

  test("missing tokens do not spend the budget", async () => {
    const { status } = setup();
    for (let i = 0; i < 20; i++) {
      expect((await status("192.0.2.9", null)).statusCode).toBe(401);
    }
    expect((await status("192.0.2.9", TOKEN)).statusCode).toBe(200);
  });

  test("denials are logged at error level once per minute per source, without the token", async () => {
    const { app, status } = setup();
    await status("192.0.2.7", "guess-a");
    await status("192.0.2.7", "guess-b");
    await status("192.0.2.7", "guess-c");

    const denials = () =>
      app.error.mock.calls.map((c) => c[0]).filter((m) => m.includes("denied request"));
    expect(denials()).toEqual([
      "[management-api] denied request from 192.0.2.7 action=status.read reason=invalid_token"
    ]);

    now += 60_000;
    await status("192.0.2.7", "guess-d");
    expect(denials()[1]).toBe(
      "[management-api] denied request from 192.0.2.7 action=status.read reason=invalid_token" +
        " (2 more denied from this source since the last report)"
    );
    expect(denials().join("\n")).not.toContain("guess");
  });

  test("a full denial-log map keeps each source's log spacing and count", async () => {
    const { app, status } = setup(createRoutesWithMaxKeys(3));
    const logged = () => app.error.mock.calls.map((c) => c[0]).filter((m) => m.includes("denied"));
    await status("192.0.2.1");
    await status("192.0.2.1");
    await status("192.0.2.2");
    await status("192.0.2.3");
    await status("198.51.100.1");
    await status("198.51.100.2");
    await status("192.0.2.1");

    expect(logged()).toEqual([
      "[management-api] denied request from 192.0.2.1 action=status.read reason=missing_token",
      "[management-api] denied request from 192.0.2.2 action=status.read reason=missing_token",
      "[management-api] denied request from 192.0.2.3 action=status.read reason=missing_token",
      "[management-api] denied request from 198.51.100.1 action=status.read reason=missing_token"
    ]);

    now += 60_000;
    await status("192.0.2.1");
    expect(logged()[4]).toBe(
      "[management-api] denied request from 192.0.2.1 action=status.read reason=missing_token" +
        " (2 more denied from this source since the last report)"
    );
  });

  test("a full denial-log map drops a source past its interval and reports its count", async () => {
    const { app, status } = setup(createRoutesWithMaxKeys(3));
    const logged = () => app.error.mock.calls.map((c) => c[0]).filter((m) => m.includes("denied"));
    await status("192.0.2.1");
    await status("192.0.2.1");
    now += 30_000;
    await status("192.0.2.2");
    await status("192.0.2.3");
    now += 30_000;
    await status("192.0.2.4");

    expect(logged().slice(3)).toEqual([
      "[management-api] 1 more denied from 192.0.2.1 since the last report",
      "[management-api] denied request from 192.0.2.4 action=status.read reason=missing_token"
    ]);
  });

  test("a source logged on the shared line stays there after a record expires", async () => {
    const { app, status } = setup(createRoutesWithMaxKeys(3));
    const logged = () => app.error.mock.calls.map((c) => c[0]).filter((m) => m.includes("denied"));
    await status("192.0.2.1");
    now += 30_000;
    await status("192.0.2.2");
    await status("192.0.2.3");
    await status("198.51.100.1");
    expect(logged()).toHaveLength(4);

    // 192.0.2.1's record is past its minute, but the shared line is not.
    now += 31_000;
    await status("198.51.100.1");
    expect(logged()).toHaveLength(4);

    now += 30_000;
    await status("198.51.100.1");
    expect(logged().slice(4)).toEqual([
      "[management-api] denied request from 198.51.100.1 action=status.read reason=missing_token"
    ]);
  });

  test("the cleanup interval does not end a lockout early", async () => {
    jest.useFakeTimers({
      doNotFake: ["performance", "nextTick", "setImmediate", "queueMicrotask"]
    });
    const { routes, status } = setup();
    routes.startRateLimitCleanup();
    try {
      now += 59_000;
      jest.advanceTimersByTime(59_000);
      for (let i = 0; i < 10; i++) {
        await status("192.0.2.7", `guess-${i}`);
      }
      now += 1000;
      jest.advanceTimersByTime(1000);
      expect((await status("192.0.2.7", TOKEN)).statusCode).toBe(429);
    } finally {
      routes.stopRateLimitCleanup();
      jest.useRealTimers();
    }
  });

  test("the cleanup interval keeps a suppressed denial count until it is reported", async () => {
    jest.useFakeTimers({
      doNotFake: ["performance", "nextTick", "setImmediate", "queueMicrotask"]
    });
    const { app, routes, status } = setup();
    routes.startRateLimitCleanup();
    try {
      await status("192.0.2.7", "guess-a");
      await status("192.0.2.7", "guess-b");
      await status("192.0.2.7", "guess-c");

      now += 60_000;
      jest.advanceTimersByTime(60_000);
      await status("192.0.2.7", "guess-d");

      const denials = app.error.mock.calls
        .map((c) => c[0])
        .filter((m) => m.includes("denied request"));
      expect(denials).toEqual([
        "[management-api] denied request from 192.0.2.7 action=status.read reason=invalid_token",
        "[management-api] denied request from 192.0.2.7 action=status.read reason=invalid_token" +
          " (2 more denied from this source since the last report)"
      ]);
    } finally {
      routes.stopRateLimitCleanup();
      jest.useRealTimers();
    }
  });
});
