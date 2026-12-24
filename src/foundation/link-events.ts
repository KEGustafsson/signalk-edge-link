"use strict";

/**
 * When a link last failed in a way its counters cannot tell apart.
 *
 * The counters in {@link Metrics} only grow, so they cannot say whether a fault
 * is happening now. This keeps the times of the latest few occurrences of each
 * cause. Times are performance.now(), which a change of the system clock does
 * not move; boats without a clock battery set theirs from GPS after start-up.
 */

import type { LinkEvent, LinkEventRecord, Metrics } from "./types";

/** Occurrences kept per cause: enough to tell a repeated fault from a stray packet. */
export const LINK_EVENTS_KEPT = 3;

/**
 * What a connection starts with. Everything here is written while it runs, so
 * what a run left behind says nothing about the next one.
 */
export const NO_LINK_EVIDENCE: Readonly<Partial<Metrics>> = {
  linkStatus: undefined,
  linkEvents: undefined,
  lastAckedAt: undefined,
  lastHeardAt: undefined,
  lastAcceptedAt: undefined,
  lastVesselDataAt: undefined
};

export function noteLinkEvent(metrics: Metrics, event: LinkEvent, detail?: string): void {
  const events = (metrics.linkEvents ??= {});
  const record: LinkEventRecord = (events[event] ??= { times: [] });
  record.times.push(performance.now());
  if (record.times.length > LINK_EVENTS_KEPT) record.times.shift();
  if (detail !== undefined) record.detail = detail;
}

/**
 * The last `atLeast` occurrences of `event`, if they all lie within `windowMs`:
 * how long ago the first of them was, and the detail of the latest. `atLeast`
 * is at most {@link LINK_EVENTS_KEPT}.
 */
export function recentLinkEvent(
  metrics: Metrics,
  event: LinkEvent,
  windowMs: number,
  atLeast: number = LINK_EVENTS_KEPT
): { sinceMs: number; detail: string | undefined } | null {
  const record = metrics.linkEvents?.[event];
  if (!record) return null;
  const now = performance.now();
  const recent = record.times.filter((time) => now - time < windowMs);
  if (recent.length < atLeast) return null;
  return { sinceMs: now - recent[recent.length - atLeast], detail: record.detail };
}
