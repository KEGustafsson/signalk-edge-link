"use strict";

/**
 * Unit tests for the L3 subscription-manager service in isolation.
 *
 * createDebouncedConfigHandler is mocked so the test can capture the
 * processConfig callback and drive the (re)subscribe choreography directly,
 * with no real file watching. All collaborators (subscribe, metaCache, the
 * metadata/snapshot callbacks) are injected fakes.
 */

let capturedOpts;
jest.mock("../../lib/config-reload", () => ({
  createDebouncedConfigHandler: jest.fn((opts) => {
    capturedOpts = opts;
    const fn = jest.fn();
    fn.flush = jest.fn();
    return fn;
  })
}));

const { createSubscriptionManager } = require("../../lib/domain/subscription-manager");

function makeState(overrides = {}) {
  return {
    subscriptionFile: "/tmp/subscription.json",
    localSubscription: null,
    unsubscribes: [],
    subscribing: false,
    readyToSend: false,
    stopped: false,
    metaConfig: null,
    pendingMetaConfig: undefined,
    subscriptionRetryTimer: null,
    configDebounceTimers: {},
    configContentHashes: {},
    ...overrides
  };
}

function makeManager(overrides = {}) {
  capturedOpts = undefined;
  const state = overrides.state || makeState();
  const subscribe = overrides.subscribe || jest.fn();
  const app = {
    debug: jest.fn(),
    error: jest.fn(),
    subscriptionmanager: { subscribe }
  };
  const deps = {
    state,
    app,
    instanceId: "test",
    recordError: jest.fn(),
    processDelta: jest.fn(),
    setStatus: jest.fn(),
    metaCache: { clear: jest.fn() },
    parseMetaConfig: jest.fn(() => ({ enabled: true, intervalSec: 60 })),
    restartMetadataTimer: jest.fn(),
    scheduleMetadataSnapshot: jest.fn(),
    replayValuesSnapshot: jest.fn(),
    ...overrides
  };
  const manager = createSubscriptionManager(deps);
  return { manager, deps, state, app, subscribe, processConfig: capturedOpts.processConfig };
}

describe("domain/subscription-manager", () => {
  describe("(re)subscribe choreography", () => {
    test("tears down old listeners, subscribes, commits meta, and replays", () => {
      const oldUnsub = jest.fn();
      const state = makeState({ unsubscribes: [oldUnsub] });
      const { deps, processConfig, subscribe } = makeManager({ state });

      processConfig({ context: "*", subscribe: [{ path: "*" }] });

      expect(oldUnsub).toHaveBeenCalledTimes(1); // previous listener torn down first
      expect(subscribe).toHaveBeenCalledTimes(1);
      expect(state.metaConfig).toEqual({ enabled: true, intervalSec: 60 });
      expect(deps.restartMetadataTimer).toHaveBeenCalledTimes(1);
      expect(deps.metaCache.clear).toHaveBeenCalledTimes(1);
      expect(deps.scheduleMetadataSnapshot).toHaveBeenCalledWith(2000);
      expect(deps.replayValuesSnapshot).toHaveBeenCalledWith("initial subscribe");
    });

    test("normalises the subscription config (dedupes duplicate paths)", () => {
      const { state, processConfig, subscribe } = makeManager();

      processConfig({
        context: "*",
        subscribe: [{ path: "nav.speed" }, { path: "nav.speed" }, { path: "nav.heading" }]
      });

      // state.localSubscription holds the normalised config the subscribe used.
      expect(state.localSubscription.subscribe).toEqual([
        { path: "nav.speed" },
        { path: "nav.heading" }
      ]);
      expect(subscribe).toHaveBeenCalledTimes(1);
    });

    test("collapses to the wildcard row when path='*' is present", () => {
      const { state, processConfig } = makeManager();

      processConfig({
        context: "*",
        subscribe: [{ path: "nav.speed" }, { path: "*" }]
      });

      expect(state.localSubscription.subscribe).toEqual([{ path: "*" }]);
    });
  });

  describe("delta handler generation guarding", () => {
    test("delivers while current, stops after invalidateGeneration", () => {
      let deltaHandler;
      const subscribe = jest.fn((_sub, _unsub, _onErr, handler) => {
        deltaHandler = handler;
      });
      const { manager, deps, processConfig } = makeManager({ subscribe });

      processConfig({ context: "*", subscribe: [{ path: "*" }] });

      deltaHandler({ d: 1 });
      expect(deps.processDelta).toHaveBeenCalledTimes(1);

      // A stop() bumps the generation; the stale handler must stop delivering.
      manager.invalidateGeneration();
      deltaHandler({ d: 2 });
      expect(deps.processDelta).toHaveBeenCalledTimes(1);
    });
  });

  describe("subscribe failure + retry", () => {
    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());

    test("applySubscription reports a subscribe() failure the load itself absorbed", async () => {
      let fail = true;
      const subscribe = jest.fn(() => {
        if (fail) {
          throw new Error("SK not ready");
        }
      });
      const { manager, state, processConfig } = makeManager({ subscribe });
      const config = { context: "*", subscribe: [{ path: "*" }] };
      manager.handleSubscriptionChange.flush.mockImplementation(async () => {
        processConfig(config);
        return true;
      });

      await expect(manager.applySubscription()).resolves.toBe(false);
      // The retry the failure scheduled is left to run.
      expect(state.subscriptionRetryTimer).not.toBeNull();

      fail = false;
      await expect(manager.applySubscription()).resolves.toBe(true);
    });

    test("applySubscription reports a failed load", async () => {
      const { manager } = makeManager();
      manager.handleSubscriptionChange.flush.mockResolvedValue(false);
      await expect(manager.applySubscription()).resolves.toBe(false);
    });

    test("on subscribe throw: pauses, stashes meta, and schedules a retry", () => {
      const subscribe = jest.fn(() => {
        throw new Error("SK not ready");
      });
      const { deps, state, processConfig } = makeManager({ subscribe });

      processConfig({ context: "*", subscribe: [{ path: "*" }] });

      expect(state.readyToSend).toBe(false);
      expect(deps.setStatus).toHaveBeenCalledWith(
        "Failed to subscribe - data transmission paused",
        false
      );
      expect(deps.recordError).toHaveBeenCalledWith(
        "subscription",
        expect.stringContaining("Failed to subscribe")
      );
      // New meta config is stashed for the retry to promote, not committed now.
      expect(state.pendingMetaConfig).toEqual({ enabled: true, intervalSec: 60 });
      expect(state.metaConfig).toBeNull();
      expect(state.subscriptionRetryTimer).not.toBeNull();
    });

    test("retry success restores readiness, promotes meta, and replays", () => {
      const subscribe = jest
        .fn()
        .mockImplementationOnce(() => {
          throw new Error("SK not ready");
        })
        .mockImplementationOnce(() => {
          /* success */
        });
      const { deps, state, processConfig } = makeManager({ subscribe });

      processConfig({ context: "*", subscribe: [{ path: "*" }] });
      expect(state.subscriptionRetryTimer).not.toBeNull();

      // Fire the first retry (5s base backoff).
      jest.advanceTimersByTime(5000);

      expect(subscribe).toHaveBeenCalledTimes(2);
      expect(state.readyToSend).toBe(true);
      expect(deps.setStatus).toHaveBeenCalledWith("Subscription restored", true);
      expect(state.metaConfig).toEqual({ enabled: true, intervalSec: 60 });
      expect(state.pendingMetaConfig).toBeUndefined();
      expect(deps.replayValuesSnapshot).toHaveBeenCalledWith("subscription retry");
    });

    test("a stopped instance does not run a scheduled retry", () => {
      const subscribe = jest.fn(() => {
        throw new Error("SK not ready");
      });
      const { state, processConfig } = makeManager({ subscribe });

      processConfig({ context: "*", subscribe: [{ path: "*" }] });
      state.stopped = true;
      jest.advanceTimersByTime(5000);

      expect(subscribe).toHaveBeenCalledTimes(1); // retry bailed out
    });
  });

  describe("async subscription error callback", () => {
    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());

    test("pauses transmission AND arms the retry loop", () => {
      let errorHandler;
      const subscribe = jest.fn((_sub, _unsub, onErr) => {
        errorHandler = onErr;
      });
      const { deps, state, processConfig } = makeManager({ subscribe });

      processConfig({ context: "*", subscribe: [{ path: "*" }] });
      state.readyToSend = true;

      // signalk-server invokes the error callback asynchronously, long after
      // subscribe() returned — previously this paused the instance forever.
      errorHandler(new Error("bus error"));

      expect(state.readyToSend).toBe(false);
      expect(deps.setStatus).toHaveBeenCalledWith(
        "Subscription error - data transmission paused",
        false
      );
      expect(state.subscriptionRetryTimer).not.toBeNull();

      // The armed retry resubscribes and restores readiness.
      jest.advanceTimersByTime(5000);
      expect(subscribe).toHaveBeenCalledTimes(2);
      expect(state.readyToSend).toBe(true);
      expect(deps.setStatus).toHaveBeenCalledWith("Subscription restored", true);
    });

    test("does not postpone an already-scheduled retry", () => {
      let errorHandler;
      const subscribe = jest.fn((_sub, _unsub, onErr) => {
        errorHandler = onErr;
      });
      const { state, processConfig } = makeManager({ subscribe });

      processConfig({ context: "*", subscribe: [{ path: "*" }] });
      errorHandler(new Error("first"));
      const firstTimer = state.subscriptionRetryTimer;
      expect(firstTimer).not.toBeNull();

      errorHandler(new Error("second"));
      expect(state.subscriptionRetryTimer).toBe(firstTimer);
    });

    test("repeated async errors escalate the retry backoff", () => {
      let errorHandler;
      const subscribe = jest.fn((_sub, _unsub, onErr) => {
        errorHandler = onErr;
      });
      const { processConfig } = makeManager({ subscribe });

      processConfig({ context: "*", subscribe: [{ path: "*" }] });

      // First error → attempt 1 → 5s backoff. The retry resubscribes
      // (installing a fresh, generation-current error handler).
      errorHandler(new Error("err 1"));
      jest.advanceTimersByTime(5000);
      expect(subscribe).toHaveBeenCalledTimes(2);

      // Second error inside the escalation window → attempt 2 → 10s backoff,
      // even though the resubscribe in between succeeded.
      errorHandler(new Error("err 2"));
      jest.advanceTimersByTime(5000);
      expect(subscribe).toHaveBeenCalledTimes(2); // escalated delay not yet up
      jest.advanceTimersByTime(5000);
      expect(subscribe).toHaveBeenCalledTimes(3);
    });

    test("a quiet period resets the error-retry escalation", () => {
      let errorHandler;
      const subscribe = jest.fn((_sub, _unsub, onErr) => {
        errorHandler = onErr;
      });
      const { processConfig } = makeManager({ subscribe });

      processConfig({ context: "*", subscribe: [{ path: "*" }] });

      errorHandler(new Error("err 1"));
      jest.advanceTimersByTime(5000);
      expect(subscribe).toHaveBeenCalledTimes(2);

      // More than 10 minutes of quiet — the next error is unrelated and
      // retries at the base 5s delay again instead of escalating.
      jest.advanceTimersByTime(10 * 60 * 1000 + 1);
      errorHandler(new Error("err 2"));
      jest.advanceTimersByTime(5000);
      expect(subscribe).toHaveBeenCalledTimes(3);

      // The same if the clock was set back: nobody knows how long it was quiet.
      jest.setSystemTime(Date.now() - 3600_000);
      errorHandler(new Error("err 3"));
      jest.advanceTimersByTime(5000);
      expect(subscribe).toHaveBeenCalledTimes(4);
    });

    test("a stale generation's late error is ignored after resubscribe", () => {
      const errorHandlers = [];
      const subscribe = jest.fn((_sub, _unsub, onErr) => {
        errorHandlers.push(onErr);
      });
      const { deps, state, processConfig } = makeManager({ subscribe });

      processConfig({ context: "*", subscribe: [{ path: "*" }] });
      processConfig({ context: "*", subscribe: [{ path: "navigation.*" }] });
      state.readyToSend = true;

      // Late error from the FIRST (torn-down) subscription must not pause
      // or schedule a retry for its replacement.
      errorHandlers[0](new Error("late error from old subscription"));

      expect(state.readyToSend).toBe(true);
      expect(state.subscriptionRetryTimer).toBeNull();
      expect(deps.setStatus).not.toHaveBeenCalledWith(
        "Subscription error - data transmission paused",
        false
      );
    });

    test("an operator resubscribe cancels a pending error-driven retry", () => {
      let errorHandler;
      const subscribe = jest.fn((_sub, _unsub, onErr) => {
        errorHandler = onErr;
      });
      const { state, processConfig } = makeManager({ subscribe });

      processConfig({ context: "*", subscribe: [{ path: "*" }] });
      errorHandler(new Error("async error"));
      expect(state.subscriptionRetryTimer).not.toBeNull();

      // Operator saves a new subscription config: the queued retry must be
      // cancelled so it cannot fire later and churn the fresh subscription.
      processConfig({ context: "*", subscribe: [{ path: "navigation.*" }] });
      expect(state.subscriptionRetryTimer).toBeNull();

      jest.advanceTimersByTime(10 * 60 * 1000);
      expect(subscribe).toHaveBeenCalledTimes(2); // only the two operator subscribes
    });

    test("a successful operator resubscribe reopens the send gate the error closed", () => {
      // Regression: cancelling the pending retry removed the only path that
      // restored readyToSend, so an operator who resubscribed while paused
      // stranded the connection "paused" until plugin restart.
      let errorHandler;
      const subscribe = jest.fn((_sub, _unsub, onErr) => {
        errorHandler = onErr;
      });
      const { state, deps, processConfig } = makeManager({ subscribe });

      processConfig({ context: "*", subscribe: [{ path: "*" }] });
      state.readyToSend = true;
      errorHandler(new Error("async error"));
      expect(state.readyToSend).toBe(false);

      processConfig({ context: "*", subscribe: [{ path: "navigation.*" }] });
      expect(state.readyToSend).toBe(true);
      expect(deps.setStatus).toHaveBeenCalledWith("Subscription restored", true);
    });

    test("the resubscribe leaves the gate to socket recovery when it is in progress", () => {
      let errorHandler;
      const subscribe = jest.fn((_sub, _unsub, onErr) => {
        errorHandler = onErr;
      });
      const state = makeState({ socketRecoveryInProgress: true });
      const { processConfig } = makeManager({ subscribe, state });

      processConfig({ context: "*", subscribe: [{ path: "*" }] });
      errorHandler(new Error("async error"));
      processConfig({ context: "*", subscribe: [{ path: "navigation.*" }] });
      expect(state.readyToSend).toBe(false);
    });

    test("an ordinary resubscribe does not open the gate early", () => {
      // No subscription error paused the connection (e.g. the client is still
      // starting up): the success path must not touch readyToSend.
      const { state, processConfig } = makeManager();
      processConfig({ context: "*", subscribe: [{ path: "*" }] });
      expect(state.readyToSend).toBe(false);
    });

    test("an error after stop() is ignored", () => {
      let errorHandler;
      const subscribe = jest.fn((_sub, _unsub, onErr) => {
        errorHandler = onErr;
      });
      const { state, processConfig } = makeManager({ subscribe });

      processConfig({ context: "*", subscribe: [{ path: "*" }] });
      state.stopped = true;

      errorHandler(new Error("post-stop error"));
      expect(state.subscriptionRetryTimer).toBeNull();
    });
  });

  // The escalation had no coverage at all: the backoff schedule, the cap, and
  // the one-time transition into slow retry were all unasserted, so the
  // threshold could move by one attempt — or the delay stop doubling — with the
  // suite still green. This matters because the loop is what keeps an instance
  // alive through a Signal K startup race; if it degrades to a tight loop it
  // hammers the server, and if it gives up the instance is silently dead.
  describe("retry backoff escalation", () => {
    const BASE = 5000;
    const MAX_ATTEMPTS = 10;
    const SLOW = 5 * 60 * 1000;

    afterEach(() => jest.useRealTimers());

    function driveFailingSubscribe() {
      jest.useFakeTimers();
      const subscribe = jest.fn(() => {
        throw new Error("signalk not ready");
      });
      const ctx = makeManager({ subscribe });
      ctx.processConfig({ context: "*", subscribe: [{ path: "*" }] });
      return ctx;
    }

    /** Delays the scheduler announced, in order, read from its own debug log. */
    function scheduledDelays(app) {
      return app.debug.mock.calls
        .map((c) => /Scheduling subscription retry .*? in (\d+)ms/.exec(String(c[0])))
        .filter(Boolean)
        .map((m) => Number(m[1]));
    }

    test("doubles the delay per attempt, then saturates at the slow interval", () => {
      const { state, app } = driveFailingSubscribe();

      for (let attempt = 1; attempt <= MAX_ATTEMPTS + 3; attempt++) {
        if (!state.subscriptionRetryTimer) {
          break;
        }
        jest.advanceTimersByTime(SLOW);
      }

      const delays = scheduledDelays(app);
      // Exponential while inside the fast window...
      expect(delays[0]).toBe(BASE);
      expect(delays[1]).toBe(BASE * 2);
      expect(delays[2]).toBe(BASE * 4);
      // ...and pinned to the slow interval once past it, not growing forever.
      expect(delays[MAX_ATTEMPTS]).toBe(SLOW);
      expect(delays[MAX_ATTEMPTS + 1]).toBe(SLOW);
    });

    test("announces the switch to slow retry exactly once", () => {
      const { state, app } = driveFailingSubscribe();

      for (let attempt = 1; attempt <= MAX_ATTEMPTS + 4; attempt++) {
        if (!state.subscriptionRetryTimer) {
          break;
        }
        jest.advanceTimersByTime(SLOW);
      }

      const announcements = app.error.mock.calls.filter(
        (c) => typeof c[0] === "string" && c[0].includes("switching to slow retry")
      );
      // Once, not never (threshold moved past) and not repeatedly (the guard
      // that makes it a transition rather than a per-attempt log).
      expect(announcements).toHaveLength(1);
      expect(announcements[0][0]).toContain(`after ${MAX_ATTEMPTS} attempts`);
    });
  });
});
