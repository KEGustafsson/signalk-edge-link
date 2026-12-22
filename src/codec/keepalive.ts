"use strict";

/**
 * Signal K Edge Link — the keepalive of a Basic (v1) client: an update without
 * values (see domain/keepalive-manager). An Advanced client sends HELLO and
 * HEARTBEAT packets instead.
 *
 * @module codec/keepalive
 */

import { isDeltaLike, isObject } from "./delta-sanitizer/internal";

/** Whether `deltas` are what a Basic client sends to say that it is there. */
export const isKeepalive = (deltas: readonly unknown[]): boolean =>
  deltas.length > 0 &&
  deltas.every(
    (delta) =>
      isDeltaLike(delta) &&
      (delta.context === undefined || typeof delta.context === "string") &&
      delta.updates.length > 0 &&
      delta.updates.every(
        (update: unknown) =>
          isObject(update) && Array.isArray(update.values) && update.values.length === 0
      )
  );
