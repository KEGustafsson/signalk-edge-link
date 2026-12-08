"use strict";

/**
 * L1 codec — sender-side omission of repeated structured `source` objects.
 *
 * The receiver dispatches by `$source` and drops the structured `source`
 * whenever a fresh `$source` is present (source-dispatch.ts
 * prepareUpdateForDispatch), so repeating it on every update only costs bytes
 * (61 of 155 for a typical NMEA 2000 delta). It is sent once per
 * (context, `$source`), again whenever it changes, every
 * SOURCE_RESEND_INTERVAL_MS, and after a reset, and omitted otherwise. The
 * receiver's source registry remembers one per (client, context, `$source`)
 * and replaces it only with a source whose update timestamp is not older
 * (an update without a timestamp always replaces it), so the sender tracks
 * the source the receiver retains under that rule, not the last one it sent.
 * The receiver applies the rule in arrival order, and the reliable receiver
 * accepts packets out of order while it fills a gap. When the source changes
 * between two updates whose order decides the outcome (equal timestamps, or
 * either without one), the sender does not know which one the receiver
 * retains, so it keeps sending the source until an update with a later
 * timestamp than both carries it; after a change involving an update without
 * a timestamp, it always sends it.
 *
 * Updates without a `$source`, or with a stale `signalk-edge-link*` one, keep
 * their `source`: the receiver derives the dispatch key from it in that case.
 *
 * The send pipelines (v1 packCrypt, v2/v3 sendDelta) apply it after the path
 * filter and throttle, so only updates that are put on the wire mark their
 * source as sent; a failed send resets the state.
 *
 * @module codec/source-elision
 */

import type { Delta, DeltaUpdate } from "../foundation/types";
import type { DeltaPayload } from "./delta-sanitizer";
import { mapDeltaPayload } from "./delta-sanitizer/internal";
import { SOURCE_ELISION_MAX_SOURCE_JSON_LENGTH } from "../foundation/constants";

/** Resend interval so a receiver that lost its state relearns each source. */
export const SOURCE_RESEND_INTERVAL_MS = 60_000;
/** Bound on remembered (context, `$source`) pairs per connection. */
export const SOURCE_ELISION_MAX_ENTRIES = 4096;

export interface SourceElisionEntry {
  /** The source the receiver retains, as JSON. */
  repr: string;
  /** The timestamp it retains it with (-Infinity: none). */
  tsMs: number;
  /** When it was last sent (-Infinity: send it again). */
  atMs: number;
  /** When set, the source is omitted only once it is retained with a later
   *  timestamp than this: up to this timestamp the receiver may retain a
   *  different source, depending on arrival order. */
  ambiguousUpToMs?: number;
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

/** Make the next update per (context, `$source`) carry its `source` again.
 *  Called where the receiver may have lost state. Each entry keeps its
 *  retained source and timestamp: the receiver may still hold a newer source,
 *  so an older update sent after the reset must not become the baseline that
 *  later updates are omitted against. */
export function resetSourceElision(owner: object): void {
  const state = STATES.get(owner);
  if (!state) return;
  for (const entry of state.sent.values()) {
    entry.atMs = -Infinity;
  }
}

function isStaleEdgeLinkRef(sourceRef: string): boolean {
  return (
    sourceRef === "signalk-edge-link" ||
    sourceRef.startsWith("signalk-edge-link.") ||
    sourceRef.startsWith("signalk-edge-link:")
  );
}

/** The update timestamp under the receiver's rule (source-registry.ts
 *  withRememberedSource): an update without a parseable timestamp gives
 *  -Infinity, and its source replaces the retained one regardless of age. The
 *  receiver does not compare it against its own clock, which the sender
 *  cannot see. */
function updateTimestampMs(update: DeltaUpdate): number {
  const text = typeof update.timestamp === "string" ? update.timestamp.trim() : "";
  const parsed = text ? Date.parse(text) : NaN;
  return Number.isFinite(parsed) ? parsed : -Infinity;
}

/** The timestamp up to which the receiver's retained source depends on
 *  arrival order once `repr` at `tsMs` replaces `last`. A change between
 *  updates with equal timestamps makes it ambiguous up to that timestamp; a
 *  change involving an update without one makes it ambiguous for good, since
 *  a delayed untimed update replaces any source. */
function nextAmbiguity(
  last: SourceElisionEntry | undefined,
  repr: string,
  tsMs: number
): number | undefined {
  if (!last) return undefined;
  const previous = last.ambiguousUpToMs;
  if (last.repr === repr) return previous;
  if (tsMs === -Infinity || last.tsMs === -Infinity) return Infinity;
  if (tsMs === last.tsMs) return Math.max(previous ?? -Infinity, tsMs);
  return previous;
}

/** The entry once the receiver retains `repr` at `tsMs`, sent at `nowMs`. */
function retainedEntry(
  last: SourceElisionEntry | undefined,
  repr: string,
  tsMs: number,
  nowMs: number
): SourceElisionEntry {
  const entry: SourceElisionEntry = { repr, tsMs, atMs: nowMs };
  const ambiguousUpToMs = nextAmbiguity(last, repr, tsMs);
  if (ambiguousUpToMs !== undefined) entry.ambiguousUpToMs = ambiguousUpToMs;
  return entry;
}

/** Whether the receiver is known to retain `repr` and was sent it recently. */
function mayOmit(last: SourceElisionEntry, repr: string, nowMs: number): boolean {
  return (
    last.repr === repr &&
    nowMs - last.atMs < SOURCE_RESEND_INTERVAL_MS &&
    (last.ambiguousUpToMs === undefined || last.tsMs > last.ambiguousUpToMs)
  );
}

/** Returns the update with `source` removed when it may be omitted. */
function elideUpdate(
  context: string,
  update: DeltaUpdate,
  state: SourceElisionState,
  nowMs: number
): DeltaUpdate {
  const source = update?.source;
  const sourceRef = typeof update?.$source === "string" ? update.$source.trim() : "";
  if (!source || typeof source !== "object" || !sourceRef || isStaleEdgeLinkRef(sourceRef)) {
    return update;
  }
  const key = `${context}\u0000${sourceRef}`;
  const repr = JSON.stringify(source);
  if (repr.length > SOURCE_ELISION_MAX_SOURCE_JSON_LENGTH) {
    // The receiver does not remember a source this long, so it always goes
    // out and leaves the baseline unchanged.
    return update;
  }
  const last = state.sent.get(key);
  if (last && mayOmit(last, repr, nowMs)) {
    const { source: _omitted, ...rest } = update;
    return rest as DeltaUpdate;
  }
  const tsMs = updateTimestampMs(update);
  if (last && tsMs !== -Infinity && tsMs < last.tsMs) {
    // The receiver keeps the newer retained source, so this one goes out
    // explicitly until an update not older than the retained one carries it.
    return update;
  }
  state.sent.delete(key);
  state.sent.set(key, retainedEntry(last, repr, tsMs, nowMs));
  if (state.sent.size > SOURCE_ELISION_MAX_ENTRIES) {
    const oldest = state.sent.keys().next();
    if (!oldest.done) state.sent.delete(oldest.value);
  }
  return update;
}

/** Omit each update's `source` that the receiver has already been sent.
 *  Returns the input reference when nothing is omitted. */
export function elideRepeatedSources(
  delta: Delta,
  state: SourceElisionState,
  nowMs: number = Date.now()
): Delta {
  if (!delta || !Array.isArray(delta.updates)) {
    return delta;
  }
  const context = typeof delta.context === "string" ? delta.context : "";
  let updates: DeltaUpdate[] | null = null;
  for (let i = 0; i < delta.updates.length; i++) {
    const update = delta.updates[i];
    const next = elideUpdate(context, update, state, nowMs);
    if (next !== update && updates === null) {
      updates = delta.updates.slice(0, i);
    }
    if (updates !== null) {
      updates.push(next);
    }
  }
  return updates === null ? delta : { ...delta, updates };
}

/** {@link elideRepeatedSources} over each delta of a send payload, in order.
 *  Returns the input reference when nothing is omitted. */
export function elideRepeatedSourcesInPayload(
  payload: DeltaPayload,
  state: SourceElisionState,
  nowMs: number = Date.now()
): DeltaPayload {
  // elideRepeatedSources never returns null, so only an empty payload maps to
  // null; it carries nothing to elide.
  return mapDeltaPayload(payload, (d) => elideRepeatedSources(d, state, nowMs)) ?? payload;
}
