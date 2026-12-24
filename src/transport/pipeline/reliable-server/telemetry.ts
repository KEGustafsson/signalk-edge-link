"use strict";

/**
 * Signal K Edge Link - Reliable Server Pipeline: remote telemetry ingest
 *
 * Extracts edge-link client telemetry values from inbound deltas. Every
 * identified session keeps its own record (`session.remoteTelemetry`, listed
 * per session in the pipeline metrics). The single-slot fields
 * (`remoteNetworkQuality` and the top-level rtt/jitter/retransmissions/
 * queueDepth) describe one owner: the first identified session to report,
 * held until it has been silent for REMOTE_TELEMETRY_TTL_MS.
 *
 * @module transport/pipeline/reliable-server/telemetry
 */

import {
  isReplaced,
  isSamePlace,
  type ClientSession,
  type Place,
  type ServerContext
} from "./context";
import type { Delta, DeltaValue, MetricsApi } from "../../../foundation/types";

type RemoteQuality = NonNullable<MetricsApi["metrics"]["remoteNetworkQuality"]>;

function toFiniteNumber(value: unknown): number | null {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

export function isFreshRemoteTelemetry(ctx: ServerContext, now: number = Date.now()): boolean {
  const last = ctx.metrics.remoteNetworkQuality && ctx.metrics.remoteNetworkQuality.lastUpdate;
  return Number.isFinite(last) && last! > 0 && now - last! <= ctx.REMOTE_TELEMETRY_TTL_MS;
}

type Metrics = MetricsApi["metrics"];
type TelemetryApplier = (remote: RemoteQuality, metrics: Metrics, value: unknown) => boolean;

/**
 * Path → applier table. Each applier validates the value and writes it to the
 * remote-quality accumulator (and, where applicable, the top-level metrics),
 * returning true when applied. Replaces a large switch so the dispatch itself
 * carries no branching cost.
 */
const TELEMETRY_APPLIERS: Record<string, TelemetryApplier> = {
  "networking.edgeLink.rtt": (remote, metrics, value) => {
    const rtt = toFiniteNumber(value);
    if (rtt === null || rtt < 0) {
      return false;
    }
    remote.rtt = rtt;
    metrics.rtt = rtt;
    return true;
  },
  "networking.edgeLink.jitter": (remote, metrics, value) => {
    const jitter = toFiniteNumber(value);
    if (jitter === null || jitter < 0) {
      return false;
    }
    remote.jitter = jitter;
    metrics.jitter = jitter;
    return true;
  },
  "networking.edgeLink.packetLoss": (remote, _metrics, value) => {
    const loss = toFiniteNumber(value);
    if (loss === null) {
      return false;
    }
    remote.packetLoss = Math.max(0, Math.min(1, loss));
    return true;
  },
  "networking.edgeLink.retransmissions": (remote, metrics, value) => {
    const retransmissions = toFiniteNumber(value);
    if (retransmissions === null || retransmissions < 0) {
      return false;
    }
    const rounded = Math.round(retransmissions);
    remote.retransmissions = rounded;
    metrics.retransmissions = rounded;
    return true;
  },
  "networking.edgeLink.queueDepth": (remote, metrics, value) => {
    const queueDepth = toFiniteNumber(value);
    if (queueDepth === null || queueDepth < 0) {
      return false;
    }
    const rounded = Math.round(queueDepth);
    remote.queueDepth = rounded;
    metrics.queueDepth = rounded;
    return true;
  },
  "networking.edgeLink.retransmitRate": (remote, _metrics, value) => {
    const retransmitRate = toFiniteNumber(value);
    if (retransmitRate === null) {
      return false;
    }
    remote.retransmitRate = Math.max(0, Math.min(1, retransmitRate));
    return true;
  },
  "networking.edgeLink.activeLink": (remote, _metrics, value) => {
    if (typeof value !== "string" || value.length === 0) {
      return false;
    }
    remote.activeLink = value;
    return true;
  }
};

/**
 * Apply a single telemetry value to the remote-quality accumulator and (where
 * applicable) the top-level metrics. Returns true when the value was a
 * recognised telemetry path that was applied. Unrecognised/invalid paths return
 * false so the caller keeps the value as a regular SK tree update.
 */
const TELEMETRY_PREFIX = "networking.edgeLink.";

/**
 * Resolve a delta path to a telemetry applier.
 *
 * A client configured with more than one connection scopes its publications by
 * instance — `networking.edgeLink.<instanceId>.rtt` rather than
 * `networking.edgeLink.rtt` (see the pathPrefix in reliable-client.ts). The
 * lookup here was an exact match on the unscoped path, so every such client's
 * telemetry fell through as an ordinary tree update and `remoteNetworkQuality`
 * was never populated: the receiving server reported no RTT, no jitter and no
 * link quality forever. Single-connection deployments matched and worked,
 * which is why this only showed up in proxy setups.
 *
 * Exact match is tried first so a nested metric name (`bandwidth.upload`) is
 * never mistaken for an instance segment.
 */
function canonicalTelemetryPath(ctx: ServerContext, path: string): string | undefined {
  if (ctx.CLIENT_TELEMETRY_PATHS.has(path)) {
    return path;
  }
  if (!path.startsWith(TELEMETRY_PREFIX)) {
    return undefined;
  }
  const rest = path.slice(TELEMETRY_PREFIX.length);
  const firstDot = rest.indexOf(".");
  if (firstDot === -1) {
    return undefined;
  }
  // Drop the instance segment and retry against the canonical path.
  const unscoped = TELEMETRY_PREFIX + rest.slice(firstDot + 1);
  return ctx.CLIENT_TELEMETRY_PATHS.has(unscoped) ? unscoped : undefined;
}

function applyTelemetryValue(
  remote: RemoteQuality,
  metrics: Metrics,
  canonicalPath: string,
  value: unknown
): boolean {
  const applier = TELEMETRY_APPLIERS[canonicalPath];
  return applier ? applier(remote, metrics, value) : false;
}

/**
 * Process one telemetry-bearing update's values. Returns the values that were
 * NOT consumed as telemetry (to be forwarded as a normal SK update) and whether
 * any telemetry value changed the accumulator.
 */
function processTelemetryUpdateValues(
  ctx: ServerContext,
  remote: RemoteQuality,
  values: DeltaValue[],
  metrics: Metrics
): { remainingValues: DeltaValue[]; changed: boolean } {
  const remainingValues: DeltaValue[] = [];
  let changed = false;
  for (const entry of values) {
    // Recognition and application must use the SAME normalisation. They did
    // not have to before, because both were exact matches on the unscoped
    // path; an instance-scoped client failed this membership test and never
    // reached the applier at all.
    const canonicalPath =
      entry && typeof entry.path === "string" ? canonicalTelemetryPath(ctx, entry.path) : undefined;
    if (!canonicalPath) {
      remainingValues.push(entry);
      continue;
    }
    // A recognised telemetry path: applied when valid, otherwise dropped
    // silently. Either way it is never forwarded as a regular SK update
    // (it carries the telemetry source label and would confuse consumers).
    if (applyTelemetryValue(remote, metrics, canonicalPath, entry.value)) {
      changed = true;
    }
  }
  return { remainingValues, changed };
}

type DeltaUpdate = Delta["updates"][number];

/**
 * Whether `session` may write the single-slot telemetry fields: "denied" while
 * another session holds a fresh claim, "kept" when it already holds the slot,
 * "taken" when it takes a free or expired slot.
 */
function claimTelemetrySlot(
  ctx: ServerContext,
  session: ClientSession,
  now: number
): "denied" | "kept" | "taken" {
  const { mut, REMOTE_TELEMETRY_TTL_MS } = ctx;
  const ttl =
    mut.telemetryOwnerLastSeen > 0 && now - mut.telemetryOwnerLastSeen <= REMOTE_TELEMETRY_TTL_MS;
  if (mut.telemetryOwnerSessionKey && ttl && mut.telemetryOwnerSessionKey !== session.key) {
    return "denied";
  }
  const kept = ttl && mut.telemetryOwnerSessionKey === session.key;
  mut.telemetryOwnerSessionKey = session.key;
  mut.telemetryOwnerLastSeen = now;
  return kept ? "kept" : "taken";
}

/** Top-level metrics fields the single telemetry slot writes. */
const SLOT_TOP_LEVEL_FIELDS = ["rtt", "jitter", "retransmissions", "queueDepth"] as const;

/**
 * Make the single slot describe only its new owner: its fields come from that
 * session's own record, and those it has not reported are cleared rather than
 * left over from the previous owner.
 */
function adoptOwnerRecord(remote: RemoteQuality, metrics: Metrics, own: RemoteQuality): void {
  const slot = remote as unknown as Record<string, unknown>;
  for (const key of Object.keys(slot)) {
    delete slot[key];
  }
  Object.assign(remote, own);
  for (const key of SLOT_TOP_LEVEL_FIELDS) {
    const value = own[key];
    if (typeof value === "number") {
      metrics[key] = value;
    } else {
      delete metrics[key];
    }
  }
}

/** Free the single slot for the others if this session holds it. Its own record stays. */
function releaseSlot({ mut, metrics }: ServerContext, { key }: ClientSession): void {
  if (mut.telemetryOwnerSessionKey !== key) return;
  mut.telemetryOwnerSessionKey = null;
  mut.telemetryOwnerLastSeen = 0;
  adoptOwnerRecord(metrics.remoteNetworkQuality, metrics, {} as RemoteQuality);
}

/** The client of this session is gone, or it is another one: drop what it reported. */
export function forgetTelemetry(ctx: ServerContext, session: ClientSession): void {
  session.remoteTelemetry = null;
  session.readings = undefined;
  releaseSlot(ctx, session);
}

/** A client has said hello from `place`: one that had the address before frees the slot. */
export function releaseSlotAt(ctx: ServerContext, place: Place): void {
  for (const session of ctx.clientSessions.values()) {
    if (isSamePlace(session, place) && isReplaced(ctx, session)) releaseSlot(ctx, session);
  }
}

/** A report can lack a reading, so each has a time of its own. */
function noteReadings(session: ClientSession, { rtt, packetLoss }: Partial<RemoteQuality>): void {
  const at = performance.now();
  session.readings = {
    ...session.readings,
    ...(rtt !== undefined && { rtt: { value: rtt, at } }),
    ...(packetLoss !== undefined && { packetLoss: { value: packetLoss, at } })
  };
}

/**
 * Consume one update: pass through non-telemetry updates, drop telemetry from
 * unidentified peers, and otherwise apply the telemetry values to the
 * session's own record and, when the session owns the single slot
 * (`remoteNetworkQuality` and the top-level rtt/jitter/... fields), to that
 * slot too. Returns which accumulators changed and the update to forward
 * into the SK tree, or null to drop it.
 */
function consumeTelemetryUpdate(
  ctx: ServerContext,
  remote: RemoteQuality,
  update: DeltaUpdate,
  session: ClientSession | null | undefined,
  peerIdentified: boolean
): { changed: boolean; sessionChanged: boolean; forward: DeltaUpdate | null } {
  const { CLIENT_TELEMETRY_SOURCE } = ctx;
  if (!update || !Array.isArray(update.values)) {
    return { changed: false, sessionChanged: false, forward: update };
  }
  const sourceLabel = update.source && update.source.label;
  if (sourceLabel !== CLIENT_TELEMETRY_SOURCE) {
    return { changed: false, sessionChanged: false, forward: update };
  }

  // Telemetry from an unidentified peer is dropped (never forwarded as a
  // regular SK update either).
  if (!peerIdentified) {
    return { changed: false, sessionChanged: false, forward: null };
  }
  const own = (session!.remoteTelemetry ??= {} as RemoteQuality);
  const report = {} as RemoteQuality;
  // The session record never touches the top-level metrics.
  const scratch = {} as Metrics;
  const sessionResult = processTelemetryUpdateValues(ctx, report, update.values, scratch);
  Object.assign(own, report);
  noteReadings(session!, report);
  if (!sessionResult.changed) {
    // Nothing in it was accepted (e.g. rtt -1): it neither takes nor
    // refreshes the single slot, which would otherwise read as fresh.
    return { changed: false, sessionChanged: false, forward: null };
  }
  const claim = claimTelemetrySlot(ctx, session!, Date.now());
  if (claim === "denied") {
    return { changed: false, sessionChanged: sessionResult.changed, forward: null };
  }
  if (claim === "taken") {
    // The session's record already holds this update's values.
    adoptOwnerRecord(remote, ctx.metrics, own);
    return { changed: true, sessionChanged: sessionResult.changed, forward: null };
  }

  const result = processTelemetryUpdateValues(ctx, remote, update.values, ctx.metrics);
  // This update carries the telemetry source label, so every value in it is the
  // peer's own link telemetry — including the ones with no applier
  // (`linkQuality`, `sequenceNumber`, `compressionRatio`). Forwarding those into
  // the receiver's Signal K tree put the peer's figures on the same paths this
  // node publishes for itself, separated only by `$source`: two `linkQuality`
  // values under `networking.edgeLink.*`, one locally computed and one measured
  // by the other end of the link. Dropping them keeps a node's own tree about
  // its own link; the peer's numbers remain available through the ingested
  // fields and the network-quality endpoints.
  return { changed: result.changed, sessionChanged: sessionResult.changed, forward: null };
}

export function ingestRemoteTelemetry(
  ctx: ServerContext,
  deltaMessage: Delta,
  session?: ClientSession | null
): void {
  const { metrics } = ctx;
  if (!deltaMessage || !Array.isArray(deltaMessage.updates)) {
    return;
  }
  // Telemetry attribution is only meaningful when the peer completed a
  // HELLO (clientId or sourceClientInstanceId set). Telemetry without a
  // session — or from a session that never identified itself — is
  // accepted into the SK tree but does not update authoritative metrics.
  const peerIdentified = !!(session && (session.clientId || session.sourceClientInstanceId));

  let changed = false;
  let sessionChanged = false;
  const remote = metrics.remoteNetworkQuality || {};
  const filteredUpdates: Delta["updates"] = [];

  for (const update of deltaMessage.updates) {
    const result = consumeTelemetryUpdate(ctx, remote, update, session, peerIdentified);
    changed ||= result.changed;
    sessionChanged ||= result.sessionChanged;
    if (result.forward) {
      filteredUpdates.push(result.forward);
    }
  }

  if (changed) {
    remote.lastUpdate = Date.now();
    metrics.remoteNetworkQuality = remote;
  }
  if (sessionChanged && session?.remoteTelemetry) {
    session.remoteTelemetry.lastUpdate = Date.now();
    // The client's RTT spaces this session's NAK retries (SequenceTracker backoff).
    if (typeof session.remoteTelemetry.rtt === "number") {
      session.sequenceTracker.setRttEstimate(session.remoteTelemetry.rtt);
    }
  }

  deltaMessage.updates = filteredUpdates;
}
