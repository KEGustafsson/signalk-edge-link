"use strict";

/**
 * Signal K Edge Link - the connection epoch
 *
 * The epoch names one run of a client: from one start to the next. Every packet is bound to it,
 * and a server tells by it which start of a client is the later one. So no two runs may have
 * the same one, and that of a client has to go up with every start. The clock alone does not
 * ensure that: a device without a battery for it starts with an old time. So the last epoch is
 * kept in a file.
 *
 * @module transport/reliability/connection-epoch
 */

import { randomInt } from "node:crypto";
import { loadConfigFileSafe, saveConfigFile } from "../../foundation/config-io";

/** Minimal logger shape accepted by the config-io helpers. */
interface Logger {
  debug?: (msg: string) => void;
  error?: (msg: string) => void;
}

/**
 * The lower part of an epoch is random, so that clients differ that start in the same second,
 * also if their devices are copies of each other. The upper part is the time in seconds.
 */
const RANDOM_PART = 2 ** 21;

/** The last second of which an epoch is a safe integer. It is in the year 2106. */
const LAST_SECOND = 2 ** 32 - 1;

/** An epoch above `last`, for a run that starts now. */
export function nextEpoch(last = 0): number {
  const now = Math.min(Math.floor(Date.now() / 1000), LAST_SECOND);
  const next = Math.floor(last / RANDOM_PART) + 1;
  // Once the clock was wrong by that much, nothing is above it. Then only the clock counts.
  const seconds = next > LAST_SECOND ? now : Math.max(now, next);
  return seconds * RANDOM_PART + randomInt(RANDOM_PART);
}

/**
 * The epoch for a run that starts now, above the one that is kept in the file, which it
 * replaces. If the file cannot be read or written, the client goes on: then the epoch goes up
 * as long as the clock does.
 *
 * @param epochFilePath - null to keep none
 */
export async function resolveMonotonicEpoch(
  epochFilePath: string | null,
  logger?: Logger
): Promise<number> {
  if (!epochFilePath) {
    return nextEpoch();
  }
  const kept = await loadConfigFileSafe(epochFilePath, logger);
  const last = kept.status === "ok" ? (kept.data as { epoch?: unknown } | null)?.epoch : 0;
  const epoch = nextEpoch(Number.isSafeInteger(last) ? (last as number) : 0);
  try {
    await saveConfigFile(epochFilePath, { epoch }, logger);
  } catch {
    /* best-effort persistence */
  }
  return epoch;
}
