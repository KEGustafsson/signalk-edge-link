"use strict";

import {
  validateConnectionConfig,
  sanitizeConnectionConfig,
  validateUniqueServerPorts,
  findConnectionIndexByInstanceId
} from "../connection-config";
import { validateRuntimeConfigBody, findDuplicateConnectionIds } from "./config-validation";
import { buildLinkHealth } from "./link-health";
import {
  fileTag,
  readRuntimeConfigFile,
  sendWriteProblem,
  wrap,
  writeRuntimeConfigFile
} from "./handler-utils";
import {
  sendAlertsState,
  sendPacketLossView,
  sendRetransmissionsView,
  sendBondingFailover
} from "./monitoring-views";
import { RouteRequest, RouteResponse, Router, RouteContext, InstanceBundle } from "./types";
import type { ConnectionConfig } from "../foundation/types";

function parsePositiveInt(raw: unknown): number | null {
  if (typeof raw !== "string" || !/^\d+$/.test(raw)) {
    return null;
  }
  const value = Number(raw);
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

/**
 * Registers multi-instance connection routes:
 *   /connections, /instances, /connections/:id/metrics, /connections/:id/network-metrics,
 *   /connections/:id/bonding, /connections/:id/congestion,
 *   /connections/:id/config/:filename, /connections/:id/monitoring/*,
 *   /connections/:id/bonding/failover
 *
 * @param router - Express router
 * @param ctx - Shared route context
 */
function register(router: Router, ctx: RouteContext): void {
  const {
    app,
    rateLimitMiddleware,
    requireJson,
    blockCrossSiteForm,
    instanceRegistry,
    getBundleById,
    getEffectiveNetworkQuality,
    getConfigFilePath,
    buildFullMetricsResponse,
    pluginRef,
    authorizeManagement,
    managementAuthMiddleware
  } = ctx;

  function sanitizeOptions(options: Record<string, unknown> | null | undefined) {
    if (!options || typeof options !== "object") {
      return {};
    }

    const out = { ...options };
    for (const key of ["secretKey", "managementApiToken"]) {
      if (Object.prototype.hasOwnProperty.call(out, key)) {
        out[key] = "[redacted]";
      }
    }
    return out;
  }

  function getCurrentConnectionsConfig(): ConnectionConfig[] {
    const options = pluginRef && pluginRef._currentOptions;
    if (options && Array.isArray(options.connections)) {
      return options.connections.map((c: ConnectionConfig) => ({ ...c }));
    }

    // `serverType: false` is the legacy boolean for client mode.
    if (options && options.serverType !== undefined) {
      return [{ ...options, name: String(options.name || "default") } as ConnectionConfig];
    }

    const all = instanceRegistry.getAll();
    return all.map(
      (b: InstanceBundle) => ({ ...(b.state.options || {}), name: b.name }) as ConnectionConfig
    );
  }

  async function restartWithConnections(
    res: RouteResponse,
    connections: ConnectionConfig[],
    successStatus: number = 200
  ) {
    if (!pluginRef || typeof pluginRef._restartPlugin !== "function") {
      return res.status(503).json({ error: "Runtime restart handler unavailable" });
    }
    if (!Array.isArray(connections) || connections.length === 0) {
      return res.status(400).json({ error: "At least one instance must remain configured" });
    }

    const sanitizedConnections = connections.map(
      (connection) => sanitizeConnectionConfig(connection) as ConnectionConfig
    );

    const currentOptions: Record<string, unknown> =
      pluginRef && pluginRef._currentOptions && typeof pluginRef._currentOptions === "object"
        ? (pluginRef._currentOptions as Record<string, unknown>)
        : {};
    const nextOptions = { ...currentOptions, connections: sanitizedConnections };

    await pluginRef._restartPlugin(nextOptions);
    pluginRef._currentOptions = nextOptions as typeof pluginRef._currentOptions;
    return res.status(successStatus).json({ success: true });
  }

  // Restart rejections carry configuration, filesystem, and transport detail
  // that must not reach management clients; keep it in the server log.
  function respondInstancesError(res: RouteResponse, err: unknown): void {
    app.error(`Instance route failed: ${err instanceof Error ? err.message : String(err)}`);
    if (!res.headersSent) {
      res.status(500).json({ error: "Internal server error" });
    }
  }
  router.get(
    "/connections",
    rateLimitMiddleware,
    managementAuthMiddleware("connections.list"),
    (req: RouteRequest, res: RouteResponse) => {
      try {
        const all = instanceRegistry.getAll();
        res.json(
          all.map((b: InstanceBundle) => ({
            id: b.id,
            name: b.name,
            type: b.state.isServerMode ? "server" : "client",
            port: b.state.options && b.state.options.udpPort,
            protocolVersion: b.state.options && b.state.options.protocolVersion,
            status: b.state.instanceStatus,
            healthy: b.state.isHealthy,
            readyToSend: b.state.readyToSend,
            ...(b.state.isServerMode ? {} : { address: b.state.options?.udpAddress }),
            health: buildLinkHealth(b, getEffectiveNetworkQuality(b.state, b.metricsApi.metrics))
          }))
        );
      } catch (err: unknown) {
        res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
      }
    }
  );

  // Alias for management tooling: keep shape close to the implementation plan
  // by exposing current status and a compact metrics summary.
  router.get("/instances", rateLimitMiddleware, (req: RouteRequest, res: RouteResponse) => {
    try {
      if (!authorizeManagement(req, res, "instances.list")) {
        return;
      }
      const all = instanceRegistry.getAll();
      const query = req.query || {};
      const stateFilter = typeof query.state === "string" ? query.state.trim() : "";
      const limitRaw = query.limit;
      const pageRaw = query.page;

      let limit: number | null = null;
      if (limitRaw !== undefined) {
        limit = parsePositiveInt(limitRaw);
        if (limit === null) {
          return res.status(400).json({ error: "limit must be a positive integer" });
        }
      }

      let page = 1;
      if (pageRaw !== undefined) {
        const parsedPage = parsePositiveInt(pageRaw);
        if (parsedPage === null) {
          return res.status(400).json({ error: "page must be a positive integer" });
        }
        page = parsedPage;
      }

      const mapped = all.map((b: InstanceBundle) => ({
        id: b.id,
        name: b.name,
        protocolVersion: b.state.options && b.state.options.protocolVersion,
        state: b.state.instanceStatus,
        currentLink: (() => {
          const bm = b.state.pipeline?.getBondingManager?.();
          return bm ? bm.getState().activeLink || "primary" : "primary";
        })(),
        metrics: {
          deltasSent: b.metricsApi.metrics.deltasSent,
          deltasReceived: b.metricsApi.metrics.deltasReceived,
          udpSendErrors: b.metricsApi.metrics.udpSendErrors,
          duplicatePackets: b.metricsApi.metrics.duplicatePackets || 0
        }
      }));

      const filtered = stateFilter
        ? mapped.filter(
            (item) => String(item.state || "").toLowerCase() === stateFilter.toLowerCase()
          )
        : mapped;

      if (limit === null) {
        return res.json(filtered);
      }

      const start = (page - 1) * limit;
      const pageItems = filtered.slice(start, start + limit);
      return res.json({
        items: pageItems,
        pagination: {
          page,
          limit,
          total: filtered.length,
          totalPages: Math.ceil(filtered.length / limit)
        }
      });
    } catch (err: unknown) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.get("/instances/:id", rateLimitMiddleware, (req: RouteRequest, res: RouteResponse) => {
    try {
      if (!authorizeManagement(req, res, "instances.show")) {
        return;
      }
      const bundle = getBundleById(req.params.id);
      if (!bundle) {
        return res.status(404).json({ error: `Instance '${req.params.id}' not found` });
      }

      const { state } = bundle;
      const { metrics } = bundle.metricsApi;
      const effectiveNetwork = getEffectiveNetworkQuality(state, metrics);
      const bondingManager =
        state.pipeline && state.pipeline.getBondingManager
          ? state.pipeline.getBondingManager()
          : null;

      res.json({
        id: bundle.id,
        name: bundle.name,
        mode: state.isServerMode ? "server" : "client",
        protocolVersion: state.options && state.options.protocolVersion,
        state: state.instanceStatus,
        readyToSend: state.readyToSend,
        currentLink: bondingManager ? bondingManager.getActiveLinkName() : "primary",
        network: {
          // A client's rtt and jitter are seed zeros before its first timed ACK.
          rtt: effectiveNetwork.hasQualityBasis ? effectiveNetwork.rtt : undefined,
          jitter: effectiveNetwork.hasQualityBasis ? effectiveNetwork.jitter : undefined,
          packetLoss: effectiveNetwork.packetLoss,
          retransmissions: effectiveNetwork.retransmissions,
          queueDepth: effectiveNetwork.queueDepth,
          dataSource: effectiveNetwork.dataSource
        },
        metrics: {
          deltasSent: metrics.deltasSent,
          deltasReceived: metrics.deltasReceived,
          udpSendErrors: metrics.udpSendErrors,
          duplicatePackets: metrics.duplicatePackets || 0
        },
        bonding: bondingManager ? bondingManager.getState() : { enabled: false },
        config: sanitizeOptions(state.options as Record<string, unknown> | null)
      });
    } catch (err: unknown) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.post(
    "/instances",
    rateLimitMiddleware,
    requireJson,
    async (req: RouteRequest, res: RouteResponse) => {
      try {
        if (!authorizeManagement(req, res, "instances.create")) {
          return;
        }
        const body = req.body || {};
        if (!body || typeof body !== "object" || Array.isArray(body)) {
          return res.status(400).json({ error: "Request body must be a JSON object" });
        }
        if (!body.name) {
          return res.status(400).json({ error: "Missing required field 'name'" });
        }

        const sanitized = sanitizeConnectionConfig(body) as ConnectionConfig;
        const validationError = validateConnectionConfig(sanitized);
        if (validationError) {
          return res.status(400).json({ error: validationError });
        }

        const connections = getCurrentConnectionsConfig();
        connections.push(sanitized);

        const duplicateIdError = findDuplicateConnectionIds(connections);
        if (duplicateIdError) {
          return res.status(400).json({ error: duplicateIdError });
        }

        const portError = validateUniqueServerPorts(connections);
        if (portError) {
          return res.status(400).json({ error: portError });
        }

        return await restartWithConnections(res, connections, 201);
      } catch (err: unknown) {
        respondInstancesError(res, err);
      }
    }
  );

  router.put(
    "/instances/:id",
    rateLimitMiddleware,
    requireJson,
    async (req: RouteRequest, res: RouteResponse) => {
      try {
        if (!authorizeManagement(req, res, "instances.update")) {
          return;
        }
        const bundle = getBundleById(req.params.id);
        if (!bundle) {
          return res.status(404).json({ error: `Instance '${req.params.id}' not found` });
        }

        const patch = req.body || {};
        if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
          return res.status(400).json({ error: "Request body must be a JSON object" });
        }

        const patchKeys = Object.keys(patch);
        if (patchKeys.length === 0) {
          return res
            .status(400)
            .json({ error: "Request body must include at least one field to update" });
        }

        const connections = getCurrentConnectionsConfig();
        const idx = findConnectionIndexByInstanceId(connections, req.params.id);
        if (idx === -1) {
          return res
            .status(404)
            .json({ error: `Configuration for instance '${req.params.id}' not found` });
        }

        const immutable = new Set(["serverType", "udpPort", "secretKey"]);
        const mutableAllowed = new Set([
          "name",
          "protocolVersion",
          "useMsgpack",
          "usePathDictionary",
          "enableNotifications",
          "udpAddress",
          "helloMessageSender",
          "reliability",
          "congestionControl",
          "bonding",
          "alertThresholds"
        ]);

        for (const key of patchKeys) {
          if (immutable.has(key)) {
            return res
              .status(400)
              .json({ error: `Field '${key}' is not updatable via /instances/:id` });
          }
          if (!mutableAllowed.has(key)) {
            return res
              .status(400)
              .json({ error: `Field '${key}' is not supported for /instances/:id updates` });
          }
        }

        const mergedConnection = { ...connections[idx], ...patch };
        const sanitizedConnection = sanitizeConnectionConfig(mergedConnection) as ConnectionConfig;
        const validationError = validateConnectionConfig(sanitizedConnection);
        if (validationError) {
          return res.status(400).json({ error: validationError });
        }

        connections[idx] = sanitizedConnection;

        const portError = validateUniqueServerPorts(connections);
        if (portError) {
          return res.status(400).json({ error: portError });
        }

        return await restartWithConnections(res, connections, 200);
      } catch (err: unknown) {
        respondInstancesError(res, err);
      }
    }
  );

  router.delete(
    "/instances/:id",
    rateLimitMiddleware,
    async (req: RouteRequest, res: RouteResponse) => {
      try {
        if (!authorizeManagement(req, res, "instances.delete")) {
          return;
        }
        const bundle = getBundleById(req.params.id);
        if (!bundle) {
          return res.status(404).json({ error: `Instance '${req.params.id}' not found` });
        }

        const connections = getCurrentConnectionsConfig();
        const idx = findConnectionIndexByInstanceId(connections, req.params.id);
        if (idx === -1) {
          return res
            .status(404)
            .json({ error: `Configuration for instance '${req.params.id}' not found` });
        }
        const next = [...connections.slice(0, idx), ...connections.slice(idx + 1)];
        return await restartWithConnections(res, next, 200);
      } catch (err: unknown) {
        respondInstancesError(res, err);
      }
    }
  );

  router.get(
    "/connections/:id/metrics",
    rateLimitMiddleware,
    managementAuthMiddleware("connection-monitoring.read"),
    wrap((req, res) => {
      const bundle = getBundleById(req.params.id);
      if (!bundle) {
        return res.status(404).json({ error: `Connection '${req.params.id}' not found` });
      }
      const data = buildFullMetricsResponse(bundle);
      data.instanceId = req.params.id;
      res.json(data);
    }, app)
  );

  router.get(
    "/connections/:id/network-metrics",
    rateLimitMiddleware,
    managementAuthMiddleware("connection-monitoring.read"),
    (req: RouteRequest, res: RouteResponse) => {
      const bundle = getBundleById(req.params.id);
      if (!bundle) {
        return res.status(404).json({ error: `Connection '${req.params.id}' not found` });
      }
      const { state } = bundle;
      const { metrics } = bundle.metricsApi;
      const effectiveNetwork = getEffectiveNetworkQuality(state, metrics);
      res.json({
        instanceId: req.params.id,
        ...effectiveNetwork,
        rtt: effectiveNetwork.hasQualityBasis ? effectiveNetwork.rtt : undefined,
        jitter: effectiveNetwork.hasQualityBasis ? effectiveNetwork.jitter : undefined,
        timestamp: Date.now()
      });
    }
  );

  router.get(
    "/connections/:id/bonding",
    rateLimitMiddleware,
    managementAuthMiddleware("connection-bonding.read"),
    (req: RouteRequest, res: RouteResponse) => {
      const bundle = getBundleById(req.params.id);
      if (!bundle) {
        return res.status(404).json({ error: `Connection '${req.params.id}' not found` });
      }
      const { state } = bundle;
      if (state.isServerMode) {
        return res.status(404).json({ error: "Not available in server mode" });
      }
      if (!state.pipeline || !state.pipeline.getBondingManager) {
        return res.json({ enabled: false });
      }
      const bonding = state.pipeline.getBondingManager();
      res.json(bonding ? bonding.getState() : { enabled: false });
    }
  );

  router.get(
    "/connections/:id/congestion",
    rateLimitMiddleware,
    managementAuthMiddleware("connection-monitoring.read"),
    (req: RouteRequest, res: RouteResponse) => {
      const bundle = getBundleById(req.params.id);
      if (!bundle) {
        return res.status(404).json({ error: `Connection '${req.params.id}' not found` });
      }
      const { state } = bundle;
      if (state.isServerMode) {
        return res.status(404).json({ error: "Not available in server mode" });
      }
      if (!state.pipeline || !state.pipeline.getCongestionControl) {
        return res.status(503).json({ error: "Congestion control not initialized" });
      }
      res.json(state.pipeline.getCongestionControl().getState());
    }
  );

  router.get(
    "/connections/:id/config/:filename",
    rateLimitMiddleware,
    managementAuthMiddleware("connection-config.read"),
    async (req: RouteRequest, res: RouteResponse) => {
      const bundle = getBundleById(req.params.id);
      if (!bundle) {
        return res.status(404).json({ error: `Connection '${req.params.id}' not found` });
      }
      const { state } = bundle;
      if (state.isServerMode) {
        return res.status(404).json({ error: "Not available in server mode" });
      }
      try {
        const filePath = getConfigFilePath(state, req.params.filename);
        if (!filePath) {
          return res.status(400).json({ error: "Invalid filename" });
        }
        const config = await readRuntimeConfigFile(filePath);
        res.set("ETag", fileTag(filePath, config));
        res.contentType("application/json").send(JSON.stringify(config));
      } catch (err: unknown) {
        const detail = err instanceof Error ? err.message : String(err);
        if (app?.error)
          app.error(`[connection-config.read] ${req.params.id}/${req.params.filename}: ${detail}`);
        res.status(500).json({ error: "Failed to read configuration file" });
      }
    }
  );

  router.post(
    "/connections/:id/config/:filename",
    rateLimitMiddleware,
    managementAuthMiddleware("connection-config.update"),
    requireJson,
    async (req: RouteRequest, res: RouteResponse) => {
      const bundle = getBundleById(req.params.id);
      if (!bundle) {
        return res.status(404).json({ error: `Connection '${req.params.id}' not found` });
      }
      const { state } = bundle;
      if (state.isServerMode) {
        return res.status(404).json({ error: "Not available in server mode" });
      }
      try {
        const filePath = getConfigFilePath(state, req.params.filename);
        if (!filePath) {
          return res.status(400).json({ error: "Invalid filename" });
        }
        const validationError = validateRuntimeConfigBody(req.params.filename, req.body);
        if (validationError) {
          return res.status(400).json({ error: validationError });
        }
        const findConnection = () => getBundleById(req.params.id);
        const result = await writeRuntimeConfigFile(
          ctx,
          { name: req.params.filename, path: filePath, findConnection },
          req
        );
        if ("problem" in result) return sendWriteProblem(res, result.problem);
        res.set("ETag", fileTag(filePath, req.body));
        return res.status(200).json({ success: true, applied: result.applied });
      } catch (err: unknown) {
        const detail = err instanceof Error ? err.message : String(err);
        if (app?.error)
          app.error(
            `[connection-config.update] ${req.params.id}/${req.params.filename}: ${detail}`
          );
        res.status(500).json({ error: "Failed to save configuration file" });
      }
    }
  );

  /** Resolve the addressed bundle's state, or send the 404 and return null. */
  function resolveConnectionState(req: RouteRequest, res: RouteResponse) {
    const bundle = getBundleById(req.params.id);
    if (!bundle) {
      res.status(404).json({ error: `Connection '${req.params.id}' not found` });
      return null;
    }
    return bundle.state;
  }

  router.get(
    "/connections/:id/monitoring/alerts",
    rateLimitMiddleware,
    managementAuthMiddleware("connection-monitoring.read"),
    wrap((req, res) => {
      const state = resolveConnectionState(req, res);
      if (state) sendAlertsState(state, res);
    }, app)
  );

  router.get(
    "/connections/:id/monitoring/packet-loss",
    rateLimitMiddleware,
    managementAuthMiddleware("connection-monitoring.read"),
    wrap((req, res) => {
      const state = resolveConnectionState(req, res);
      if (state) sendPacketLossView(state, res);
    }, app)
  );

  router.get(
    "/connections/:id/monitoring/retransmissions",
    rateLimitMiddleware,
    managementAuthMiddleware("connection-monitoring.read"),
    wrap((req, res) => {
      const state = resolveConnectionState(req, res);
      if (state) sendRetransmissionsView(state, req, res);
    }, app)
  );

  router.post(
    "/connections/:id/bonding/failover",
    rateLimitMiddleware,
    blockCrossSiteForm,
    managementAuthMiddleware("connection-bonding.failover"),
    wrap((req, res) => {
      const state = resolveConnectionState(req, res);
      if (!state) return;
      if (state.isServerMode) {
        return res.status(404).json({ error: "Not available in server mode" });
      }
      sendBondingFailover(state, res);
    }, app)
  );
}

export { register };
