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
import { sessionOf } from "./sessions";
import { fleetOriginRejected } from "./fleet";
import { noteUplink } from "./fleet-relay";
import { runsAt } from "./context";
import { unnamedRunAt } from "./runs";
import { metaEntryWithinBounds } from "./meta-bounds";
import type { ServerContext, ClientRun, ClientSession, Place } from "./context";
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

/** Per-channel dedup accessor (META vs source-snapshot share one shape). */
interface EnvChannelState {
  getLast(): number | null;
  setLast(value: number | null): void;
  /** envSeq -> chunk `idx` values already applied for that envelope. */
  window: Map<number, Set<number>>;
}

/**
 * Get (creating if needed) the chunk-index set for an envelope seq, evicting
 * the oldest retained envelope once the window is full.
 */
function chunkSetFor(ch: EnvChannelState, envSeq: number): Set<number> {
  const existing = ch.window.get(envSeq);
  if (existing) return existing;
  if (ch.window.size >= ENVELOPE_SEQ_WINDOW) {
    // Map preserves insertion order and entries are inserted in arrival order,
    // so the first key is the least recently introduced envelope.
    const oldest = ch.window.keys().next();
    if (!oldest.done) ch.window.delete(oldest.value);
  }
  const created = new Set<number>();
  ch.window.set(envSeq, created);
  return created;
}

/** Bind an `EnvChannelState` over the session's META or source-snapshot fields. */
function channelState(session: ClientSession, isSource: boolean): EnvChannelState {
  if (isSource) {
    return {
      getLast: () => session.lastSourceEnvSeq,
      setLast: (value) => {
        session.lastSourceEnvSeq = value;
      },
      window: session.sourceChunkWindow
    };
  }
  return {
    getLast: () => session.lastMetaEnvSeq,
    setLast: (value) => {
      session.lastMetaEnvSeq = value;
    },
    window: session.metaChunkWindow
  };
}

/**
 * Sender-restart detection: the client's envelope sequence counter is
 * initialised to 0 at process start, so an incoming envSeq of 0 with a
 * sufficiently-advanced previous seq is a strong signal that the peer restarted.
 * The threshold guards against first-packet replays.
 */
function maybeResetOnRestart(
  ctx: ServerContext,
  session: ClientSession,
  ch: EnvChannelState,
  envSeq: number,
  channel: "META" | "source snapshot",
  isSource: boolean
): void {
  const lastEnvSeq = ch.getLast();
  if (lastEnvSeq === null || envSeq !== 0 || lastEnvSeq < ctx.META_RESTART_THRESHOLD) {
    return;
  }
  ctx.app.debug(
    `[v2-server] ${channel} sender restart detected for ${session.key} ` +
      `(last seq was ${lastEnvSeq}); resetting ${channel} state`
  );
  ch.setLast(null);
  ch.window.clear();
  if (!isSource) {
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
  session: ClientSession,
  ch: EnvChannelState,
  envSeq: number,
  envIdx: number,
  channel: "META" | "source snapshot"
): boolean {
  const { app, metrics } = ctx;
  const lastEnvSeq = ch.getLast();
  if (lastEnvSeq === null) {
    ch.setLast(envSeq);
    ch.window.clear();
    chunkSetFor(ch, envSeq);
    return false;
  }
  const distance = (envSeq - lastEnvSeq) >>> 0;
  if (distance !== 0 && distance >= 0x80000000) {
    // Behind the newest envelope. Accept it if it is one we are still
    // retaining — that is a reordered chunk of a recent envelope, not a replay.
    if (!ch.window.has(envSeq)) {
      metrics.duplicatePackets = (metrics.duplicatePackets || 0) + 1;
      app.debug(
        `[v2-server] stale ${channel} envelope seq=${envSeq} from ${session.key} (last=${lastEnvSeq}), dropping`
      );
      return true;
    }
  } else if (distance !== 0) {
    // A newer envelope: advance, but keep recent envelopes' chunk sets so their
    // in-flight chunks can still land.
    ch.setLast(envSeq);
  }

  const seen = chunkSetFor(ch, envSeq);
  if (seen.has(envIdx)) {
    metrics.duplicatePackets = (metrics.duplicatePackets || 0) + 1;
    app.debug(
      `[v2-server] duplicate ${channel} chunk seq=${envSeq} idx=${envIdx} from ${session.key}, dropping`
    );
    return true;
  }
  return false;
}

const chunkIndexOf = ({ idx }: { idx?: number }): number =>
  typeof idx === "number" && Number.isFinite(idx) ? idx >>> 0 : 0;

/** Let a chunk of metadata count that was refused, if it comes again. */
function forgetChunk(session: ClientSession | null, env: MetaEnvelope): void {
  if (!session || typeof env.seq !== "number" || !Number.isFinite(env.seq)) return;
  const { window } = channelState(session, false);
  window.get(env.seq >>> 0)?.delete(chunkIndexOf(env));
}

/**
 * Two-level envelope dedup for META / source-snapshot channels. Returns true
 * when the envelope chunk should be dropped (stale batch, exact-replay chunk,
 * or chunk-index cap reached). Mutates the per-session dedup state in place.
 */
export function shouldDropEnvelopeBySeq(
  ctx: ServerContext,
  session: ClientSession | null | undefined,
  env: { seq?: number; idx?: number },
  channel: "META" | "source snapshot"
): boolean {
  const { app, metrics, MAX_ENVELOPE_CHUNK_INDICES } = ctx;
  if (!session || typeof env.seq !== "number" || !Number.isFinite(env.seq)) {
    return false;
  }

  const envSeq = env.seq >>> 0;
  const envIdx = chunkIndexOf(env);
  const isSource = channel === "source snapshot";
  const ch = channelState(session, isSource);

  maybeResetOnRestart(ctx, session, ch, envSeq, channel, isSource);

  if (isStaleOrDuplicateChunk(ctx, session, ch, envSeq, envIdx, channel)) {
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
  // channel per session. The window is tiny, so summing it is cheaper than the
  // Set lookup it guards.
  const seenForSeq = chunkSetFor(ch, envSeq);
  let totalSeen = 0;
  for (const set of ch.window.values()) totalSeen += set.size;
  if (totalSeen >= MAX_ENVELOPE_CHUNK_INDICES) {
    metrics.malformedPackets = (metrics.malformedPackets || 0) + 1;
    app.debug(
      `[v2-server] ${channel} chunk-index cap (${MAX_ENVELOPE_CHUNK_INDICES}) reached for ` +
        `${session.key} at seq=${envSeq}; dropping until seq advances`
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

/** Returns for how many vessels it counted, and how many belong to another session. */
function dispatchMetaEntries(
  ctx: ServerContext,
  parsed: ParsedPacket,
  env: MetaEnvelope,
  session: ClientSession | null
): { accepted: number; refused: number } {
  const { app } = ctx;
  const entries = Array.isArray(env.entries) ? env.entries : [];
  const nowIso = new Date().toISOString();
  const byContext = new Map<string, Array<{ path: string; value: Record<string, unknown> }>>();
  for (const rawEntry of entries) {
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

  let refused = 0;
  for (const [context, metaItems] of byContext) {
    // Same origin rule as DATA (§15.7): a member's metadata enters the hub
    // only from that member, so a stale copy another client re-sends (e.g.
    // in its periodic snapshot) cannot overwrite it.
    if (fleetOriginRejected(ctx, { context, updates: [] } as Delta, session)) {
      refused++;
      continue;
    }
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
    `v2 meta received: kind=${env.kind ?? "?"}, entries=${entries.length}, contexts=${byContext.size}, envSeq=${env.seq ?? "?"}`
  );
  return { accepted: byContext.size - refused, refused };
}

const hasSourceSnapshot = ({ kind, sources }: MetaEnvelope): boolean =>
  kind === "sources" && !!sources && typeof sources === "object" && !Array.isArray(sources);

/** Refuse an envelope with nothing in it that can be read, before it starts a session. */
function isEmptyEnvelope(
  { app, metrics, recordError }: ServerContext,
  parsed: ParsedPacket,
  env: MetaEnvelope
): boolean {
  const { entries } = env;
  const isEntry = (entry: RawMetaEntry) => decodeMetaItem(parsed, entry) !== null;
  if (hasSourceSnapshot(env) || (Array.isArray(entries) && entries.some(isEntry))) {
    return false;
  }
  metrics.malformedPackets = (metrics.malformedPackets || 0) + 1;
  app.debug("v2 META envelope has no entries, dropping");
  recordError("general", "v2 META envelope has no entries");
  return true;
}

/** Dispatch a decoded META envelope: dedup, then source-snapshot OR entries. */
function processMetaEnvelope(
  ctx: ServerContext,
  parsed: ParsedPacket,
  env: MetaEnvelope,
  session: ClientSession | null
): void {
  const { app } = ctx;

  const isSnapshot = hasSourceSnapshot(env);
  if (shouldDropEnvelopeBySeq(ctx, session, env, isSnapshot ? "source snapshot" : "META")) {
    return;
  }

  if (isSnapshot) {
    const added = mergeSourceSnapshot(app, env.sources);
    app.debug(
      `v2 source snapshot received: sources=${Object.keys(env.sources || {}).length}, added=${added}, envSeq=${env.seq ?? "?"}`
    );
    return;
  }

  const { accepted, refused } = dispatchMetaEntries(ctx, parsed, env, session);
  if (refused === 0) return;
  // A copy from elsewhere can be faster than the packet of the vessel's own session.
  ctx.recent.metadata.forget(parsed.payload);
  // In the same session it counts only if nothing of it has: that must not count twice.
  if (accepted === 0) forgetChunk(session, env);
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
 * Decrypt and dispatch a METADATA (0x06) packet.
 *
 * The envelope dedup lives in the evictable, idle-expiring session, so a captured
 * datagram would replay cleanly once that is gone — re-injecting stale meta entries or a
 * stale source snapshot. So the last packets are remembered (H3). The header sequence
 * cannot tell a copy: it starts at 0 in every run.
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
  const { app, metrics } = ctx;
  try {
    // Decode, and therefore authenticate, before any state changes, so that an
    // unauthenticated datagram cannot populate the session table.
    const env = decodeMetaEnvelope(ctx, parsed, secretKey);
    if (!env || isEmptyEnvelope(ctx, parsed, env)) {
      return;
    }
    if (rinfo && !ctx.recent.metadata.add(parsed.payload)) {
      app.debug(`v2 replayed META rejected: seq=${parsed.sequence}`);
      metrics.replayedPackets = (metrics.replayedPackets ?? 0) + 1;
      return;
    }
    const run = verified ?? (rinfo && (runsAt(ctx, rinfo)[0] ?? unnamedRunAt(ctx, rinfo)));
    processMetaEnvelope(ctx, parsed, env, run ? sessionOf(ctx, run) : null);
  } catch (err: unknown) {
    reportMetadataError(ctx, err);
  }
}
