"use strict";

/**
 * Signal K Edge Link - elapsed time on the wall clock
 *
 * @module foundation/elapsed
 */

/**
 * Whether a time span has passed since a `Date.now()`. Also if the clock has been set back
 * since then: else the span would not pass until the clock has caught up, hours later.
 * So do not give it a `now` from before an `await`, when `since` can be from after it.
 */
export const hasPassed = (since: number, spanMs: number, now: number = Date.now()): boolean =>
  now - since >= spanMs || now < since;

/** Whether a `Date.now()` is at most a time span ago. Not if the clock has been set back since. */
export const isRecent = (since: number, spanMs: number, now: number = Date.now()): boolean =>
  now >= since && now - since <= spanMs;
