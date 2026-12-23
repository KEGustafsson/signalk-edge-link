"use strict";

/**
 * Signal K Edge Link - monotonic connection epoch (H3 anti-replay)
 *
 * The epoch names a run of the client for the server, which orders a vessel's
 * HELLOs by it. Servers up to 4.5.0 also take a HELLO without a higher one for a
 * replay. So it must increase on every (re)start. Wall-clock time alone is not
 * monotonic across a device reboot without a working RTC, so the epoch is
 * persisted and advanced as `max(Date.now(), stored + 1)`.
 *
 * @module transport/reliability/connection-epoch
 */

import { loadConfigFileSafe, saveConfigFile } from "../../foundation/config-io";

/** Minimal logger shape accepted by the config-io helpers. */
interface Logger {
  debug?: (msg: string) => void;
  error?: (msg: string) => void;
}

/**
 * Resolve the next monotonic connection epoch from a persisted counter.
 * Persistence is best-effort: when the store is unavailable the value still
 * advances within this run, degrading to `Date.now()`-style behavior (correct
 * wherever the clock is sane across restarts).
 *
 * @param epochFilePath - File backing the persisted epoch, or null to skip
 *   persistence entirely (returns `Date.now()`).
 */
export async function resolveMonotonicEpoch(
  epochFilePath: string | null,
  logger?: Logger
): Promise<number> {
  const now = Date.now();
  if (!epochFilePath) {
    return now;
  }

  let stored = 0;
  const res = await loadConfigFileSafe(epochFilePath, logger);
  if (res.status === "ok") {
    const data = res.data as { epoch?: unknown } | null;
    const v = typeof data?.epoch === "number" ? data.epoch : 0;
    if (Number.isFinite(v) && v > 0) {
      stored = v;
    }
  }

  const epoch = Math.max(now, stored + 1);
  try {
    await saveConfigFile(epochFilePath, { epoch }, logger);
  } catch {
    /* best-effort persistence */
  }
  return epoch;
}
