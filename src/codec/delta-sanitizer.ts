"use strict";

/**
 * L1 codec — delta sanitization public surface.
 * Composes own-data stripping + core SignalK sanitize with the split
 * quantize / throttle / filter concerns.
 *
 * @module codec/delta-sanitizer
 */

import type { Delta, DeltaUpdate, DeltaValue } from "../foundation/types";
import type { DeltaPayload } from "./delta-sanitizer/internal";
import { isObject, isDeltaLike, mapDeltaPayload } from "./delta-sanitizer/internal";

export type { DeltaPayload } from "./delta-sanitizer/internal";
export * from "./delta-sanitizer/quantize";
export * from "./delta-sanitizer/throttle";
export * from "./delta-sanitizer/filter";

/**
 * Path prefixes for data this plugin publishes locally. When the
 * `skipOwnData` option is set on a client connection, value entries with
 * matching paths are stripped before the delta is forwarded over the link so
 * the receiver's Signal K tree is not polluted with the sender's own
 * edge-link metrics. The `networking.edgeLink.*` subtree is owned entirely
 * by this plugin so the whole prefix is matched.
 */
const OWN_DATA_PATH_PREFIXES = ["networking.edgeLink."];

/**
 * RTT paths the plugin publishes — kept by `stripOwnDataFromDelta` even when
 * `skipOwnData` is on, because operators rely on RTT for link-health
 * visibility on both sides of the link. Covers v1 modem RTT
 * (`networking.modem.rtt`, `networking.modem.<instanceId>.rtt`) and v2
 * edge-link RTT (`networking.edgeLink.rtt`,
 * `networking.edgeLink.<instanceId>.rtt`).
 */
const RTT_PATH_RE = /^networking\.(?:modem|edgeLink)(?:\.[^.]+)?\.rtt$/;

function isOwnDataPath(path: unknown): boolean {
  if (typeof path !== "string") {
    return false;
  }
  // RTT paths (modem + edgeLink, namespaced or not) are always forwarded so
  // the receiver retains link-health visibility regardless of skipOwnData.
  if (RTT_PATH_RE.test(path)) {
    return false;
  }
  for (const prefix of OWN_DATA_PATH_PREFIXES) {
    // prefix.slice(0, -1) drops the trailing ".", so a published path that
    // matches the prefix root exactly (e.g. just "networking.edgeLink") still
    // counts as own data; startsWith(prefix) covers everything underneath.
    if (path === prefix.slice(0, -1) || path.startsWith(prefix)) {
      return true;
    }
  }
  return false;
}

/** Result of stripping own data from a single update. */
type StripUpdateResult =
  | { kind: "unchanged"; update: DeltaUpdate }
  | { kind: "replaced"; update: DeltaUpdate }
  | { kind: "dropped" };

/**
 * Strip own-data value/meta entries from a single update.
 * Returns whether the update is unchanged, replaced, or dropped entirely.
 */
function stripOwnDataFromUpdate(update: DeltaUpdate): StripUpdateResult {
  const rawValues = Array.isArray(update.values) ? update.values : [];
  const values = rawValues.filter((v) => !isOwnDataPath((v as DeltaValue)?.path));
  const valuesChanged = values.length !== rawValues.length;

  const rawMeta = Array.isArray(update.meta) ? update.meta : null;
  const meta = rawMeta ? rawMeta.filter((m) => !isOwnDataPath(m?.path)) : null;
  const metaChanged = rawMeta !== null && meta !== null && meta.length !== rawMeta.length;

  if (values.length === 0 && (!meta || meta.length === 0)) {
    return { kind: "dropped" };
  }

  if (!valuesChanged && !metaChanged) {
    return { kind: "unchanged", update };
  }

  const next: DeltaUpdate = { ...update, values };
  if (meta && meta.length > 0) {
    next.meta = meta;
  } else if (rawMeta) {
    delete next.meta;
  }
  return { kind: "replaced", update: next };
}

/**
 * Drop value/meta entries whose paths are owned by this plugin. Returns null
 * when nothing remains to forward. Updates that become empty are dropped; the
 * delta is dropped entirely when no updates survive.
 */
export function stripOwnDataFromDelta(delta: Delta | null | undefined): Delta | null {
  if (!delta || !Array.isArray(delta.updates)) {
    return null;
  }

  let changed = false;
  const surviving: DeltaUpdate[] = [];

  for (const update of delta.updates) {
    const result = stripOwnDataFromUpdate(update);
    if (result.kind === "dropped") {
      changed = true;
    } else {
      if (result.kind === "replaced") {
        changed = true;
      }
      surviving.push(result.update);
    }
  }

  if (surviving.length === 0) {
    return null;
  }

  if (!changed) {
    return delta;
  }

  return { ...delta, updates: surviving };
}

/** Deepest object/array nesting accepted in a value. A received value nested
 *  thousands of levels deep passed sanitize and made every later
 *  JSON.stringify / recursive walk throw RangeError. */
export const MAX_VALUE_DEPTH = 32;
/** Most object/array/leaf nodes accepted in one value. */
export const MAX_VALUE_NODES = 10_000;

const UNSAFE_PATH_SEGMENTS = new Set(["__proto__", "constructor", "prototype"]);

function hasUnsafeSegment(path: string): boolean {
  // Cheap substring pre-check: the split only runs for the rare path that
  // contains one of the names at all.
  if (!path.includes("__proto__") && !path.includes("constructor") && !path.includes("prototype")) {
    return false;
  }
  return path.split(".").some((segment) => UNSAFE_PATH_SEGMENTS.has(segment));
}

/**
 * A value path is a non-blank string without prototype-bearing segments, or
 * exactly "" with a plain-object value: the Signal K root-attribute form
 * (`{path: "", value: {name, mmsi, ...}}`) that AIS static data uses.
 */
function isValidValuePath(path: unknown, value: unknown): path is string {
  if (typeof path !== "string") {
    return false;
  }
  if (path === "") {
    return isObject(value);
  }
  return path.trim().length > 0 && !hasUnsafeSegment(path);
}

/** Outcome of walking a value: acceptable as-is, acceptable once non-finite
 *  numbers become null, or rejected. */
type ValueCheck = "ok" | "normalize" | "reject";

interface WalkBudget {
  nodes: number;
}

function checkValue(value: unknown, depth: number, budget: WalkBudget): ValueCheck {
  if (++budget.nodes > MAX_VALUE_NODES) {
    return "reject";
  }
  switch (typeof value) {
    case "string":
    case "boolean":
      return "ok";
    case "number":
      return Number.isFinite(value) ? "ok" : "normalize";
    case "object":
      return value === null ? "ok" : checkContainer(value, depth, budget);
    default:
      // undefined, bigint, symbol, function: JSON drops or throws on them.
      return "reject";
  }
}

function checkContainer(value: object, depth: number, budget: WalkBudget): ValueCheck {
  if (depth >= MAX_VALUE_DEPTH) {
    return "reject";
  }
  let result: ValueCheck = "ok";
  if (Array.isArray(value)) {
    if (value.length > MAX_VALUE_NODES) return "reject";
    for (let i = 0; i < value.length; i++) {
      // JSON and msgpack both encode an undefined element (or hole) as null,
      // which the receiver counts as a node, so count it here as well.
      if (value[i] === undefined) {
        if (++budget.nodes > MAX_VALUE_NODES) return "reject";
        continue;
      }
      const r = checkValue(value[i], depth + 1, budget);
      if (r === "reject") return r;
      if (r === "normalize") result = r;
    }
    return result;
  }
  for (const key of Object.keys(value)) {
    if (UNSAFE_PATH_SEGMENTS.has(key)) {
      return "reject";
    }
    const entry = (value as Record<string, unknown>)[key];
    // An undefined property is dropped by JSON and by the msgpack encoder
    // (ignoreUndefined), so it is not a reason to reject the whole value.
    if (entry === undefined) continue;
    const r = checkValue(entry, depth + 1, budget);
    if (r === "reject") return r;
    if (r === "normalize") result = r;
  }
  return result;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!isObject(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** Replace NaN/±Infinity with null, the way JSON.stringify encodes them, so a
 *  msgpack link delivers the same value a JSON link does. Only arrays and
 *  plain objects are rebuilt; any other object (a Date, a class instance) is
 *  returned as is, so it encodes the same as on the path that skips this. */
function normalizeNonFinite(value: unknown): unknown {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }
  if (Array.isArray(value)) {
    return value.map(normalizeNonFinite);
  }
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value)) {
      out[key] = normalizeNonFinite(value[key]);
    }
    return out;
  }
  return value;
}

/**
 * Validate one value entry. Returns the entry unchanged, a copy with
 * non-finite numbers replaced by null, or null to drop it. An entry without a
 * value (or with `value: undefined`) is dropped: Signal K requires `value`,
 * and JSON would strip it to a bare `{path}`. `value: null` is valid.
 */
function sanitizeValueEntry(rawValue: unknown): DeltaValue | null {
  if (!isObject(rawValue) || !isValidValuePath(rawValue.path, rawValue.value)) {
    return null;
  }
  const value = rawValue.value;
  if (value === undefined) {
    return null;
  }
  // Scalars are the common case; skip the walk for them.
  if (value === null || typeof value === "string" || typeof value === "boolean") {
    return rawValue as unknown as DeltaValue;
  }
  const check = checkValue(value, 0, { nodes: 0 });
  if (check === "reject") {
    return null;
  }
  if (check === "normalize") {
    return { ...(rawValue as unknown as DeltaValue), value: normalizeNonFinite(value) };
  }
  return rawValue as unknown as DeltaValue;
}

/** Result of sanitizing a single update for Signal K. */
type SanitizeUpdateResult =
  | { kind: "unchanged"; update: DeltaUpdate }
  | { kind: "replaced"; update: DeltaUpdate }
  | { kind: "dropped" };

/**
 * Sanitize a single raw update: drop invalid value entries and report whether
 * the update is unchanged, replaced, or dropped entirely (no valid values and
 * no meta).
 */
function sanitizeUpdateForSignalK(rawUpdate: unknown): SanitizeUpdateResult {
  if (!isObject(rawUpdate)) {
    return { kind: "dropped" };
  }

  const update = rawUpdate as unknown as DeltaUpdate;
  let updateChanged = false;
  const rawValues = Array.isArray(update.values) ? (update.values as unknown[]) : [];
  if (!Array.isArray(update.values)) {
    updateChanged = true;
  }

  // Allocate the filtered array only once something actually needs filtering.
  // This runs per update of every delta (hundreds per second on an NMEA2000
  // vessel, and twice per outbound delta because the sender re-sanitizes a
  // payload the producer already sanitized), and the overwhelmingly common case
  // is that nothing changes.
  let values: DeltaValue[] | null = null;
  let validCount = 0;
  for (let i = 0; i < rawValues.length; i++) {
    const rawValue = rawValues[i];
    const entry = sanitizeValueEntry(rawValue);
    if (entry === null || entry !== rawValue) {
      if (values === null) {
        // First rejection or rewrite: materialize the values accepted so far.
        values = rawValues.slice(0, i) as unknown as DeltaValue[];
      }
      updateChanged = true;
      if (entry === null) {
        continue;
      }
    }
    validCount++;
    if (values !== null) {
      values.push(entry);
    }
  }

  const hasMeta = Array.isArray(update.meta) && update.meta.length > 0;
  if (validCount === 0 && !hasMeta) {
    return { kind: "dropped" };
  }

  if (!updateChanged) {
    return { kind: "unchanged", update };
  }
  return { kind: "replaced", update: { ...update, values: values ?? [] } };
}

/**
 * Remove Signal K value entries that the server will reject before calling
 * app.handleMessage or forwarding over the link. Metadata-only updates are
 * preserved, but updates with neither valid values nor meta are dropped.
 */
export function sanitizeDeltaForSignalK(delta: Delta | null | undefined): Delta | null {
  if (!delta || !Array.isArray(delta.updates)) {
    return null;
  }
  // A missing context means "self" to Signal K; any non-string one is garbage
  // that downstream string handling (fleet scope, meta keys) would mishandle.
  if (delta.context !== undefined && typeof delta.context !== "string") {
    return null;
  }

  // As above: build the replacement array lazily so an unchanged delta — the
  // common case — costs no allocation at all.
  let sanitizedUpdates: DeltaUpdate[] | null = null;
  let keptCount = 0;
  const rawUpdates = delta.updates as unknown[];

  for (let i = 0; i < rawUpdates.length; i++) {
    const result = sanitizeUpdateForSignalK(rawUpdates[i]);
    if (result.kind === "dropped") {
      if (sanitizedUpdates === null) {
        sanitizedUpdates = (delta.updates as DeltaUpdate[]).slice(0, i);
      }
      continue;
    }
    if (result.kind === "replaced" && sanitizedUpdates === null) {
      sanitizedUpdates = (delta.updates as DeltaUpdate[]).slice(0, i);
    }
    keptCount++;
    if (sanitizedUpdates !== null) {
      sanitizedUpdates.push(result.update);
    }
  }

  if (keptCount === 0) {
    return null;
  }

  if (sanitizedUpdates === null) {
    return delta;
  }

  return {
    ...delta,
    updates: sanitizedUpdates
  };
}

export function sanitizeDeltaPayloadForSignalK(delta: DeltaPayload): DeltaPayload | null {
  return mapDeltaPayload(delta, sanitizeDeltaForSignalK);
}
