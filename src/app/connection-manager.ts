"use strict";

/**
 * Connection manager (L4 application layer).
 *
 * Owns the instance registry, validation, port-collision detection, ordered
 * server-then-client startup, cascade-stop on failure, and plugin-level status
 * aggregation. Extracted from the index.ts plugin entry-point.
 *
 * @module app/connection-manager
 */

import type { ConnectionApi } from "./connection";
import type { SignalKApp } from "../foundation/types";
import type { InstanceRegistry } from "../foundation/types/instance";
import {
  start as startManager,
  safeStopInstance,
  cancelStartRetries,
  type ManagerContext
} from "./connection-manager/start";

export type { ConnectionApi };

/** Constructor arguments for `createConnectionManager`. */
export interface ConnectionManagerOptions {
  /** SignalK application handle (logging, subscriptions, delta emission). */
  app: SignalKApp;
  /** Plugin identifier, used when emitting deltas via `app.handleMessage`. */
  pluginId: string;
  /** Callback to update the plugin status bar message. */
  setStatus: (msg: string) => void;
  /** Callback to report a plugin-level error state (`setPluginError`).
   *  Optional for back-compat; falls back to `setStatus`. */
  setError?: (msg: string) => void;
}

/** Manages the full set of running connections for the plugin lifetime. */
export interface ConnectionManager {
  /** Start all connections from the given options payload. */
  start(options: Record<string, unknown>): Promise<void>;
  /** Stop all running connections. */
  stop(): void;
  /** The instance registry (for route handlers). */
  readonly registry: InstanceRegistry;
}

// ── Factory ───────────────────────────────────────────────────────────────────

/**
 * Create the plugin-level connection manager.
 *
 * Parses options, validates configurations, starts connections in
 * server-before-client order, and exposes an `InstanceRegistry` for
 * route handlers. Call `start()` on each plugin start and `stop()` on
 * plugin stop.
 */
export function createConnectionManager({
  app,
  pluginId,
  setStatus,
  setError = setStatus
}: ConnectionManagerOptions): ConnectionManager {
  const instances = new Map<string, ConnectionApi>();

  const toView = (inst: ConnectionApi) => ({
    id: inst.getId(),
    name: inst.getName(),
    state: inst.getState(),
    metricsApi: inst.getMetricsApi(),
    reloadRuntimeFile: (filename: string, content?: unknown) =>
      inst.reloadRuntimeFile(filename, content)
  });

  // ── Registry ──────────────────────────────────────────────────────────────
  const registry: InstanceRegistry = {
    get(id: string) {
      const inst = instances.get(id);
      return inst ? toView(inst) : null;
    },
    getFirst() {
      const first = instances.values().next().value;
      return first ? toView(first) : null;
    },
    getAll() {
      return [...instances.values()].map(toView);
    }
  };

  // ── Status aggregation ────────────────────────────────────────────────────
  function updateAggregatedStatus(): void {
    // Each instance stop() reports "Stopped"; aggregating those mid-teardown
    // raised a plugin error ("0/1 active — c1: Stopped") on every plugin stop
    // and config save.
    if (ctx.tearingDown) return;
    const all = [...instances.values()];
    if (all.length === 0) {
      setStatus("No connection is set up yet");
      return;
    }
    const healthy = all.filter((inst) => inst.getStatus().healthy).length;
    if (healthy === all.length) {
      setStatus(all.length === 1 ? all[0].getStatus().text : `${all.length} connections active`);
    } else {
      const details = all
        .filter((inst) => !inst.getStatus().healthy)
        .map((inst) => `${inst.getName()}: ${inst.getStatus().text}`)
        .join("; ");
      const summary = `${healthy}/${all.length} active — ${details}`;
      // With every connection down, surface the plugin-level error state so
      // the server UI shows the plugin as errored rather than merely "active".
      if (healthy === 0) {
        setError(summary);
      } else {
        setStatus(summary);
      }
    }
  }

  const ctx: ManagerContext = {
    app,
    pluginId,
    setStatus,
    setError,
    instances,
    updateAggregatedStatus,
    startGeneration: 0,
    startRetryTimers: new Set(),
    tearingDown: false
  };

  // ── stop ──────────────────────────────────────────────────────────────────
  function stop(): void {
    // Invalidate any start() still in flight so it cannot go on to start
    // instances into a registry we are about to clear.
    ctx.startGeneration++;
    cancelStartRetries(ctx);
    ctx.tearingDown = true;
    try {
      for (const inst of instances.values()) safeStopInstance(ctx, inst);
    } finally {
      ctx.tearingDown = false;
    }
    instances.clear();
    setStatus("Stopped");
  }

  return {
    start: (options: Record<string, unknown>) => startManager(ctx, options),
    stop,
    registry
  };
}
