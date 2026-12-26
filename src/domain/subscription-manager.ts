"use strict";

/**
 * Subscription manager (L3 domain service).
 *
 * Owns the Signal K subscription lifecycle: normalising the configured
 * subscription, the (re)subscribe choreography (tear down old listeners first,
 * then subscribe — see the 2× delivery race note inline), generation-guarded
 * delta delivery, the staged metadata-config commit, and the exponential-then-
 * slow retry loop that keeps a failed subscribe from leaving the instance
 * silently dead. Extracted from the `instance.ts` God Object.
 *
 * The subscribe/retry paths re-prime the receiver and (re)arm metadata
 * streaming, so those collaborators are injected as callbacks; the active
 * subscription generation is owned here and exposed for invalidation via
 * {@link SubscriptionManager.invalidateGeneration} (called from the
 * connection's `stop()`).
 *
 * @module domain/subscription-manager
 */

import type { SignalKApp, InstanceState, MetricsApi, Delta, MetaConfig } from "../foundation/types";
import { hasPassed } from "../foundation/elapsed";
import { MetaCache } from "../codec/metadata-codec";
import {
  createDebouncedConfigHandler,
  type DebouncedConfigHandler
} from "../foundation/config-reload";

const SUBSCRIPTION_RETRY_BASE_DELAY = 5000;
const SUBSCRIPTION_RETRY_MAX_DELAY = 300000;
const SUBSCRIPTION_RETRY_MAX_ATTEMPTS = 10;
// After the fast-retry window, keep trying at this interval indefinitely.
const SUBSCRIPTION_RETRY_SLOW_DELAY = 5 * 60 * 1000; // 5 minutes
// Async subscription errors separated by at least this much quiet time are
// treated as unrelated: the error-driven retry escalation starts over.
const SUBSCRIPTION_ERROR_ESCALATION_RESET_MS = 10 * 60 * 1000; // 10 minutes
// Re-read interval while the first load of subscription.json keeps failing.
// File events also retry; this covers an unreadable file that never changes.
const SUBSCRIPTION_LOAD_RETRY_MS = 30000;
/** Instance status while no subscription has ever loaded. */
export const SUBSCRIPTION_LOAD_FAILED_STATUS =
  "subscription.json invalid or unreadable — no live updates are subscribed";

/** Injected dependencies for `createSubscriptionManager`. */
export interface SubscriptionManagerDeps {
  state: InstanceState;
  app: SignalKApp;
  instanceId: string;
  recordError: MetricsApi["recordError"];
  /** Live delta producer (buffers + dispatches to the send pipeline). */
  processDelta: (delta: Delta) => void;
  /** Updates the connection status line / health. */
  setStatus: (msg: string, healthyOverride?: boolean) => void;
  /** Last-sent meta cache, shared with the connection. */
  metaCache: MetaCache;
  parseMetaConfig: (raw: unknown) => MetaConfig | null;
  restartMetadataTimer: () => void;
  scheduleMetadataSnapshot: (delayMs: number) => void;
  replayValuesSnapshot: (reason: string) => void;
}

/** Public API returned by `createSubscriptionManager`. */
export interface SubscriptionManager {
  /** Debounced subscription-config handler (callable; `.flush()` runs now). */
  handleSubscriptionChange: DebouncedConfigHandler;
  /** Bump the active generation so in-flight delta handlers stop delivering. */
  invalidateGeneration(): void;
  /**
   * First load at client start. On failure the instance is marked unhealthy
   * and the load is retried until it succeeds or the connection stops.
   */
  loadInitial(): Promise<void>;
  /** True from a failed loadInitial() until a load succeeds or the connection stops. */
  isInitialLoadPending(): boolean;
  /**
   * Load subscription.json now and report whether the subscription is in
   * effect: false when the load failed, and while a failed subscribe() waits
   * for its retry (that failure is handled, not thrown, so the load itself
   * succeeds). The retry timer is left as it is.
   */
  applySubscription(): Promise<boolean>;
}

/** Shared mutable context for the subscription manager's module-level helpers. */
interface SubscriptionContext {
  deps: SubscriptionManagerDeps;
  activeSubscriptionGeneration: number;
  /** Error-callback-driven retry attempts within the current escalation
   *  window; escalates the backoff when async errors keep recurring. */
  errorRetryAttempt: number;
  /** Timestamp (ms) of the last error-driven retry scheduling; used for the
   *  quiet-period escalation reset. */
  lastErrorRetryAt: number;
  /** True from a failed loadInitial() until a load succeeds. */
  initialLoadPending: boolean;
  /** True once a load pass has applied a subscription since the last start.
   *  A later failing pass keeps that subscription, so it is not an initial
   *  load failure. */
  subscriptionApplied: boolean;
  initialLoadRetryTimer: ReturnType<typeof setTimeout> | null;
}

/** Collapse a wildcard (`path: "*"`) subscription to a single row, logging
 *  any overlapping rows that are being dropped. */
function applyWildcardRow(
  ctx: SubscriptionContext,
  record: Record<string, unknown>,
  rows: unknown[],
  wildcardRow: unknown
): Record<string, unknown> {
  const { app, instanceId } = ctx.deps;
  if (rows.length > 1) {
    app.debug(
      `[${instanceId}] Subscription contains path="*"; ignoring ${rows.length - 1} overlapping row(s)`
    );
  }
  return { ...record, subscribe: [wildcardRow] };
}

/** Drop rows with duplicate string `path` values, preserving non-row entries. */
function dedupeSubscriptionRows(rows: unknown[]): { deduped: unknown[]; dropped: number } {
  const seenPaths = new Set<string>();
  const deduped: unknown[] = [];
  let dropped = 0;
  for (const row of rows) {
    if (!row || typeof row !== "object" || Array.isArray(row)) {
      deduped.push(row);
      continue;
    }
    const path = (row as Record<string, unknown>).path;
    if (typeof path !== "string") {
      deduped.push(row);
      continue;
    }
    if (seenPaths.has(path)) {
      dropped++;
      continue;
    }
    seenPaths.add(path);
    deduped.push(row);
  }
  return { deduped, dropped };
}

function normalizeSubscriptionConfig(ctx: SubscriptionContext, config: unknown): unknown {
  const { app, instanceId } = ctx.deps;
  if (!config || typeof config !== "object" || Array.isArray(config)) {
    return config;
  }
  const record = config as Record<string, unknown>;
  if (!Array.isArray(record.subscribe)) {
    return config;
  }

  const rows = record.subscribe as unknown[];
  const wildcardRow = rows.find(
    (row) =>
      row &&
      typeof row === "object" &&
      !Array.isArray(row) &&
      (row as Record<string, unknown>).path === "*"
  );
  if (wildcardRow) {
    return applyWildcardRow(ctx, record, rows, wildcardRow);
  }

  const { deduped, dropped } = dedupeSubscriptionRows(rows);
  if (dropped > 0) {
    app.debug(`[${instanceId}] Removed ${dropped} duplicate subscription row(s)`);
    return { ...record, subscribe: deduped };
  }
  return config;
}

function createSubscriptionDeltaHandler(
  ctx: SubscriptionContext,
  subscriptionGeneration: number
): (delta: Delta) => void {
  return (delta: Delta) => {
    if (subscriptionGeneration !== ctx.activeSubscriptionGeneration) {
      return;
    }
    ctx.deps.processDelta(delta);
  };
}

/**
 * Build the errorCallback passed to `app.subscriptionmanager.subscribe()`.
 *
 * signalk-server can invoke this callback asynchronously, long after
 * subscribe() itself returned successfully — the synchronous-throw retry
 * path never covers that case, so without arming the retry loop here a
 * single async error would leave the instance paused ("data transmission
 * paused") until the next config change. Callbacks from a torn-down
 * subscription generation are ignored so a late error from an old
 * subscription cannot pause its replacement.
 */
function createSubscriptionErrorHandler(
  ctx: SubscriptionContext,
  subscriptionGeneration: number,
  label: string
): (err: unknown) => void {
  return (subscriptionError: unknown) => {
    const { state, app, instanceId, recordError, setStatus } = ctx.deps;
    if (subscriptionGeneration !== ctx.activeSubscriptionGeneration || state.stopped) {
      app.debug(`[${instanceId}] Ignoring stale subscription error${label}: ${subscriptionError}`);
      return;
    }
    app.error(`[${instanceId}] Subscription error${label}: ${subscriptionError}`);
    state.readyToSend = false;
    setStatus("Subscription error - data transmission paused", false);
    recordError("subscription", `Subscription error: ${subscriptionError}`);
    // Arm the retry loop unless one is already pending (never postpone a
    // scheduled retry). Errors recurring within the escalation window keep
    // increasing the backoff so a persistently erroring subscription cannot
    // churn resubscribes every few seconds; a quiet period (or an operator
    // config change) starts the escalation over.
    if (!state.subscriptionRetryTimer) {
      const now = Date.now();
      if (hasPassed(ctx.lastErrorRetryAt, SUBSCRIPTION_ERROR_ESCALATION_RESET_MS, now)) {
        ctx.errorRetryAttempt = 0;
      }
      ctx.lastErrorRetryAt = now;
      ctx.errorRetryAttempt++;
      scheduleSubscriptionRetry(ctx, ctx.errorRetryAttempt);
    }
  };
}

/** Cancel a pending subscription retry (safe no-op when none is scheduled). */
function cancelPendingSubscriptionRetry(state: InstanceState): void {
  if (state.subscriptionRetryTimer) {
    clearTimeout(state.subscriptionRetryTimer);
    state.subscriptionRetryTimer = null;
  }
}

/** Compute the backoff delay for a retry attempt, logging the transition to
 *  slow-retry mode the first time it is reached. */
function computeRetryDelay(ctx: SubscriptionContext, attempt: number): number {
  const { app, instanceId, recordError } = ctx.deps;
  // Beyond the fast-retry window, switch to a slow keep-alive retry.
  const isSlow = attempt > SUBSCRIPTION_RETRY_MAX_ATTEMPTS;
  if (isSlow && attempt === SUBSCRIPTION_RETRY_MAX_ATTEMPTS + 1) {
    app.error(
      `[${instanceId}] Subscription failed after ${SUBSCRIPTION_RETRY_MAX_ATTEMPTS} attempts — ` +
        `switching to slow retry every ${SUBSCRIPTION_RETRY_SLOW_DELAY / 1000}s`
    );
    recordError(
      "subscription",
      `Subscription entering slow-retry mode after ${SUBSCRIPTION_RETRY_MAX_ATTEMPTS} attempts`
    );
  }

  return isSlow
    ? SUBSCRIPTION_RETRY_SLOW_DELAY
    : Math.min(
        SUBSCRIPTION_RETRY_BASE_DELAY * Math.pow(2, attempt - 1),
        SUBSCRIPTION_RETRY_MAX_DELAY
      );
}

/** Run a single retry attempt: tear down partial listeners, resubscribe, and
 *  on success promote any staged meta config and replay the tree. */
function runSubscriptionRetry(ctx: SubscriptionContext, attempt: number): void {
  const {
    state,
    app,
    instanceId,
    recordError,
    setStatus,
    metaCache,
    restartMetadataTimer,
    scheduleMetadataSnapshot,
    replayValuesSnapshot
  } = ctx.deps;
  state.subscriptionRetryTimer = null;
  if (state.stopped) {
    return;
  }
  app.debug(`[${instanceId}] Retrying subscription (attempt ${attempt})...`);
  // Tear down any partial listeners left behind by a previous failed
  // subscribe attempt before adding new ones — same reason as the main
  // handleSubscriptionChange path: keeping stale partial listeners in
  // state.unsubscribes alongside a fresh subscribe() causes them to fire
  // for every push, doubling processDelta delivery for affected paths.
  const partialUnsubscribes = state.unsubscribes.splice(0);
  partialUnsubscribes.forEach((f: () => void) => f());

  try {
    const subscriptionGeneration = ++ctx.activeSubscriptionGeneration;
    state.subscribing = true;
    try {
      app.subscriptionmanager.subscribe(
        state.localSubscription,
        state.unsubscribes,
        createSubscriptionErrorHandler(ctx, subscriptionGeneration, ` (attempt ${attempt})`),
        createSubscriptionDeltaHandler(ctx, subscriptionGeneration)
      );
    } finally {
      state.subscribing = false;
    }
    // Retry succeeded — perform the staged commit that the original
    // processConfig catch block skipped. Without this, the operator's
    // new meta block (stashed on state.pendingMetaConfig) would remain
    // inactive even though subscribe() is now working.
    if (state.pendingMetaConfig !== undefined) {
      state.metaConfig = state.pendingMetaConfig;
      state.pendingMetaConfig = undefined;
      restartMetadataTimer();
      metaCache.clear();
      if (state.metaConfig?.enabled) {
        scheduleMetadataSnapshot(2000);
      }
    }
    // Deliberately NOT resetting ctx.errorRetryAttempt here: a recurring async
    // error would otherwise alternate error → retry → success → error at the
    // base delay forever. The escalation window in the error handler decides
    // when the counter starts over.
    // A successful *subscription* does not mean the send path is usable. If the
    // UDP socket is mid-recovery, re-opening the send gate here would pump the
    // whole Signal K tree into state.deltas while flushDeltaBatch is still
    // blocked — overflowing the buffer, which discards 50% per overflow — and
    // would report the connection healthy while nothing is transmitted. Socket
    // recovery re-enables sending and replays the snapshot itself.
    if (state.socketRecoveryInProgress || state.stopped) {
      app.debug(`[${instanceId}] Subscription restored; send path still recovering`);
      return;
    }

    state.readyToSend = true;
    setStatus("Subscription restored", true);
    // Replay current tree state so any value that arrived in the tree
    // while we were retrying isn't permanently lost.
    replayValuesSnapshot("subscription retry");
  } catch (retryError: unknown) {
    const msg = retryError instanceof Error ? retryError.message : String(retryError);
    app.error(`[${instanceId}] Subscription retry ${attempt} failed: ${msg}`);
    recordError("subscription", `Subscription retry ${attempt} failed: ${msg}`);
    scheduleSubscriptionRetry(ctx, attempt + 1);
  }
}

/**
 * Schedule a subscription retry with exponential backoff.
 * After SUBSCRIPTION_RETRY_MAX_ATTEMPTS consecutive failures the backoff
 * saturates at SUBSCRIPTION_RETRY_SLOW_DELAY and retries continue
 * indefinitely so that a transient Signal K startup race does not leave
 * the instance silently dead for the lifetime of the process.
 */
function scheduleSubscriptionRetry(ctx: SubscriptionContext, attempt: number): void {
  const { state, app, instanceId } = ctx.deps;
  const delay = computeRetryDelay(ctx, attempt);

  app.debug(
    `[${instanceId}] Scheduling subscription retry (attempt ${attempt}/${SUBSCRIPTION_RETRY_MAX_ATTEMPTS}) in ${delay}ms`
  );

  // Clear any pending retry timer before scheduling a new one to prevent
  // duplicate timers leaking when called multiple times before the first fires.
  cancelPendingSubscriptionRetry(state);
  state.subscriptionRetryTimer = setTimeout(() => runSubscriptionRetry(ctx, attempt), delay);
}

/** Handle a failed (re)subscribe in the main config path: stash the staged
 *  meta config and kick off the retry loop. */
function handleSubscribeFailure(
  ctx: SubscriptionContext,
  subscribeError: unknown,
  pendingMetaConfig: MetaConfig | null,
  previousMetaConfig: MetaConfig | null,
  previousUnsubscribes: Array<() => void>
): void {
  const { state, app, instanceId, recordError, setStatus } = ctx.deps;
  // Re-subscribe failed. The old subscription was already torn down
  // before we attempted the new subscribe(), so we cannot restore it —
  // any partial subscriptions registered by the failed subscribe() are
  // already in state.unsubscribes and stop() can clean them up.
  // The retry path (scheduleSubscriptionRetry) will attempt a fresh
  // subscribe() against state.unsubscribes; if any partial listeners
  // exist they get added to alongside, but that's no worse than the
  // pre-fix behaviour and avoids the more serious 2× delivery race.
  // Leave state.metaConfig / metaCache / metaTimer untouched so the
  // previous subscription's metadata behaviour rules are preserved
  // pending retry.
  void previousMetaConfig; // explicit: intentionally unchanged
  void previousUnsubscribes; // intentionally not restored — see above
  // Stash the new meta config on state so the scheduled retry can
  // promote it when subscribe() finally succeeds. Otherwise the
  // operator's new meta settings would silently sit unused until the
  // user re-saved subscription.json.
  state.pendingMetaConfig = pendingMetaConfig;
  const subErrMsg =
    subscribeError instanceof Error ? subscribeError.message : String(subscribeError);
  app.error(`[${instanceId}] Failed to subscribe: ${subErrMsg}`);
  state.readyToSend = false;
  setStatus("Failed to subscribe - data transmission paused", false);
  recordError("subscription", `Failed to subscribe: ${subErrMsg}`);

  // Retry with exponential backoff (5s, 10s, 20s, 40s … up to 300s max).
  // Store the handle so stop() can cancel it before it fires.
  scheduleSubscriptionRetry(ctx, 1);
}

/** Process a (re)subscribe config change: normalise, tear down the old
 *  subscription, subscribe afresh, and commit/stage the meta config. */
function processSubscriptionConfig(ctx: SubscriptionContext, config: unknown): void {
  const {
    state,
    app,
    instanceId,
    metaCache,
    parseMetaConfig,
    restartMetadataTimer,
    scheduleMetadataSnapshot,
    replayValuesSnapshot,
    setStatus
  } = ctx.deps;
  state.localSubscription = normalizeSubscriptionConfig(ctx, config);
  app.debug(`[${instanceId}] Subscription configuration updated`);

  // Stage the new metadata config — do NOT yet touch state.metaConfig,
  // the periodic timer, or metaCache. If subscribe() throws, the old
  // subscription remains active until the retry succeeds, so its
  // previous metadata behaviour must remain intact.
  const previousMetaConfig = state.metaConfig;
  const pendingMetaConfig = parseMetaConfig(state.localSubscription);

  // Tear down the old subscription FIRST, then establish the new one.
  // The previous "subscribe-then-unsubscribe" ordering tried to avoid
  // dropping any delta during the handover, but it leaves a window
  // where BOTH the old and new subscriptions are simultaneously
  // attached to every per-path bus in signalk-server's
  // `streambundle.buses`. Any push that lands in that window — or any
  // listener that the new subscribe() registers asynchronously via
  // streambundle.keys.onValue for a path whose bus is created during
  // the window — fires both callbacks, doubling processDelta delivery
  // for the rest of the process lifetime.
  //
  // Replaying via `replayValuesSnapshot("initial subscribe")` below
  // recovers any value that was already in the SK tree, and any
  // genuinely live delta that lands in the brief teardown→subscribe
  // gap will be re-emitted by its publisher within the subscription's
  // throttle period.
  const previousUnsubscribes = state.unsubscribes.splice(0);
  previousUnsubscribes.forEach((f: () => void) => f());

  // A pending retry belongs to the subscription torn down above; cancel it so
  // it cannot fire after the fresh subscribe and churn a redundant
  // teardown/resubscribe cycle. A subscribe() failure below reschedules one.
  // A pending retry also marks that a subscription failure paused the send
  // gate (both error paths always arm one); remember it so a successful
  // subscribe below can reopen the gate — cancelling the retry otherwise
  // strands the connection paused until plugin restart, since only the retry
  // path restores readyToSend.
  const pausedBySubscriptionError = state.subscriptionRetryTimer !== null;
  cancelPendingSubscriptionRetry(state);

  try {
    const subscriptionGeneration = ++ctx.activeSubscriptionGeneration;
    state.subscribing = true;
    try {
      app.subscriptionmanager.subscribe(
        state.localSubscription,
        state.unsubscribes,
        createSubscriptionErrorHandler(ctx, subscriptionGeneration, ""),
        createSubscriptionDeltaHandler(ctx, subscriptionGeneration)
      );
    } finally {
      state.subscribing = false;
    }
    // An operator-driven (re)subscribe starts the error-retry escalation over.
    ctx.errorRetryAttempt = 0;
    ctx.lastErrorRetryAt = 0;
    // Commit the new metadata config AFTER a successful subscribe: swap
    // state.metaConfig, (re)start the periodic timer, and reset the diff
    // cache so the next snapshot represents the live state in full. We
    // reset the cache unconditionally here because even "meta unchanged"
    // still needs an empty cache for the new subscription's path set.
    state.metaConfig = pendingMetaConfig;
    restartMetadataTimer();
    metaCache.clear();
    // Prime the receiver's meta cache with a full snapshot once the
    // Signal K state tree has had a moment to settle after (re)subscribe.
    if (state.metaConfig?.enabled) {
      scheduleMetadataSnapshot(2000);
    }
    // Reopen the send gate a subscription error closed — but never while
    // socket recovery owns the gate (it re-enables sending itself, see the
    // matching guard in runSubscriptionRetry), and never on an ordinary
    // (re)subscribe where the gate is managed by the client startup path.
    if (pausedBySubscriptionError && !state.socketRecoveryInProgress && !state.stopped) {
      state.readyToSend = true;
      setStatus("Subscription restored", true);
    }
    // Replay every value already present in the tree. Without this,
    // one-shot startup deltas published before subscribe() ran (e.g. by
    // a co-located edge-link server-mode instance) never reach the
    // receiver, since the subscription manager only delivers future
    // events.
    replayValuesSnapshot("initial subscribe");
  } catch (subscribeError: unknown) {
    handleSubscribeFailure(
      ctx,
      subscribeError,
      pendingMetaConfig,
      previousMetaConfig,
      previousUnsubscribes
    );
  }
}

/** Creates the subscription lifecycle manager; the returned generation counter lets in-flight delta handlers bail out immediately when the subscription is torn down without waiting for all async handlers to drain. */
export function createSubscriptionManager(deps: SubscriptionManagerDeps): SubscriptionManager {
  const { state, instanceId, app, setStatus, recordError } = deps;
  const ctx: SubscriptionContext = {
    deps,
    activeSubscriptionGeneration: 0,
    errorRetryAttempt: 0,
    lastErrorRetryAt: 0,
    initialLoadPending: false,
    subscriptionApplied: false,
    initialLoadRetryTimer: null
  };

  function cancelInitialLoadRetry(): void {
    if (ctx.initialLoadRetryTimer) {
      clearTimeout(ctx.initialLoadRetryTimer);
      ctx.initialLoadRetryTimer = null;
    }
  }

  // Subscription change handler (also wires up the main delta subscription)
  const handleSubscriptionChange = createDebouncedConfigHandler({
    name: "Subscription",
    getFilePath: () => state.subscriptionFile,
    processConfig: (config: unknown) => {
      processSubscriptionConfig(ctx, config);
      ctx.subscriptionApplied = true;
      if (ctx.initialLoadPending) {
        ctx.initialLoadPending = false;
        cancelInitialLoadRetry();
        app.debug(`[${instanceId}] subscription.json loaded after earlier failure`);
        // Leave any status set since (subscribe failure, socket recovery).
        if (state.instanceStatus === SUBSCRIPTION_LOAD_FAILED_STATUS) {
          setStatus("Connected", true);
        }
      }
    },
    state,
    instanceId,
    // A missing file is a failed load like an unreadable one (see
    // runLoadInner): at start the connection is marked unhealthy and retries;
    // later the previous subscription stays.
    app
  });

  function scheduleInitialLoadRetry(): void {
    cancelInitialLoadRetry();
    ctx.initialLoadRetryTimer = setTimeout(() => {
      ctx.initialLoadRetryTimer = null;
      if (state.stopped || !ctx.initialLoadPending) {
        return;
      }
      void handleSubscriptionChange.flush().then((ok) => {
        if (!ok && ctx.initialLoadPending && !state.stopped) {
          scheduleInitialLoadRetry();
        }
      });
    }, SUBSCRIPTION_LOAD_RETRY_MS);
  }

  async function loadInitial(): Promise<void> {
    // A failed first load used to only log: the client ran with no
    // subscription while its status still read "Connected". A failure in a
    // pass queued after one that applied a subscription leaves that
    // subscription active, as for any later edit.
    if ((await handleSubscriptionChange.flush()) || ctx.subscriptionApplied || state.stopped) {
      return;
    }
    ctx.initialLoadPending = true;
    setStatus(SUBSCRIPTION_LOAD_FAILED_STATUS, false);
    recordError("subscription", SUBSCRIPTION_LOAD_FAILED_STATUS);
    scheduleInitialLoadRetry();
  }

  function invalidateGeneration(): void {
    ctx.activeSubscriptionGeneration++;
    ctx.initialLoadPending = false;
    ctx.subscriptionApplied = false;
    cancelInitialLoadRetry();
  }

  return {
    handleSubscriptionChange,
    invalidateGeneration,
    loadInitial,
    isInitialLoadPending: () => ctx.initialLoadPending,
    async applySubscription(): Promise<boolean> {
      const loaded = await handleSubscriptionChange.flush();
      // Both subscribe-failure paths arm this retry until a subscribe succeeds.
      return loaded && state.subscriptionRetryTimer === null;
    }
  };
}
