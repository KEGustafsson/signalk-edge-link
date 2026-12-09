"use strict";

/**
 * Signal K Edge Link - Reliable Server Pipeline: fleet snapshots
 *
 * The tree walk behind a fleet snapshot, shared by joins close together, and
 * the bounded queueing of a snapshot into a session's pending values
 * (protocol-v3-spec §15.6). Which values a session may receive is decided in
 * `./fleet`.
 *
 * @module transport/pipeline/reliable-server/fleet-snapshot
 */

import { collectValuesSnapshot } from "../../../codec/values-snapshot";
import type { Delta } from "../../../foundation/types";
import type { ServerContext } from "./context";
import type { FleetSessionState, PendingValue } from "./fleet";
import { FLEET_MAX_PENDING_VALUES } from "./fleet-meta";

/** Joins this close together share one walk of the Signal K tree. */
const SNAPSHOT_REUSE_MS = 3000;
/** Live deltas kept after a cached snapshot before the cache is dropped. */
const SNAPSHOT_TAIL_MAX = 5000;

/**
 * A snapshot pass queues values only while fewer than this many wait, so it
 * never evicts and leaves the rest of the queue to live values.
 */
export const FLEET_SNAPSHOT_PENDING_LIMIT = FLEET_MAX_PENDING_VALUES / 2;
/** A pass that stopped at the limit resumes once the queue drains to this. */
export const FLEET_SNAPSHOT_RESUME_AT = FLEET_SNAPSHOT_PENDING_LIMIT / 2;

/** Record a live delta against the cached walk, or drop a cache that is too old. */
export function noteLiveDelta(ctx: ServerContext, delta: Delta): void {
  const fleet = ctx.fleet!;
  const cache = fleet.snapshotCache;
  if (cache && Date.now() - cache.at >= SNAPSHOT_REUSE_MS) {
    fleet.snapshotCache = null;
  } else if (cache) {
    // A join served from the cached snapshot replays these after it, so a
    // value that changed since the snapshot is not sent stale.
    cache.tail.push(delta);
    if (cache.tail.length > SNAPSHOT_TAIL_MAX) {
      fleet.snapshotCache = null;
    }
  }
}

/**
 * A cached walk followed by the live deltas seen since (`tail`). Walk values
 * for a (context, path) the tail also carries are left out: the tail has a
 * newer value, possibly from another $source, and a fresh walk would return
 * only that path's current writer.
 */
function cachedSnapshot(deltas: Delta[], tail: Delta[]): Delta[] {
  if (tail.length === 0) {
    return deltas;
  }
  const updated = new Set<string>();
  for (const delta of tail) {
    for (const update of Array.isArray(delta.updates) ? delta.updates : []) {
      for (const entry of Array.isArray(update?.values) ? update.values : []) {
        if (entry && typeof entry.path === "string") {
          updated.add(`${delta.context}\u0000${entry.path}`);
        }
      }
    }
  }
  const kept: Delta[] = [];
  for (const delta of deltas) {
    const updates = delta.updates
      .map((update) => ({
        ...update,
        values: update.values.filter((entry) => !updated.has(`${delta.context}\u0000${entry.path}`))
      }))
      .filter((update) => update.values.length > 0);
    if (updates.length > 0) {
      kept.push({ ...delta, updates });
    }
  }
  return [...kept, ...tail];
}

/** The current values of the Signal K tree as deltas, shared by joins within 3 s. */
export function takeSnapshot(ctx: ServerContext): Delta[] {
  if (!ctx.app.signalk) {
    return [];
  }
  const fleet = ctx.fleet!;
  const now = Date.now();
  const cache = fleet.snapshotCache;
  if (cache && now - cache.at < SNAPSHOT_REUSE_MS) {
    return cachedSnapshot(cache.deltas, cache.tail);
  }
  try {
    const deltas = collectValuesSnapshot(ctx.app);
    fleet.snapshotCache = { at: now, deltas, tail: [] };
    return deltas;
  } catch (err: unknown) {
    ctx.app.debug(`[fleet] snapshot failed: ${err instanceof Error ? err.message : String(err)}`);
    return [];
  }
}

/**
 * Queue a snapshot's entries for a session without evicting anything.
 * `after` null starts a pass; otherwise `entries` holds only keys after it
 * (a resumed pass). A pass larger than the room left goes in key order and
 * stops at FLEET_SNAPSHOT_PENDING_LIMIT, recording where it stopped in
 * `snapshotCursor`, so memory stays within the queue limit.
 */
export function queueSnapshotEntries(
  fleetSession: FleetSessionState,
  entries: Map<string, PendingValue>,
  after: string | null
): void {
  const keys = [...entries.keys()];
  if (after !== null || fleetSession.pending.size + keys.length > FLEET_SNAPSHOT_PENDING_LIMIT) {
    // Key order makes the stopping point a cursor that a later snapshot can
    // resume from, even if the tree changed in between.
    keys.sort();
  }
  fleetSession.snapshotCursor = null;
  let last = after ?? "";
  for (const key of keys) {
    if (
      fleetSession.pending.size >= FLEET_SNAPSHOT_PENDING_LIMIT &&
      !fleetSession.pending.has(key)
    ) {
      fleetSession.snapshotCursor = last;
      return;
    }
    fleetSession.pending.set(key, entries.get(key)!);
    last = key;
  }
}
