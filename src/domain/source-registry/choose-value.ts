"use strict";

/**
 * Per-field merge rule for source-registry identities: when an existing
 * record and an incoming update disagree, the later update timestamp wins,
 * except that a `$source`-only placeholder never replaces a real value.
 *
 * @module domain/source-registry/choose-value
 */

/** The non-empty value; on a conflict, the one with the later timestamp
 *  (`incoming` on a tie), counted in `conflicts`. */
export function chooseValue(
  current: unknown,
  incoming: unknown,
  currentTs: number,
  incomingTs: number,
  conflicts: { count: number }
): unknown {
  if (incoming === undefined || incoming === null || incoming === "") {
    return current;
  }
  if (current === undefined || current === null || current === "") {
    return incoming;
  }
  // Fast path: the six identity fields this runs over are primitives, so a
  // reference/value comparison settles almost every call without the two
  // JSON.stringify allocations.
  if (current === incoming) {
    return current;
  }
  if (typeof current !== "object" && typeof incoming !== "object") {
    conflicts.count++;
    return incomingTs >= currentTs ? incoming : current;
  }
  if (JSON.stringify(current) === JSON.stringify(incoming)) {
    return current;
  }
  conflicts.count++;
  return incomingTs >= currentTs ? incoming : current;
}

/** Pick a label or type; `placeholder` is its `$source`-only value
 *  (`legacy:<$source>`, `legacy`), which never replaces a real value and is
 *  always replaced by one: the sender's next full source restores a record
 *  created while the receiver had forgotten it (eviction, restart). */
export function pickOverPlaceholder(
  current: unknown,
  incoming: unknown,
  placeholder: string | undefined,
  pick: (current: unknown, incoming: unknown) => unknown
): unknown {
  if (placeholder === undefined || current === incoming) return pick(current, incoming);
  if (incoming === placeholder && current) return current;
  if (current === placeholder && incoming) return incoming;
  return pick(current, incoming);
}
