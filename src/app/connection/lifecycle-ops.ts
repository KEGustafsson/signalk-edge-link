"use strict";

/**
 * Connection lifecycle operations (L4 application layer).
 *
 * The `start`/`stop` FSM transitions for a connection instance. `start` validates
 * the secret key and port, arms the dedupe-cleanup interval, then delegates to
 * the server/client startup helpers. `stop` performs the full idempotent
 * teardown of timers, sockets, pipelines, and monitoring. Extracted from
 * `createConnection`.
 *
 * @module app/connection/lifecycle-ops
 */

import { validateSecretKey } from "../../codec/crypto";
import { OUTBOUND_DEDUPE_CLEANUP_INTERVAL_MS } from "../../foundation/constants";
import { SOCKET_RECOVERY_BASE_MS, type ConnectionContext } from "./context";
import { startServer } from "./start-server";
import { startClient } from "./start-client";
import { isServer as isServerOptions } from "./build-context";

/** Derive server mode from options (supports legacy boolean and string forms). */
function isServer(ctx: ConnectionContext): boolean {
  return isServerOptions(ctx.options);
}

/**
 * Validate the secret key and UDP port. On failure, sets an error status, force
 * stops the lifecycle, marks the instance stopped, and throws. Returns true when
 * both are valid.
 */
function validateStartPreconditions(ctx: ConnectionContext): void {
  const { options, app, instanceId, lifecycle, state } = ctx;

  const fail = (msg: string): never => {
    app.error(`[${instanceId}] ${msg}`);
    ctx.startFailure = msg;
    ctx.setStatus(msg, false);
    ctx.recordError("general", msg);
    lifecycle.forceStop();
    state.stopped = true;
    throw new Error(`[${instanceId}] ${msg}`);
  };

  try {
    validateSecretKey(options.secretKey);
  } catch (error: unknown) {
    fail(`Secret key validation failed: ${error instanceof Error ? error.message : String(error)}`);
  }

  if (!Number.isInteger(options.udpPort) || options.udpPort < 1024 || options.udpPort > 65535) {
    fail("UDP port must be between 1024 and 65535");
  }
}

/** Status text for a failed start: the unhealthy status this start attempt
 *  set (e.g. a bind error), else the error message without its `[instanceId]`
 *  prefix. A status older than `statusSeqAtStart` is a previous attempt's
 *  failure and must not be reported as this one's cause. `useStatus` is false
 *  for a socket error recorded during startup: it set no status, so a later
 *  one (e.g. a failed initial subscription load) is not its cause. */
function startFailureText(
  ctx: ConnectionContext,
  err: unknown,
  statusSeqAtStart: number,
  useStatus: boolean
): string {
  const { state, instanceId } = ctx;
  if (
    useStatus &&
    state.statusSeq !== statusSeqAtStart &&
    state.instanceStatus &&
    !state.isHealthy
  ) {
    return state.instanceStatus;
  }
  const msg = (err instanceof Error ? err.message : String(err)).replace(`[${instanceId}] `, "");
  return `Failed to start: ${msg}`;
}

/** Start the connection (bind socket, begin handshake, transition to Ready). */
export async function start(ctx: ConnectionContext): Promise<void> {
  const { options, lifecycle, state } = ctx;
  // Honour the FSM: outside tests an invalid transition only logs and returns
  // false. Proceeding anyway would re-run this whole body on an already-Ready
  // instance, allocating a second socket/pipeline set and leaking timers.
  if (!lifecycle.transition("Starting", (msg) => ctx.app.error(msg))) {
    return;
  }
  ctx.socketRecoveryBackoffMs = SOCKET_RECOVERY_BASE_MS;
  ctx.startingSocketError = null;
  ctx.startFailure = null;
  state.stopped = false;
  state.options = options;
  state.isServerMode = isServer(ctx);
  const statusSeqAtStart = state.statusSeq;

  // Throws (after forcing Stopped) on an invalid key or port, so nothing
  // below runs for a config that cannot start.
  validateStartPreconditions(ctx);

  // Clear before re-arming: a repeated start() would otherwise orphan the
  // previous 1s interval with no handle left to clear it.
  if (ctx.dedupeCleanupTimer) {
    clearInterval(ctx.dedupeCleanupTimer);
    ctx.dedupeCleanupTimer = null;
  }
  ctx.dedupeCleanupTimer = setInterval(
    () => ctx.cleanupDedupeMap(Date.now()),
    OUTBOUND_DEDUPE_CLEANUP_INTERVAL_MS
  );

  let recordedSocketError: Error | null = null;
  try {
    if (isServer(ctx)) {
      await startServer(ctx);
    } else {
      await startClient(ctx);
    }
    // A socket "error" that fired mid-startup was only recorded (recovery must
    // not touch a socket the startup path still owns); surface it now instead
    // of declaring Ready on a possibly dead socket.
    if (ctx.startingSocketError) {
      recordedSocketError = ctx.startingSocketError;
      ctx.startingSocketError = null;
      throw recordedSocketError;
    }
    if (!lifecycle.isShuttingDown()) {
      lifecycle.transition("Ready", (msg) => ctx.app.error(msg));
      state.readyToSend = true;
    }
  } catch (err) {
    // Keep the cause (e.g. "Failed to start – port N already in use") as the
    // status; stop() would otherwise overwrite it with "Stopped".
    ctx.startFailure = startFailureText(ctx, err, statusSeqAtStart, err !== recordedSocketError);
    // Full teardown before rethrowing: startServer()/startClient() may have
    // allocated sockets, timers, heartbeat, or pipeline state before failing.
    // stop() is idempotent, so it is safe even from a partial start and even
    // if the caller (ConnectionManager) also calls stop() afterwards.
    stop(ctx);
    throw err;
  }
}

/** Reset session/dedupe bookkeeping and unsubscribe from the SignalK bus. */
function teardownSession(ctx: ConnectionContext): void {
  const { state, services } = ctx;
  for (const f of state.unsubscribes) {
    try {
      f();
    } catch (err: unknown) {
      ctx.app.error(
        `[${ctx.instanceId}] Unsubscribe failed during teardown: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }
  state.unsubscribes = [];
  state.localSubscription = null;
  services.invalidateSubscriptionGeneration();

  state.deltas = [];
  ctx.recentOutboundDeltas.clear();
  if (ctx.dedupeCleanupTimer) {
    clearInterval(ctx.dedupeCleanupTimer);
    ctx.dedupeCleanupTimer = null;
  }
  state.timer = false;
  state.batchSendInFlight = false;
  state.socketRecoveryInProgress = false;
  state.droppedDeltaBatches = 0;
  state.droppedDeltaCount = 0;
  Object.keys(state.configContentHashes).forEach((k) => delete state.configContentHashes[k]);
  state.excludedSentences = ["GSV"];
  state.lastPacketTime = 0;
  state.lastFullStatusRequestAt = 0;
}

/** Clear every per-instance timer and the metadata caches. */
function teardownTimers(ctx: ConnectionContext): void {
  const { state, services } = ctx;
  clearInterval(state.metaTimer ?? undefined);
  state.metaTimer = null;
  clearInterval(state.sourceSnapshotTimer ?? undefined);
  state.sourceSnapshotTimer = null;
  clearTimeout(state.fullStatusTimer ?? undefined);
  state.fullStatusTimer = null;
  clearTimeout(state.metaDiffFlushTimer ?? undefined);
  state.metaDiffFlushTimer = null;
  for (const h of state.metaSnapshotTimers) clearTimeout(h);
  state.metaSnapshotTimers = [];
  state.metaDiffBuffer = [];
  state.metaConfig = null;
  state.pendingMetaConfig = undefined;
  services.metaCache.clear();
  clearTimeout(state.deltaTimer ?? undefined);
  state.deltaTimer = null;
  clearTimeout(state.pendingRetry ?? undefined);
  state.pendingRetry = null;
  clearTimeout(state.subscriptionRetryTimer ?? undefined);
  state.subscriptionRetryTimer = null;
  clearTimeout(state.socketRecoveryTimer ?? undefined);
  state.socketRecoveryTimer = null;
  Object.keys(state.configDebounceTimers).forEach((k) => {
    clearTimeout(state.configDebounceTimers[k]);
    delete state.configDebounceTimers[k];
  });

  for (const w of state.configWatcherObjects) {
    try {
      w.close();
    } catch {
      // A watcher whose file vanished can throw on close; nothing to release.
    }
  }
  state.configWatcherObjects = [];
}

/**
 * Tear down the transport pipelines (client + server) and heartbeat.
 *
 * Each handle is cleared before its stop() runs, and every stop() is
 * individually contained, so one throwing teardown can neither leave a stale
 * handle behind nor skip the remaining cleanups. Only the v2/v3 pipelines are
 * ever stored on state (v1 lives behind getV1Pipeline and holds no timers),
 * and both implement full stop().
 */
function teardownPipelines(ctx: ConnectionContext): void {
  const { state } = ctx;
  const pipeline = state.pipeline;
  state.pipeline = null;
  runTeardownPhase(ctx, "client pipeline", () => pipeline?.stop?.());

  const heartbeatHandle = state.heartbeatHandle;
  state.heartbeatHandle = null;
  runTeardownPhase(ctx, "heartbeat", () => heartbeatHandle?.stop());

  const pipelineServer = state.pipelineServer;
  state.pipelineServer = null;
  runTeardownPhase(ctx, "server pipeline", () => pipelineServer?.stop?.());
}

/** Reset enhanced monitoring, the ping monitor, and release the socket. */
function teardownMonitoringAndSocket(ctx: ConnectionContext): void {
  const { state, app, instanceId, socketManager } = ctx;
  if (state.monitoring) {
    state.monitoring.packetLossTracker?.reset();
    state.monitoring.pathLatencyTracker?.reset();
    state.monitoring.retransmissionTracker?.reset();
    state.monitoring.packetCapture?.reset();
    state.monitoring.packetInspector?.reset();
    state.monitoring.alertManager?.reset();
    state.monitoring = null;
  }
  if (state.pingMonitor) {
    state.pingMonitor.stop();
    state.pingMonitor = null;
  }
  if (state.socketUdp) {
    socketManager.close();
    state.socketUdp = null;
    app.debug(`[${instanceId}] Stopped`);
  }
}

/** Run one teardown phase, containing a throw so the remaining phases still
 *  run — a failing unsubscribe or pipeline stop must not leak the socket. */
function runTeardownPhase(ctx: ConnectionContext, name: string, fn: () => void): void {
  try {
    fn();
  } catch (err: unknown) {
    ctx.app.error(
      `[${ctx.instanceId}] Error during ${name} teardown: ${err instanceof Error ? err.message : String(err)}`
    );
  }
}

/** Tear down the connection, cancel all timers, and release the socket. */
export function stop(ctx: ConnectionContext): void {
  const { state, app, instanceId, lifecycle, services, resetMetrics } = ctx;
  if (state.batchSendInFlight) {
    app.debug(
      `[${instanceId}] stop() called while batch send in flight — last delta batch may be lost`
    );
  }

  lifecycle.forceStop();
  state.stopped = true;
  state.readyToSend = false;
  state.isHealthy = false;

  runTeardownPhase(ctx, "session", () => teardownSession(ctx));
  runTeardownPhase(ctx, "metrics", () => {
    resetMetrics();
    services.keepaliveManager.stop();
  });
  runTeardownPhase(ctx, "timer", () => teardownTimers(ctx));
  runTeardownPhase(ctx, "pipeline", () => teardownPipelines(ctx));
  runTeardownPhase(ctx, "monitoring/socket", () => teardownMonitoringAndSocket(ctx));

  if (ctx.startFailure) {
    // resetMetrics() above cleared lastError; record the cause again.
    ctx.recordError("general", ctx.startFailure);
    ctx.setStatus(ctx.startFailure, false);
  } else {
    ctx.setStatus("Stopped", false);
  }
}
