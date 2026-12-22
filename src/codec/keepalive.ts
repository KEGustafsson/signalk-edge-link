"use strict";

/**
 * Signal K Edge Link — packets that only say that the sender is there.
 *
 * An idle Basic (v1) client sends one update without values (see
 * domain/keepalive-manager). Other senders may send an empty list.
 *
 * @module codec/keepalive
 */

import { isDeltaLike, isObject } from "./delta-sanitizer/internal";

/** Whether `deltas` are well-formed and hold no values at all. */
export const isKeepalive = (deltas: readonly unknown[]): boolean =>
  deltas.every(
    (delta) =>
      isDeltaLike(delta) &&
      delta.updates.every(
        (update: unknown) =>
          isObject(update) && Array.isArray(update.values) && update.values.length === 0
      )
  );
