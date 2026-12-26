"use strict";

/**
 * Connection context assembly (L4 application layer).
 *
 * Constructs the shared {@link ConnectionContext}: per-instance state, the
 * status helper and `appProxy`, the outbound-dedupe map, the lazy v1 pipeline,
 * the L3 domain services, and the config-file change handlers. Extracted from
 * `createConnection` so the factory stays a thin wrapper.
 *
 * @module app/connection/build-context
 */

import { UdpSocketManager } from "../../transport/udp-socket-manager";
import createMetrics from "../../domain/metrics/registry";
import { createSourceRegistry } from "../../domain/source-registry";
import { createDeltaBatcher } from "../../domain/delta-batcher";
import { createMetadataStreamer } from "../../domain/metadata-streamer";
import { createSourceSnapshotService } from "../../domain/source-snapshot-service";
import { createKeepaliveManager } from "../../domain/keepalive-manager";
import { createSubscriptionManager } from "../../domain/subscription-manager";
import {
  DEFAULT_DELTA_TIMER,
  DELTA_TIMER_MAX_MS,
  DELTA_TIMER_MIN_MS,
  SMART_BATCH_INITIAL_ESTIMATE,
  calculateMaxDeltasPerBatch,
  OUTBOUND_DUPLICATE_SUPPRESS_MS,
  OUTBOUND_DEDUPE_MAX_ENTRIES
} from "../../foundation/constants";
import { createDebouncedConfigHandler } from "../config/watcher";
import type {
  SignalKApp,
  ConnectionConfig,
  InstanceState,
  Delta,
  MetaConfig
} from "../../foundation/types";
import { MetaCache, parseMetaConfig as parseMetaConfigShared } from "../../codec/metadata-codec";
import { Lifecycle } from "../lifecycle";
import {
  SOCKET_RECOVERY_BASE_MS,
  type ConnectionContext,
  type ConnectionServices,
  type ConnectionConfigHandlers,
  type V1PipelineLike
} from "./context";
import { processDelta } from "./process-delta";
import { handleClientSocketError } from "./socket-recovery";

/** Constructor arguments for {@link buildConnectionContext}. */
export interface BuildContextArgs {
  app: SignalKApp;
  options: ConnectionConfig;
  instanceId: string;
  pluginId: string;
  onStatusChange: (instanceId: string, message: string) => void;
}

/** Derive server mode from options (supports legacy boolean and string forms). */
export function isServer(options: ConnectionConfig): boolean {
  return (options.serverType as unknown) === true || options.serverType === "server";
}

/** Build the initial per-instance mutable state object. */
function createInitialState(
  app: SignalKApp,
  options: ConnectionConfig,
  instanceId: string
): InstanceState {
  return {
    instanceId,
    instanceName: typeof options.name === "string" && options.name ? options.name : instanceId,
    instanceStatus: "",
    isHealthy: false,
    statusSeq: 0,
    options,
    socketUdp: null,
    readyToSend: false,
    stopped: false,
    isServerMode: isServer(options),
    deltas: [],
    timer: false,
    batchSendInFlight: false,
    pendingRetry: null,
    socketRecoveryTimer: null,
    socketRecoveryInProgress: false,
    droppedDeltaBatches: 0,
    droppedDeltaCount: 0,
    deltaTimerTime: DEFAULT_DELTA_TIMER,
    avgBytesPerDelta: SMART_BATCH_INITIAL_ESTIMATE,
    maxDeltasPerBatch: calculateMaxDeltasPerBatch(SMART_BATCH_INITIAL_ESTIMATE),
    deltaTimerFile: null,
    subscriptionFile: null,
    sentenceFilterFile: null,
    excludedSentences: ["GSV"],
    lastPacketTime: -Infinity,
    unsubscribes: [],
    localSubscription: null,
    helloMessageSender: null,
    pingMonitor: null,
    deltaTimer: null,
    subscriptionRetryTimer: null,
    subscribing: false,
    pipeline: null,
    pipelineServer: null,
    heartbeatHandle: null,
    monitoring: null,
    configDebounceTimers: {},
    configContentHashes: {},
    configWatcherObjects: [],
    processDelta: null,
    metaConfig: null,
    metaTimer: null,
    sourceSnapshotTimer: null,
    metaDiffBuffer: [],
    metaDiffFlushTimer: null,
    metaSnapshotTimers: [],
    lastMetaRequestAt: -Infinity,
    lastFullStatusRequestAt: -Infinity,
    sourceRegistry: createSourceRegistry(app)
  };
}

/** Create the delta-timer and sentence-filter config-file change handlers. */
function createConfigHandlers(
  ctx: ConnectionContext,
  scheduleDeltaTimer: () => void
): ConnectionConfigHandlers {
  const { app, instanceId, state } = ctx;
  const handleDeltaTimerChange = createDebouncedConfigHandler({
    name: "Delta timer",
    getFilePath: () => state.deltaTimerFile,
    processConfig: (config: unknown) => {
      const c = config as Record<string, unknown>;
      // Presence, not truthiness: `deltaTimer: 0` is a value an operator can
      // type and it is out of range, so it has to be reported rather than
      // skipped. Every finite-but-out-of-range value is reported too — silently
      // ignoring them left a hand-edited file invalid with no diagnostic while
      // the runtime quietly kept the previous value.
      if (c && Object.prototype.hasOwnProperty.call(c, "deltaTimer")) {
        const val = Number(c.deltaTimer);
        const inRange =
          Number.isFinite(val) && val >= DELTA_TIMER_MIN_MS && val <= DELTA_TIMER_MAX_MS;
        if (inRange && state.deltaTimerTime !== val) {
          state.deltaTimerTime = val;
          clearTimeout(state.deltaTimer ?? undefined);
          scheduleDeltaTimer();
          app.debug(`[${instanceId}] Delta timer updated to ${val}ms`);
        } else if (!inRange) {
          app.error(
            `[${instanceId}] Invalid delta timer value: ${c.deltaTimer} (expected ${DELTA_TIMER_MIN_MS}-${DELTA_TIMER_MAX_MS}ms)`
          );
        }
      }
    },
    state,
    instanceId,
    app
  });

  const handleSentenceFilterChange = createDebouncedConfigHandler({
    name: "Sentence filter",
    getFilePath: () => state.sentenceFilterFile,
    processConfig: (config: unknown) => {
      const c = config as Record<string, unknown>;
      if (c && Array.isArray(c.excludedSentences)) {
        state.excludedSentences = c.excludedSentences
          .map((s: unknown) => String(s).trim().toUpperCase())
          .filter((s: string) => s.length > 0);
        app.debug(
          `[${instanceId}] Sentence filter updated: [${state.excludedSentences.join(", ")}]`
        );
      } else {
        app.error(`[${instanceId}] Invalid sentence filter configuration`);
      }
    },
    state,
    instanceId,
    app
  });

  return { handleDeltaTimerChange, handleSentenceFilterChange };
}

/** Build the per-instance status helper and the status-rebinding `appProxy`. */
function createStatusHelper(
  args: BuildContextArgs,
  state: InstanceState
): {
  setStatus: ConnectionContext["setStatus"];
  appProxy: SignalKApp;
} {
  const { app, instanceId, onStatusChange } = args;
  function setStatus(msg: string, healthyOverride?: boolean): void {
    state.instanceStatus = msg;
    state.statusSeq++;
    state.isHealthy =
      typeof healthyOverride === "boolean"
        ? healthyOverride
        : // Text heuristic fallback for callers that pass no explicit health.
          // It is deliberately conservative: anything describing a degraded
          // send path counts as unhealthy, because phrasings like "UDP socket
          // not initialized - cannot send data" contain none of error/fail/
          // stopped and would otherwise be reported as a healthy connection.
          Boolean(
            msg && !msg.toLowerCase().match(/error|fail|stopped|cannot send|not initialized/)
          );
    if (typeof onStatusChange === "function") {
      onStatusChange(instanceId, msg);
    }
  }
  const appProxy = new Proxy(app, {
    get(target: SignalKApp, prop: string) {
      if (prop === "setPluginStatus" || prop === "setProviderStatus") {
        return (msg: string, healthyOverride?: boolean) => setStatus(msg, healthyOverride);
      }
      return (target as unknown as Record<string, unknown>)[prop];
    }
  });
  return { setStatus, appProxy };
}

/** Attach the dedupe/coalescer/ping/v1-pipeline helpers onto `ctx`. */
function attachCoreHelpers(ctx: ConnectionContext): void {
  const { app, options, instanceId, pluginId, state, metricsApi, recentOutboundDeltas } = ctx;

  ctx.cleanupDedupeMap = (now: number): void => {
    for (const [key, seenAt] of recentOutboundDeltas) {
      if (now - seenAt > OUTBOUND_DUPLICATE_SUPPRESS_MS) recentOutboundDeltas.delete(key);
    }
    while (recentOutboundDeltas.size > OUTBOUND_DEDUPE_MAX_ENTRIES) {
      const oldest = recentOutboundDeltas.keys().next();
      if (!oldest.done) recentOutboundDeltas.delete(oldest.value);
    }
  };

  ctx.scheduleReportOutputMessages = (): void => {
    // Coalesce same-tick calls into one report, but keep the message count so
    // the server Dashboard's write rate reflects the real number of deltas.
    ctx.reportPendingCount++;
    if (ctx.reportPending) return;
    ctx.reportPending = true;
    setImmediate(() => {
      ctx.reportPending = false;
      const count = ctx.reportPendingCount;
      ctx.reportPendingCount = 0;
      try {
        app.reportOutputMessages(count);
      } catch {
        /* best-effort */
      }
    });
  };

  const publishRtt = (rttMs: number): void => {
    if (options.protocolVersion === 1) {
      const path = instanceId ? `networking.modem.${instanceId}.rtt` : "networking.modem.rtt";
      app.handleMessage(pluginId, {
        context: "vessels.self",
        updates: [{ timestamp: new Date().toISOString(), values: [{ path, value: rttMs / 1000 }] }]
      });
    }
  };

  ctx.handlePingSuccess = (res: { time?: number } | null, event: string): void => {
    if (res?.time !== undefined) {
      publishRtt(res.time);
      app.debug(`[${instanceId}] Connection monitor: ${event} (RTT: ${res.time}ms)`);
    } else {
      app.debug(`[${instanceId}] Connection monitor: ${event}`);
    }
  };

  ctx.getV1Pipeline = (): V1PipelineLike => {
    if (!ctx.v1Pipeline) {
      const createPipelineV1 = require("../../transport/pipeline/v1");
      // Pass appProxy (not app) so the pipeline's setPluginStatus calls land on
      // this instance's status helper — the same wiring the v2/v3 pipelines
      // get — instead of overwriting the aggregated plugin-level status.
      ctx.v1Pipeline = createPipelineV1(ctx.appProxy, state, metricsApi) as V1PipelineLike;
    }
    return ctx.v1Pipeline;
  };
}

/** Construct and wire the L3 domain services for the connection. */
function buildServices(ctx: ConnectionContext, metaCache: MetaCache): ConnectionServices {
  const { app, options, instanceId, appProxy, state, metrics, recordError, getV1Pipeline } = ctx;

  const { scheduleDeltaTimer, flushDeltaBatch } = createDeltaBatcher({
    state,
    metrics,
    app,
    options,
    instanceId,
    recordError,
    getV1Pipeline
  });

  const keepaliveManager = createKeepaliveManager({
    state,
    options,
    app,
    instanceId,
    getV1Pipeline
  });

  const {
    sendMetadataSnapshot,
    enqueueMetaDiff,
    restartMetadataTimer,
    scheduleMetadataSnapshot,
    handleMetaRequest
  } = createMetadataStreamer({ state, options, app, appProxy, instanceId, recordError, metaCache });

  const {
    handleFullStatusRequest,
    sendSourceSnapshot,
    replayValuesSnapshot,
    restartSourceSnapshotTimer
  } = createSourceSnapshotService({
    state,
    options,
    app,
    appProxy,
    instanceId,
    metrics,
    getFullStatusCascadeHandler: () => ctx.fullStatusCascadeHandler
  });

  const parseMetaConfig = (raw: unknown): MetaConfig | null =>
    parseMetaConfigShared(raw, (msg) => app.error(msg), instanceId);

  const boundProcessDelta = (delta: Delta): void => processDelta(ctx, delta);
  state.processDelta = boundProcessDelta;

  const subscriptions = createSubscriptionManager({
    state,
    app,
    instanceId,
    recordError,
    processDelta: boundProcessDelta,
    setStatus: ctx.setStatus,
    metaCache,
    parseMetaConfig,
    restartMetadataTimer,
    scheduleMetadataSnapshot,
    replayValuesSnapshot
  });

  return {
    scheduleDeltaTimer,
    flushDeltaBatch,
    keepaliveManager,
    metaCache,
    sendMetadataSnapshot,
    enqueueMetaDiff,
    restartMetadataTimer,
    scheduleMetadataSnapshot,
    handleMetaRequest,
    handleFullStatusRequest,
    sendSourceSnapshot,
    replayValuesSnapshot,
    restartSourceSnapshotTimer,
    handleSubscriptionChange: subscriptions.handleSubscriptionChange,
    parseMetaConfig,
    invalidateSubscriptionGeneration: subscriptions.invalidateGeneration,
    loadInitialSubscription: subscriptions.loadInitial,
    isSubscriptionLoadPending: subscriptions.isInitialLoadPending,
    applySubscription: subscriptions.applySubscription
  };
}

/**
 * Construct the shared connection context and wire all domain services.
 *
 * The returned context is the single object threaded through every connection
 * helper (lifecycle, hot path, socket recovery). Object identity is stable for
 * the connection's lifetime; helpers mutate its scalar fields in place.
 */
export function buildConnectionContext(args: BuildContextArgs): ConnectionContext {
  const { app, options, instanceId, pluginId, onStatusChange } = args;

  const metricsApi = createMetrics();
  const { metrics, recordError, resetMetrics } = metricsApi;
  const state = createInitialState(app, options, instanceId);
  const { setStatus, appProxy } = createStatusHelper(args, state);

  // Placeholders for the helpers/services attached after `ctx` exists; helpers
  // close over `ctx` so they read the populated fields lazily at call time.
  const noopVoid = (): void => {};
  const ctx: ConnectionContext = {
    app,
    appProxy,
    options,
    instanceId,
    pluginId,
    onStatusChange,
    lifecycle: new Lifecycle(),
    metricsApi,
    metrics,
    recordError,
    resetMetrics,
    socketManager: new UdpSocketManager(),
    state,
    services: undefined as unknown as ConnectionServices,
    configHandlers: undefined as unknown as ConnectionConfigHandlers,
    setStatus,
    recentOutboundDeltas: new Map<string, number>(),
    cleanupDedupeMap: noopVoid,
    getV1Pipeline: undefined as unknown as ConnectionContext["getV1Pipeline"],
    scheduleReportOutputMessages: noopVoid,
    handlePingSuccess: noopVoid,
    handleClientSocketError: (err: NodeJS.ErrnoException) => handleClientSocketError(ctx, err),
    dedupeCleanupTimer: null,
    lastDupLogAt: -Infinity,
    reportPending: false,
    reportPendingCount: 0,
    v1Pipeline: null,
    socketRecoveryBackoffMs: SOCKET_RECOVERY_BASE_MS,
    startingSocketError: null,
    startFailure: null,
    fullStatusCascadeHandler: null
  };

  attachCoreHelpers(ctx);
  ctx.services = buildServices(ctx, new MetaCache());
  ctx.configHandlers = createConfigHandlers(ctx, ctx.services.scheduleDeltaTimer);
  ctx.state.rescheduleDeltaTimer = ctx.services.scheduleDeltaTimer;

  return ctx;
}
