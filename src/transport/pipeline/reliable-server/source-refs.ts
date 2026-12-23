"use strict";

/**
 * Signal K Edge Link - reliable server: structured-source references.
 *
 * Senders replace a repeated structured `source` with a reference to its
 * digest (codec/source-elision.ts). This module resolves the references in a
 * received delta, keeps updates with an unknown reference out of the source
 * registry, and asks the client for its sources again when one arrives.
 *
 * @module transport/pipeline/reliable-server/source-refs
 */

import {
  hasUnresolvedSource,
  restoreElidedSources,
  type RestoredSources
} from "../../../codec/source-elision";
import { SOURCE_REF_RESEND_REQUEST_INTERVAL_MS } from "../../../foundation/constants";
import type { Delta } from "../../../foundation/types";
import type { ServerContext, ClientSession } from "./context";
import { sendFullStatusRequest } from "./sessions";

/** The stable id a client's sources are filed under: its HELLO identity,
 *  else the id the delta carries, else "unknown". */
function stableSourceClientId(session: ClientSession | null, delta: Delta): string {
  const deltaRecord = delta as unknown as Record<string, unknown>;
  const deltaSourceInstanceId =
    typeof deltaRecord.sourceClientInstanceId === "string"
      ? (deltaRecord.sourceClientInstanceId as string) || null
      : null;
  return (
    (session && (session.sourceClientInstanceId || session.clientId)) ||
    deltaSourceInstanceId ||
    "unknown"
  );
}

/**
 * Upsert a delta into the source registry under a stable source-client id.
 * Each update whose source reference could not be resolved is left out: its
 * source is unknown here, and recording it under the source last seen for its
 * `$source` could attribute it to one it was not sent with. Other updates in
 * the same delta, including ones with the same `$source`, are kept.
 */
export function upsertSourceRegistry(
  ctx: ServerContext,
  deltaMessage: Delta,
  session: ClientSession | null
): void {
  const { state } = ctx;
  if (!state.sourceRegistry || typeof state.sourceRegistry.upsertFromDelta !== "function") {
    return;
  }
  let delta = deltaMessage;
  if (deltaMessage.updates.some(hasUnresolvedSource)) {
    const updates = deltaMessage.updates.filter((update) => !hasUnresolvedSource(update));
    if (updates.length === 0) {
      return;
    }
    delta = { ...deltaMessage, updates };
  }
  state.sourceRegistry.upsertFromDelta(delta, stableSourceClientId(session, deltaMessage));
}

/** What processDelta needs to know about the packet, and callbacks it raises toward its client. */
export interface DeltaReceiveHooks {
  /** Another client has got the address since the packet arrived. */
  senderReplaced?: boolean;
  /** A value-dedup sentinel arrived with no baseline. */
  onMissingBaseline?: () => void;
  /** `count` updates carried a source reference this server cannot resolve. */
  onUnknownSourceRef?: (count: number) => void;
}

/** Resolve the source references in `delta` against this server's cache,
 *  reporting the count of unresolvable ones to `onUnknownSourceRef`. */
export function restoreSessionSources(
  ctx: ServerContext,
  delta: Delta,
  session: ClientSession | null,
  onUnknownSourceRef?: (count: number) => void
): RestoredSources {
  const restored = restoreElidedSources(
    delta,
    ctx.sourceRefs,
    stableSourceClientId(session, delta)
  );
  if (restored.unresolvedCount > 0) {
    onUnknownSourceRef?.(restored.unresolvedCount);
  }
  return restored;
}

/**
 * Resend trigger for a client whose source references this server cannot
 * resolve: the source object they name was lost, or this server restarted or
 * evicted it. A FULL_STATUS_REQUEST makes the client send every source object
 * again. Rate-limited per session; while unresolvable references keep
 * arriving, the request is repeated, so a lost request is not final.
 */
export function makeUnknownSourceRefHandler(
  ctx: ServerContext,
  session: ClientSession | null,
  secretKey: string
): (count: number) => void {
  return (count: number) => {
    ctx.metrics.unknownSourceRefs = (ctx.metrics.unknownSourceRefs ?? 0) + count;
    const now = Date.now();
    if (!session || now - session.lastSourceRefRequestAt < SOURCE_REF_RESEND_REQUEST_INTERVAL_MS) {
      return;
    }
    session.lastSourceRefRequestAt = now;
    ctx.app.debug(
      `[v2-server] unknown source reference from ${session.key} — requesting its sources again`
    );
    sendFullStatusRequest(ctx, session, secretKey).catch((err: unknown) => {
      ctx.app.debug(
        `[v2-server] FULL_STATUS_REQUEST (source trigger) send failed: ${err instanceof Error ? err.message : String(err)}`
      );
    });
  };
}
