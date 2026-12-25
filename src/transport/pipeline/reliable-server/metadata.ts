"use strict";

/**
 * Signal K Edge Link - Reliable Server Pipeline: METADATA packet handling
 *
 * Envelope sequence dedup/stale-drop and decode/dispatch of METADATA (0x06)
 * packets (metadata entries and source snapshots).
 *
 * @module transport/pipeline/reliable-server/metadata
 */

import { decryptBinary } from "../../../codec/crypto";
import {
  decompressForParse,
  PayloadTooLargeError,
  safeMsgpackDecode
} from "../../../codec/safe-decode";
import { DecryptError } from "../../../foundation/result";
import { decodeMetaEntry } from "../../../codec/path-dictionary";
import { EDGE_LINK_PROVIDER_ID } from "../../../codec/source-dispatch";
import { mergeSourceSnapshot } from "../../../codec/source-snapshot";
import { ParsedPacket } from "../../../codec/packet-codec";
import { fleetOriginRejected } from "./fleet";
import { noteUplink } from "./fleet-relay";
import { runsAt } from "./context";
import { unknownRunAt } from "./runs";
import { metaEntryWithinBounds } from "./meta-bounds";
import type { ServerContext, ClientRun, ClientSession, EnvelopeOrder, Place } from "./context";
import type { Delta } from "../../../foundation/types";

import { MAX_PARSE_PAYLOAD_SIZE } from "../../../foundation/constants";

interface MetaEnvelope {
  v?: number;
  kind?: string;
  seq?: number;
  idx?: number;
  total?: number;
  sources?: Record<string, unknown>;
  entries?: Array<{
    context?: string;
    path?: string | number;
    meta?: Record<string, unknown>;
  }>;
}

/**
 * Number of recent envelope sequences whose chunk-index sets are retained.
 *
 * A multi-chunk envelope shares one `seq` and is split across `idx` values.
 * Tracking only the newest seq meant that receiving any chunk of envelope N+1
 * discarded envelope N's state, so a straggling chunk of N — one ordinary UDP
 * reordering, routine on a bonded or multi-hop path — was then rejected as
 * "stale" and those entries never reached the Signal K tree. Retaining a small
 * window lets late chunks of recent envelopes still be applied.
 */
const ENVELOPE_SEQ_WINDOW = 4;

/**
 * Get (creating if needed) the chunk-index set for an envelope seq, evicting
 * the oldest retained envelope once the window is full.
 */
function chunkSetFor({ chunks }: EnvelopeOrder, envSeq: number): Set<number> {
  const existing = chunks.get(envSeq);
  if (existing) return existing;
  if (chunks.size >= ENVELOPE_SEQ_WINDOW) {
    // Map preserves insertion order and entries are inserted in arrival order,
    // so the first key is the least recently introduced envelope.
    const oldest = chunks.keys().next();
    if (!oldest.done) chunks.delete(oldest.value);
  }
  const created = new Set<number>();
  chunks.set(envSeq, created);
  return created;
}

/**
 * Sender-restart detection: the client's envelope sequence counter is
 * initialised to 0 at process start, so an incoming envSeq of 0 with a
 * sufficiently-advanced previous seq is a strong signal that the peer restarted.
 * The threshold guards against first-packet replays.
 */
function maybeResetOnRestart(
  ctx: ServerContext,
  { key }: ClientRun,
  order: EnvelopeOrder,
  envSeq: number,
  channel: "META" | "source snapshot"
): void {
  const { last } = order;
  if (last === null || envSeq !== 0 || last < ctx.META_RESTART_THRESHOLD) {
    return;
  }
  ctx.app.debug(
    `[v2-server] ${channel} sender restart detected for ${key} ` +
      `(last seq was ${last}); resetting ${channel} state`
  );
  order.last = null;
  order.chunks.clear();
  const session = ctx.clientSessions.get(key);
  if (channel === "META" && session) {
    session.metaRequested = false;
    session.statusRequested = false;
    session.dedupResyncRequestedAt = undefined;
  }
}

/**
 * Advance/dedup by envelope seq. Returns true when the chunk is a stale batch or
 * an exact-replay of an already-seen chunk. Advances the channel state in place.
 */
function isStaleOrDuplicateChunk(
  ctx: ServerContext,
  { key }: ClientRun,
  order: EnvelopeOrder,
  envSeq: number,
  envIdx: number,
  channel: "META" | "source snapshot"
): boolean {
  const { app, metrics } = ctx;
  const { last } = order;
  if (last === null) {
    order.last = envSeq;
    order.chunks.clear();
    chunkSetFor(order, envSeq);
    return false;
  }
  const distance = (envSeq - last) >>> 0;
  if (distance !== 0 && distance >= 0x80000000) {
    // Behind the newest envelope. Accept it if it is one we are still
    // retaining — that is a reordered chunk of a recent envelope, not a replay.
    if (!order.chunks.has(envSeq)) {
      metrics.duplicatePackets = (metrics.duplicatePackets || 0) + 1;
      app.debug(
        `[v2-server] stale ${channel} envelope seq=${envSeq} from ${key} (last=${last}), dropping`
      );
      return true;
    }
  } else if (distance !== 0) {
    // A newer envelope: advance, but keep recent envelopes' chunk sets so their
    // in-flight chunks can still land.
    order.last = envSeq;
  }

  const seen = chunkSetFor(order, envSeq);
  if (seen.has(envIdx)) {
    metrics.duplicatePackets = (metrics.duplicatePackets || 0) + 1;
    app.debug(
      `[v2-server] duplicate ${channel} chunk seq=${envSeq} idx=${envIdx} from ${key}, dropping`
    );
    return true;
  }
  return false;
}

/**
 * Two-level envelope dedup for META / source-snapshot channels. Returns true
 * when the envelope chunk should be dropped (stale batch, exact-replay chunk,
 * or chunk-index cap reached). Mutates the dedup state of the run in place.
 */
export function shouldDropEnvelopeBySeq(
  ctx: ServerContext,
  run: ClientRun | null,
  env: { seq?: number; idx?: number },
  channel: "META" | "source snapshot"
): boolean {
  const { app, metrics, MAX_ENVELOPE_CHUNK_INDICES } = ctx;
  if (!run || typeof env.seq !== "number" || !Number.isFinite(env.seq)) {
    return false;
  }

  const envSeq = env.seq >>> 0;
  const envIdx = typeof env.idx === "number" && Number.isFinite(env.idx) ? env.idx >>> 0 : 0;
  const order = run.envelopes[channel === "META" ? "metadata" : "sources"];

  maybeResetOnRestart(ctx, run, order, envSeq, channel);

  if (isStaleOrDuplicateChunk(ctx, run, order, envSeq, envIdx, channel)) {
    return true;
  }

  // Bound the dedup state: a well-behaved sender advances envSeq (which retires
  // old chunk sets) far below this many chunks. Hitting the cap means the peer
  // is streaming unbounded idx values — drop further chunks instead of growing
  // memory without bound.
  //
  // The cap is on the CHANNEL total, not per envSeq. Retaining ENVELOPE_SEQ_WINDOW
  // envelopes so reordered chunks can still land means a per-seq cap would let an
  // abusive peer hold ENVELOPE_SEQ_WINDOW × MAX_ENVELOPE_CHUNK_INDICES entries per
  // channel per run. The window is tiny, so summing it is cheaper than the
  // Set lookup it guards.
  const seenForSeq = chunkSetFor(order, envSeq);
  let totalSeen = 0;
  for (const set of order.chunks.values()) totalSeen += set.size;
  if (totalSeen >= MAX_ENVELOPE_CHUNK_INDICES) {
    metrics.malformedPackets = (metrics.malformedPackets || 0) + 1;
    app.debug(
      `[v2-server] ${channel} chunk-index cap (${MAX_ENVELOPE_CHUNK_INDICES}) reached for ` +
        `${run.key} at seq=${envSeq}; dropping until seq advances`
    );
    return true;
  }

  seenForSeq.add(envIdx);
  return false;
}

/**
 * Decrypt+decompress the META payload and parse the envelope object. Returns
 * null (after recording the relevant metric/error) when the payload is too
 * large, fails to decode, or is not a valid envelope object.
 */
function decodeMetaEnvelope(
  ctx: ServerContext,
  parsed: ParsedPacket,
  secretKey: string
): MetaEnvelope | null {
  const { app, metrics, recordError, stretchAsciiKey } = ctx;
  const decrypted = decryptBinary(parsed.payload, secretKey, { stretchAsciiKey });
  let decompressed: Buffer | null;
  try {
    decompressed = decompressForParse(decrypted);
  } catch (err: unknown) {
    if (!(err instanceof PayloadTooLargeError)) {
      throw err;
    }
    decompressed = null;
  }

  // Count a successful decrypt+decompress as "meta received on the wire"
  // regardless of whether the envelope parses.
  metrics.bandwidth.metaBytesIn = (metrics.bandwidth.metaBytesIn || 0) + parsed.payload.length;
  metrics.bandwidth.metaPacketsIn = (metrics.bandwidth.metaPacketsIn || 0) + 1;

  if (decompressed === null || decompressed.length > MAX_PARSE_PAYLOAD_SIZE) {
    const size = decompressed ? String(decompressed.length) : `more than ${MAX_PARSE_PAYLOAD_SIZE}`;
    metrics.malformedPackets = (metrics.malformedPackets || 0) + 1;
    app.error(
      `[v2] META payload too large to parse: ${size} bytes (limit ${MAX_PARSE_PAYLOAD_SIZE})`
    );
    recordError(
      "general",
      `META payload too large: ${size} bytes (limit ${MAX_PARSE_PAYLOAD_SIZE})`
    );
    return null;
  }

  let content: unknown;
  if (parsed.flags.messagepack) {
    try {
      content = safeMsgpackDecode(decompressed);
    } catch {
      content = JSON.parse(decompressed.toString());
    }
  } else {
    content = JSON.parse(decompressed.toString());
  }

  if (!content || typeof content !== "object" || Array.isArray(content)) {
    metrics.malformedPackets = (metrics.malformedPackets || 0) + 1;
    app.debug("v2 META envelope was not an object, dropping");
    recordError("general", "v2 META envelope was not an object");
    return null;
  }
  return content as MetaEnvelope;
}

/**
 * Convert META entries into per-context Signal K deltas and dispatch them
 * through the normal `app.handleMessage` integration point.
 */
type RawMetaEntry = NonNullable<MetaEnvelope["entries"]>[number];

/**
 * Validate and (path-dictionary) decode one raw META entry. Returns the
 * destination context and the meta item, or null when the entry is malformed
 * or exceeds the structural bounds (see meta-bounds).
 */
function decodeMetaItem(
  parsed: ParsedPacket,
  rawEntry: RawMetaEntry
): { context: string; item: { path: string; value: Record<string, unknown> } } | null {
  if (!rawEntry || typeof rawEntry.meta !== "object" || !rawEntry.meta) {
    return null;
  }
  // Require a present path before attempting pathDictionary decode;
  // decodeMetaEntry would otherwise coerce `undefined` into "undefined".
  if (rawEntry.path === null || rawEntry.path === undefined) {
    return null;
  }
  if (typeof rawEntry.path !== "string" && typeof rawEntry.path !== "number") {
    return null;
  }
  const entry = parsed.flags.pathDictionary
    ? decodeMetaEntry(rawEntry as { path: string | number; meta: Record<string, unknown> })
    : rawEntry;
  const path = typeof entry.path === "string" ? entry.path : String(entry.path ?? "");
  if (!path) {
    return null;
  }
  const context = typeof rawEntry.context === "string" ? rawEntry.context : "vessels.self";
  if (!metaEntryWithinBounds(path, context, entry.meta)) {
    return null;
  }
  return { context, item: { path, value: entry.meta as Record<string, unknown> } };
}

type MetaItem = { path: string; value: Record<string, unknown> };

const hasSourceSnapshot = ({ kind, sources }: MetaEnvelope): boolean =>
  kind === "sources" && !!sources && typeof sources === "object" && !Array.isArray(sources);

/**
 * The entries of an envelope by vessel: none of a source snapshot, and null if there is
 * nothing in it that can be read.
 */
function readEntries(
  { app, metrics, recordError }: ServerContext,
  parsed: ParsedPacket,
  env: MetaEnvelope
): Map<string, MetaItem[]> | null {
  const byContext = new Map<string, MetaItem[]>();
  if (hasSourceSnapshot(env)) {
    return byContext;
  }
  for (const rawEntry of Array.isArray(env.entries) ? env.entries : []) {
    const decoded = decodeMetaItem(parsed, rawEntry);
    if (!decoded) {
      continue;
    }
    const bucket = byContext.get(decoded.context);
    if (bucket) {
      bucket.push(decoded.item);
    } else {
      byContext.set(decoded.context, [decoded.item]);
    }
  }
  if (byContext.size > 0) {
    return byContext;
  }
  metrics.malformedPackets = (metrics.malformedPackets || 0) + 1;
  app.debug("v2 META envelope has no entries, dropping");
  recordError("general", "v2 META envelope has no entries");
  return null;
}

/** Take out the vessels that belong to another session. Returns whether there were any. */
function refuseForeign(
  ctx: ServerContext,
  byContext: Map<string, MetaItem[]>,
  run: ClientRun
): boolean {
  // Same origin rule as DATA (§15.7): a member's metadata enters the hub
  // only from that member, so a stale copy another client re-sends (e.g.
  // in its periodic snapshot) cannot overwrite it.
  const foreign = [...byContext.keys()].filter((context) =>
    fleetOriginRejected(ctx, { context, updates: [] } as Delta, run)
  );
  foreign.forEach((context) => byContext.delete(context));
  return foreign.length > 0;
}

function dispatchMetaEntries(
  ctx: ServerContext,
  env: MetaEnvelope,
  byContext: Map<string, MetaItem[]>,
  session: ClientSession | null
): void {
  const { app } = ctx;
  const nowIso = new Date().toISOString();
  for (const [context, metaItems] of byContext) {
    // Recorded like a DATA uplink, so a scope-all hub never sends this
    // member's relayed context back to it (§15.6).
    noteUplink(ctx, session, context);
    const deltaMessage: Delta = {
      context,
      updates: [
        {
          timestamp: nowIso,
          values: [],
          meta: metaItems
        } as Delta["updates"][number]
      ]
    };
    // Pass the plugin id as providerId: the dispatch wrapper substitutes it
    // anyway, but the argument becomes the data-log discriminator when the
    // server's "Log plugin output" option is enabled (see source-dispatch.ts).
    app.handleMessage(EDGE_LINK_PROVIDER_ID, deltaMessage);
  }

  app.debug(
    `v2 meta received: kind=${env.kind ?? "?"}, entries=${env.entries?.length ?? 0}, contexts=${byContext.size}, envSeq=${env.seq ?? "?"}`
  );
}

/** Dispatch a decoded META envelope: dedup, then source-snapshot OR entries. */
function processMetaEnvelope(
  ctx: ServerContext,
  env: MetaEnvelope,
  byContext: Map<string, MetaItem[]>,
  run: ClientRun | null
): void {
  const { app } = ctx;

  const isSnapshot = hasSourceSnapshot(env);
  if (shouldDropEnvelopeBySeq(ctx, run, env, isSnapshot ? "source snapshot" : "META")) {
    return;
  }

  if (isSnapshot) {
    const added = mergeSourceSnapshot(app, env.sources);
    app.debug(
      `v2 source snapshot received: sources=${Object.keys(env.sources || {}).length}, added=${added}, envSeq=${env.seq ?? "?"}`
    );
    return;
  }

  // METADATA starts no session, because that could end the one of another client.
  dispatchMetaEntries(ctx, env, byContext, (run && ctx.clientSessions.get(run.key)) ?? null);
}

/** Map a caught metadata error to the right log + recordError category. */
function reportMetadataError(ctx: ServerContext, err: unknown): void {
  const { app, metrics, recordError } = ctx;
  const msg = err instanceof Error ? err.message : String(err);
  if (err instanceof DecryptError) {
    const hint = err.keyMismatchHint
      ? " (possible stretchAsciiKey or key-format mismatch between peers)"
      : "";
    app.error(`v2 META decryption/authentication failed${hint}: ${msg}`);
    recordError("encryption", `v2 META decryption/authentication failed${hint}`);
  } else {
    metrics.malformedPackets = (metrics.malformedPackets || 0) + 1;
    app.error(`v2 handleMetadataPacket error: ${msg}`);
    recordError("general", `v2 META decode error: ${msg}`);
  }
}

/**
 * The run that METADATA counts for. Null if it is refused: it has arrived before, or its
 * client has to say hello first.
 *
 * The order of the envelopes does not stop a captured datagram, as a HELLO lets it start
 * anew: that would re-inject stale meta entries or a stale source snapshot. So the last
 * packets are remembered (H3). The header sequence cannot tell a copy: it starts at 0 in
 * every run.
 */
function admitMetadata(
  ctx: ServerContext,
  { sequence, payload }: ParsedPacket,
  place: Place,
  verified?: ClientRun
): ClientRun | null {
  const { metadata } = ctx.recent;
  const run = metadata.has(payload)
    ? null
    : (verified ?? runsAt(ctx, place)[0] ?? unknownRunAt(ctx, place));
  if (run) {
    metadata.add(payload);
    return run;
  }
  ctx.app.debug(`v2 replayed META rejected: seq=${sequence}`);
  ctx.metrics.replayedPackets = (ctx.metrics.replayedPackets ?? 0) + 1;
  return null;
}

/**
 * Decrypt and dispatch a METADATA (0x06) packet.
 *
 * @param verified - the run whose epoch the tag of the packet is bound to
 */
export function handleMetadataPacket(
  ctx: ServerContext,
  parsed: ParsedPacket,
  secretKey: string,
  rinfo?: Place,
  verified?: ClientRun
): void {
  try {
    // Decode, and therefore authenticate, before any state changes.
    const env = decodeMetaEnvelope(ctx, parsed, secretKey);
    const byContext = env && readEntries(ctx, parsed, env);
    if (!byContext) {
      return;
    }
    const run = rinfo ? admitMetadata(ctx, parsed, rinfo, verified) : null;
    if (rinfo && !run) {
      return;
    }
    if (run && refuseForeign(ctx, byContext, run) && byContext.size === 0) {
      // A copy from elsewhere can be faster than the packet of the vessel's own session.
      // But one that was used, if only in part, must not count again.
      ctx.recent.metadata.forget(parsed.payload);
      return;
    }
    processMetaEnvelope(ctx, env, byContext, run);
  } catch (err: unknown) {
    reportMetadataError(ctx, err);
  }
}
