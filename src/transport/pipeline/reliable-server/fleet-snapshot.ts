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

import { readValuesSnapshot } from "../../../codec/values-snapshot";
import { hasPassed } from "../../../foundation/elapsed";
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
  if (cache && hasPassed(cache.at, SNAPSHOT_REUSE_MS)) {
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

/** A cached tree walk, as `FleetServerState.snapshotCache` holds it. */
interface SnapshotCache {
  deltas: Delta[];
  tail: Delta[];
  valuesMapPaths: Set<string>;
}

/**
 * Which entries supersede each other: the same (context, path), whatever its
 * $source, where the walk returns only a path's current writer; the same
 * (context, path, $source) on a path it read from a multi-source `values`
 * map, where a fresh walk returns every source.
 */
function entryKey(
  valuesMapPaths: Set<string>,
  context: unknown,
  path: string,
  source: string | undefined
): string {
  const key = `${String(context)}\u0000${path}`;
  return valuesMapPaths.has(key) ? `${key}\u0000${source ?? ""}` : key;
}

/**
 * `delta` with only the entries `keep` accepts, given each entry's update;
 * null if none is left.
 */
function filterEntries(
  delta: Delta,
  keep: (path: string, source: string | undefined) => boolean
): Delta | null {
  const updates = (Array.isArray(delta.updates) ? delta.updates : [])
    .map((update) => ({
      ...update,
      values: (Array.isArray(update?.values) ? update.values : []).filter(
        (entry) => entry && typeof entry.path === "string" && keep(entry.path, update.$source)
      )
    }))
    .filter((update) => update.values.length > 0);
  return updates.length > 0 ? { ...delta, updates } : null;
}

/**
 * `delta` with only the entries whose key is not in `seen`, taking a key's
 * last entry when the delta repeats it (updates and values are read newest
 * first); adds the keys it keeps to `seen`. Null if none is left.
 */
function latestEntries(delta: Delta, valuesMapPaths: Set<string>, seen: Set<string>): Delta | null {
  const updates = Array.isArray(delta.updates) ? delta.updates : [];
  const kept: Delta["updates"] = [];
  for (let u = updates.length - 1; u >= 0; u--) {
    const update = updates[u];
    const values = Array.isArray(update?.values) ? update.values : [];
    const keptValues: typeof values = [];
    for (let v = values.length - 1; v >= 0; v--) {
      const entry = values[v];
      if (!entry || typeof entry.path !== "string") {
        continue;
      }
      const key = entryKey(valuesMapPaths, delta.context, entry.path, update.$source);
      if (!seen.has(key)) {
        seen.add(key);
        keptValues.unshift(entry);
      }
    }
    if (keptValues.length > 0) {
      kept.unshift({ ...update, values: keptValues });
    }
  }
  return kept.length > 0 ? { ...delta, updates: kept } : null;
}

/**
 * A cached walk followed by the live deltas seen since (`tail`), holding what
 * a fresh walk would: the newest value per entry key (see entryKey). A path
 * can change $source several times in the tail, so the tail is filtered too,
 * keeping each key's last entry; the walk keeps only keys the tail does not
 * carry.
 */
function cachedSnapshot(cache: SnapshotCache): Delta[] {
  const { deltas, tail, valuesMapPaths } = cache;
  if (tail.length === 0) {
    return deltas;
  }
  const seen = new Set<string>();
  const latestTail: Delta[] = [];
  for (let i = tail.length - 1; i >= 0; i--) {
    const kept = latestEntries(tail[i], valuesMapPaths, seen);
    if (kept) {
      latestTail.unshift(kept);
    }
  }
  const walk: Delta[] = [];
  for (const delta of deltas) {
    const kept = filterEntries(
      delta,
      (path, source) => !seen.has(entryKey(valuesMapPaths, delta.context, path, source))
    );
    if (kept) {
      walk.push(kept);
    }
  }
  return [...walk, ...latestTail];
}

/**
 * The current values of the Signal K tree as deltas, shared by joins within
 * 3 s. Null when the tree could not be read: nothing is cached then, so the
 * caller can try again rather than take it for an empty tree. A host with no
 * tree API (`app.signalk` absent) has nothing to read: its snapshot is empty,
 * not retried.
 */
export function takeSnapshot(ctx: ServerContext): Delta[] | null {
  if (!ctx.app.signalk) {
    return [];
  }
  const fleet = ctx.fleet!;
  const now = Date.now();
  const cache = fleet.snapshotCache;
  if (cache && !hasPassed(cache.at, SNAPSHOT_REUSE_MS, now)) {
    return cachedSnapshot(cache);
  }
  const read = readValuesSnapshot(ctx.app);
  if (!read) {
    ctx.app.debug("[fleet] snapshot skipped: the Signal K tree could not be read");
    return null;
  }
  fleet.snapshotCache = { at: now, tail: [], ...read };
  return read.deltas;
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
