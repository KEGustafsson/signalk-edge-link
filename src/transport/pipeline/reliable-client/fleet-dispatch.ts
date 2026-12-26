"use strict";

/**
 * Signal K Edge Link - reliable client: write fleet deltas into the tree.
 *
 * Drops the client's own vessel, applies the client's requested path filter,
 * refuses values older than one already applied for the same
 * (context, $source, path) — a retransmit can arrive after newer data — and
 * records each context for the uplink loop guard (protocol-v3-spec §15.7).
 *
 * @module transport/pipeline/reliable-client/fleet-dispatch
 */

import { sanitizeDeltaForSignalK } from "../../../codec/delta-sanitizer";
import { handleMessageBySource, normalizeDeltaSourceRefs } from "../../../codec/source-dispatch";
import { ensureFleetMetrics, fleetPathAllowed } from "../../fleet/common";
import type { Delta, DeltaUpdate } from "../../../foundation/types";
import type { ClientContext } from "./context";
import type { AppliedTime, FleetClientRuntime } from "./fleet";

/** Bound on remembered (context, $source, path) timestamps. */
export const MAX_TRACKED_VALUE_TIMES = 20000;

/** For how long the times of older values have to go on like the real time. */
const SET_BACK_AFTER_MS = 60_000;
/** By how much they can differ from it: a packet that was sent again comes later. */
const MAX_DELAY_MS = 30_000;

type FleetMetricsRef = ReturnType<typeof ensureFleetMetrics>;
type MetaEntry = { path?: unknown; value?: unknown };

/**
 * Whether a value is older than the last one. If the clock of its vessel was set back, all new ones
 * are. But then their times go on like the real time. When three of them have done so, and for a
 * minute, they are not late. Old values do not do that.
 */
function isLate(applied: AppliedTime, at: number): boolean {
  if (at >= applied.at) return false;
  const now = performance.now();
  const { older } = applied;
  if (older) {
    const { first, newest, since } = older;
    // The same one again, for example from a snapshot of the server, or one that was sent again.
    if (at >= first && at <= newest) return true;
    const passed = now - since;
    if (Math.abs(at - first - passed) <= MAX_DELAY_MS) {
      older.newest = Math.max(newest, at);
      return passed < SET_BACK_AFTER_MS || newest === first;
    }
  }
  applied.older = { first: at, newest: at, since: now };
  return true;
}

/** Keep values that pass the filter and are not older than what was applied. */
function filterValues(
  fleet: FleetClientRuntime,
  metrics: FleetMetricsRef,
  context: string,
  update: DeltaUpdate
): void {
  if (!Array.isArray(update.values)) {
    update.values = [];
    return;
  }
  const at = typeof update.timestamp === "string" ? Date.parse(update.timestamp) : NaN;
  update.values = update.values.filter((v) => {
    if (!fleetPathAllowed(v.path, fleet.pathFilter)) {
      return false;
    }
    if (!Number.isFinite(at)) {
      return true;
    }
    const key = `${context}\u0000${update.$source ?? ""}\u0000${v.path}`;
    const previous = fleet.appliedTimes.get(key);
    if (previous && isLate(previous, at)) {
      metrics.staleValues++;
      return false;
    }
    // Least recently updated first, so the bound forgets a quiet path rather
    // than dropping every path's protection at once.
    if (previous) {
      fleet.appliedTimes.delete(key);
    } else if (fleet.appliedTimes.size >= MAX_TRACKED_VALUE_TIMES) {
      fleet.appliedTimes.delete(fleet.appliedTimes.keys().next().value as string);
    }
    fleet.appliedTimes.set(key, { at });
    return true;
  });
}

/** Keep metadata entries for paths the client asked for. */
function filterMeta(fleet: FleetClientRuntime, update: DeltaUpdate): number {
  const record = update as unknown as { meta?: MetaEntry[] };
  if (!Array.isArray(record.meta)) {
    return 0;
  }
  record.meta = record.meta.filter(
    (m) => m && typeof m.path === "string" && fleetPathAllowed(m.path, fleet.pathFilter)
  );
  if (record.meta.length === 0) {
    delete record.meta;
    return 0;
  }
  return record.meta.length;
}

/**
 * Remove updates that are this client's own uplink coming back: same context
 * and $source as something it uplinked recently, e.g. its AIS targets in a
 * join snapshot from a hub that restarted and forgot who relays them.
 * Learning the context from them would make the loop guard drop this
 * client's own uplink of it. True when any update was removed: metadata
 * that came with those values then stays only beside values from another
 * source (see dispatchFleetDeltas).
 */
function dropOwnUplink(
  fleet: FleetClientRuntime,
  metrics: FleetMetricsRef,
  context: string,
  delta: Delta
): boolean {
  const now = performance.now();
  const kept = delta.updates.filter(
    (u) =>
      !(
        typeof u.$source === "string" &&
        fleet.learnedContexts.uplinkedRecently(context, u.$source, now)
      )
  );
  if (kept.length === delta.updates.length) {
    return false;
  }
  metrics.ownUplinkDrops += delta.updates.length - kept.length;
  delta.updates = kept;
  return true;
}

/** True when an update of the delta still carries a value. */
function hasValues(delta: Delta): boolean {
  return delta.updates.some((u) => Array.isArray(u.values) && u.values.length > 0);
}

export function dispatchFleetDeltas(
  ctx: ClientContext,
  fleet: FleetClientRuntime,
  deltas: Delta[]
): void {
  const metrics = ensureFleetMetrics(ctx.metricsApi.metrics);
  for (const raw of deltas) {
    const context = raw?.context;
    // Never accept data about ourselves over the fleet channel, whatever the
    // server sent: our own sensors are the authority for our own vessel.
    if (typeof context !== "string" || context === fleet.self || context === "vessels.self") {
      continue;
    }
    const sanitized = sanitizeDeltaForSignalK(raw);
    if (!sanitized || !Array.isArray(sanitized.updates)) {
      continue;
    }
    const ownDropped = dropOwnUplink(fleet, metrics, context, sanitized);
    let metaCount = 0;
    for (const update of sanitized.updates) {
      filterValues(fleet, metrics, context, update);
      metaCount += filterMeta(fleet, update);
    }
    sanitized.updates = sanitized.updates.filter(
      (u) =>
        (Array.isArray(u.values) && u.values.length > 0) ||
        Array.isArray((u as unknown as { meta?: unknown[] }).meta)
    );
    // The hub sends first-sight metadata in a source-less update beside the
    // values it describes. With those values gone as our own, the metadata
    // alone would still make us learn the context, so it stays only beside
    // values from another source that are still current.
    if (sanitized.updates.length === 0 || (ownDropped && !hasValues(sanitized))) {
      continue;
    }
    const delta = normalizeDeltaSourceRefs(sanitized);
    // Record before dispatch: handleMessage re-emits synchronously on the
    // local bus, and the uplink must already know to drop it.
    fleet.learnedContexts.touch(context, Date.now());
    metrics.contextsKnown = fleet.learnedContexts.size;
    try {
      handleMessageBySource(ctx.app, delta);
    } catch (err: unknown) {
      // The packet's sequence is already accepted, so a retransmit would be
      // refused as a duplicate: keep going with the other deltas rather than
      // losing all of them, and let the ACK go out.
      metrics.rejectedPackets++;
      ctx.app.debug(
        `[fleet] dispatch failed for ${context}: ${err instanceof Error ? err.message : String(err)}`
      );
      continue;
    }
    metrics.metaReceived += metaCount;
    for (const update of delta.updates) {
      metrics.valuesReceived += Array.isArray(update.values) ? update.values.length : 0;
    }
  }
}
