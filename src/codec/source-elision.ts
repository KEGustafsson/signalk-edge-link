"use strict";

/**
 * L1 codec — content-addressed references for repeated structured `source`
 * objects.
 *
 * The receiver dispatches by `$source` and drops the structured `source`
 * before Signal K sees it (source-dispatch.ts prepareUpdateForDispatch); only
 * its source registry reads it. Repeating it on every update therefore only
 * costs bytes (61 of 155 for a typical NMEA 2000 delta).
 *
 * Sender: per (context, `$source`), the first update, an update whose source
 * changed, the first one after SOURCE_RESEND_INTERVAL_MS and the first one
 * after a reset carry the source object. Every other update carries a
 * reference instead: `source: "#<digest>"`, where the digest is a hash of the
 * source's canonical JSON ({@link sourceDigest}).
 *
 * Receiver ({@link restoreElidedSources}): every source object that arrives
 * is stored under the digest the receiver computes itself, and a reference is
 * replaced with the object stored under that digest. A reference therefore
 * names one exact source and is never resolved to another, whatever the
 * receiver missed: lost or reordered packets, gaps acknowledged past, a
 * restart or an evicted entry. When the digest is unknown, the update is
 * passed on without a source and reported, so the caller can keep it out of
 * the source registry and ask the sender to send its sources again.
 *
 * A string `source` is not a Signal K source object. The sender drops one
 * before sending, so on the wire a string `source` is always a reference.
 * Updates without a `$source`, or with a stale `signalk-edge-link*` one, keep
 * their source object: the receiver derives the dispatch key from it.
 *
 * @module codec/source-elision
 */

import { createHash } from "crypto";
import type { Delta, DeltaUpdate } from "../foundation/types";
import type { DeltaPayload } from "./delta-sanitizer";
import { mapDeltaPayload } from "./delta-sanitizer/internal";
import {
  SOURCE_ELISION_MAX_SOURCE_JSON_LENGTH,
  SOURCE_REF_CACHE_MAX_ENTRIES,
  SOURCE_REF_CACHE_MAX_JSON_LENGTH
} from "../foundation/constants";
import { hasPassed } from "../foundation/elapsed";

/** Resend interval so a receiver that lost its state relearns each source
 *  even when it cannot ask for it (v1 has no return channel). */
export const SOURCE_RESEND_INTERVAL_MS = 60_000;
/** Bound on remembered (context, `$source`) pairs per connection. */
export const SOURCE_ELISION_MAX_ENTRIES = 4096;
/** Characters of the base64url SHA-256 digest a reference carries (72 bits). */
export const SOURCE_DIGEST_LENGTH = 12;

const SOURCE_REF_PATTERN = new RegExp(`^#[A-Za-z0-9_-]{${SOURCE_DIGEST_LENGTH}}$`);
/** JSON.stringify escapes a lone surrogate; a UTF-8 encoder replaces it, so
 *  the two ends would hash different text. Such a source is always sent. */
const ESCAPED_SURROGATE = /\\ud[89a-f][0-9a-f]{2}/i;

/** Thrown from the canonicalizing replacer for a value JSON would change. */
const NOT_EXACT = new Error("source is not exactly representable as JSON");

/** Sort an object's own keys. The copy has no prototype, so an own
 *  `__proto__` key stays a key instead of reaching the prototype setter. */
function sortedCopy(value: object): Record<string, unknown> {
  const sorted = Object.create(null) as Record<string, unknown>;
  for (const key of Object.keys(value).sort()) {
    sorted[key] = (value as Record<string, unknown>)[key];
  }
  return sorted;
}

/** JSON.stringify replacer that sorts keys and refuses values JSON would
 *  turn into something else. An undefined, function or symbol property is
 *  left out, as it would be in a JSON payload; in an array it would become
 *  null, so it is refused there. */
function canonicalReplacer(this: unknown, _key: string, value: unknown): unknown {
  if (typeof value === "number" && !Number.isFinite(value)) {
    throw NOT_EXACT;
  }
  if (
    Array.isArray(this) &&
    (value === undefined || typeof value === "function" || typeof value === "symbol")
  ) {
    throw NOT_EXACT;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return value;
  }
  return sortedCopy(value);
}

/** The canonical JSON both ends hash: JSON.stringify with object keys sorted
 *  at every level. Null when the source cannot be referenced, so it is always
 *  sent in full: JSON would not restore it exactly (BigInt, cycles, NaN,
 *  ±Infinity, an array holding undefined), it is longer than
 *  SOURCE_ELISION_MAX_SOURCE_JSON_LENGTH, or it contains a lone surrogate. */
export function canonicalSourceJson(source: unknown): string | null {
  let json: string | undefined;
  try {
    json = JSON.stringify(source, canonicalReplacer);
  } catch {
    return null;
  }
  if (
    typeof json !== "string" ||
    json.length > SOURCE_ELISION_MAX_SOURCE_JSON_LENGTH ||
    ESCAPED_SURROGATE.test(json)
  ) {
    return null;
  }
  return json;
}

/** Digest of a canonical source JSON: base64url SHA-256, truncated. */
export function sourceDigest(canonicalJson: string): string {
  return createHash("sha256")
    .update(canonicalJson)
    .digest("base64url")
    .slice(0, SOURCE_DIGEST_LENGTH);
}

/** Whether `value` is a source reference as it appears on the wire. */
export function isSourceRef(value: unknown): value is string {
  return typeof value === "string" && SOURCE_REF_PATTERN.test(value);
}

function isSourceObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function isStaleEdgeLinkRef(sourceRef: string): boolean {
  return (
    sourceRef === "signalk-edge-link" ||
    sourceRef.startsWith("signalk-edge-link.") ||
    sourceRef.startsWith("signalk-edge-link:")
  );
}

function withoutSource(update: DeltaUpdate): DeltaUpdate {
  const { source: _dropped, ...rest } = update;
  return rest as DeltaUpdate;
}

/** Apply `fn` to each update, copying the delta only when one changes. */
function mapUpdates(delta: Delta, fn: (update: DeltaUpdate) => DeltaUpdate): Delta {
  let updates: DeltaUpdate[] | null = null;
  for (let i = 0; i < delta.updates.length; i++) {
    const update = delta.updates[i];
    const next = fn(update);
    if (next !== update && updates === null) {
      updates = delta.updates.slice(0, i);
    }
    if (updates !== null) {
      updates.push(next);
    }
  }
  return updates === null ? delta : { ...delta, updates };
}

// ── Sender ──────────────────────────────────────────────────────────────────

export interface SourceElisionEntry {
  /** Canonical JSON of the source last sent as an object. */
  json: string;
  /** The reference that names it. */
  ref: string;
  /** When it was last sent as an object (-Infinity: send it again). */
  atMs: number;
}

export interface SourceElisionState {
  /** Per (context, `$source`). */
  sent: Map<string, SourceElisionEntry>;
}

export function createSourceElisionState(): SourceElisionState {
  return { sent: new Map() };
}

/** Per-owner state (one owner per connection), so callers that share the
 *  owner object need no extra wiring to reach the same state. */
const STATES = new WeakMap<object, SourceElisionState>();

export function sourceElisionStateFor(owner: object): SourceElisionState {
  let state = STATES.get(owner);
  if (!state) {
    state = createSourceElisionState();
    STATES.set(owner, state);
  }
  return state;
}

/** Make the next update per (context, `$source`) carry its source object
 *  again. Called where the receiver may have lost state, or asked for it. */
export function resetSourceElision(owner: object): void {
  const state = STATES.get(owner);
  if (!state) return;
  for (const entry of state.sent.values()) {
    entry.atMs = -Infinity;
  }
}

function remember(state: SourceElisionState, key: string, entry: SourceElisionEntry): void {
  state.sent.delete(key);
  state.sent.set(key, entry);
  if (state.sent.size > SOURCE_ELISION_MAX_ENTRIES) {
    const oldest = state.sent.keys().next();
    if (!oldest.done) state.sent.delete(oldest.value);
  }
}

/** Returns the update with its source replaced by a reference when the
 *  receiver was sent that source recently. */
function elideUpdate(
  context: string,
  update: DeltaUpdate,
  state: SourceElisionState,
  nowMs: number
): DeltaUpdate {
  const source: unknown = update?.source;
  if (source === undefined) {
    return update;
  }
  if (!isSourceObject(source)) {
    // Not a source object, so the receiver ignores it; dropping it keeps a
    // string `source` on the wire reserved for references.
    return withoutSource(update);
  }
  const sourceRef = typeof update.$source === "string" ? update.$source.trim() : "";
  if (!sourceRef || isStaleEdgeLinkRef(sourceRef)) {
    return update;
  }
  const json = canonicalSourceJson(source);
  if (json === null) {
    return update;
  }
  const key = `${context}\u0000${sourceRef}`;
  const last = state.sent.get(key);
  if (last && last.json === json && !hasPassed(last.atMs, SOURCE_RESEND_INTERVAL_MS, nowMs)) {
    return { ...update, source: last.ref as unknown as DeltaUpdate["source"] };
  }
  const ref = last && last.json === json ? last.ref : `#${sourceDigest(json)}`;
  remember(state, key, { json, ref, atMs: nowMs });
  return update;
}

/** Replace each update's source with a reference when the receiver was sent
 *  it recently. Returns the input reference when nothing changes. */
export function elideRepeatedSources(
  delta: Delta,
  state: SourceElisionState,
  nowMs: number = Date.now()
): Delta {
  if (!delta || !Array.isArray(delta.updates)) {
    return delta;
  }
  const context = typeof delta.context === "string" ? delta.context : "";
  return mapUpdates(delta, (update) => elideUpdate(context, update, state, nowMs));
}

/** {@link elideRepeatedSources} over each delta of a send payload, in order.
 *  Returns the input reference when nothing changes. */
export function elideRepeatedSourcesInPayload(
  payload: DeltaPayload,
  state: SourceElisionState,
  nowMs: number = Date.now()
): DeltaPayload {
  // elideRepeatedSources never returns null, so only an empty payload maps to
  // null; it carries nothing to elide.
  return mapDeltaPayload(payload, (d) => elideRepeatedSources(d, state, nowMs)) ?? payload;
}

// ── Receiver ────────────────────────────────────────────────────────────────

/**
 * Source objects by (client, digest), as canonical JSON. Insertion-ordered
 * LRU, refreshed on every hit, bounded by entry count and by total length
 * (each entry counts its key plus its JSON), so no client can make it hold
 * more than a few MiB. An evicted entry is an ordinary miss.
 */
export interface SourceRefCache {
  entries: Map<string, string>;
  totalLength: number;
  maxEntries: number;
  maxTotalLength: number;
}

export function createSourceRefCache(
  maxEntries: number = SOURCE_REF_CACHE_MAX_ENTRIES,
  maxTotalLength: number = SOURCE_REF_CACHE_MAX_JSON_LENGTH
): SourceRefCache {
  return { entries: new Map(), totalLength: 0, maxEntries, maxTotalLength };
}

function cacheDelete(cache: SourceRefCache, key: string): void {
  const json = cache.entries.get(key);
  if (json !== undefined) {
    cache.totalLength -= key.length + json.length;
    cache.entries.delete(key);
  }
}

function cacheSet(cache: SourceRefCache, key: string, json: string): void {
  cacheDelete(cache, key);
  cache.entries.set(key, json);
  cache.totalLength += key.length + json.length;
  while (cache.entries.size > cache.maxEntries || cache.totalLength > cache.maxTotalLength) {
    const oldest = cache.entries.keys().next();
    if (oldest.done) break;
    cacheDelete(cache, oldest.value);
  }
}

function cacheGet(cache: SourceRefCache, key: string): string | undefined {
  const json = cache.entries.get(key);
  if (json !== undefined) {
    cache.entries.delete(key);
    cache.entries.set(key, json);
  }
  return json;
}

/** Marks an update whose source reference was unknown; it is passed on
 *  without a source. A symbol, so encoders and Signal K never see it; object
 *  spread copies it, so it survives sanitizing. */
export const UNRESOLVED_SOURCE: unique symbol = Symbol("unresolvedSource");

/** Whether the receiver could not resolve this update's source reference. */
export function hasUnresolvedSource(update: DeltaUpdate | null | undefined): boolean {
  return !!update && (update as unknown as Record<symbol, unknown>)[UNRESOLVED_SOURCE] === true;
}

export interface RestoredSources {
  /** The delta with every resolvable reference replaced by its source; each
   *  update whose reference was unknown is marked {@link UNRESOLVED_SOURCE}. */
  delta: Delta;
  /** Number of updates whose reference was unknown. */
  unresolvedCount: number;
}

function restoreUpdate(
  update: DeltaUpdate,
  cache: SourceRefCache,
  clientKey: string,
  counter: { unresolved: number }
): DeltaUpdate {
  const source: unknown = update?.source;
  if (isSourceObject(source)) {
    const json = canonicalSourceJson(source);
    if (json !== null) {
      cacheSet(cache, `${clientKey}\u0000${sourceDigest(json)}`, json);
    }
    return update;
  }
  if (!isSourceRef(source)) {
    return update;
  }
  const json = cacheGet(cache, `${clientKey}\u0000${source.slice(1)}`);
  if (json !== undefined) {
    return { ...update, source: JSON.parse(json) as DeltaUpdate["source"] };
  }
  counter.unresolved++;
  const marked = withoutSource(update);
  (marked as unknown as Record<symbol, unknown>)[UNRESOLVED_SOURCE] = true;
  return marked;
}

/** Replace each source reference in a received delta with the source object
 *  it names. Source objects from `clientKey` are stored for later
 *  references; a reference resolves only to an object from the same client. */
export function restoreElidedSources(
  delta: Delta,
  cache: SourceRefCache,
  clientKey: string
): RestoredSources {
  if (!delta || !Array.isArray(delta.updates)) {
    return { delta, unresolvedCount: 0 };
  }
  const counter = { unresolved: 0 };
  const restored = mapUpdates(delta, (update) => restoreUpdate(update, cache, clientKey, counter));
  return { delta: restored, unresolvedCount: counter.unresolved };
}
