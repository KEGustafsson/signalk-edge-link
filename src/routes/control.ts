import { validateBondingFailover } from "../connection-config";
import { DELTA_TIMER_MAX_MS, DELTA_TIMER_MIN_MS } from "../foundation/constants";
import { wrap } from "./handler-utils";
import { sendBondingFailover } from "./monitoring-views";
import { RouteRequest, RouteResponse, Router, RouteContext, InstanceBundle } from "./types";

/**
 * Registers control routes: /congestion, /delta-timer, /bonding, /bonding/failover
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
    getFirstBundle,
    getFirstClientBundle,
    instanceRegistry,
    managementAuthMiddleware
  } = ctx;

  /**
   * Resolve the first CLIENT-capable bundle for client-only singleton routes.
   * Returns the bundle, or sends the appropriate response and returns null:
   *   - 503 when the plugin has no instances at all (not started)
   *   - 404 "Not available in server mode" when instances exist but none is a
   *     client. Using the first *client* bundle (rather than the first bundle)
   *     means these routes still work when instance #0 is a server and a later
   *     instance is a client.
   */
  function resolveClientBundle(res: RouteResponse): InstanceBundle | null {
    const bundle = getFirstClientBundle();
    if (bundle) {
      return bundle;
    }
    if (getFirstBundle()) {
      res.status(404).json({ error: "Not available in server mode" });
    } else {
      res.status(503).json({ error: "Plugin not started" });
    }
    return null;
  }

  router.get(
    "/congestion",
    rateLimitMiddleware,
    managementAuthMiddleware("congestion.read"),
    (req: RouteRequest, res: RouteResponse) => {
      try {
        const bundle = resolveClientBundle(res);
        if (!bundle) {
          return;
        }
        const { state } = bundle;

        if (!state.pipeline || !state.pipeline.getCongestionControl) {
          return res.status(503).json({ error: "Congestion control not initialized" });
        }

        const cc = state.pipeline.getCongestionControl();
        res.json(cc.getState());
      } catch (err: unknown) {
        res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
      }
    }
  );

  router.post(
    "/delta-timer",
    rateLimitMiddleware,
    managementAuthMiddleware("delta-timer.update"),
    requireJson,
    (req: RouteRequest, res: RouteResponse) => {
      try {
        const bundle = resolveClientBundle(res);
        if (!bundle) {
          return;
        }
        const { state } = bundle;

        const { value, mode } = req.body;

        if (mode === "auto") {
          if (!state.pipeline || !state.pipeline.getCongestionControl) {
            return res.status(503).json({ error: "Congestion control not initialized" });
          }
          const cc = state.pipeline.getCongestionControl();
          // With congestion control disabled nothing adjusts the timer, so
          // "auto" would report success and leave the manual value in place.
          if (!cc.getState().enabled) {
            return res.status(409).json({
              error:
                "Congestion control is disabled for this connection; set congestionControl.enabled to use auto mode"
            });
          }
          cc.enableAutoMode();
          return res.json({ deltaTimer: cc.getCurrentDeltaTimer(), mode: "auto" });
        }

        if (value === undefined || typeof value !== "number" || !Number.isFinite(value)) {
          return res.status(400).json({ error: "value must be a finite number" });
        }

        if (value < DELTA_TIMER_MIN_MS || value > DELTA_TIMER_MAX_MS) {
          return res.status(400).json({
            error: `Invalid timer value. Must be between ${DELTA_TIMER_MIN_MS} and ${DELTA_TIMER_MAX_MS}ms`
          });
        }

        if (state.pipeline && state.pipeline.getCongestionControl) {
          state.pipeline.getCongestionControl().setManualDeltaTimer(value);
        }

        state.deltaTimerTime = value;
        // Re-arm the running batch timer like a delta_timer.json reload does;
        // otherwise the old period runs once more before the new one applies.
        if (state.deltaTimer && !state.stopped && state.rescheduleDeltaTimer) {
          state.rescheduleDeltaTimer();
        }

        res.json({ deltaTimer: value, mode: "manual" });
      } catch (err: unknown) {
        res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
      }
    }
  );

  router.get(
    "/bonding",
    rateLimitMiddleware,
    managementAuthMiddleware("bonding.read"),
    (req: RouteRequest, res: RouteResponse) => {
      try {
        const all = instanceRegistry.getAll();
        if (!all || all.length === 0) {
          return res.status(503).json({ error: "Plugin not started" });
        }

        const instances = all.map((bundle: InstanceBundle) => {
          const { state } = bundle;
          const bondingManager =
            state.pipeline && state.pipeline.getBondingManager
              ? state.pipeline.getBondingManager()
              : null;
          return {
            id: bundle.id,
            name: bundle.name,
            enabled: Boolean(bondingManager),
            state: bondingManager ? bondingManager.getState() : null
          };
        });

        const enabledCount = instances.filter((item) => item.enabled).length;
        res.json({
          totalInstances: instances.length,
          bondingEnabledInstances: enabledCount,
          instances
        });
      } catch (err: unknown) {
        res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
      }
    }
  );

  router.post(
    "/bonding",
    rateLimitMiddleware,
    managementAuthMiddleware("bonding.update"),
    requireJson,
    (req: RouteRequest, res: RouteResponse) => {
      try {
        const allowedKeys = new Set([
          "rttThreshold",
          "lossThreshold",
          "healthCheckInterval",
          "failbackDelay",
          "heartbeatTimeout"
        ]);
        const body = req.body || {};

        if (typeof body !== "object" || Array.isArray(body)) {
          return res.status(400).json({ error: "Request body must be a JSON object" });
        }

        const updates: Record<string, number> = {};
        for (const [key, value] of Object.entries(body)) {
          if (!allowedKeys.has(key)) {
            return res.status(400).json({ error: `Unsupported bonding setting '${key}'` });
          }
          const numericValue = Number(value);
          if (!Number.isFinite(numericValue) || numericValue < 0) {
            return res.status(400).json({ error: `${key} must be a non-negative number` });
          }
          updates[key] = numericValue;
        }

        if (Object.keys(updates).length === 0) {
          return res.status(400).json({ error: "At least one bonding setting must be provided" });
        }

        // The ranges `bonding.failover` is validated against at start. A
        // heartbeatTimeout of 0 expires every heartbeat probe as it is sent.
        const rangeError = validateBondingFailover(updates, "");
        if (rangeError) {
          return res.status(400).json({ error: rangeError });
        }

        const updatedInstances: Array<{ id: string; thresholds: Record<string, number> }> = [];
        for (const bundle of instanceRegistry.getAll()) {
          const { state } = bundle;
          const bondingManager =
            state.pipeline && state.pipeline.getBondingManager
              ? state.pipeline.getBondingManager()
              : null;
          if (!bondingManager || !bondingManager.failoverThresholds) {
            continue;
          }
          Object.assign(bondingManager.failoverThresholds, updates);
          updatedInstances.push({
            id: bundle.id,
            thresholds: { ...bondingManager.failoverThresholds }
          });
        }

        if (updatedInstances.length === 0) {
          return res.status(503).json({ error: "No bonding-enabled instances available" });
        }

        res.json({ success: true, updated: updates, instances: updatedInstances });
      } catch (err: unknown) {
        res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
      }
    }
  );

  router.post(
    "/bonding/failover",
    rateLimitMiddleware,
    blockCrossSiteForm,
    managementAuthMiddleware("bonding.failover"),
    wrap((req, res) => {
      const bundle = resolveClientBundle(res);
      if (!bundle) {
        return;
      }
      sendBondingFailover(bundle.state, res);
    }, app)
  );
}

export { register };
