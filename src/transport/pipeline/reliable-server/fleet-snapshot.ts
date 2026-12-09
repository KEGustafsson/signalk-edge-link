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

/** Key of a value entry: its context and path, whatever its $source. */
function pathKey(context: unknown, path: string): string {
  return `${String(context)}\u0000${path}`;
}

/** `delta` with only the value entries `keep` accepts; null if none is left. */
function filterValues(delta: Delta, keep: (path: string) => boolean): Delta | null {
  const updates = (Array.isArray(delta.updates) ? delta.updates : [])
    .map((update) => ({
      ...update,
      values: (Array.isArray(update?.values) ? update.values : []).filter(
        (entry) => entry && typeof entry.path === "string" && keep(entry.path)
      )
    }))
    .filter((update) => update.values.length > 0);
  return updates.length > 0 ? { ...delta, updates } : null;
}

/**
 * A cached walk followed by the live deltas seen since (`tail`), holding only
 * the newest value per (context, path), as a fresh walk returns only each
 * path's current writer. A path can change $source several times in the
 * tail, so the tail is filtered too, keeping each path's last entry; the walk
 * keeps only paths the tail does not carry.
 */
function cachedSnapshot(deltas: Delta[], tail: Delta[]): Delta[] {
  if (tail.length === 0) {
    return deltas;
  }
  // Walk the tail newest first, so the first entry seen for a path is its last.
  const seen = new Set<string>();
  const latestTail: Delta[] = [];
  for (let i = tail.length - 1; i >= 0; i--) {
    const delta = tail[i];
    const updates = Array.isArray(delta.updates) ? delta.updates : [];
    const keepUpdates: Delta["updates"] = [];
    for (let u = updates.length - 1; u >= 0; u--) {
      const values = Array.isArray(updates[u]?.values) ? updates[u].values : [];
      const keepValues: typeof values = [];
      for (let v = values.length - 1; v >= 0; v--) {
        const entry = values[v];
        if (!entry || typeof entry.path !== "string") {
          continue;
        }
        const key = pathKey(delta.context, entry.path);
        if (!seen.has(key)) {
          seen.add(key);
          keepValues.unshift(entry);
        }
      }
      if (keepValues.length > 0) {
        keepUpdates.unshift({ ...updates[u], values: keepValues });
      }
    }
    if (keepUpdates.length > 0) {
      latestTail.unshift({ ...delta, updates: keepUpdates });
    }
  }
  const walk: Delta[] = [];
  for (const delta of deltas) {
    const kept = filterValues(delta, (path) => !seen.has(pathKey(delta.context, path)));
    if (kept) {
      walk.push(kept);
    }
  }
  return [...walk, ...latestTail];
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
