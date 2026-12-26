"use strict";

/**
 * Signal K Edge Link - What a client has reported about its link
 *
 * @module foundation/remote-quality
 */

import { REMOTE_TELEMETRY_TTL_MS } from "./constants";
import type { RemoteNetworkQuality } from "./types";

/**
 * The readings that came in the last 15 seconds. A report can lack a reading, so
 * each has a time of its own: with value dedup, the server drops one that has not
 * changed while an earlier packet is missing.
 */
export function currentReadings(
  remote: Partial<RemoteNetworkQuality> = {},
  now: number = performance.now()
): Partial<RemoteNetworkQuality> {
  const { receivedAt = {} } = remote;
  const isCurrent = ([name]: [string, unknown]) =>
    now - receivedAt[name] <= REMOTE_TELEMETRY_TTL_MS;
  return Object.fromEntries(Object.entries(remote).filter(isCurrent));
}
