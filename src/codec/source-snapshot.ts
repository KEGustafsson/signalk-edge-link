"use strict";

/**
 * Signal K Edge Link — Source Tree Replicator
 *
 * NOTE: This module is one of three sibling files with confusable names.
 * They cover three different layers:
 *
 *   - source-snapshot.ts   (THIS FILE) — WIRE TRANSPORT. Captures the
 *     sender's `app.signalk.retrieve().sources` tree as a snapshot and
 *     merges incoming peer snapshots into the receiver's tree. Bounded
 *     by SOURCE_SNAPSHOT_MAX_* constants so a malicious peer cannot
 *     pollute /signalk/v1/api/sources with arbitrary keys.
 *
 *   - source-replication.ts — SERVER-SIDE REGISTRY. Normalised
 *     in-memory record per logical source (identity hash, metadata,
 *     provenance), populated incrementally from DATA ingest. The
 *     content of `sources` it replicates actually arrives via this
 *     module's METADATA channel.
 *
 *   - source-dispatch.ts — RECEIVER-SIDE DELTA NORMALIZATION. Massages
 *     incoming DATA deltas (source-ref handling, edge-link-injected
 *     filter) before app.handleMessage().
 *
 * @module lib/source-snapshot
 */

import type { SignalKApp } from "../foundation/types";
import {
  SOURCE_SNAPSHOT_MAX_PROVIDERS,
  SOURCE_SNAPSHOT_MAX_KEY_LENGTH,
  SOURCE_SNAPSHOT_MAX_STRING_LENGTH,
  SOURCE_SNAPSHOT_MAX_DEPTH,
  SOURCE_SNAPSHOT_MAX_ARRAY_LENGTH,
  SOURCE_SNAPSHOT_MAX_OBJECT_KEYS
} from "../foundation/constants";

export type SourceTree = Record<string, unknown>;

const BLOCKED_KEYS = new Set(["__proto__", "constructor", "prototype", "toJSON"]);

/** A key that shadows an Object.prototype member (hasOwnProperty, toString,
 *  valueOf, ...) breaks code that calls that member on the live /sources
 *  object, so it is never merged. */
function isBlockedKey(key: string): boolean {
  return BLOCKED_KEYS.has(key) || Object.prototype.hasOwnProperty.call(Object.prototype, key);
}
// Provider/sub-keys come from a peer; constrain to printable ASCII without
// control bytes so a malicious peer cannot pollute /signalk/v1/api/sources
// with control characters or overlong strings that would explode
// JSON-encoded API responses. Spaces and the broader printable range are
// allowed because legitimate provider names ("Arabella Compass", talker
// labels) and NMEA sentence keys exercise the full printable set.
// eslint-disable-next-line no-control-regex
const KEY_PATTERN = /^[\x20-\x7E]+$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function clonePlain(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((entry) => clonePlain(entry));
  }
  if (!isRecord(value)) {
    return value;
  }
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (!isBlockedKey(key)) {
      out[key] = clonePlain(entry);
    }
  }
  return out;
}

function isAcceptableKey(key: string): boolean {
  return (
    !isBlockedKey(key) &&
    key.length > 0 &&
    key.length <= SOURCE_SNAPSHOT_MAX_KEY_LENGTH &&
    KEY_PATTERN.test(key)
  );
}

function isAcceptableValue(value: unknown, depth: number): boolean {
  if (depth > SOURCE_SNAPSHOT_MAX_DEPTH) {
    return false;
  }
  if (value === null) {
    return true;
  }
  switch (typeof value) {
    case "string":
      return value.length <= SOURCE_SNAPSHOT_MAX_STRING_LENGTH;
    case "number":
      return Number.isFinite(value);
    case "boolean":
      return true;
    case "object": {
      if (Array.isArray(value)) {
        // Reject pathologically wide arrays before scanning them — without
        // this, an attacker who stays within depth/string rules can still
        // force O(N) work by sending one extremely long array.
        if (value.length > SOURCE_SNAPSHOT_MAX_ARRAY_LENGTH) {
          return false;
        }
        return value.every((entry) => isAcceptableValue(entry, depth + 1));
      }
      const record = value as Record<string, unknown>;
      const keys = Object.keys(record);
      if (keys.length > SOURCE_SNAPSHOT_MAX_OBJECT_KEYS) {
        return false;
      }
      for (const k of keys) {
        if (!isAcceptableKey(k)) {
          return false;
        }
        if (!isAcceptableValue(record[k], depth + 1)) {
          return false;
        }
      }
      return true;
    }
    default:
      return false;
  }
}

/**
 * Merge `incoming` into `target` in place. Every merged object, not only the
 * provider level, is capped at SOURCE_SNAPSHOT_MAX_OBJECT_KEYS keys: each
 * snapshot passes validation on its own, so without the cap rotating sub-keys
 * grew a provider's object without bound. Returns the number of new keys
 * dropped by the cap.
 */
function mergePlain(target: Record<string, unknown>, incoming: Record<string, unknown>): number {
  let dropped = 0;
  let size = Object.keys(target).length;
  for (const [key, incomingValue] of Object.entries(incoming)) {
    if (!isAcceptableKey(key)) {
      continue;
    }
    if (!isAcceptableValue(incomingValue, 1)) {
      continue;
    }
    const exists = Object.prototype.hasOwnProperty.call(target, key);
    const currentValue = exists ? target[key] : undefined;
    if (isRecord(currentValue) && isRecord(incomingValue)) {
      dropped += mergePlain(currentValue, incomingValue);
      continue;
    }
    if (!exists) {
      if (size >= SOURCE_SNAPSHOT_MAX_OBJECT_KEYS) {
        dropped++;
        continue;
      }
      size++;
    }
    target[key] = clonePlain(incomingValue);
  }
  return dropped;
}

function getSignalKRoot(app: Pick<SignalKApp, "debug">): Record<string, unknown> | null {
  const signalk = (app as unknown as { signalk?: { retrieve?: () => unknown } }).signalk;
  if (!signalk || typeof signalk.retrieve !== "function") {
    return null;
  }
  const root = signalk.retrieve();
  return isRecord(root) ? root : null;
}

export function collectSourceSnapshot(app: Pick<SignalKApp, "debug">): SourceTree | null {
  const root = getSignalKRoot(app);
  if (!root || !isRecord(root.sources)) {
    return null;
  }
  return clonePlain(root.sources) as SourceTree;
}

/** One-shot flag so the non-live-tree diagnostic is logged once per process. */
let warnedNonLiveTree = false;
/** The check re-calls retrieve() for an identity comparison; cap how many
 *  merges pay that cost — a tree that is live on the first few calls is
 *  effectively certain to stay live for the process lifetime. */
let livenessChecksRemaining = 5;

/**
 * This merge works by mutating the object `app.signalk.retrieve()` returns —
 * FullSignalK.retrieve() hands back its live root, and there is no public
 * plugin API for injecting `/sources` entries (handleMessage rewrites
 * `source.label` to the plugin id). If a future signalk-server returned a
 * copy instead, every merge would be silently lost, so verify liveness once
 * and surface the breakage instead of dropping replicated sources quietly.
 */
function warnIfTreeNotLive(
  app: Pick<SignalKApp, "debug"> & Partial<Pick<SignalKApp, "error">>,
  root: Record<string, unknown>
): void {
  if (warnedNonLiveTree || livenessChecksRemaining <= 0) {
    return;
  }
  livenessChecksRemaining--;
  if (getSignalKRoot(app) === root) {
    return;
  }
  warnedNonLiveTree = true;
  (app.error ?? app.debug)(
    "[source-snapshot] app.signalk.retrieve() no longer returns a live tree reference; " +
      "replicated /sources entries cannot be merged on this signalk-server version"
  );
}

export function mergeSourceSnapshot(
  app: Pick<SignalKApp, "debug"> & Partial<Pick<SignalKApp, "error">>,
  sources: unknown
): number {
  if (!isRecord(sources)) {
    return 0;
  }

  const root = getSignalKRoot(app);
  if (!root) {
    return 0;
  }
  warnIfTreeNotLive(app, root);
  if (!isRecord(root.sources)) {
    root.sources = {};
  }

  const target = root.sources as Record<string, unknown>;
  const before = Object.keys(target).length;
  const { limited, dropped, truncated } = filterAcceptableProviders(
    sources as Record<string, unknown>,
    target
  );
  if (dropped > 0 || truncated) {
    app.debug(
      `[source-snapshot] rejected ${dropped}${truncated ? "+" : ""} provider key(s) (validation/cap)`
    );
  }
  const cappedKeys = mergePlain(target, limited);
  if (cappedKeys > 0) {
    app.debug(
      `[source-snapshot] dropped ${cappedKeys} new key(s) over the ${SOURCE_SNAPSHOT_MAX_OBJECT_KEYS}-key per-object cap`
    );
  }
  return Object.keys(target).length - before;
}

/**
 * Validate incoming providers and enforce SOURCE_SNAPSHOT_MAX_PROVIDERS.
 *
 * Stops scanning incoming providers once the cap is reached so a
 * pathologically wide snapshot never gets fully iterated. The cap is also
 * enforced against the live tree: without that, each snapshot could add up to
 * the cap in new keys and rotating provider names would grow /sources without
 * bound. Merging into existing providers stays allowed at the cap.
 */
function filterAcceptableProviders(
  sources: Record<string, unknown>,
  target: Record<string, unknown>
): { limited: Record<string, unknown>; dropped: number; truncated: boolean } {
  const limited: Record<string, unknown> = {};
  // Cap the entries INSPECTED, not the entries accepted: gating on accepted
  // providers alone let a wide snapshot against an already-full target run
  // deep validation on every entry, since rejected entries never advanced the
  // counter.
  let inspected = 0;
  let dropped = 0;
  let truncated = false;
  let targetSize = Object.keys(target).length;
  for (const key in sources) {
    if (!Object.prototype.hasOwnProperty.call(sources, key)) {
      continue;
    }
    if (inspected >= SOURCE_SNAPSHOT_MAX_PROVIDERS) {
      // Don't count the remaining keys — even a shallow Object.keys() scan of
      // a pathologically wide decoded envelope is work the cap exists to skip.
      // The flag marks the drop count as a lower bound instead.
      truncated = true;
      break;
    }
    inspected++;
    const value = sources[key];
    if (!isAcceptableKey(key) || !isAcceptableValue(value, 1)) {
      dropped++;
      continue;
    }
    const isNewProvider = !Object.prototype.hasOwnProperty.call(target, key);
    if (isNewProvider && targetSize >= SOURCE_SNAPSHOT_MAX_PROVIDERS) {
      dropped++;
      continue;
    }
    if (isNewProvider) {
      targetSize++;
    }
    limited[key] = value;
  }
  return { limited, dropped, truncated };
}
