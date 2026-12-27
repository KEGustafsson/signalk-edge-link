"use strict";

/**
 * Connection-manager startup orchestration (L4 application layer).
 *
 * Extracted from `createConnectionManager` to keep the factory thin. These
 * module-level helpers operate on an explicit {@link ManagerContext} holding the
 * shared instance registry and dependencies, rather than closing over factory
 * locals.
 *
 * @module app/connection-manager/start
 */

import { createConnection, slugify } from "../connection";
import type { ConnectionApi } from "../connection";
import {
  validateConnectionConfig,
  sanitizeConnectionConfig,
  validateUniqueServerPorts
} from "../../connection-config";
import type { SignalKApp, ConnectionConfig } from "../../foundation/types";

/** Shared state + dependencies for the connection-manager helpers. */
export interface ManagerContext {
  app: SignalKApp;
  pluginId: string;
  setStatus: (msg: string) => void;
  /** Reports a plugin-level error state (`setPluginError`). */
  setError: (msg: string) => void;
  instances: Map<string, ConnectionApi>;
  updateAggregatedStatus: () => void;
  /**
   * Monotonic counter identifying the current start attempt. `start()` captures
   * it and re-checks after every await; `stop()` and any newer `start()` bump
   * it. Without this, a `stop()` landing mid-start would let the remaining
   * instance group start *after* teardown — `Stopped -> Starting` is a legal
   * transition, so those instances would bind sockets and stream deltas while
   * holding no registry entry, unreachable by any later stop().
   */
  startGeneration: number;
  /**
   * Pending start-retry timers. Generation checks already make a superseded
   * retry a no-op, but the timer itself would keep its callback and captured
   * context alive for up to START_RETRY_MAX_MS; stop() and each new start()
   * clear these so repeated reconfiguration cannot accumulate them.
   */
  startRetryTimers: Set<ReturnType<typeof setTimeout>>;
  /** True while registered instances are being stopped as a group; status
   *  aggregation is suppressed meanwhile. */
  tearingDown: boolean;
}

/** Cancel every pending start-retry timer (safe no-op when none exist). */
export function cancelStartRetries(ctx: ManagerContext): void {
  for (const timer of ctx.startRetryTimers) {
    clearTimeout(timer);
  }
  ctx.startRetryTimers.clear();
}

/** True when a newer start(), or a stop(), superseded this start attempt. */
function superseded(ctx: ManagerContext, generation: number): boolean {
  return ctx.startGeneration !== generation;
}

function generateInstanceId(name: unknown, usedIds: Set<string>): string {
  // Same base as deriveConnectionIds (routes): a non-string name is
  // "connection". Only an invalid config can carry one.
  const base = slugify(typeof name === "string" && name ? name : "connection");
  if (!usedIds.has(base)) return base;
  let n = 1;
  while (usedIds.has(`${base}-${n}`)) n++;
  return `${base}-${n}`;
}

/**
 * Parse the options payload into a connection list, applying both the new
 * array format and the flat legacy single-connection form. Returns `null`, and
 * sets the status, when there is none, as after the install.
 */
function parseConnectionList(
  ctx: ManagerContext,
  options: Record<string, unknown>
): ConnectionConfig[] | null {
  const { connections = [], serverType } = options;
  if (Array.isArray(connections) && connections.length > 0) {
    return connections as ConnectionConfig[];
  }
  // Presence, not truthiness: legacy `serverType: false` means client.
  if (serverType !== undefined) {
    return [{ ...options, name: String(options.name || "default") } as ConnectionConfig];
  }
  if (Array.isArray(connections)) {
    ctx.updateAggregatedStatus();
  } else {
    ctx.app.error("Configuration error: `connections` is not a list.");
    ctx.setError("Configuration error: `connections` is not a list");
  }
  return null;
}

/** Sanitized connection list with each entry's validation error (or null). */
interface PreparedConnections {
  connections: ConnectionConfig[];
  errors: Array<string | null>;
}

/**
 * Sanitize, port-collision-check, and validate the connection list. Returns
 * `null` (with an error status set) on duplicate server ports, which involve
 * more than one connection. A per-connection validation error is returned
 * alongside the list so the other connections can still start.
 */
function prepareConnectionList(
  ctx: ManagerContext,
  connectionList: ConnectionConfig[]
): PreparedConnections | null {
  // Same normalization-aware check the routes use, rather than a weaker local
  // re-implementation that missed string-typed serverType spellings.
  const portError = validateUniqueServerPorts(connectionList);
  if (portError) {
    ctx.app.error(`${portError}. Each server instance must use a unique UDP port.`);
    ctx.setError("Configuration error: duplicate server ports");
    return null;
  }

  const sanitized = connectionList.map((c) => sanitizeConnectionConfig(c) as ConnectionConfig);

  // Runtime files live under instances/id_<connectionId>, so two started
  // connections sharing a connectionId would read and write the same files.
  // The first valid occurrence starts; later ones are registered invalid.
  const firstIndexById = new Map<string, number>();
  const errors = sanitized.map((cfg, i) => {
    let err = validateConnectionConfig(cfg, `connections[${i}].`);
    const id = typeof cfg.connectionId === "string" ? cfg.connectionId.trim() : "";
    if (!err && id) {
      const first = firstIndexById.get(id);
      if (first === undefined) {
        firstIndexById.set(id, i);
      } else {
        err =
          `connections[${i}].connectionId '${id}' duplicates connections[${first}]; ` +
          "give it a unique connectionId";
      }
    }
    if (err) {
      ctx.app.error(`Connection ${i + 1} validation failed: ${err}`);
    }
    return err;
  });
  return { connections: sanitized, errors };
}

function logLegacyProtocolUsage(ctx: ManagerContext, connectionList: ConnectionConfig[]): void {
  for (const cfg of connectionList) {
    const proto = (cfg.protocolVersion ?? 1) as number;
    if (proto < 2) {
      ctx.app.debug(
        `[security] Connection "${cfg.name}" uses legacy protocol v${proto}; consider protocolVersion: 3 for authenticated, reliable transport.`
      );
    }
  }
}

/**
 * Create one instance per connection and register it. Returns the valid
 * instances this attempt owns, so a superseded attempt can roll back exactly
 * what it created rather than whatever happens to be in the shared registry.
 * An invalid connection is registered too, never started, with its validation
 * error as status, so /status and /connections show it.
 */
function createInstances(
  ctx: ManagerContext,
  { connections, errors }: PreparedConnections
): Map<string, ConnectionApi> {
  const usedIds = new Set<string>();
  const owned = new Map<string, ConnectionApi>();
  connections.forEach((cfg, i) => {
    const instanceId = generateInstanceId(cfg.name, usedIds);
    usedIds.add(instanceId);
    const conn = createConnection(ctx.app, cfg, instanceId, ctx.pluginId, (_id, _msg) =>
      ctx.updateAggregatedStatus()
    );
    ctx.instances.set(instanceId, conn);
    const err = errors[i];
    if (err) {
      conn.setConfigError(`Configuration error: ${err}`);
    } else {
      owned.set(instanceId, conn);
    }
  });
  return owned;
}

/** One instance whose start() rejected, with the error it rejected with. */
interface StartFailure {
  id: string;
  inst: ConnectionApi;
  err: unknown;
}

/** Start every instance in a group, collecting the failures. */
async function startGroup(
  ctx: ManagerContext,
  group: Array<[string, ConnectionApi]>,
  failures: StartFailure[]
): Promise<void> {
  await Promise.all(
    group.map(async ([id, inst]) => {
      try {
        await inst.start();
      } catch (err: unknown) {
        failures.push({ id, inst, err });
        ctx.app.error(
          `Failed to start connection '${inst.getName()}': ${err instanceof Error ? err.message : String(err)}`
        );
      }
    })
  );
}

/** Stop one instance, containing a throwing teardown so it cannot abort the
 *  teardown of sibling connections. */
export function safeStopInstance(ctx: ManagerContext, inst: ConnectionApi): void {
  try {
    inst.stop();
  } catch (err: unknown) {
    ctx.app.error(
      `Error stopping connection '${inst.getName()}': ${err instanceof Error ? err.message : String(err)}`
    );
  }
}

/** Stop and clear every registered instance. */
function teardownAll(ctx: ManagerContext): void {
  ctx.tearingDown = true;
  try {
    for (const inst of ctx.instances.values()) safeStopInstance(ctx, inst);
  } finally {
    ctx.tearingDown = false;
  }
  ctx.instances.clear();
}

/**
 * Roll back only the instances a superseded start attempt created.
 *
 * `teardownAll` would be wrong here: by the time a superseded attempt resumes,
 * the newer start() has already cleared the registry and repopulated it with its
 * own live instances, so clearing again would stop connections that the current
 * owner believes are running — and leave them unreachable by any later stop().
 * Registry entries are only removed when they still point at our instance.
 */
function teardownOwned(ctx: ManagerContext, owned: Map<string, ConnectionApi>): void {
  for (const [id, inst] of owned) {
    safeStopInstance(ctx, inst);
    if (ctx.instances.get(id) === inst) ctx.instances.delete(id);
  }
}

/**
 * Start servers (before clients), in ordered groups. Returns the instances
 * whose start() rejected (empty when all started successfully).
 */
async function startAllInstances(
  ctx: ManagerContext,
  owned: Map<string, ConnectionApi>,
  generation: number
): Promise<StartFailure[]> {
  const all = [...owned.entries()];
  const servers = all.filter(([, inst]) => inst.isServerMode());
  const clients = all.filter(([, inst]) => !inst.isServerMode());

  const failures: StartFailure[] = [];
  await startGroup(ctx, servers, failures);
  // A stop() (or a newer start()) during the server group must not go on to
  // start the client group against a registry that has already been cleared.
  if (superseded(ctx, generation)) return failures;
  await startGroup(ctx, clients, failures);
  return failures;
}

/**
 * Wire the FULL_STATUS_REQUEST cascade (proxy chain: Cloud → Proxy → Boat) when
 * both server-mode and client-mode instances are running.
 */
function wireFullStatusCascade(ctx: ManagerContext): void {
  const runningServers = [...ctx.instances.values()].filter((inst) => inst.isServerMode());
  const runningClients = [...ctx.instances.values()].filter((inst) => !inst.isServerMode());
  if (runningServers.length > 0 && runningClients.length > 0) {
    for (const client of runningClients) {
      client.setFullStatusCascadeHandler(() => {
        for (const server of runningServers) server.requestFullStatusFromAllClients();
      });
    }
  }
}

/** Start all connections from the given options payload. */
export async function start(ctx: ManagerContext, options: Record<string, unknown>): Promise<void> {
  // Claim this start attempt; any concurrent start() or stop() supersedes it.
  const generation = ++ctx.startGeneration;
  cancelStartRetries(ctx);

  // Tear down any existing instances (restart case).
  if (ctx.instances.size > 0) teardownAll(ctx);

  const parsed = parseConnectionList(ctx, options);
  if (!parsed) return;

  const prepared = prepareConnectionList(ctx, parsed);
  if (!prepared) return;

  // Only valid entries: an invalid one may hold a name that cannot be
  // printed, and it is registered with its error below anyway.
  logLegacyProtocolUsage(
    ctx,
    prepared.connections.filter((_cfg, i) => !prepared.errors[i])
  );
  const owned = createInstances(ctx, prepared);

  const failures = await startAllInstances(ctx, owned, generation);

  // Superseded mid-start: whatever did supersede us owns the registry now.
  // Stop anything this attempt managed to start and leave the rest alone.
  if (superseded(ctx, generation)) {
    ctx.app.debug("Connection start superseded by a newer start/stop — rolling back");
    teardownOwned(ctx, owned);
    return;
  }

  if (failures.length > 0) {
    // Stop ONLY the failed instances — an instance whose start() threw may
    // have allocated sockets/timers/pipeline state before failing, and its
    // full teardown is idempotent — but keep them registered so operators see
    // them as unhealthy and the retry below can bring them up. Healthy
    // connections keep running: one instance's bad port must not take down an
    // unrelated shore uplink.
    for (const { inst } of failures) {
      safeStopInstance(ctx, inst);
    }
    if (failures.length === owned.size) {
      const first = failures[0].err;
      ctx.app.error("Failed to start one or more connections — no instance is running");
      if (owned.size === ctx.instances.size) {
        ctx.setError(`Startup failed: ${first instanceof Error ? first.message : String(first)}`);
      } else {
        // Invalid connections are registered too; list every cause.
        ctx.updateAggregatedStatus();
      }
    } else {
      ctx.app.error(
        `Failed to start ${failures.length} of ${owned.size} connections — ` +
          "healthy connections keep running"
      );
      ctx.updateAggregatedStatus();
    }
    scheduleStartRetry(
      ctx,
      failures.map((f) => f.id),
      generation,
      START_RETRY_BASE_MS
    );
  } else {
    ctx.updateAggregatedStatus();
  }

  wireFullStatusCascade(ctx);
}

// Retry cadence for instances whose start() rejected. EADDRINUSE and similar
// environmental failures commonly clear on their own (the conflicting process
// exits, an interface comes up), and nothing else re-attempts a start-time
// failure — the socket-recovery machinery only covers errors after Ready.
const START_RETRY_BASE_MS = 30000;
const START_RETRY_MAX_MS = 300000;

/** Arm (and track) the next start-retry attempt for the given instances. */
function scheduleStartRetry(
  ctx: ManagerContext,
  failedIds: string[],
  generation: number,
  delay: number
): void {
  const timer = setTimeout(() => {
    ctx.startRetryTimers.delete(timer);
    void retryFailedInstances(ctx, failedIds, generation, delay);
  }, delay);
  ctx.startRetryTimers.add(timer);
  // Never hold the process open for a retry.
  if (typeof timer.unref === "function") {
    timer.unref();
  }
}

/**
 * Re-attempt start() for instances that failed at startup. Runs under the
 * generation that scheduled it: a newer start() or stop() supersedes the
 * retry, and an instance it raced is stopped again rather than left running
 * unregistered.
 */
async function retryFailedInstances(
  ctx: ManagerContext,
  failedIds: string[],
  generation: number,
  lastDelay: number
): Promise<void> {
  if (superseded(ctx, generation)) return;

  const stillFailed: string[] = [];
  for (const id of failedIds) {
    const inst = ctx.instances.get(id);
    if (!inst) continue;
    let failed = false;
    try {
      await inst.start();
      ctx.app.debug(`Connection '${inst.getName()}' started on retry`);
    } catch (err: unknown) {
      failed = true;
      ctx.app.error(
        `Retry failed for connection '${inst.getName()}': ${err instanceof Error ? err.message : String(err)}`
      );
    }
    if (superseded(ctx, generation)) {
      // A newer start()/stop() took over mid-attempt; it has already swept the
      // registry, so only this in-flight instance needs stopping.
      safeStopInstance(ctx, inst);
      if (ctx.instances.get(id) === inst) ctx.instances.delete(id);
      return;
    }
    if (failed) {
      safeStopInstance(ctx, inst);
      stillFailed.push(id);
    }
  }

  wireFullStatusCascade(ctx);
  ctx.updateAggregatedStatus();
  if (stillFailed.length > 0) {
    scheduleStartRetry(ctx, stillFailed, generation, Math.min(lastDelay * 2, START_RETRY_MAX_MS));
  }
}
