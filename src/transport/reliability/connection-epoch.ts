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
import { join } from "node:path";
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

/** The epoch that a file holds, or 0. */
async function epochIn(filePath: string, logger?: Logger): Promise<number> {
  const kept = await loadConfigFileSafe(filePath, logger);
  const epoch = kept.status === "ok" ? (kept.data as { epoch?: unknown } | null)?.epoch : 0;
  return Number.isSafeInteger(epoch) ? (epoch as number) : 0;
}

/**
 * The epoch for a run that starts now, above the last one, which it replaces in its file. If the
 * file cannot be read or written, the client goes on: then the epoch goes up as long as the clock
 * does.
 *
 * Versions before 5.0.0 keep theirs in a file of their own, in milliseconds. It counts here, too,
 * but stays as it is: they go on from it after a way back.
 *
 * @param directory - that of the runtime files of the connection, or null to keep no epoch
 */
export async function resolveMonotonicEpoch(
  directory: string | null,
  logger?: Logger
): Promise<number> {
  if (!directory) {
    return nextEpoch();
  }
  const file = join(directory, "connection_epoch.json");
  const earlier = await epochIn(join(directory, "replay_epoch.json"), logger);
  const last = Math.max(await epochIn(file, logger), Math.floor(earlier / 1000) * RANDOM_PART);
  const epoch = nextEpoch(last);
  try {
    await saveConfigFile(file, { epoch }, logger);
  } catch {
    /* best-effort persistence */
  }
  return epoch;
}
