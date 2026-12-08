"use strict";

/**
 * The structured `source` the receiver last kept per (client, context,
 * `$source`), used to restore sources a sender omits (codec/source-elision.ts).
 * Insertion-ordered LRU bounded by entry count and by total length, where
 * each entry counts its key (which carries the unbounded context) plus its
 * source's JSON, so no client can make it hold more than a few MiB. A dropped
 * entry is a cache miss, which source-registry.ts handles.
 *
 * @module domain/source-registry/remembered-sources
 */

import {
  SOURCE_REGISTRY_MAX_RECORDS,
  SOURCE_REGISTRY_REMEMBERED_SOURCES_MAX_JSON_LENGTH
} from "../../foundation/constants";

export interface RememberedSource {
  source: Record<string, unknown>;
  /** The carrying update's timestamp; -Infinity when it had none. */
  tsMs: number;
  /** JSON length of `source`; counted against the total with the key length. */
  length: number;
}

export interface RememberedSources {
  get(key: string): RememberedSource | undefined;
  set(key: string, entry: RememberedSource): void;
}

export function createRememberedSources(
  maxEntries: number = SOURCE_REGISTRY_MAX_RECORDS,
  maxTotalLength: number = SOURCE_REGISTRY_REMEMBERED_SOURCES_MAX_JSON_LENGTH
): RememberedSources {
  const entries = new Map<string, RememberedSource>();
  let totalLength = 0;

  function remove(key: string): void {
    const entry = entries.get(key);
    if (entry) {
      totalLength -= key.length + entry.length;
      entries.delete(key);
    }
  }

  return {
    get: (key) => entries.get(key),
    set(key, entry) {
      remove(key);
      entries.set(key, entry);
      totalLength += key.length + entry.length;
      while (entries.size > maxEntries || totalLength > maxTotalLength) {
        const oldest = entries.keys().next();
        if (oldest.done) break;
        remove(oldest.value);
      }
    }
  };
}
