"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");

const {
  createDebouncedConfigHandler,
  createWatcherWithRecovery,
  migrateLegacyConfigFiles,
  initializePersistentStorage,
  runtimeDirName
} = require("../lib/config-watcher");
const { FILE_WATCH_DEBOUNCE_DELAY, WATCHER_RECOVERY_DELAY } = require("../lib/constants");

async function waitForExpect(assertion, timeoutMs = FILE_WATCH_DEBOUNCE_DELAY + 1000) {
  const start = Date.now();
  let lastError;
  while (Date.now() - start < timeoutMs) {
    try {
      assertion();
      return;
    } catch (err) {
      lastError = err;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
  if (lastError) {
    throw lastError;
  }
  assertion();
}

describe("createDebouncedConfigHandler", () => {
  let tmpDir;

  beforeEach(async () => {
    tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "edge-link-config-watcher-"));
  });

  afterEach(async () => {
    if (tmpDir) {
      await fs.promises.rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("does not cache hash on parse error, allowing later valid content to process", async () => {
    const configPath = path.join(tmpDir, "subscription.json");
    const processConfig = jest.fn().mockResolvedValue(undefined);
    const app = { debug: jest.fn(), error: jest.fn() };
    const state = {
      configDebounceTimers: {},
      configContentHashes: {}
    };

    const handleChange = createDebouncedConfigHandler({
      name: "Subscription",
      getFilePath: () => configPath,
      processConfig,
      state,
      instanceId: "default",
      app
    });

    await fs.promises.writeFile(configPath, "{ invalid", "utf-8");
    handleChange();

    await waitForExpect(() => {
      expect(processConfig).not.toHaveBeenCalled();
      expect(state.configContentHashes.Subscription).toBeUndefined();
      expect(app.error).toHaveBeenCalledWith(
        expect.stringContaining("Error handling Subscription change")
      );
    });

    await fs.promises.writeFile(
      configPath,
      JSON.stringify({ context: "*", subscribe: [{ path: "*" }] }),
      "utf-8"
    );
    handleChange();

    await waitForExpect(() => {
      expect(processConfig).toHaveBeenCalledTimes(1);
      expect(processConfig).toHaveBeenCalledWith({ context: "*", subscribe: [{ path: "*" }] });
      expect(state.configContentHashes.Subscription).toMatch(/^[a-f0-9]+$/);
    });
  });

  test("skips processing when content hash is unchanged on repeated events", async () => {
    const configPath = path.join(tmpDir, "subscription.json");
    await fs.promises.writeFile(
      configPath,
      JSON.stringify({ context: "*", subscribe: [{ path: "*" }] }),
      "utf-8"
    );
    const processConfig = jest.fn().mockResolvedValue(undefined);
    const app = { debug: jest.fn(), error: jest.fn() };
    const state = { configDebounceTimers: {}, configContentHashes: {} };

    const handleChange = createDebouncedConfigHandler({
      name: "Subscription",
      getFilePath: () => configPath,
      processConfig,
      state,
      instanceId: "default",
      app
    });

    handleChange();
    await waitForExpect(() => {
      expect(processConfig).toHaveBeenCalledTimes(1);
    });

    handleChange();

    await waitForExpect(() => {
      expect(processConfig).toHaveBeenCalledTimes(1);
      expect(app.debug).toHaveBeenCalledWith(expect.stringContaining("unchanged"));
    });
  });

  test("a missing file is a failed load that keeps the previous configuration", async () => {
    const missingPath = path.join(tmpDir, "missing.json");
    const processConfig = jest.fn().mockResolvedValue(undefined);
    const app = { debug: jest.fn(), error: jest.fn() };
    const state = { configDebounceTimers: {}, configContentHashes: {} };

    const handleChange = createDebouncedConfigHandler({
      name: "Subscription",
      getFilePath: () => missingPath,
      processConfig,
      state,
      instanceId: "default",
      app
    });

    await expect(handleChange.flush()).resolves.toBe(false);
    expect(processConfig).not.toHaveBeenCalled();
    expect(app.error).toHaveBeenCalledTimes(1);
    expect(app.error).toHaveBeenCalledWith(
      expect.stringContaining("Failed to read Subscription file (ENOENT)")
    );
  });

  test("a handler without a file path fails instead of applying nothing", async () => {
    const processConfig = jest.fn().mockResolvedValue(undefined);
    const app = { debug: jest.fn(), error: jest.fn() };
    const handleChange = createDebouncedConfigHandler({
      name: "Subscription",
      getFilePath: () => null,
      processConfig,
      state: { configDebounceTimers: {}, configContentHashes: {} },
      instanceId: "default",
      app
    });

    await expect(handleChange.flush()).resolves.toBe(false);
    expect(processConfig).not.toHaveBeenCalled();
  });

  test("treats a zero-byte file as an error, not as missing", async () => {
    // A truncated subscription.json is a failed load; the previous
    // configuration stays in place.
    const emptyPath = path.join(tmpDir, "subscription.json");
    await fs.promises.writeFile(emptyPath, "");
    const processConfig = jest.fn().mockResolvedValue(undefined);
    const app = { debug: jest.fn(), error: jest.fn() };
    const state = { configDebounceTimers: {}, configContentHashes: {} };

    const handleChange = createDebouncedConfigHandler({
      name: "Subscription",
      getFilePath: () => emptyPath,
      processConfig,
      state,
      instanceId: "default",
      app
    });

    await expect(handleChange.flush()).resolves.toBe(false);
    expect(processConfig).not.toHaveBeenCalled();
    expect(app.error).toHaveBeenCalledWith(
      expect.stringContaining("Subscription file is empty — keeping previous configuration")
    );
  });

  describe("flush() joining an in-flight load", () => {
    function setupJoin(processConfig) {
      const configPath = path.join(tmpDir, "subscription.json");
      const app = { debug: jest.fn(), error: jest.fn() };
      const state = { configDebounceTimers: {}, configContentHashes: {} };
      const handleChange = createDebouncedConfigHandler({
        name: "Subscription",
        getFilePath: () => configPath,
        processConfig,
        state,
        instanceId: "default",
        app
      });
      return { configPath, app, handleChange };
    }

    function deferred() {
      let resolve;
      const promise = new Promise((r) => (resolve = r));
      return { promise, resolve };
    }

    test("reports a failed load to the joining call and logs it once", async () => {
      const gate = deferred();
      const processConfig = jest.fn(async () => {
        await gate.promise;
        throw new Error("apply failed");
      });
      const { configPath, app, handleChange } = setupJoin(processConfig);
      await fs.promises.writeFile(configPath, JSON.stringify({ a: 1 }), "utf-8");

      const first = handleChange.flush();
      await waitForExpect(() => expect(processConfig).toHaveBeenCalledTimes(1));
      const joined = handleChange.flush();
      gate.resolve();

      await expect(first).resolves.toBe(false);
      await expect(joined).resolves.toBe(false);
      const logged = app.error.mock.calls.filter((c) => c[0].includes("Error handling"));
      expect(logged).toEqual([["[default] Error handling Subscription change: apply failed"]]);
    });

    test("reports a successful load to the joining call", async () => {
      const gate = deferred();
      const processConfig = jest.fn(async () => {
        await gate.promise;
      });
      const { configPath, app, handleChange } = setupJoin(processConfig);
      await fs.promises.writeFile(configPath, JSON.stringify({ a: 1 }), "utf-8");

      const first = handleChange.flush();
      await waitForExpect(() => expect(processConfig).toHaveBeenCalledTimes(1));
      const joined = handleChange.flush();
      gate.resolve();

      await expect(first).resolves.toBe(true);
      await expect(joined).resolves.toBe(true);
      expect(app.error).not.toHaveBeenCalled();
    });
  });

  test("does not invoke processConfig once state.stopped is set during debounce", async () => {
    const configPath = path.join(tmpDir, "delta_timer.json");
    await fs.promises.writeFile(configPath, JSON.stringify({ deltaTimer: 500 }), "utf-8");
    const processConfig = jest.fn().mockResolvedValue(undefined);
    const app = { debug: jest.fn(), error: jest.fn() };
    const state = { configDebounceTimers: {}, configContentHashes: {}, stopped: false };

    const handleChange = createDebouncedConfigHandler({
      name: "DeltaTimer",
      getFilePath: () => configPath,
      processConfig,
      state,
      instanceId: "default",
      app
    });

    handleChange();
    state.stopped = true;
    await new Promise((r) => setTimeout(r, FILE_WATCH_DEBOUNCE_DELAY + 50));

    expect(processConfig).not.toHaveBeenCalled();
  });

  test("skips hash update when stopped between processConfig and cache write", async () => {
    const configPath = path.join(tmpDir, "late-stop.json");
    await fs.promises.writeFile(configPath, JSON.stringify({ a: 1 }), "utf-8");
    const app = { debug: jest.fn(), error: jest.fn() };
    const state = { configDebounceTimers: {}, configContentHashes: {}, stopped: false };

    const processConfig = jest.fn(async () => {
      state.stopped = true;
    });

    const handleChange = createDebouncedConfigHandler({
      name: "Late",
      getFilePath: () => configPath,
      processConfig,
      state,
      instanceId: "default",
      app
    });

    handleChange();

    await waitForExpect(() => {
      expect(processConfig).toHaveBeenCalledTimes(1);
      expect(state.configContentHashes.Late).toBeUndefined();
    });
  });

  test("suppresses error logging when stopped before the rejection is surfaced", async () => {
    const configPath = path.join(tmpDir, "err.json");
    const app = { debug: jest.fn(), error: jest.fn() };
    const state = { configDebounceTimers: {}, configContentHashes: {}, stopped: false };

    const handleChange = createDebouncedConfigHandler({
      name: "Err",
      getFilePath: () => configPath,
      processConfig: jest.fn().mockResolvedValue(undefined),
      state,
      instanceId: "default",
      app
    });

    handleChange();
    state.stopped = true;
    await new Promise((r) => setTimeout(r, FILE_WATCH_DEBOUNCE_DELAY + 50));

    expect(app.error).not.toHaveBeenCalled();
  });
});

describe("createWatcherWithRecovery", () => {
  let tmpDir;

  beforeEach(async () => {
    tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "edge-link-watcher-"));
  });

  afterEach(async () => {
    jest.useRealTimers();
    jest.restoreAllMocks();
    if (tmpDir) {
      await fs.promises.rm(tmpDir, { recursive: true, force: true });
    }
  });

  function mockFsWatch() {
    const watchers = [];
    jest.spyOn(fs, "watch").mockImplementation((_filePath, callback) => {
      const handlers = {};
      const watcher = {
        callback,
        close: jest.fn(),
        on: jest.fn((event, handler) => {
          handlers[event] = handler;
          return watcher;
        }),
        emitError(error) {
          handlers.error(error);
        }
      };
      watchers.push(watcher);
      return watcher;
    });
    return watchers;
  }

  test("returns a no-op handle when filePath is null", () => {
    const handle = createWatcherWithRecovery({
      filePath: null,
      onChange: jest.fn(),
      name: "Missing",
      instanceId: "default",
      app: { debug: jest.fn(), error: jest.fn() },
      state: {}
    });

    expect(handle.watcher).toBeNull();
    expect(() => handle.close()).not.toThrow();
  });

  test("creates a live watcher when the file exists", async () => {
    const file = path.join(tmpDir, "watch.json");
    await fs.promises.writeFile(file, "{}", "utf-8");
    const handle = createWatcherWithRecovery({
      filePath: file,
      onChange: jest.fn(),
      name: "Watch",
      instanceId: "default",
      app: { debug: jest.fn(), error: jest.fn() },
      state: {}
    });

    expect(handle.watcher).not.toBeNull();
    handle.close();
    expect(handle.watcher).toBeNull();
  });

  // Which fs event types trigger a reload was unasserted: flipping the
  // comparison left the whole suite green, so the watcher could have stopped
  // reacting to "change" — the ordinary edit-in-place case — without any test
  // noticing. Only "rename" additionally recreates the watch, because that is
  // the event an atomic save (write-temp-then-move) produces, which leaves the
  // old inode behind and the watcher pointed at nothing.
  test.each([
    ["change", false],
    ["rename", true]
  ])("reloads on fs event %s (recreates watcher: %s)", (eventType, expectRecreate) => {
    jest.useFakeTimers();
    const watchers = mockFsWatch();
    const onChange = jest.fn();
    createWatcherWithRecovery({
      filePath: path.join(tmpDir, "watch.json"),
      onChange,
      name: "Watch",
      instanceId: "default",
      app: { debug: jest.fn(), error: jest.fn() },
      state: { stopped: false }
    });

    watchers[0].callback(eventType);
    expect(onChange).toHaveBeenCalledTimes(1);

    jest.advanceTimersByTime(WATCHER_RECOVERY_DELAY);
    expect(fs.watch).toHaveBeenCalledTimes(expectRecreate ? 2 : 1);
  });

  test("a throwing onChange during the post-recreate re-read is contained", () => {
    // Regression: the recreate path re-reads once (a save landing in the
    // watcherless window produced no event); a throw from that onChange must
    // be logged, not escape the recovery timer callback.
    jest.useFakeTimers();
    const watchers = mockFsWatch();
    const app = { debug: jest.fn(), error: jest.fn() };
    const onChange = jest.fn(() => {
      throw new Error("re-read failed");
    });
    createWatcherWithRecovery({
      filePath: path.join(tmpDir, "watch.json"),
      onChange,
      name: "Watch",
      instanceId: "default",
      app,
      state: { stopped: false }
    });

    // A rename schedules a recreate; the recreate fires onChange once.
    onChange.mockClear();
    watchers[0].callback("rename");
    expect(() => jest.advanceTimersByTime(WATCHER_RECOVERY_DELAY)).not.toThrow();

    expect(fs.watch).toHaveBeenCalledTimes(2);
    expect(app.error).toHaveBeenCalledWith(expect.stringContaining("change handler failed"));
  });

  test("a failed initial creation schedules recovery", () => {
    // Regression: only the recreate paths retried; a transient failure at
    // FIRST creation (file missing on a full disk) silently left the
    // connection without a watcher for its whole lifetime.
    jest.useFakeTimers();
    let calls = 0;
    jest.spyOn(fs, "watch").mockImplementation((_filePath, callback) => {
      calls++;
      if (calls === 1) {
        throw Object.assign(new Error("ENOENT: no such file"), { code: "ENOENT" });
      }
      const watcher = { callback, close: jest.fn(), on: jest.fn(() => watcher) };
      return watcher;
    });
    const app = { debug: jest.fn(), error: jest.fn() };
    createWatcherWithRecovery({
      filePath: path.join(tmpDir, "watch.json"),
      onChange: jest.fn(),
      name: "Watch",
      instanceId: "default",
      app,
      state: { stopped: false }
    });

    expect(fs.watch).toHaveBeenCalledTimes(1);
    jest.advanceTimersByTime(WATCHER_RECOVERY_DELAY);
    expect(fs.watch).toHaveBeenCalledTimes(2);
  });

  test("keeps retrying at the capped interval after the backoff attempts run out", () => {
    // Regression: recovery gave up after 10 attempts (~435 s), so a file that
    // was deleted and later recreated by an API save never reloaded.
    jest.useFakeTimers();
    let failing = true;
    jest.spyOn(fs, "watch").mockImplementation((_filePath, callback) => {
      if (failing) {
        throw Object.assign(new Error("ENOENT: no such file"), { code: "ENOENT" });
      }
      const watcher = { callback, close: jest.fn(), on: jest.fn(() => watcher) };
      return watcher;
    });
    const app = { debug: jest.fn(), error: jest.fn() };
    const onChange = jest.fn();
    const handle = createWatcherWithRecovery({
      filePath: path.join(tmpDir, "watch.json"),
      onChange,
      name: "Watch",
      instanceId: "default",
      app,
      state: { stopped: false }
    });

    jest.advanceTimersByTime(60 * 60 * 1000);
    const callsAfterAnHour = fs.watch.mock.calls.length;
    expect(callsAfterAnHour).toBeGreaterThan(20);
    expect(app.error).toHaveBeenCalledWith(
      expect.stringContaining("watcher recovery failed after 10 attempts, retrying every 60s")
    );

    failing = false;
    jest.advanceTimersByTime(60000);
    expect(handle.watcher).not.toBeNull();
    expect(onChange).toHaveBeenCalledTimes(1);
    handle.close();
  });

  test("two rename events from one atomic save schedule a single recreate", () => {
    jest.useFakeTimers();
    const watchers = mockFsWatch();
    const app = { debug: jest.fn(), error: jest.fn() };
    createWatcherWithRecovery({
      filePath: path.join(tmpDir, "watch.json"),
      onChange: jest.fn(),
      name: "Watch",
      instanceId: "default",
      app,
      state: { stopped: false }
    });

    watchers[0].callback("change");
    watchers[0].callback("rename");
    watchers[0].callback("rename");
    jest.advanceTimersByTime(WATCHER_RECOVERY_DELAY);

    expect(fs.watch).toHaveBeenCalledTimes(2);
    jest.advanceTimersByTime(10 * WATCHER_RECOVERY_DELAY);
    expect(fs.watch).toHaveBeenCalledTimes(2);
  });

  test("ignores fs events that are neither change nor rename", () => {
    const watchers = mockFsWatch();
    const onChange = jest.fn();
    createWatcherWithRecovery({
      filePath: path.join(tmpDir, "watch.json"),
      onChange,
      name: "Watch",
      instanceId: "default",
      app: { debug: jest.fn(), error: jest.fn() },
      state: { stopped: false }
    });

    watchers[0].callback("close");
    expect(onChange).not.toHaveBeenCalled();
  });

  test("does not recreate watcher after close", () => {
    jest.useFakeTimers();
    const watchers = mockFsWatch();
    const state = { stopped: false };
    const handle = createWatcherWithRecovery({
      filePath: path.join(tmpDir, "watch.json"),
      onChange: jest.fn(),
      name: "Watch",
      instanceId: "default",
      app: { debug: jest.fn(), error: jest.fn() },
      state
    });

    watchers[0].callback("rename");
    handle.close();
    jest.advanceTimersByTime(WATCHER_RECOVERY_DELAY);

    expect(fs.watch).toHaveBeenCalledTimes(1);
    expect(watchers[0].close).toHaveBeenCalledTimes(1);
    expect(handle.watcher).toBeNull();
  });

  test("does not recreate watcher when stopped", () => {
    jest.useFakeTimers();
    const watchers = mockFsWatch();
    const state = { stopped: false };
    const handle = createWatcherWithRecovery({
      filePath: path.join(tmpDir, "watch.json"),
      onChange: jest.fn(),
      name: "Watch",
      instanceId: "default",
      app: { debug: jest.fn(), error: jest.fn() },
      state
    });

    watchers[0].callback("rename");
    state.stopped = true;
    jest.advanceTimersByTime(WATCHER_RECOVERY_DELAY);

    expect(fs.watch).toHaveBeenCalledTimes(1);
    expect(handle.watcher).toBe(watchers[0]);
    handle.close();
  });

  test("closes errored watcher and recreates it after recovery delay", () => {
    jest.useFakeTimers();
    const watchers = mockFsWatch();
    const handle = createWatcherWithRecovery({
      filePath: path.join(tmpDir, "watch.json"),
      onChange: jest.fn(),
      name: "Watch",
      instanceId: "default",
      app: { debug: jest.fn(), error: jest.fn() },
      state: { stopped: false }
    });

    watchers[0].emitError(new Error("boom"));
    expect(watchers[0].close).toHaveBeenCalledTimes(1);
    expect(handle.watcher).toBeNull();

    jest.advanceTimersByTime(WATCHER_RECOVERY_DELAY);

    expect(fs.watch).toHaveBeenCalledTimes(2);
    expect(handle.watcher).toBe(watchers[1]);
    handle.close();
  });
});

describe("migrateLegacyConfigFiles", () => {
  let tmpDir;

  beforeEach(async () => {
    tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "edge-link-migrate-"));
  });

  afterEach(async () => {
    if (tmpDir) {
      await fs.promises.rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("is a no-op for non-default instance ids", async () => {
    const app = { debug: jest.fn(), error: jest.fn() };
    await migrateLegacyConfigFiles({
      instanceId: "secondary",
      dataDir: tmpDir,
      instanceDir: path.join(tmpDir, "instances/secondary"),
      app
    });
    expect(app.debug).not.toHaveBeenCalled();
    expect(app.error).not.toHaveBeenCalled();
  });

  test("moves legacy root files into instance directory exactly once", async () => {
    const instanceDir = path.join(tmpDir, "instances", "default");
    await fs.promises.mkdir(instanceDir, { recursive: true });

    await fs.promises.writeFile(
      path.join(tmpDir, "delta_timer.json"),
      JSON.stringify({ deltaTimer: 1234 }),
      "utf-8"
    );

    const app = { debug: jest.fn(), error: jest.fn() };
    await migrateLegacyConfigFiles({
      instanceId: "default",
      dataDir: tmpDir,
      instanceDir,
      app
    });

    const migrated = await fs.promises.readFile(
      path.join(instanceDir, "delta_timer.json"),
      "utf-8"
    );
    expect(JSON.parse(migrated)).toEqual({ deltaTimer: 1234 });
    expect(app.error).not.toHaveBeenCalled();

    await migrateLegacyConfigFiles({
      instanceId: "default",
      dataDir: tmpDir,
      instanceDir,
      app
    });

    expect(app.error).not.toHaveBeenCalled();
  });
});

describe("initializePersistentStorage", () => {
  let tmpDir;

  beforeEach(async () => {
    tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "edge-link-init-"));
  });

  afterEach(async () => {
    if (tmpDir) {
      await fs.promises.rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("creates instance dir and default config files", async () => {
    const app = {
      debug: jest.fn(),
      error: jest.fn(),
      getDataDirPath: () => tmpDir
    };
    const state = {
      deltaTimerFile: null,
      subscriptionFile: null,
      sentenceFilterFile: null,
      excludedSentences: []
    };

    await initializePersistentStorage({ instanceId: "default", app, state });

    expect(
      state.deltaTimerFile.endsWith(path.join("instances", "default", "delta_timer.json"))
    ).toBe(true);
    expect(
      state.subscriptionFile.endsWith(path.join("instances", "default", "subscription.json"))
    ).toBe(true);
    expect(
      state.sentenceFilterFile.endsWith(path.join("instances", "default", "sentence_filter.json"))
    ).toBe(true);

    const dt = JSON.parse(await fs.promises.readFile(state.deltaTimerFile, "utf-8"));
    expect(dt).toHaveProperty("deltaTimer");
    // On first run the default sentence_filter.json is written but
    // excludedSentences is only populated when an existing file is found.
    expect(state.excludedSentences).toEqual([]);
  });

  test("loads excludedSentences from an existing sentence_filter.json", async () => {
    const instanceDir = path.join(tmpDir, "instances", "custom");
    await fs.promises.mkdir(instanceDir, { recursive: true });
    await fs.promises.writeFile(
      path.join(instanceDir, "sentence_filter.json"),
      JSON.stringify({ excludedSentences: ["GSV", "GLL"] }),
      "utf-8"
    );

    const app = {
      debug: jest.fn(),
      error: jest.fn(),
      getDataDirPath: () => tmpDir
    };
    const state = {
      deltaTimerFile: null,
      subscriptionFile: null,
      sentenceFilterFile: null,
      excludedSentences: []
    };

    await initializePersistentStorage({ instanceId: "custom", app, state });

    expect(state.excludedSentences).toEqual(["GSV", "GLL"]);
  });

  test("falls back to default excludedSentences when sentence_filter.json is not an object", async () => {
    const instanceDir = path.join(tmpDir, "instances", "custom");
    await fs.promises.mkdir(instanceDir, { recursive: true });
    await fs.promises.writeFile(path.join(instanceDir, "sentence_filter.json"), "null", "utf-8");

    const app = {
      debug: jest.fn(),
      error: jest.fn(),
      getDataDirPath: () => tmpDir
    };
    const state = {
      deltaTimerFile: null,
      subscriptionFile: null,
      sentenceFilterFile: null,
      excludedSentences: []
    };

    await initializePersistentStorage({ instanceId: "custom", app, state });

    expect(state.excludedSentences).toEqual(["GSV"]);
  });

  describe("runtime directory keyed by connectionId", () => {
    const makeApp = () => ({ debug: jest.fn(), error: jest.fn(), getDataDirPath: () => tmpDir });
    const makeState = (connectionId) => ({
      options: connectionId === undefined ? {} : { connectionId },
      deltaTimerFile: null,
      subscriptionFile: null,
      sentenceFilterFile: null,
      excludedSentences: []
    });
    const curated = { context: "vessels.self", subscribe: [{ path: "navigation.*" }] };

    test("a rename keeps the same runtime files", async () => {
      // Regression: the directory was the slug of the name, so a rename
      // started on default files (subscription "*") and orphaned the old ones.
      const before = makeState("skel-abc-1234");
      await initializePersistentStorage({ instanceId: "boat", app: makeApp(), state: before });
      expect(before.runtimeDir).toBe(path.join(tmpDir, "instances", "id_skel-abc-1234"));
      await fs.promises.writeFile(before.subscriptionFile, JSON.stringify(curated));

      const after = makeState("skel-abc-1234");
      await initializePersistentStorage({ instanceId: "renamed", app: makeApp(), state: after });

      expect(after.subscriptionFile).toBe(before.subscriptionFile);
      expect(JSON.parse(await fs.promises.readFile(after.subscriptionFile, "utf-8"))).toEqual(
        curated
      );
    });

    const instanceEntries = () => fs.readdirSync(path.join(tmpDir, "instances")).sort();

    test("copies the legacy slug directory on first start with a connectionId", async () => {
      const legacy = path.join(tmpDir, "instances", "boat");
      await fs.promises.mkdir(legacy, { recursive: true });
      await fs.promises.writeFile(path.join(legacy, "subscription.json"), JSON.stringify(curated));
      await fs.promises.writeFile(path.join(legacy, "replay_epoch.json"), '{"epoch":7}');

      const state = makeState("skel-abc-1234");
      await initializePersistentStorage({ instanceId: "boat", app: makeApp(), state });

      const target = path.join(tmpDir, "instances", "id_skel-abc-1234");
      expect(state.runtimeDir).toBe(target);
      expect(JSON.parse(await fs.promises.readFile(state.subscriptionFile, "utf-8"))).toEqual(
        curated
      );
      expect(fs.existsSync(path.join(target, "replay_epoch.json"))).toBe(true);
      // The legacy directory is left as it was, and no staging copy remains.
      expect(
        JSON.parse(await fs.promises.readFile(path.join(legacy, "subscription.json")))
      ).toEqual(curated);
      expect(instanceEntries()).toEqual(["boat", "id_skel-abc-1234"]);
    });

    test("a reorder that is undone gives the slug directory back to its connection", async () => {
      // Regression: inserting a connection with a connectionId ahead of one
      // without could hand it the other's instance ID "boat". Moving
      // instances/boat then left the other connection on defaults even after
      // the original order was restored.
      const legacy = path.join(tmpDir, "instances", "boat");
      await fs.promises.mkdir(legacy, { recursive: true });
      await fs.promises.writeFile(path.join(legacy, "subscription.json"), JSON.stringify(curated));

      const inserted = makeState("skel-new-0001");
      await initializePersistentStorage({ instanceId: "boat", app: makeApp(), state: inserted });

      const restored = makeState(undefined);
      await initializePersistentStorage({ instanceId: "boat", app: makeApp(), state: restored });

      expect(restored.runtimeDir).toBe(legacy);
      expect(JSON.parse(await fs.promises.readFile(restored.subscriptionFile, "utf-8"))).toEqual(
        curated
      );
    });

    test("keeps using the legacy directory when the copy cannot be published", async () => {
      const legacy = path.join(tmpDir, "instances", "boat");
      await fs.promises.mkdir(legacy, { recursive: true });
      await fs.promises.writeFile(path.join(legacy, "subscription.json"), JSON.stringify(curated));
      const renameSpy = jest
        .spyOn(fs.promises, "rename")
        .mockRejectedValueOnce(Object.assign(new Error("permission denied"), { code: "EACCES" }));
      const app = makeApp();
      const state = makeState("skel-abc-1234");
      try {
        await initializePersistentStorage({ instanceId: "boat", app, state });
      } finally {
        renameSpy.mockRestore();
      }

      expect(state.runtimeDir).toBe(legacy);
      expect(JSON.parse(await fs.promises.readFile(state.subscriptionFile, "utf-8"))).toEqual(
        curated
      );
      expect(app.error).toHaveBeenCalledWith(expect.stringContaining("(EACCES)"));
      expect(instanceEntries()).toEqual(["boat"]);
    });

    test("a copy that fails part way leaves no target and no staging directory", async () => {
      const legacy = path.join(tmpDir, "instances", "boat");
      await fs.promises.mkdir(legacy, { recursive: true });
      await fs.promises.writeFile(path.join(legacy, "subscription.json"), JSON.stringify(curated));
      const cpSpy = jest.spyOn(fs.promises, "cp").mockImplementationOnce(async (_src, dest) => {
        await fs.promises.mkdir(dest, { recursive: true });
        await fs.promises.writeFile(path.join(dest, "subscription.json"), "{");
        throw Object.assign(new Error("no space left"), { code: "ENOSPC" });
      });
      const app = makeApp();
      const state = makeState("skel-abc-1234");
      try {
        await initializePersistentStorage({ instanceId: "boat", app, state });
      } finally {
        cpSpy.mockRestore();
      }

      expect(state.runtimeDir).toBe(legacy);
      expect(app.error).toHaveBeenCalledWith(expect.stringContaining("(ENOSPC)"));
      expect(instanceEntries()).toEqual(["boat"]);

      // The next start retries and completes the copy.
      const retry = makeState("skel-abc-1234");
      await initializePersistentStorage({ instanceId: "boat", app: makeApp(), state: retry });
      expect(retry.runtimeDir).toBe(path.join(tmpDir, "instances", "id_skel-abc-1234"));
      expect(JSON.parse(await fs.promises.readFile(retry.subscriptionFile, "utf-8"))).toEqual(
        curated
      );
    });

    test("uses the published directory when a concurrent start published it first", async () => {
      const legacy = path.join(tmpDir, "instances", "boat");
      await fs.promises.mkdir(legacy, { recursive: true });
      await fs.promises.writeFile(path.join(legacy, "subscription.json"), JSON.stringify(curated));
      const realRename = fs.promises.rename.bind(fs.promises);
      // The other start publishes its copy first; this rename then finds the
      // target taken.
      const renameSpy = jest
        .spyOn(fs.promises, "rename")
        .mockImplementationOnce(async (_staging, target) => {
          await fs.promises.cp(legacy, `${target}.other`, { recursive: true });
          await realRename(`${target}.other`, target);
          throw Object.assign(new Error("directory not empty"), { code: "ENOTEMPTY" });
        });
      const app = makeApp();
      const state = makeState("skel-abc-1234");
      try {
        await initializePersistentStorage({ instanceId: "boat", app, state });
      } finally {
        renameSpy.mockRestore();
      }

      expect(state.runtimeDir).toBe(path.join(tmpDir, "instances", "id_skel-abc-1234"));
      expect(JSON.parse(await fs.promises.readFile(state.subscriptionFile, "utf-8"))).toEqual(
        curated
      );
      expect(app.error).not.toHaveBeenCalled();
      expect(instanceEntries()).toEqual(["boat", "id_skel-abc-1234"]);
    });

    test("without a connectionId the slug directory is kept", async () => {
      const state = makeState(undefined);
      await initializePersistentStorage({ instanceId: "boat", app: makeApp(), state });
      expect(state.runtimeDir).toBe(path.join(tmpDir, "instances", "boat"));
    });

    test("an id with characters outside [a-z0-9-] is hashed to a safe name", () => {
      const name = runtimeDirName("Boat/../A", "boat");
      expect(name).toMatch(/^idh_[0-9a-f]{32}$/);
      expect(runtimeDirName("Boat/../a", "boat")).not.toBe(name);
      expect(runtimeDirName("  ", "boat")).toBe("boat");
    });
  });
});
