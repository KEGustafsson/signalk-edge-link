"use strict";

/**
 * Signal K Edge Link - Reliable Server Pipeline: fleet metadata on first sight
 *
 * The first time a session is sent a (context, path), the server attaches
 * that path's metadata (units, zones, display name) from its own Signal K
 * tree, inside the same FLEET_DATA update (protocol-v3-spec §15.4). A
 * receiver therefore shows a fleet value with its units without a separate
 * metadata channel or request. Later metadata changes travel as live
 * `updates[].meta` entries (see `collectMeta`).
 *
 * Also holds the per-session pending queue's keys and limit, and turns one
 * live update into pending entries (`collectUpdate`).
 *
 * @module transport/pipeline/reliable-server/fleet-meta
 */

import { ensureFleetMetrics, fleetPathAllowed } from "../../fleet/common";
import type { DeltaUpdate } from "../../../foundation/types";
import type { ServerContext } from "./context";
import type { FleetSessionState, PendingValue } from "./fleet";

/**
 * Bound on coalesced values waiting per session. A slow session under scope
 * `all` on a busy hub otherwise grows one entry per (context, $source, path)
 * it has not been sent yet.
 */
export const FLEET_MAX_PENDING_VALUES = 20000;

/** Prefix of a metadata entry's key in `pending`; the rest is its `metaSent` key. */
const META_KEY_PREFIX = "m\u0000";

/** Adds one entry to a session's queue, or to a list being collected. */
export type PutPending = (key: string, value: PendingValue) => void;

/**
 * Before adding `key`, drop the longest-waiting entry if the queue is full.
 * The dropped value never reached a packet and may not change again, so a
 * snapshot (at most one per 10 s) is owed to resend current values. A
 * snapshot carries values only, so a dropped metadata change is forgotten
 * as sent instead: the next value of that path carries the current metadata
 * again (withFirstSightMeta).
 */
export function makeRoomInPending(
  ctx: ServerContext,
  fleetSession: FleetSessionState,
  key: string
): void {
  if (fleetSession.pending.size >= FLEET_MAX_PENDING_VALUES && !fleetSession.pending.has(key)) {
    const evicted = fleetSession.pending.keys().next().value as string;
    fleetSession.pending.delete(evicted);
    if (evicted.startsWith(META_KEY_PREFIX)) {
      fleetSession.metaSent.delete(evicted.slice(META_KEY_PREFIX.length));
    }
    fleetSession.snapshotDue = true;
    ensureFleetMetrics(ctx.metrics).pendingEvictions++;
  }
}

/** Coalescing key in `pending`: one entry per value or metadata path. */
export function pendingKey(
  kind: PendingValue["kind"],
  context: string,
  $source: string | undefined,
  path: string
): string {
  return kind === "meta"
    ? `${META_KEY_PREFIX}${context}\u0000${path}`
    : `${context}\u0000${$source ?? ""}\u0000${path}`;
}

/** Bound on remembered (context, path) metadata keys per session. */
const MAX_META_KEYS = 20000;

/** Walk the tree to a leaf's `meta`, or undefined. */
export function lookupTreeMeta(
  tree: Record<string, unknown> | null,
  context: string,
  path: string
): Record<string, unknown> | undefined {
  if (!tree) {
    return undefined;
  }
  const dot = context.indexOf(".");
  if (dot <= 0) {
    return undefined;
  }
  let node: unknown = (tree[context.slice(0, dot)] as Record<string, unknown> | undefined)?.[
    context.slice(dot + 1)
  ];
  for (const segment of path.split(".")) {
    if (!node || typeof node !== "object") {
      return undefined;
    }
    node = (node as Record<string, unknown>)[segment];
  }
  const meta =
    node && typeof node === "object" ? (node as Record<string, unknown>).meta : undefined;
  return meta && typeof meta === "object" && Object.keys(meta).length > 0
    ? (meta as Record<string, unknown>)
    : undefined;
}

/** The Signal K tree, null when there is none, false when the lookup threw. */
function retrieveTree(ctx: ServerContext): Record<string, unknown> | null | false {
  try {
    return (ctx.app.signalk?.retrieve() as Record<string, unknown>) ?? null;
  } catch {
    return false;
  }
}

/**
 * Return `values` plus a meta entry for every (context, path) this session
 * has not had metadata for yet, and record those keys as sent. `added` lists
 * the keys recorded, so a caller that does not send the packet can undo them.
 * If the tree lookup throws, value keys stay unrecorded and are tried again
 * with a later packet.
 */
export function withFirstSightMeta(
  ctx: ServerContext,
  fleetSession: FleetSessionState,
  values: PendingValue[]
): { values: PendingValue[]; added: string[] } {
  if (fleetSession.metaSent.size >= MAX_META_KEYS) {
    fleetSession.metaSent.clear();
  }
  let tree: Record<string, unknown> | null | false | undefined;
  const extra: PendingValue[] = [];
  const added: string[] = [];
  for (const v of values) {
    const key = `${v.context}\u0000${v.path}`;
    if (fleetSession.metaSent.has(key)) {
      continue;
    }
    if (v.kind === "value") {
      if (tree === undefined) {
        tree = retrieveTree(ctx);
      }
      if (tree === false) {
        continue;
      }
    }
    fleetSession.metaSent.add(key);
    added.push(key);
    if (v.kind === "meta") {
      continue;
    }
    const meta = lookupTreeMeta(tree || null, v.context, v.path);
    if (meta) {
      extra.push({
        ...v,
        kind: "meta",
        $source: undefined,
        source: undefined,
        timestamp: undefined,
        value: meta
      });
    }
  }
  return { values: extra.length > 0 ? [...values, ...extra] : values, added };
}

/** Pass one update's in-scope values and metadata for a session to `put`. */
export function collectUpdate(
  ctx: ServerContext,
  fleetSession: FleetSessionState,
  context: string,
  update: DeltaUpdate,
  put: PutPending
): void {
  const serverFilter = ctx.fleet!.config.pathFilter;
  const sourceRef = typeof update.$source === "string" ? update.$source : undefined;
  for (const entry of update.values ?? []) {
    if (!entry || typeof entry.path !== "string" || entry.path.length === 0) {
      continue;
    }
    if (!fleetPathAllowed(entry.path, serverFilter, fleetSession.pathFilter)) {
      continue;
    }
    // A key already waiting keeps its place and only takes the newer value,
    // so flushes go oldest-waiting first and a path that changes every
    // interval cannot be pushed behind the others forever.
    put(pendingKey("value", context, sourceRef, entry.path), {
      kind: "value",
      context,
      $source: sourceRef,
      source: update.source,
      timestamp: update.timestamp,
      path: entry.path,
      value: entry.value
    });
  }
  collectMeta(ctx, fleetSession, context, update, put);
}

/** Pass live `updates[].meta` entries (units, zones, display names) to `put`. */
export function collectMeta(
  ctx: ServerContext,
  fleetSession: FleetSessionState,
  context: string,
  update: DeltaUpdate,
  put: PutPending
): void {
  const metaEntries = (update as unknown as { meta?: unknown }).meta;
  if (!Array.isArray(metaEntries)) {
    return;
  }
  const serverFilter = ctx.fleet!.config.pathFilter;
  for (const entry of metaEntries as Array<{ path?: unknown; value?: unknown }>) {
    if (
      !entry ||
      typeof entry.path !== "string" ||
      !entry.value ||
      typeof entry.value !== "object"
    ) {
      continue;
    }
    if (!fleetPathAllowed(entry.path, serverFilter, fleetSession.pathFilter)) {
      continue;
    }
    // Keeps its place if already waiting, as in collectUpdate.
    put(pendingKey("meta", context, undefined, entry.path), {
      kind: "meta",
      context,
      $source: undefined,
      source: undefined,
      timestamp: undefined,
      path: entry.path,
      value: entry.value
    });
  }
}
