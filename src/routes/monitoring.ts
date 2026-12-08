import { findConnectionIndexByInstanceId, validateAlertThresholds } from "../connection-config";
import { wrap } from "./handler-utils";
import { sendAlertsState, sendPacketLossView, sendRetransmissionsView } from "./monitoring-views";
import { RouteRequest, RouteResponse, Router, RouteContext, InstanceBundle } from "./types";
import type { ConnectionConfig } from "../foundation/types";

/**
 * Registers monitoring and capture routes:
 *   /monitoring/packet-loss, /monitoring/path-latency, /monitoring/retransmissions,
 *   /monitoring/alerts (GET+POST), /monitoring/inspector, /monitoring/simulation,
 *   /capture, /capture/start, /capture/stop, /capture/clear, /capture/export
 *
 * @param router - Express router
 * @param ctx - Shared route context
 */
function register(router: Router, ctx: RouteContext): () => void {
  const {
    app,
    rateLimitMiddleware,
    requireJson,
    blockCrossSiteForm,
    getFirstBundle,
    managementAuthMiddleware,
    pluginRef
  } = ctx;
  const pendingAlertThresholdSaves = new Map<
    string,
    {
      bundle: InstanceBundle;
      thresholds: Record<string, unknown>;
      timer: ReturnType<typeof setTimeout>;
    }
  >();

  function getPersistedConfigConnections(
    configuration: Record<string, unknown>,
    bundle: InstanceBundle
  ): { usesConnectionsArray: boolean; connections: Record<string, unknown>[] } {
    if (Array.isArray(configuration.connections)) {
      return {
        usesConnectionsArray: true,
        connections: configuration.connections.map((connection: unknown) => ({
          ...(connection as object)
        }))
      };
    }

    // `serverType: false` is the legacy boolean for client mode.
    if (
      configuration &&
      typeof configuration === "object" &&
      configuration.serverType !== undefined
    ) {
      return {
        usesConnectionsArray: false,
        connections: [{ ...configuration, name: configuration.name || bundle.name || "default" }]
      };
    }

    return {
      usesConnectionsArray: false,
      connections: []
    };
  }

  // Single source of truth for the alert-metric contract: both the
  // route input-validation path (POST /alerts/thresholds) and the
  // persistence-sanitization path filter through this exact list.
  // Without sharing, the two could diverge and the route would either
  // reject metrics that persistence supports or accept metrics that
  // persistence silently drops on save.
  const ALERT_METRIC_ALLOWLIST = [
    "rtt",
    "packetLoss",
    "retransmitRate",
    "jitter",
    "queueDepth"
  ] as const;
  function sanitizeThresholdsForPersistence(
    thresholds: Record<string, unknown>
  ): Record<string, { warning?: number; critical?: number }> {
    const out: Record<string, { warning?: number; critical?: number }> = {};
    for (const metric of ALERT_METRIC_ALLOWLIST) {
      const value = thresholds[metric];
      if (!value || typeof value !== "object") {
        continue;
      }
      const entry: { warning?: number; critical?: number } = {};
      const candidate = value as Record<string, unknown>;
      if (typeof candidate.warning === "number" && Number.isFinite(candidate.warning)) {
        entry.warning = candidate.warning;
      }
      if (typeof candidate.critical === "number" && Number.isFinite(candidate.critical)) {
        entry.critical = candidate.critical;
      }
      if (Object.keys(entry).length > 0) {
        out[metric] = entry;
      }
    }
    return out;
  }

  function persistAlertThresholds(
    bundle: InstanceBundle,
    thresholdsRaw: Record<string, unknown>
  ): void {
    if (
      typeof app.readPluginOptions !== "function" ||
      typeof app.savePluginOptions !== "function"
    ) {
      return;
    }

    const thresholds = sanitizeThresholdsForPersistence(thresholdsRaw);

    try {
      const pluginOptions = (app.readPluginOptions() || {}) as Record<string, unknown>;
      const currentConfig = (pluginOptions.configuration || {}) as Record<string, unknown>;
      const persisted = getPersistedConfigConnections(currentConfig, bundle);
      let nextConfig: Record<string, unknown> | null = null;

      if (persisted.connections.length > 0) {
        let index = findConnectionIndexByInstanceId(persisted.connections, bundle.id);
        if (index === -1 && persisted.connections.length === 1) {
          index = 0;
        }

        if (index !== -1) {
          const nextConnections = persisted.connections.map((connection) => ({
            ...connection
          }));
          nextConnections[index] = {
            ...nextConnections[index],
            alertThresholds: {
              ...(nextConnections[index].alertThresholds || {}),
              ...thresholds
            }
          };

          nextConfig = persisted.usesConnectionsArray
            ? { ...currentConfig, connections: nextConnections }
            : { ...nextConnections[0] };

          if (pluginRef && pluginRef._currentOptions) {
            if (persisted.usesConnectionsArray) {
              pluginRef._currentOptions = {
                ...pluginRef._currentOptions,
                connections: nextConnections as unknown as ConnectionConfig[]
              };
            } else {
              pluginRef._currentOptions = {
                ...pluginRef._currentOptions,
                ...nextConnections[0]
              };
            }
          }
        }
      }

      if (!nextConfig && persisted.connections.length > 0) {
        // The connection was renamed or removed since the update was queued;
        // a top-level key would apply to no connection.
        app.error(
          `Alert thresholds for '${bundle.id}' not persisted: no stored connection matches it`
        );
        return;
      }

      if (!nextConfig) {
        // Fallback for fresh or partially-migrated configs that lack connections/serverType:
        // persist thresholds at the top level of configuration so they survive restart.
        nextConfig = {
          ...currentConfig,
          alertThresholds: {
            ...((currentConfig.alertThresholds as Record<string, unknown>) || {}),
            ...thresholds
          }
        };
      }

      app.savePluginOptions(nextConfig, (saveErr: unknown) => {
        if (saveErr) {
          app.error(
            `Failed to persist alert thresholds: ${saveErr instanceof Error ? saveErr.message : String(saveErr)}`
          );
        }
      });
    } catch (persistErr: unknown) {
      app.error(
        `Failed to persist alert thresholds: ${persistErr instanceof Error ? persistErr.message : String(persistErr)}`
      );
    }
  }

  function updateCurrentOptionsAlertThresholds(
    bundle: InstanceBundle,
    thresholds: Record<string, unknown>
  ): void {
    if (!pluginRef || !pluginRef._currentOptions) {
      return;
    }

    const currentOptions = pluginRef._currentOptions as Record<string, unknown>;
    if (Array.isArray(currentOptions.connections)) {
      const nextConnections: Record<string, unknown>[] = currentOptions.connections.map(
        (connection: unknown) => ({
          ...(connection as Record<string, unknown>)
        })
      );
      let index = findConnectionIndexByInstanceId(nextConnections, bundle.id);
      if (index === -1 && nextConnections.length === 1) {
        index = 0;
      }
      if (index === -1) {
        return;
      }

      nextConnections[index] = {
        ...nextConnections[index],
        alertThresholds: {
          ...(nextConnections[index].alertThresholds || {}),
          ...thresholds
        }
      };
      pluginRef._currentOptions = {
        ...pluginRef._currentOptions,
        connections: nextConnections as unknown as ConnectionConfig[]
      };
      return;
    }

    if (currentOptions.serverType !== undefined) {
      pluginRef._currentOptions = {
        ...pluginRef._currentOptions,
        alertThresholds: {
          ...(currentOptions.alertThresholds || {}),
          ...thresholds
        }
      };
    }
  }

  function scheduleAlertThresholdPersistence(
    bundle: InstanceBundle,
    thresholds: Record<string, unknown>
  ): void {
    updateCurrentOptionsAlertThresholds(bundle, thresholds);

    const key = String(bundle.id || bundle.name || "default");
    const pending = pendingAlertThresholdSaves.get(key);
    if (pending) {
      pending.bundle = bundle;
      pending.thresholds = {
        ...pending.thresholds,
        ...thresholds
      };
      return;
    }

    const timer = setTimeout(() => {
      const latest = pendingAlertThresholdSaves.get(key);
      if (!latest) {
        return;
      }
      pendingAlertThresholdSaves.delete(key);
      persistAlertThresholds(latest.bundle, latest.thresholds);
    }, 1000);
    if (typeof timer.unref === "function") {
      timer.unref();
    }

    pendingAlertThresholdSaves.set(key, {
      bundle,
      thresholds: { ...thresholds },
      timer
    });
  }

  router.get(
    "/monitoring/packet-loss",
    rateLimitMiddleware,
    managementAuthMiddleware("monitoring.read"),
    wrap((req, res) => {
      const bundle = getFirstBundle();
      if (!bundle) {
        return res.status(503).json({ error: "Plugin not started" });
      }
      sendPacketLossView(bundle.state, res);
    }, app)
  );

  router.get(
    "/monitoring/path-latency",
    rateLimitMiddleware,
    managementAuthMiddleware("monitoring.read"),
    (req: RouteRequest, res: RouteResponse) => {
      try {
        const bundle = getFirstBundle();
        if (!bundle) {
          return res.status(503).json({ error: "Plugin not started" });
        }
        const { state } = bundle;
        if (!state.monitoring || !state.monitoring.pathLatencyTracker) {
          return res.json({ paths: [] });
        }
        const topN = Math.min(Math.max(1, parseInt(String(req.query.limit ?? ""), 10) || 20), 1000);
        res.json({
          paths: state.monitoring.pathLatencyTracker.getAllStats(topN)
        });
      } catch (err: unknown) {
        res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
      }
    }
  );

  router.get(
    "/monitoring/retransmissions",
    rateLimitMiddleware,
    managementAuthMiddleware("monitoring.read"),
    wrap((req, res) => {
      const bundle = getFirstBundle();
      if (!bundle) {
        return res.status(503).json({ error: "Plugin not started" });
      }
      sendRetransmissionsView(bundle.state, req, res);
    }, app)
  );

  router.get(
    "/monitoring/alerts",
    rateLimitMiddleware,
    managementAuthMiddleware("monitoring.alerts.read"),
    wrap((req, res) => {
      const bundle = getFirstBundle();
      if (!bundle) {
        return res.status(503).json({ error: "Plugin not started" });
      }
      sendAlertsState(bundle.state, res);
    }, app)
  );

  router.post(
    "/monitoring/alerts",
    rateLimitMiddleware,
    managementAuthMiddleware("monitoring.alerts.update"),
    requireJson,
    (req: RouteRequest, res: RouteResponse) => {
      try {
        const bundle = getFirstBundle();
        if (!bundle) {
          return res.status(503).json({ error: "Plugin not started" });
        }
        const { state } = bundle;
        if (!state.monitoring || !state.monitoring.alertManager) {
          return res.status(503).json({ error: "Alert manager not initialized" });
        }

        const metric: unknown = req.body["metric"];
        const warning = req.body["warning"];
        const critical = req.body["critical"];
        if (typeof metric !== "string" || !metric) {
          return res.status(400).json({ error: "metric is required" });
        }
        if (!(ALERT_METRIC_ALLOWLIST as readonly string[]).includes(metric)) {
          return res
            .status(400)
            .json({ error: `metric must be one of: ${ALERT_METRIC_ALLOWLIST.join(", ")}` });
        }

        const update: { warning?: number; critical?: number } = {};
        if (warning !== undefined) {
          if (typeof warning !== "number" || !Number.isFinite(warning)) {
            return res.status(400).json({ error: "warning must be a finite number" });
          }
          update.warning = warning;
        }
        if (critical !== undefined) {
          if (typeof critical !== "number" || !Number.isFinite(critical)) {
            return res.status(400).json({ error: "critical must be a finite number" });
          }
          update.critical = critical;
        }
        if (Object.keys(update).length === 0) {
          return res.status(400).json({ error: "At least one of warning or critical is required" });
        }

        const existingThreshold =
          (
            state.monitoring.alertManager.thresholds as Record<
              string,
              { warning?: number; critical?: number } | undefined
            >
          )[metric] || {};
        const effectiveWarning =
          update.warning !== undefined ? update.warning : existingThreshold.warning;
        const effectiveCritical =
          update.critical !== undefined ? update.critical : existingThreshold.critical;
        if (
          effectiveWarning !== undefined &&
          effectiveCritical !== undefined &&
          effectiveWarning > effectiveCritical
        ) {
          return res.status(400).json({ error: "warning must be less than or equal to critical" });
        }
        // Same ranges as connection validation, which would otherwise reject
        // the persisted value at the next start and start no connection.
        const rangeError = validateAlertThresholds({
          [metric]: { warning: effectiveWarning, critical: effectiveCritical }
        });
        if (rangeError) {
          return res.status(400).json({ error: rangeError });
        }

        state.monitoring.alertManager.setThreshold(metric, update);

        if (state.options) {
          if (!state.options.alertThresholds || typeof state.options.alertThresholds !== "object") {
            state.options.alertThresholds = {};
          }
          (state.options.alertThresholds as Record<string, unknown>)[metric] = {
            ...((state.options.alertThresholds as Record<string, unknown>)[metric] || {}),
            ...update
          };
        }

        scheduleAlertThresholdPersistence(
          bundle,
          ((state.options && state.options.alertThresholds) || {}) as Record<string, unknown>
        );

        res.json({
          success: true,
          thresholds: state.monitoring.alertManager.getState().thresholds
        });
      } catch (err: unknown) {
        res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
      }
    }
  );

  // Packet capture routes
  router.get(
    "/capture",
    rateLimitMiddleware,
    managementAuthMiddleware("capture.read"),
    (req: RouteRequest, res: RouteResponse) => {
      try {
        const bundle = getFirstBundle();
        if (!bundle) {
          return res.status(503).json({ error: "Plugin not started" });
        }
        const { state } = bundle;
        if (!state.monitoring || !state.monitoring.packetCapture) {
          return res.json({ enabled: false, captured: 0, dropped: 0, buffered: 0 });
        }
        res.json(state.monitoring.packetCapture.getStats());
      } catch (err: unknown) {
        res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
      }
    }
  );

  router.post(
    "/capture/start",
    rateLimitMiddleware,
    blockCrossSiteForm,
    managementAuthMiddleware("capture.update"),
    (req: RouteRequest, res: RouteResponse) => {
      try {
        const bundle = getFirstBundle();
        if (!bundle) {
          return res.status(503).json({ error: "Plugin not started" });
        }
        const { state } = bundle;
        if (!state.monitoring || !state.monitoring.packetCapture) {
          return res.status(503).json({ error: "Packet capture not initialized" });
        }
        state.monitoring.packetCapture.start();
        res.json({ success: true, enabled: true });
      } catch (err: unknown) {
        res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
      }
    }
  );

  router.post(
    "/capture/stop",
    rateLimitMiddleware,
    blockCrossSiteForm,
    managementAuthMiddleware("capture.update"),
    (req: RouteRequest, res: RouteResponse) => {
      try {
        const bundle = getFirstBundle();
        if (!bundle) {
          return res.status(503).json({ error: "Plugin not started" });
        }
        const { state } = bundle;
        if (!state.monitoring || !state.monitoring.packetCapture) {
          return res.status(503).json({ error: "Packet capture not initialized" });
        }
        state.monitoring.packetCapture.stop();
        res.json({ success: true, enabled: false });
      } catch (err: unknown) {
        res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
      }
    }
  );

  router.post(
    "/capture/clear",
    rateLimitMiddleware,
    blockCrossSiteForm,
    managementAuthMiddleware("capture.update"),
    (req: RouteRequest, res: RouteResponse) => {
      try {
        const bundle = getFirstBundle();
        if (!bundle) {
          return res.status(503).json({ error: "Plugin not started" });
        }
        const { state } = bundle;
        if (!state.monitoring || !state.monitoring.packetCapture) {
          return res.status(503).json({ error: "Packet capture not initialized" });
        }
        // Drops the buffered packets (sensitive data) without changing
        // whether capture is running.
        state.monitoring.packetCapture.clear();
        res.json({ success: true, ...(state.monitoring.packetCapture.getStats() as object) });
      } catch (err: unknown) {
        res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
      }
    }
  );

  router.get(
    "/capture/export",
    rateLimitMiddleware,
    managementAuthMiddleware("capture.export"),
    (req: RouteRequest, res: RouteResponse) => {
      try {
        const bundle = getFirstBundle();
        if (!bundle) {
          return res.status(503).json({ error: "Plugin not started" });
        }
        const { state } = bundle;
        if (!state.monitoring || !state.monitoring.packetCapture) {
          return res.status(503).json({ error: "Packet capture not initialized" });
        }
        const pcapBuffer = state.monitoring.packetCapture.exportPcap();
        res.set("Content-Type", "application/vnd.tcpdump.pcap");
        res.set(
          "Content-Disposition",
          `attachment; filename="edge-link-capture-${Date.now()}.pcap"`
        );
        res.send(pcapBuffer);
      } catch (err: unknown) {
        res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
      }
    }
  );

  router.get(
    "/monitoring/inspector",
    rateLimitMiddleware,
    managementAuthMiddleware("monitoring.inspector.read"),
    (req: RouteRequest, res: RouteResponse) => {
      try {
        const bundle = getFirstBundle();
        if (!bundle) {
          return res.status(503).json({ error: "Plugin not started" });
        }
        const { state } = bundle;
        if (!state.monitoring || !state.monitoring.packetInspector) {
          return res.json({ enabled: false, packetsInspected: 0, clientsConnected: 0 });
        }
        res.json(state.monitoring.packetInspector.getStats());
      } catch (err: unknown) {
        res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
      }
    }
  );

  router.get(
    "/monitoring/simulation",
    rateLimitMiddleware,
    managementAuthMiddleware("monitoring.simulation.read"),
    (req: RouteRequest, res: RouteResponse) => {
      try {
        const bundle = getFirstBundle();
        if (!bundle) {
          return res.status(503).json({ error: "Plugin not started" });
        }
        // Network simulator is not currently implemented; endpoint kept for
        // API compatibility and future use.
        res.json({ enabled: false });
      } catch (err: unknown) {
        res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
      }
    }
  );

  return function cleanup(): void {
    for (const entry of pendingAlertThresholdSaves.values()) {
      clearTimeout(entry.timer);
      // Flush any buffered threshold updates so they aren't lost on shutdown.
      persistAlertThresholds(entry.bundle, entry.thresholds);
    }
    pendingAlertThresholdSaves.clear();
  };
}

export { register };
