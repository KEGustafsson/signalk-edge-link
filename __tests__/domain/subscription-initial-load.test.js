"use strict";

/**
 * A subscription.json that cannot be loaded at client start must mark the
 * connection unhealthy and keep retrying, instead of leaving the client
 * running with no subscription under a "Connected" status.
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const {
  createSubscriptionManager,
  SUBSCRIPTION_LOAD_FAILED_STATUS
} = require("../../lib/domain/subscription-manager");

// Captured before any test installs fake timers.
const realSetTimeout = setTimeout;
const realNow = Date.now;

/** Polls every 5 ms of wall time, failing after 5 s. */
async function until(predicate) {
  const deadline = realNow() + 5000;
  while (!predicate() && realNow() < deadline) {
    await new Promise((resolve) => realSetTimeout(resolve, 5));
  }
  expect(predicate()).toBe(true);
}

function makeManager(subscriptionFile) {
  const state = {
    subscriptionFile,
    instanceStatus: "Connected",
    isHealthy: true,
    localSubscription: null,
    unsubscribes: [],
    subscribing: false,
    readyToSend: true,
    stopped: false,
    metaConfig: null,
    subscriptionRetryTimer: null,
    configDebounceTimers: {},
    configContentHashes: {}
  };
  const subscribe = jest.fn();
  const deps = {
    state,
    app: { debug: jest.fn(), error: jest.fn(), subscriptionmanager: { subscribe } },
    instanceId: "c1",
    recordError: jest.fn(),
    processDelta: jest.fn(),
    setStatus: jest.fn((msg, healthy) => {
      state.instanceStatus = msg;
      state.isHealthy = healthy;
    }),
    metaCache: { clear: jest.fn() },
    parseMetaConfig: jest.fn(() => null),
    restartMetadataTimer: jest.fn(),
    scheduleMetadataSnapshot: jest.fn(),
    replayValuesSnapshot: jest.fn()
  };
  return { manager: createSubscriptionManager(deps), deps, state, subscribe };
}

describe("subscription manager initial load", () => {
  let tmpDir;
  let file;

  beforeEach(async () => {
    tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "skel-sub-load-"));
    file = path.join(tmpDir, "subscription.json");
  });

  afterEach(async () => {
    jest.useRealTimers();
    await fs.promises.rm(tmpDir, { recursive: true, force: true });
  });

  test("a corrupt file marks the instance unhealthy and a fixed file clears it", async () => {
    await fs.promises.writeFile(file, "{ not json");
    const { manager, deps, state, subscribe } = makeManager(file);

    await manager.loadInitial();

    expect(subscribe).not.toHaveBeenCalled();
    expect(state.instanceStatus).toBe(SUBSCRIPTION_LOAD_FAILED_STATUS);
    expect(state.isHealthy).toBe(false);
    expect(deps.recordError).toHaveBeenCalledWith("subscription", SUBSCRIPTION_LOAD_FAILED_STATUS);
    expect(manager.isInitialLoadPending()).toBe(true);

    // What a watcher event does once the operator fixes the file.
    await fs.promises.writeFile(file, JSON.stringify({ context: "*", subscribe: [{ path: "a" }] }));
    await expect(manager.handleSubscriptionChange.flush()).resolves.toBe(true);

    expect(subscribe).toHaveBeenCalledTimes(1);
    expect(state.instanceStatus).toBe("Connected");
    expect(state.isHealthy).toBe(true);
    expect(manager.isInitialLoadPending()).toBe(false);
    manager.invalidateGeneration();
  });

  test("a missing file marks the instance unhealthy instead of subscribing to every path", async () => {
    // Regression: a missing file (the default could not be written at start)
    // fell back to `path: "*"` under a healthy status.
    const { manager, deps, state, subscribe } = makeManager(file);

    await manager.loadInitial();

    expect(subscribe).not.toHaveBeenCalled();
    expect(state.instanceStatus).toBe(SUBSCRIPTION_LOAD_FAILED_STATUS);
    expect(state.isHealthy).toBe(false);
    expect(deps.app.error).toHaveBeenCalledWith(expect.stringContaining("ENOENT"));
    expect(manager.isInitialLoadPending()).toBe(true);

    await fs.promises.writeFile(file, JSON.stringify({ context: "*", subscribe: [{ path: "a" }] }));
    await expect(manager.handleSubscriptionChange.flush()).resolves.toBe(true);

    expect(subscribe).toHaveBeenCalledTimes(1);
    expect(subscribe.mock.calls[0][0].subscribe).toEqual([{ path: "a" }]);
    expect(state.instanceStatus).toBe("Connected");
    manager.invalidateGeneration();
  });

  test("a file deleted after the first load keeps the applied subscription", async () => {
    await fs.promises.writeFile(file, JSON.stringify({ context: "*", subscribe: [{ path: "a" }] }));
    const { manager, deps, state, subscribe } = makeManager(file);
    await manager.loadInitial();
    expect(subscribe).toHaveBeenCalledTimes(1);

    await fs.promises.rm(file);
    await expect(manager.handleSubscriptionChange.flush()).resolves.toBe(false);

    expect(subscribe).toHaveBeenCalledTimes(1);
    expect(deps.app.error).toHaveBeenCalledWith(expect.stringContaining("ENOENT"));
    expect(state.instanceStatus).toBe("Connected");
    manager.invalidateGeneration();
  });

  test("a first load that joins a failing in-flight reload is still a failure", async () => {
    await fs.promises.writeFile(file, "{ not json");
    const { manager, state } = makeManager(file);

    const inFlight = manager.handleSubscriptionChange.flush();
    await manager.loadInitial();

    await expect(inFlight).resolves.toBe(false);
    expect(state.instanceStatus).toBe(SUBSCRIPTION_LOAD_FAILED_STATUS);
    expect(manager.isInitialLoadPending()).toBe(true);
    manager.invalidateGeneration();
  });

  test("a failing pass queued after an applied one keeps the load successful", async () => {
    const valid = JSON.stringify({ context: "*", subscribe: [{ path: "a" }] });
    await fs.promises.writeFile(file, valid);
    const { manager, deps, state, subscribe } = makeManager(file);

    // A watcher event lands while the first pass applies the valid file, and
    // its queued pass reads a broken file.
    let joined;
    subscribe.mockImplementationOnce(() => {
      fs.writeFileSync(file, "{ broken");
      joined = manager.handleSubscriptionChange.flush();
    });
    await manager.loadInitial();

    await expect(joined).resolves.toBe(false);
    expect(subscribe).toHaveBeenCalledTimes(1);
    expect(manager.isInitialLoadPending()).toBe(false);
    expect(deps.setStatus).not.toHaveBeenCalled();
    expect(deps.recordError).not.toHaveBeenCalled();

    // Restoring the applied content is skipped by its hash.
    await fs.promises.writeFile(file, valid);
    await expect(manager.handleSubscriptionChange.flush()).resolves.toBe(true);
    expect(subscribe).toHaveBeenCalledTimes(1);
    expect(manager.isInitialLoadPending()).toBe(false);
    expect(state.instanceStatus).toBe("Connected");
    expect(state.isHealthy).toBe(true);
    manager.invalidateGeneration();
  });

  test("retries the load on a timer until it succeeds", async () => {
    jest.useFakeTimers({ doNotFake: ["nextTick", "setImmediate", "queueMicrotask"] });
    await fs.promises.writeFile(file, "");
    const { manager, state, subscribe } = makeManager(file);

    await manager.loadInitial();
    expect(state.instanceStatus).toBe(SUBSCRIPTION_LOAD_FAILED_STATUS);
    expect(jest.getTimerCount()).toBe(1);

    // Still broken at the first retry: re-armed.
    jest.advanceTimersByTime(30000);
    expect(jest.getTimerCount()).toBe(0);
    await until(() => jest.getTimerCount() === 1);
    expect(subscribe).not.toHaveBeenCalled();

    await fs.promises.writeFile(file, JSON.stringify({ context: "*", subscribe: [{ path: "a" }] }));
    jest.advanceTimersByTime(30000);
    await until(() => subscribe.mock.calls.length === 1);

    expect(state.instanceStatus).toBe("Connected");
    expect(jest.getTimerCount()).toBe(0);
  });

  test("stopping cancels the pending retry", async () => {
    jest.useFakeTimers({ doNotFake: ["nextTick", "setImmediate", "queueMicrotask"] });
    await fs.promises.writeFile(file, "{");
    const { manager } = makeManager(file);

    await manager.loadInitial();
    expect(jest.getTimerCount()).toBe(1);

    manager.invalidateGeneration();
    expect(jest.getTimerCount()).toBe(0);
  });

  test("a valid file leaves the status alone", async () => {
    await fs.promises.writeFile(file, JSON.stringify({ context: "*", subscribe: [{ path: "a" }] }));
    const { manager, deps, subscribe } = makeManager(file);

    await manager.loadInitial();

    expect(subscribe).toHaveBeenCalledTimes(1);
    expect(deps.setStatus).not.toHaveBeenCalled();
  });
});
