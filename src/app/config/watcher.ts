"use strict";

/**
 * Signal K Edge Link - Config File Watcher
 *
 * Manages per-instance configuration file watchers with debouncing,
 * content-hash deduplication, and automatic recovery on file rename.
 *
 * @module app/config/watcher
 */

import { promises as fsPromises, watch, FSWatcher } from "fs";
import { join } from "path";
import { createHash, randomBytes } from "crypto";
import { loadConfigFileSafe, saveConfigFile } from "../../foundation/config-io";
import { DEFAULT_DELTA_TIMER, WATCHER_RECOVERY_DELAY } from "../../foundation/constants";
import type { SignalKApp } from "../../foundation/types";

const { readFile, writeFile, mkdir, stat } = fsPromises;

interface WatcherRecoveryOpts {
  filePath: string | null;
  onChange: () => void;
  name: string;
  instanceId: string;
  app: SignalKApp;
  state: { stopped?: boolean };
}

interface WatcherHandle {
  readonly watcher: FSWatcher | null;
  close(): void;
}

// `createDebouncedConfigHandler` now lives in the foundation layer (shared
// config-reload infrastructure) so domain-layer consumers can use it without
// importing upward into the app layer. Re-exported here for back-compat with
// the legacy `lib/config-watcher` entrypoint.
export {
  createDebouncedConfigHandler,
  type DebouncedConfigHandler,
  type DebounceHandlerOpts
} from "../../foundation/config-reload";

// Backoff doubles up to MAX_RECOVERY_DELAY; after MAX_RECOVERY_ATTEMPTS the
// watcher keeps retrying at that cap so a file deleted and later recreated
// (e.g. by an API save) is picked up again without a plugin restart.
const MAX_RECOVERY_ATTEMPTS = 10;
const MAX_RECOVERY_DELAY = 60000;

interface WatcherContext {
  opts: WatcherRecoveryOpts;
  watcherObj: {
    watcher: FSWatcher | null;
    recoveryTimer: ReturnType<typeof setTimeout> | null;
    recoveryAttempts: number;
  };
}

function scheduleWatcherRecreate(ctx: WatcherContext): void {
  const { app, name, instanceId, state } = ctx.opts;
  const { watcherObj } = ctx;
  // An atomic save emits `rename` twice; one pending recreate covers both, and
  // rescheduling would only push it out and double its backoff.
  if (watcherObj.recoveryTimer) {
    return;
  }
  if (watcherObj.recoveryAttempts === MAX_RECOVERY_ATTEMPTS) {
    app.error(
      `[${instanceId}] ${name} watcher recovery failed after ${MAX_RECOVERY_ATTEMPTS} attempts, retrying every ${MAX_RECOVERY_DELAY / 1000}s`
    );
  }
  const delay = Math.min(
    WATCHER_RECOVERY_DELAY * Math.pow(2, watcherObj.recoveryAttempts),
    MAX_RECOVERY_DELAY
  );
  watcherObj.recoveryAttempts++;
  watcherObj.recoveryTimer = setTimeout(() => {
    watcherObj.recoveryTimer = null;
    if (state.stopped) {
      return;
    }
    app.debug(
      `[${instanceId}] Recreating ${name} watcher (attempt ${watcherObj.recoveryAttempts}, delay ${delay}ms)...`
    );
    const created = createWatcher(ctx);
    if (created) {
      watcherObj.recoveryAttempts = 0;
      // Re-read once: a save landing between the rename/error and this
      // recreate produced no event on the new watch handle. The debounced
      // handler's content-hash dedup makes a redundant re-read a no-op.
      onChangeSafe(ctx);
    } else {
      scheduleWatcherRecreate(ctx);
    }
  }, delay);
}

/** Invoke the change handler with a throw contained to an error log. */
function onChangeSafe(ctx: WatcherContext): void {
  const { onChange, name, instanceId, app } = ctx.opts;
  try {
    onChange();
  } catch (err: unknown) {
    app.error(
      `[${instanceId}] ${name} change handler failed: ${err instanceof Error ? err.message : String(err)}`
    );
  }
}

function createWatcher(ctx: WatcherContext): boolean {
  const { filePath, name, instanceId, app } = ctx.opts;
  const { watcherObj } = ctx;
  try {
    if (watcherObj.watcher) {
      watcherObj.watcher.close();
      watcherObj.watcher = null;
    }
    if (!filePath) {
      return false;
    }
    watcherObj.watcher = watch(filePath, (eventType) => {
      if (eventType === "change" || eventType === "rename") {
        app.debug(`[${instanceId}] ${name} file changed`);
        // Contained: a throw inside an fs.watch listener is otherwise an
        // uncaught exception, and a rename must still reach the recreate.
        onChangeSafe(ctx);
        if (eventType === "rename") {
          scheduleWatcherRecreate(ctx);
        }
      }
    });

    watcherObj.watcher.on("error", (error: Error) => {
      app.error(`[${instanceId}] ${name} watcher error: ${error.message}`);
      if (watcherObj.watcher) {
        watcherObj.watcher.close();
        watcherObj.watcher = null;
      }
      scheduleWatcherRecreate(ctx);
    });

    return true;
  } catch (err: unknown) {
    app.error(
      `[${instanceId}] Failed to create ${name} watcher: ${err instanceof Error ? err.message : String(err)}`
    );
    return false;
  }
}

/**
 * Create a file-system watcher with automatic recovery on error or rename.
 */
export function createWatcherWithRecovery(opts: WatcherRecoveryOpts): WatcherHandle {
  const ctx: WatcherContext = {
    opts,
    watcherObj: { watcher: null, recoveryTimer: null, recoveryAttempts: 0 }
  };
  const { watcherObj } = ctx;

  // Every later recreate path retries with backoff; the initial creation must
  // too, or a transient failure (file missing on a full disk at first start)
  // silently leaves the connection without a watcher for its whole lifetime.
  // A null filePath is permanent — retrying it would only burn the attempts.
  if (!createWatcher(ctx) && opts.filePath) {
    scheduleWatcherRecreate(ctx);
  }

  return {
    get watcher() {
      return watcherObj.watcher;
    },
    close() {
      if (watcherObj.recoveryTimer) {
        clearTimeout(watcherObj.recoveryTimer);
        watcherObj.recoveryTimer = null;
      }
      if (watcherObj.watcher) {
        watcherObj.watcher.close();
        watcherObj.watcher = null;
      }
    }
  };
}

interface MigrateLegacyOpts {
  instanceId: string;
  dataDir: string;
  instanceDir: string;
  app: SignalKApp;
}

/**
 * Migrate legacy root-level config files to the instance-namespaced directory
 * when upgrading from single-instance to multi-instance mode.
 */
export async function migrateLegacyConfigFiles({
  instanceId,
  dataDir,
  instanceDir,
  app
}: MigrateLegacyOpts): Promise<void> {
  if (instanceId !== "default") {
    return;
  }
  const legacyFiles = ["delta_timer.json", "subscription.json", "sentence_filter.json"];
  for (const file of legacyFiles) {
    const legacy = join(dataDir, file);
    const target = join(instanceDir, file);
    try {
      const data = await readFile(legacy, "utf-8");
      await writeFile(target, data, { encoding: "utf-8", flag: "wx" });
      app.debug(`[${instanceId}] Migrated legacy ${file} → instances/default/${file}`);
    } catch (err: unknown) {
      const e = err as NodeJS.ErrnoException;
      if (e.code !== "ENOENT" && e.code !== "EEXIST") {
        app.error(`[${instanceId}] Migration failed for ${file}: ${e.message}`);
      }
    }
  }
}

interface InitPersistentStorageOpts {
  instanceId: string;
  app: SignalKApp;
  state: {
    options?: { connectionId?: string } | null;
    runtimeDir?: string | null;
    deltaTimerFile: string | null;
    subscriptionFile: string | null;
    sentenceFilterFile: string | null;
    excludedSentences: string[];
  };
}

/**
 * Directory name under `instances/` for a connection's runtime files.
 *
 * Keyed by the stable connectionId so a rename or a reorder keeps the files.
 * The `id_` / `idh_` prefixes contain `_`, which slugify() never emits, so
 * they cannot collide with a legacy slug directory. An id outside
 * `[a-z0-9-]` is hashed: connectionId is any string up to 80 characters, and
 * case-insensitive filesystems would merge ids that differ only in case.
 * A connection without a connectionId keeps the legacy slug directory.
 */
export function runtimeDirName(connectionId: unknown, instanceId: string): string {
  const id = typeof connectionId === "string" ? connectionId.trim() : "";
  if (!id) {
    return instanceId;
  }
  if (/^[a-z0-9-]{1,80}$/.test(id)) {
    return `id_${id}`;
  }
  return `idh_${createHash("sha256").update(id).digest("hex").slice(0, 32)}`;
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Resolve the runtime directory, copying the legacy `instances/<instanceId>`
 * directory to the connectionId-keyed one the first time a connection with a
 * connectionId starts.
 *
 * The legacy directory is copied, not moved: an instance ID is assigned by
 * name and position, so after a reorder it can name the directory of another
 * connection without a connectionId. Leaving it in place lets that connection
 * find its files again once the order is restored.
 *
 * The copy is made in a hidden staging directory and published with one
 * rename, so the target either holds every file or does not exist. If the
 * copy fails the legacy directory stays in use for this run and the copy is
 * retried at the next start.
 */
async function resolveRuntimeDir(
  instancesDir: string,
  dirName: string,
  instanceId: string,
  app: SignalKApp
): Promise<string> {
  const target = join(instancesDir, dirName);
  if (dirName === instanceId || (await isDirectory(target))) {
    return target;
  }
  const legacy = join(instancesDir, instanceId);
  if (!(await isDirectory(legacy))) {
    return target;
  }
  const staging = join(instancesDir, `.${dirName}.copy-${randomBytes(6).toString("hex")}`);
  try {
    await fsPromises.cp(legacy, staging, { recursive: true, errorOnExist: true, force: false });
    await fsPromises.rename(staging, target);
    app.debug(
      `[${instanceId}] Copied runtime files instances/${instanceId} → instances/${dirName}`
    );
    return target;
  } catch (err: unknown) {
    await fsPromises.rm(staging, { recursive: true, force: true }).catch(() => undefined);
    // A concurrent start of this connection (stop() then start() while the
    // first start is still here) may have published its copy first.
    if (await isDirectory(target)) {
      return target;
    }
    const e = err as NodeJS.ErrnoException;
    app.error(
      `[${instanceId}] Could not copy instances/${instanceId} to instances/${dirName} (${e.code ?? e.message}); using instances/${instanceId} for now`
    );
    return legacy;
  }
}

/**
 * Initialize per-instance persistent storage (config files and defaults).
 */
export async function initializePersistentStorage({
  instanceId,
  app,
  state
}: InitPersistentStorageOpts): Promise<void> {
  const instancesDir = join(app.getDataDirPath(), "instances");
  const dirName = runtimeDirName(state.options?.connectionId, instanceId);
  await mkdir(instancesDir, { recursive: true });
  const instanceDir = await resolveRuntimeDir(instancesDir, dirName, instanceId, app);
  await mkdir(instanceDir, { recursive: true });
  state.runtimeDir = instanceDir;

  await migrateLegacyConfigFiles({
    instanceId,
    dataDir: app.getDataDirPath(),
    instanceDir,
    app
  });

  state.deltaTimerFile = join(instanceDir, "delta_timer.json");
  state.subscriptionFile = join(instanceDir, "subscription.json");
  state.sentenceFilterFile = join(instanceDir, "sentence_filter.json");

  const defaults: Array<{ file: string; data: unknown; name: string }> = [
    {
      file: state.deltaTimerFile,
      data: { deltaTimer: DEFAULT_DELTA_TIMER },
      name: "delta_timer.json"
    },
    {
      file: state.subscriptionFile,
      data: { context: "*", subscribe: [{ path: "*" }] },
      name: "subscription.json"
    },
    {
      file: state.sentenceFilterFile,
      data: { excludedSentences: ["GSV"] },
      name: "sentence_filter.json"
    }
  ];

  for (const { file, data, name } of defaults) {
    const existing = await loadConfigFileSafe(file, app);
    if (existing.status === "not_found") {
      // saveConfigFile reports failure by returning false, not by throwing —
      // e.g. a full or read-only SD card at first start. Say so: the watcher
      // for a file that was never written fails at creation and only its
      // recovery loop keeps retrying.
      if (await saveConfigFile(file, data)) {
        app.debug(`[${instanceId}] Initialized ${name} with defaults`);
      } else {
        app.error(`[${instanceId}] Failed to write default ${name} (disk full or read-only?)`);
      }
    } else if (existing.status === "ok" && name === "sentence_filter.json") {
      const sentenceConfig =
        existing.data && typeof existing.data === "object" && !Array.isArray(existing.data)
          ? (existing.data as Record<string, unknown>)
          : {};
      state.excludedSentences = Array.isArray(sentenceConfig.excludedSentences)
        ? (sentenceConfig.excludedSentences as string[])
        : ["GSV"];
    } else if (existing.status === "parse_error" || existing.status === "read_error") {
      app.error(
        `[${instanceId}] Preserving existing ${name}; default initialization skipped after ${existing.status}: ${existing.message}`
      );
    }
  }
}
