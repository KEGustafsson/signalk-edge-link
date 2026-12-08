"use strict";

/**
 * Outbound delta processing (L4 application layer).
 *
 * The producer side of the send loop: validates/sanitizes an inbound delta,
 * suppresses recent duplicates, enforces the buffer cap, enqueues into
 * `state.deltas`, and triggers a batch flush when ready. Extracted from
 * `createConnection` and split into focused helpers to keep cyclomatic
 * complexity and statement counts within the layer caps.
 *
 * @module app/connection/process-delta
 */

import {
  MAX_DELTAS_BUFFER_SIZE,
  DELTA_BUFFER_DROP_RATIO,
  OUTBOUND_DUPLICATE_SUPPRESS_MS,
  OUTBOUND_DEDUPE_MAX_ENTRIES
} from "../../foundation/constants";
import { extractLiveMeta, resolveSelfContext } from "../../codec/metadata-codec";
import type { SignalKApp } from "../../foundation/types";
import { sanitizeDeltaForSignalK, stripOwnDataFromDelta } from "../../codec/delta-sanitizer";
import { elideRepeatedSources, sourceElisionStateFor } from "../../codec/source-elision";
import type { Delta } from "../../foundation/types";
import { ensureFleetMetrics } from "../../transport/fleet/common";
import type { ConnectionContext } from "./context";

/** Build a deterministic dedupe key for an outbound delta (hot path). */
export function buildOutboundDedupeKey(delta: Delta): string {
  // Length-prefixed fields keep the key injective (no delimiter collisions).
  // Built by string concatenation rather than a parts array + join: this runs
  // once per inbound delta, and V8 concatenates short strings as ropes without
  // the intermediate array and per-field length strings.
  let key = "";
  function field(tag: string, raw: unknown): void {
    const s = raw === null || raw === undefined ? "" : String(raw);
    key += tag + s.length + ":" + s;
  }
  field("c", delta.context);
  const updates = Array.isArray(delta.updates) ? delta.updates : [];
  for (const update of updates) {
    key += "|u";
    field("s", update?.$source);
    const srcObj = update?.source as Record<string, unknown> | undefined;
    if (srcObj && typeof srcObj === "object") {
      field("sl", srcObj.label);
      field("st", srcObj.type);
      field("ss", srcObj.src);
    }
    field("t", update?.timestamp);
    const values = Array.isArray(update?.values) ? update.values : [];
    for (const v of values) {
      key += "|v";
      field("p", v?.path);
      const value = v?.value;
      if (value === null || value === undefined) {
        field("v", "");
      } else if (typeof value === "object") {
        field("v", JSON.stringify(value));
      } else {
        field("v", String(value));
      }
    }
  }
  return key;
}

/** Emit a throttled debug line describing a suppressed duplicate delta. */
function logSuppressedDuplicate(ctx: ConnectionContext, outboundDelta: Delta, now: number): void {
  if (now - ctx.lastDupLogAt < 1000) return;
  ctx.lastDupLogAt = now;
  const upd = Array.isArray(outboundDelta.updates) ? outboundDelta.updates[0] : null;
  const val = Array.isArray(upd?.values) ? upd.values[0] : null;
  ctx.app.debug(
    `[${ctx.instanceId}] Suppressed duplicate outbound delta ` +
      `(context=${outboundDelta.context || "?"}, path=${val?.path || "?"}, ` +
      `source=${upd?.$source || upd?.source?.label || "?"}, timestamp=${upd?.timestamp || "?"}, ` +
      `updates=${Array.isArray(outboundDelta.updates) ? outboundDelta.updates.length : 0}, ` +
      `values=${Array.isArray(upd?.values) ? upd.values.length : 0}, ` +
      `suppressed=${ctx.metrics.suppressedOutboundDuplicates || 0})`
  );
}

/**
 * Returns true if this delta is a recent duplicate (already suppressed and
 * accounted for); false if it is new and has been recorded in the dedupe map.
 */
function suppressDuplicate(ctx: ConnectionContext, outboundDelta: Delta, now: number): boolean {
  const key = buildOutboundDedupeKey(outboundDelta);
  const seenAt = ctx.recentOutboundDeltas.get(key);
  if (seenAt !== undefined && now - seenAt <= OUTBOUND_DUPLICATE_SUPPRESS_MS) {
    ctx.metrics.suppressedOutboundDuplicates = (ctx.metrics.suppressedOutboundDuplicates || 0) + 1;
    logSuppressedDuplicate(ctx, outboundDelta, now);
    return true;
  }
  ctx.recentOutboundDeltas.set(key, now);
  if (ctx.recentOutboundDeltas.size > OUTBOUND_DEDUPE_MAX_ENTRIES) ctx.cleanupDedupeMap(now);
  return false;
}

/** Drop the oldest deltas when the outbound buffer is over capacity. */
function enforceBufferCap(ctx: ConnectionContext): void {
  const { state, metrics, app, instanceId, recordError } = ctx;
  if (state.deltas.length < MAX_DELTAS_BUFFER_SIZE) return;
  const drop = Math.floor(MAX_DELTAS_BUFFER_SIZE * DELTA_BUFFER_DROP_RATIO);
  state.deltas.splice(0, drop);
  app.debug(`[${instanceId}] Delta buffer overflow, dropped ${drop} oldest items`);
  metrics.droppedDeltaCount = (metrics.droppedDeltaCount || 0) + drop;
  metrics.droppedDeltaBatches = (metrics.droppedDeltaBatches || 0) + 1;
  state.droppedDeltaCount += drop;
  state.droppedDeltaBatches++;
  recordError("sendFailure", `[${instanceId}] Delta buffer overflow, dropped ${drop} oldest items`);
}

/** Flush the buffer if a batch is ready or the timer has fired. */
function maybeFlush(ctx: ConnectionContext): void {
  const { state, metrics, app, instanceId, recordError, services } = ctx;
  const batchReady = state.deltas.length >= state.maxDeltasPerBatch;
  if (!((batchReady || state.timer) && !state.pendingRetry)) return;
  if (batchReady) metrics.smartBatching.earlySends++;
  else metrics.smartBatching.timerSends++;
  services.flushDeltaBatch().catch((err: unknown) => {
    const msg = err instanceof Error ? err.message : String(err);
    app.error(`[${instanceId}] flushDeltaBatch error: ${msg}`);
    recordError("sendFailure", `flushDeltaBatch error: ${msg}`);
  });
}

/** Upper-cased lookup set per `state.excludedSentences` array. The watcher
 *  replaces the array on every reload, so keying by reference picks up a new
 *  filter without a separate invalidation hook. */
const EXCLUDED_SENTENCE_SETS = new WeakMap<readonly string[], Set<string>>();

function excludedSentenceSet(list: readonly string[]): Set<string> {
  let set = EXCLUDED_SENTENCE_SETS.get(list);
  if (!set) {
    // The initial file load stores entries as written; the reload handler
    // upper-cases them. Normalise here so matching is case-insensitive either way.
    set = new Set(list.map((s) => String(s).trim().toUpperCase()).filter((s) => s.length > 0));
    EXCLUDED_SENTENCE_SETS.set(list, set);
  }
  return set;
}

/** Drop counts awaiting the next throttled debug line, per connection. */
const SENTENCE_DROP_LOG = new WeakMap<ConnectionContext, { pending: number; lastLogAt: number }>();
const SENTENCE_DROP_LOG_INTERVAL_MS = 10_000;

function logSentenceDrops(ctx: ConnectionContext, dropped: number, now: number): void {
  let entry = SENTENCE_DROP_LOG.get(ctx);
  if (!entry) {
    entry = { pending: 0, lastLogAt: 0 };
    SENTENCE_DROP_LOG.set(ctx, entry);
  }
  entry.pending += dropped;
  if (now - entry.lastLogAt < SENTENCE_DROP_LOG_INTERVAL_MS) return;
  ctx.app.debug(
    `[${ctx.instanceId}] Sentence filter dropped ${entry.pending} update(s) ` +
      `(excluded: ${ctx.state.excludedSentences.join(", ")})`
  );
  entry.pending = 0;
  entry.lastLogAt = now;
}

/**
 * Remove updates whose NMEA 0183 `source.sentence` is listed in
 * sentence_filter.json. Only the structured `source` object names the
 * sentence; `$source` is `label.talker` and cannot be matched. Returns the
 * input when nothing matches, null when every update is dropped.
 */
export function applySentenceFilter(ctx: ConnectionContext, delta: Delta): Delta | null {
  const list = ctx.state.excludedSentences;
  if (!Array.isArray(list) || list.length === 0 || !Array.isArray(delta.updates)) {
    return delta;
  }
  const excluded = excludedSentenceSet(list);
  if (excluded.size === 0) return delta;
  let kept: Delta["updates"] | null = null;
  for (let i = 0; i < delta.updates.length; i++) {
    const update = delta.updates[i];
    const sentence = (update?.source as { sentence?: unknown } | undefined)?.sentence;
    const drop = typeof sentence === "string" && excluded.has(sentence.trim().toUpperCase());
    if (drop && kept === null) kept = delta.updates.slice(0, i);
    else if (!drop && kept !== null) kept.push(update);
  }
  if (kept === null) return delta;
  logSentenceDrops(ctx, delta.updates.length - kept.length, Date.now());
  return kept.length === 0 ? null : { ...delta, updates: kept };
}

/**
 * The vessel's own context URN, resolved once per app instance.
 *
 * `resolveSelfContext` was previously evaluated as an argument on every inbound
 * delta. It performs a lodash path lookup (allocating a split-path array), builds
 * a template-literal URN, and — on a vessel with neither `mmsi` nor `uuid` set —
 * falls through to `app.signalk.retrieve()` and an `app.debug()` log line, per
 * delta. The self URN does not change at runtime, so a WeakMap keyed by the app
 * object caches it without keeping a stopped instance's app alive.
 */
const SELF_CONTEXT_CACHE = new WeakMap<object, string | null>();

function cachedSelfContext(app: SignalKApp): string | null {
  const cached = SELF_CONTEXT_CACHE.get(app as unknown as object);
  if (cached !== undefined) {
    return cached;
  }
  const resolved = resolveSelfContext(app);
  // Only cache a positive result: a null means the tree was not populated yet
  // (common right after startup), and it will become available shortly.
  if (resolved !== null) {
    SELF_CONTEXT_CACHE.set(app as unknown as object, resolved);
  }
  return resolved;
}

/** Tell the fleet receiver which (context, $source) pairs this client uplinks. */
function noteFleetUplink(state: ConnectionContext["state"], delta: Delta, now: number): void {
  const learned = state.fleetLearnedContexts;
  if (!learned?.noteUplink || typeof delta.context !== "string") return;
  for (const update of delta.updates) {
    if (typeof update?.$source === "string") learned.noteUplink(delta.context, update.$source, now);
  }
}

/** Buffer a delta that passed every filter and flush when a batch is ready. */
function enqueueOutbound(ctx: ConnectionContext, outboundDelta: Delta, now: number): void {
  const { state, metrics } = ctx;
  enforceBufferCap(ctx);

  noteFleetUplink(state, outboundDelta, now);
  state.deltas.push(outboundDelta);
  if (state.deltas.length > (metrics.deltasBufferHighWaterMark || 0)) {
    metrics.deltasBufferHighWaterMark = state.deltas.length;
  }
  ctx.scheduleReportOutputMessages();

  maybeFlush(ctx);
}

/** Process a single inbound delta through the outbound send pipeline. */
export function processDelta(ctx: ConnectionContext, delta: Delta): void {
  const { state, metrics, options, appProxy, services } = ctx;
  metrics.processDeltaCalls = (metrics.processDeltaCalls || 0) + 1;
  // readyToSend is kept in sync with the lifecycle FSM (set true on Ready,
  // false on stop). Tests may also set it directly without going through start().
  if (!state.readyToSend || state.subscribing) return;

  // Fleet loop guard: a context that arrived over the fleet channel belongs to
  // another vessel and must not be sent back upstream —
  // neither its values nor its metadata.
  if (
    state.fleetLearnedContexts &&
    typeof delta.context === "string" &&
    state.fleetLearnedContexts.has(delta.context)
  ) {
    ensureFleetMetrics(metrics).loopDrops++;
    return;
  }

  const filtered = applySentenceFilter(ctx, delta);
  if (!filtered) return;
  delta = filtered;

  if (state.metaConfig?.enabled) {
    const liveMeta = extractLiveMeta(delta, state.metaConfig, cachedSelfContext(appProxy));
    if (liveMeta.length > 0) services.enqueueMetaDiff(liveMeta);
  }

  const sanitized = sanitizeDeltaForSignalK(delta);
  if (!sanitized) return;
  const outboundDelta = options.skipOwnData ? stripOwnDataFromDelta(sanitized) : sanitized;
  if (!outboundDelta) return;

  const now = Date.now();
  if (suppressDuplicate(ctx, outboundDelta, now)) return;

  enqueueOutbound(ctx, elideRepeatedSources(outboundDelta, sourceElisionStateFor(state), now), now);
}
