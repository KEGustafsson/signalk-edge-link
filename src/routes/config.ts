"use strict";

import crypto from "node:crypto";
import { getAllPaths, PATH_CATEGORIES } from "../codec/path-dictionary";
import { CURRENT_CONFIG_SCHEMA_VERSION } from "../foundation/constants";
import { RouteRequest, RouteResponse, Router, RouteContext, RouteHandler } from "./types";
import type { ConnectionConfig } from "../foundation/types";
import {
  validateConnectionConfig,
  sanitizeConnectionConfig,
  validateUniqueServerPorts,
  normalizeServerType
} from "../connection-config";
import { validateRuntimeConfigBody, findDuplicateConnectionIds } from "./config-validation";
import {
  fileTag,
  readRuntimeConfigFile,
  sendWriteProblem,
  wrap,
  writeRuntimeConfigFile
} from "./handler-utils";

/**
 * True when SIGNALK_EDGE_LINK_MANAGEMENT_TOKEN is set, so it overrides the
 * saved managementApiToken (same rule as getManagementToken in routes.ts).
 * Tells the panel not to switch the browser to a token the server will not
 * enforce. Only whether it is set, never its value.
 */
function managementTokenFromEnvironment(): boolean {
  const fromEnv = process.env.SIGNALK_EDGE_LINK_MANAGEMENT_TOKEN;
  return typeof fromEnv === "string" && fromEnv.trim() !== "";
}

/**
 * Registers config routes: /paths, /plugin-config (GET+POST), /plugin-schema,
 * /config/:filename (GET+POST)
 *
 * @param router - Express router
 * @param ctx - Shared route context
 */
function register(router: Router, ctx: RouteContext): void {
  const {
    app,
    rateLimitMiddleware,
    requireJson,
    pluginRef,
    getFirstBundle,
    getFirstClientBundle,
    getConfigFilePath,
    managementAuthMiddleware
  } = ctx;
  const REDACTED_SECRET = "[redacted]";

  // Field names whose values should never appear in API responses.
  const SENSITIVE_FIELDS = new Set(["secretKey", "managementApiToken"]);

  function redactSecretKeys(value: unknown): unknown {
    if (Array.isArray(value)) {
      return value.map((entry) => redactSecretKeys(entry));
    }

    if (!value || typeof value !== "object") {
      return value;
    }

    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      out[key] = SENSITIVE_FIELDS.has(key) ? REDACTED_SECRET : redactSecretKeys(entry);
    }
    return out;
  }

  function getPersistedConfiguration() {
    const options =
      (typeof app.readPluginOptions === "function" ? app.readPluginOptions() : {}) || {};
    return options.configuration || {};
  }

  /** Nothing was ever saved, and nobody has used the switch "Enabled" of Signal K. */
  function isNewInstall(): boolean {
    const options = typeof app.readPluginOptions === "function" ? app.readPluginOptions() : null;
    return !!options && options.enabled === undefined && options.configuration === undefined;
  }

  function getPersistedConnections(config: Record<string, unknown>): Record<string, unknown>[] {
    if (Array.isArray(config.connections)) {
      return config.connections.map((connection: unknown) => ({
        ...(connection as Record<string, unknown>)
      }));
    }

    // `serverType: false` is the legacy boolean for client mode.
    if (config && typeof config === "object" && config.serverType !== undefined) {
      return [{ ...config }];
    }

    return [];
  }

  /**
   * Stable, collision-resistant identifier for a newly-saved connection.
   *
   * Mirrors the web panel's format so IDs from either origin look the same.
   */
  function generateConnectionId(): string {
    return `skel-${Date.now().toString(36)}-${crypto.randomBytes(4).toString("hex")}`;
  }

  function normalizeConnectionId(value: unknown): string | null {
    if (typeof value !== "string") {
      return null;
    }

    const trimmed = value.trim();
    return trimmed ? trimmed : null;
  }

  function getLegacyConnectionIdentityKey(connection: Record<string, unknown>): string | null {
    // Normalized so the legacy boolean `serverType: false` matches "client".
    const serverType = normalizeServerType(connection.serverType);
    if (
      !connection.name ||
      !serverType ||
      connection.udpPort === undefined ||
      connection.udpPort === null
    ) {
      return null;
    }

    return `legacy:${connection.name}::${serverType}::${connection.udpPort}`;
  }

  function getConnectionIdentityKey(connection: Record<string, unknown>): string | null {
    if (!connection || typeof connection !== "object") {
      return null;
    }

    const normalizedConnectionId = normalizeConnectionId(connection.connectionId);
    if (normalizedConnectionId) {
      return `id:${normalizedConnectionId}`;
    }

    return getLegacyConnectionIdentityKey(connection);
  }

  function restoreRedactedSecretKeys(
    connectionList: Record<string, unknown>[],
    persistedConfig: Record<string, unknown>
  ) {
    const persistedConnections = getPersistedConnections(persistedConfig);
    const persistedByIdentity = new Map<string, Record<string, unknown>>();
    const duplicateIdentityKeys = new Set<string>();

    for (const persisted of persistedConnections) {
      const identityKey = getConnectionIdentityKey(persisted);
      if (!identityKey) {
        continue;
      }

      const existing = persistedByIdentity.get(identityKey);
      if (existing) {
        // Stored copies of one block (same id, same key) are not ambiguous:
        // whichever matches, the restored key is the same.
        if (existing.secretKey !== persisted.secretKey) {
          duplicateIdentityKeys.add(identityKey);
        }
        continue;
      }

      persistedByIdentity.set(identityKey, persisted);
    }

    return connectionList.map((connection, index) => {
      if (!connection || connection.secretKey !== REDACTED_SECRET) {
        return connection;
      }

      const normalizedConnectionId = normalizeConnectionId(connection.connectionId);
      const identityKey = getConnectionIdentityKey(connection);
      const persisted = identityKey ? persistedByIdentity.get(identityKey) : null;
      const legacyIdentityKey = getLegacyConnectionIdentityKey(connection);
      const persistedAtIndex =
        normalizedConnectionId &&
        legacyIdentityKey &&
        persistedConnections.length === connectionList.length
          ? persistedConnections[index]
          : null;
      const persistedAtIndexLegacyKey = persistedAtIndex
        ? getLegacyConnectionIdentityKey(persistedAtIndex)
        : null;
      const indexFallbackIsSafe =
        !!persistedAtIndex &&
        persistedAtIndexLegacyKey === legacyIdentityKey &&
        typeof persistedAtIndex.secretKey === "string" &&
        !!persistedAtIndex.secretKey &&
        !duplicateIdentityKeys.has(legacyIdentityKey || "") &&
        !getConnectionIdentityKey(persistedAtIndex)?.startsWith("id:");

      if (!identityKey && !indexFallbackIsSafe) {
        throw new Error(
          `connections[${index}].secretKey is redacted, but connection identity is incomplete (requires connectionId or name/serverType/udpPort)`
        );
      }

      if (identityKey && duplicateIdentityKeys.has(identityKey)) {
        throw new Error(
          `connections[${index}] (${connection.name || "unnamed"}) is ambiguous: multiple stored connections match its identity`
        );
      }

      const matchedPersisted = persisted || (indexFallbackIsSafe ? persistedAtIndex : null);
      if (
        !matchedPersisted ||
        typeof matchedPersisted.secretKey !== "string" ||
        !matchedPersisted.secretKey
      ) {
        throw new Error(
          `connections[${index}] (${connection.name || "unnamed"} ${connection.serverType || "unknown"} ${connection.udpPort || "unknown"}) has redacted secretKey, but no stored secretKey exists for this connection identity`
        );
      }

      return {
        ...connection,
        secretKey: matchedPersisted.secretKey
      };
    });
  }

  router.get(
    "/paths",
    rateLimitMiddleware,
    managementAuthMiddleware("paths.read"),
    wrap((req, res) => {
      const paths = getAllPaths();

      const categorized: Record<string, unknown> = {};
      for (const [key, category] of Object.entries(PATH_CATEGORIES) as [
        string,
        { prefix: string }
      ][]) {
        categorized[key] = {
          ...category,
          paths: paths.filter((path: string) => path.startsWith(category.prefix))
        };
      }

      res.json({ total: paths.length, categories: categorized });
    }, app)
  );

  router.get(
    "/plugin-config",
    rateLimitMiddleware,
    managementAuthMiddleware("config.read"),
    (req: RouteRequest, res: RouteResponse) => {
      try {
        const pluginConfig =
          (typeof app.readPluginOptions === "function" ? app.readPluginOptions() : {}) || {};
        res.json({
          success: true,
          configuration: redactSecretKeys(pluginConfig.configuration || {})
        });
      } catch (error: unknown) {
        const msg = error instanceof Error ? error.message : String(error);
        app.error(`Error reading plugin config: ${msg}`);
        res.status(500).json({ success: false, error: msg });
      }
    }
  );

  router.post(
    "/plugin-config",
    rateLimitMiddleware,
    managementAuthMiddleware("config.update"),
    requireJson,
    async (req: RouteRequest, res: RouteResponse) => {
      try {
        if (!req.body || typeof req.body !== "object" || Array.isArray(req.body)) {
          return res
            .status(400)
            .json({ success: false, error: "Request body must be a JSON object" });
        }

        const persistedConfig = getPersistedConfiguration() as Record<string, unknown>;
        let connectionList;
        if (Array.isArray(req.body.connections)) {
          if (req.body.connections.length === 0) {
            return res
              .status(400)
              .json({ success: false, error: "connections array must contain at least one entry" });
          }
          connectionList = req.body.connections.map((connection: unknown) => ({
            ...(connection as object)
          }));
        } else if (req.body.serverType !== undefined) {
          connectionList = [{ ...req.body }];
        } else {
          return res.status(400).json({
            success: false,
            error: "Request body must have a 'connections' array or a top-level 'serverType' field"
          });
        }

        const duplicateIdError = findDuplicateConnectionIds(connectionList);
        if (duplicateIdError) {
          return res.status(400).json({ success: false, error: duplicateIdError });
        }

        try {
          connectionList = restoreRedactedSecretKeys(connectionList, persistedConfig);
        } catch (error: unknown) {
          return res.status(400).json({
            success: false,
            error: error instanceof Error ? error.message : String(error)
          });
        }

        connectionList = connectionList.map((connection: Record<string, unknown>) =>
          sanitizeConnectionConfig(connection as unknown as ConnectionConfig)
        );

        // Mint a connectionId for any connection saved without one.
        //
        // The web panel assigns IDs on load, but a direct REST save or a
        // migrated config can still arrive without them — and `connectionId` is
        // what the redacted-secret restore above matches on. Without an ID it
        // has to fall back to matching by array index plus name, which a rename
        // breaks, so renaming such a connection failed with "has redacted
        // secretKey, but no stored secretKey exists". Existing IDs are kept.
        connectionList = connectionList.map((connection: Record<string, unknown>) =>
          normalizeConnectionId(connection.connectionId)
            ? connection
            : { ...connection, connectionId: generateConnectionId() }
        );

        for (let index = 0; index < connectionList.length; index++) {
          const prefix = connectionList.length > 1 ? `connections[${index}].` : "";
          const validationError = validateConnectionConfig(connectionList[index], prefix);
          if (validationError) {
            return res.status(400).json({ success: false, error: validationError });
          }
        }

        const uniquePortError = validateUniqueServerPorts(connectionList);
        if (uniquePortError) {
          return res.status(400).json({ success: false, error: uniquePortError });
        }

        // Resolve managementApiToken. The whole plugin config is replaced on
        // save, so we must never silently drop the token:
        //   - field omitted entirely      → preserve persisted token
        //   - REDACTED_SECRET sentinel     → preserve persisted token
        //   - explicit non-empty string    → use it
        //   - explicit empty string        → clear (operator opt-out)
        const persistedToken =
          typeof persistedConfig.managementApiToken === "string"
            ? persistedConfig.managementApiToken
            : undefined;
        let resolvedManagementToken: string | undefined;
        const incomingToken = req.body.managementApiToken;
        if (typeof incomingToken === "string") {
          if (incomingToken === REDACTED_SECRET) {
            resolvedManagementToken = persistedToken;
          } else {
            resolvedManagementToken = incomingToken || undefined;
          }
        } else {
          // Field absent from the request body → carry the existing token forward.
          resolvedManagementToken = persistedToken;
        }

        const finalConfig: Record<string, unknown> = {
          connections: connectionList
        };

        // Carry the schema version forward. It is declared in the plugin schema
        // and documented in example config bodies, but every save used to drop
        // it — so the field it exists to support forward-compatibility
        // migrations with never actually survived a round trip.
        // Only accept a version this build actually understands. It is a
        // migration identifier, so a fraction, a non-safe integer or a version
        // from the future would all be meaningless to the migration code that
        // later reads it — and persisting one would misdescribe the file on
        // disk. Anything unusable falls back to the persisted value, then to
        // the current version.
        const isSupportedSchemaVersion = (value: unknown): value is number =>
          typeof value === "number" &&
          Number.isSafeInteger(value) &&
          value >= 1 &&
          value <= CURRENT_CONFIG_SCHEMA_VERSION;

        if (
          req.body.schemaVersion !== undefined &&
          !isSupportedSchemaVersion(req.body.schemaVersion)
        ) {
          return res.status(400).json({
            success: false,
            error: `schemaVersion must be an integer between 1 and ${CURRENT_CONFIG_SCHEMA_VERSION}`
          });
        }

        const persistedSchemaVersion = persistedConfig.schemaVersion;
        finalConfig.schemaVersion = isSupportedSchemaVersion(req.body.schemaVersion)
          ? req.body.schemaVersion
          : isSupportedSchemaVersion(persistedSchemaVersion)
            ? persistedSchemaVersion
            : CURRENT_CONFIG_SCHEMA_VERSION;

        if (resolvedManagementToken !== undefined) {
          finalConfig.managementApiToken = resolvedManagementToken;
        }

        // Preserve the persisted fail-closed flag unless the caller explicitly
        // sets it, so an incomplete write cannot relax the auth posture. Any
        // stored value is kept, not just booleans: the auth guard also honours
        // hand-written strings such as "true" (and fails closed on unknown
        // ones), so dropping them here would silently open the API.
        if (typeof req.body.requireManagementApiToken === "boolean") {
          finalConfig.requireManagementApiToken = req.body.requireManagementApiToken;
        } else if (
          persistedConfig.requireManagementApiToken !== undefined &&
          persistedConfig.requireManagementApiToken !== null
        ) {
          finalConfig.requireManagementApiToken = persistedConfig.requireManagementApiToken;
        }

        // Only Signal K's own route can turn the plugin on, so the web pages store the first
        // save there (src/webapp/utils/finishSave.ts). Until here, this one has checked it.
        if (req.query?.firstSave === "check" && isNewInstall()) {
          return res.json({
            success: true,
            firstSave: true,
            managementTokenFromEnvironment: managementTokenFromEnvironment()
          });
        }

        if (typeof pluginRef._restartPlugin === "function") {
          // Await so a promise-returning restart handler (tests, future server
          // versions) surfaces failures as a 500. Note signalk-server's own
          // restart callback returns undefined and reports save errors only to
          // its console, so on a real server the "restarting" response is
          // best-effort — a failed persist there cannot be detected here.
          await pluginRef._restartPlugin(finalConfig);
          return res.json({
            success: true,
            message: "Configuration saved. Plugin restarting...",
            restarting: true,
            managementTokenFromEnvironment: managementTokenFromEnvironment()
          });
        }

        if (typeof app.savePluginOptions === "function") {
          await new Promise<void>((resolve, reject) => {
            app.savePluginOptions!(finalConfig, (error) => (error ? reject(error) : resolve()));
          });
          return res.json({
            success: true,
            message: "Configuration saved. Restart plugin to apply changes.",
            restarting: false,
            managementTokenFromEnvironment: managementTokenFromEnvironment()
          });
        }

        // Neither a restart handler nor a save handler is available — fail
        // deterministically instead of leaving the request hanging.
        return res.status(503).json({
          success: false,
          error: "No restart or save handler available to persist configuration"
        });
      } catch (error: unknown) {
        const msg = error instanceof Error ? error.message : String(error);
        // Log the detail, return a generic message: save errors carry
        // filesystem paths that must not reach API clients.
        app.error(`Error saving plugin config: ${msg}`);
        res.status(500).json({ success: false, error: "Failed to save configuration" });
      }
    }
  );

  router.get(
    "/plugin-schema",
    rateLimitMiddleware,
    managementAuthMiddleware("plugin-schema.read"),
    wrap((req, res) => {
      const bundle = getFirstBundle();
      res.json({
        schema: pluginRef.schema,
        currentMode: bundle ? (bundle.state.isServerMode ? "server" : "client") : "unknown"
      });
    }, app)
  );

  const clientModeMiddleware: RouteHandler = (req, res, next) => {
    const bundle = getFirstClientBundle();
    if (!bundle) {
      return res.status(404).json({ error: "Not available in server mode" });
    }
    if (!bundle.state.deltaTimerFile || !bundle.state.subscriptionFile) {
      return res.status(503).json({ error: "Plugin not fully initialized" });
    }
    if (next) next();
  };

  router.get(
    "/config/:filename",
    rateLimitMiddleware,
    managementAuthMiddleware("config-file.read"),
    clientModeMiddleware,
    async (req: RouteRequest, res: RouteResponse) => {
      try {
        const bundle = getFirstClientBundle();
        if (!bundle) {
          return res.status(503).json({ error: "Plugin not started" });
        }

        const filePath = getConfigFilePath(bundle.state, req.params.filename);
        if (!filePath) {
          return res.status(400).json({ error: "Invalid filename" });
        }

        const config = await readRuntimeConfigFile(filePath);
        res.set("ETag", fileTag(filePath, config));
        res.contentType("application/json");
        res.send(JSON.stringify(config));
      } catch (error: unknown) {
        // Log the detail (may include absolute paths) but return a generic
        // message so filesystem layout is not disclosed to API callers.
        const detail = error instanceof Error ? error.message : String(error);
        if (app?.error) app.error(`[config-file.read] ${req.params.filename}: ${detail}`);
        res.status(500).json({ error: "Failed to read configuration file" });
      }
    }
  );

  router.post(
    "/config/:filename",
    rateLimitMiddleware,
    managementAuthMiddleware("config-file.update"),
    requireJson,
    clientModeMiddleware,
    async (req: RouteRequest, res: RouteResponse) => {
      try {
        const bundle = getFirstClientBundle();
        if (!bundle) {
          return res.status(503).json({ error: "Plugin not started" });
        }

        const filePath = getConfigFilePath(bundle.state, req.params.filename);
        if (!filePath) {
          return res.status(400).json({ error: "Invalid filename" });
        }

        const validationError = validateRuntimeConfigBody(req.params.filename, req.body);
        if (validationError) {
          return res.status(400).json({ error: validationError });
        }

        const { filename: name } = req.params;
        const file = { name, path: filePath, bundle, lookUp: getFirstClientBundle };
        const result = await writeRuntimeConfigFile(ctx, file, req);
        if ("problem" in result) return sendWriteProblem(res, result.problem);
        res.set("ETag", fileTag(filePath, req.body));
        return res.status(200).json({ success: true, applied: result.applied });
      } catch (error: unknown) {
        const detail = error instanceof Error ? error.message : String(error);
        if (app?.error) app.error(`[config-file.update] ${req.params.filename}: ${detail}`);
        res.status(500).json({ error: "Failed to save configuration file" });
      }
    }
  );
}

export { register };
