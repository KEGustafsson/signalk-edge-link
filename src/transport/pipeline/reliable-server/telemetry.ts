"use strict";

/**
 * Signal K Edge Link - Reliable Server Pipeline: remote telemetry ingest
 *
 * Extracts edge-link client telemetry values from inbound deltas. Every
 * session keeps its own record (`session.remoteTelemetry`, listed
 * per session in the pipeline metrics). The single-slot fields
 * (`remoteNetworkQuality` and the top-level rtt/jitter/retransmissions/
 * queueDepth) describe one owner: the first session to report,
 * held until it has been silent for REMOTE_TELEMETRY_TTL_MS.
 *
 * @module transport/pipeline/reliable-server/telemetry
 */

import type { ServerContext, ClientSession } from "./context";
import type { Delta, DeltaValue, MetricsApi } from "../../../foundation/types";

type RemoteQuality = NonNullable<MetricsApi["metrics"]["remoteNetworkQuality"]>;

function toFiniteNumber(value: unknown): number | null {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

export function isFreshRemoteTelemetry(ctx: ServerContext): boolean {
  const receivedAt = ctx.metrics.remoteNetworkQuality?.receivedAt;
  return receivedAt !== undefined && performance.now() - receivedAt <= ctx.REMOTE_TELEMETRY_TTL_MS;
}

type Metrics = MetricsApi["metrics"];
type TelemetryApplier = (report: RemoteQuality, value: unknown) => boolean;

/**
 * Path → applier table. Each applier validates the value and writes it to the
 * report, returning true when applied. Replaces a large switch so the dispatch
 * itself carries no branching cost.
 */
const TELEMETRY_APPLIERS: Record<string, TelemetryApplier | undefined> = {
  "networking.edgeLink.rtt": (report, value) => {
    const rtt = toFiniteNumber(value);
    if (rtt === null || rtt < 0) {
      return false;
    }
    report.rtt = rtt;
    return true;
  },
  "networking.edgeLink.jitter": (report, value) => {
    const jitter = toFiniteNumber(value);
    if (jitter === null || jitter < 0) {
      return false;
    }
    report.jitter = jitter;
    return true;
  },
  "networking.edgeLink.packetLoss": (report, value) => {
    const loss = toFiniteNumber(value);
    if (loss === null) {
      return false;
    }
    report.packetLoss = Math.max(0, Math.min(1, loss));
    return true;
  },
  "networking.edgeLink.retransmissions": (report, value) => {
    const retransmissions = toFiniteNumber(value);
    if (retransmissions === null || retransmissions < 0) {
      return false;
    }
    const rounded = Math.round(retransmissions);
    report.retransmissions = rounded;
    return true;
  },
  "networking.edgeLink.queueDepth": (report, value) => {
    const queueDepth = toFiniteNumber(value);
    if (queueDepth === null || queueDepth < 0) {
      return false;
    }
    const rounded = Math.round(queueDepth);
    report.queueDepth = rounded;
    return true;
  },
  "networking.edgeLink.retransmitRate": (report, value) => {
    const retransmitRate = toFiniteNumber(value);
    if (retransmitRate === null) {
      return false;
    }
    report.retransmitRate = Math.max(0, Math.min(1, retransmitRate));
    return true;
  },
  "networking.edgeLink.activeLink": (report, value) => {
    if (typeof value !== "string" || value.length === 0) {
      return false;
    }
    report.activeLink = value;
    return true;
  }
};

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

/** What one telemetry update reports: its known paths with a valid value. Null without any. */
function readReport(ctx: ServerContext, values: DeltaValue[]): RemoteQuality | null {
  const report = {} as RemoteQuality;
  let isEmpty = true;
  for (const entry of values) {
    // Recognition and application must use the SAME normalisation. They did
    // not have to before, because both were exact matches on the unscoped
    // path; an instance-scoped client failed this membership test and never
    // reached the applier at all.
    const path =
      entry && typeof entry.path === "string" ? canonicalTelemetryPath(ctx, entry.path) : undefined;
    if (path && TELEMETRY_APPLIERS[path]?.(report, entry.value)) {
      isEmpty = false;
    }
  }
  return isEmpty ? null : report;
}

type DeltaUpdate = Delta["updates"][number];

/**
 * Whether `session` may write the single-slot telemetry fields: not while
 * another session holds a fresh claim.
 */
function claimTelemetrySlot(ctx: ServerContext, session: ClientSession, now: number): boolean {
  const { mut, REMOTE_TELEMETRY_TTL_MS } = ctx;
  const ttl =
    mut.telemetryOwnerLastSeen > 0 && now - mut.telemetryOwnerLastSeen <= REMOTE_TELEMETRY_TTL_MS;
  if (mut.telemetryOwnerSessionKey && ttl && mut.telemetryOwnerSessionKey !== session.key) {
    return false;
  }
  mut.telemetryOwnerSessionKey = session.key;
  mut.telemetryOwnerLastSeen = now;
  return true;
}

/** Top-level metrics fields the single telemetry slot writes. */
const SLOT_TOP_LEVEL_FIELDS = ["rtt", "jitter", "retransmissions", "queueDepth"] as const;

/**
 * Make the single slot describe only its owner: its fields come from that
 * session's own current readings, and the others are cleared rather than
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

/** The session ends. If it holds the single slot, that is free for the others. */
export function releaseSlot({ mut, metrics }: ServerContext, { key }: ClientSession): void {
  if (mut.telemetryOwnerSessionKey !== key) return;
  mut.telemetryOwnerSessionKey = null;
  mut.telemetryOwnerLastSeen = 0;
  adoptOwnerRecord(metrics.remoteNetworkQuality, metrics, {} as RemoteQuality);
}

/**
 * A report can lack a reading, so each has a time of its own. With value dedup,
 * the server drops one that has not changed while an earlier packet is missing.
 */
function noteReadings(session: ClientSession, report: RemoteQuality): void {
  const at = performance.now();
  const readings = Object.entries(report).map(([name, value]) => [name, { value, at }]);
  session.readings = { ...session.readings, ...Object.fromEntries(readings) };
}

/**
 * What a session has reported in the last 15 seconds. `receivedAt` is when the
 * oldest of it came, so that none of it is shown for longer.
 */
function currentReadings(ctx: ServerContext, { readings = {} }: ClientSession): RemoteQuality {
  const since = performance.now() - ctx.REMOTE_TELEMETRY_TTL_MS;
  const current = Object.entries(readings).filter(([, { at }]) => at >= since);
  const values = Object.fromEntries(current.map(([name, { value }]) => [name, value]));
  const receivedAt = Math.min(...current.map(([, { at }]) => at));
  return { ...values, receivedAt } as unknown as RemoteQuality;
}

/**
 * Consume one update: pass through non-telemetry updates, and otherwise apply
 * the telemetry values to the session's own record and, when the session owns the single slot
 * (`remoteNetworkQuality` and the top-level rtt/jitter/... fields), to that
 * slot too. Returns which accumulators changed and the update to forward
 * into the SK tree, or null to drop it.
 */
function consumeTelemetryUpdate(
  ctx: ServerContext,
  remote: RemoteQuality,
  update: DeltaUpdate,
  session: ClientSession
): { changed: boolean; sessionChanged: boolean; forward: DeltaUpdate | null } {
  const { CLIENT_TELEMETRY_SOURCE } = ctx;
  if (!update || !Array.isArray(update.values)) {
    return { changed: false, sessionChanged: false, forward: update };
  }
  const sourceLabel = update.source && update.source.label;
  if (sourceLabel !== CLIENT_TELEMETRY_SOURCE) {
    return { changed: false, sessionChanged: false, forward: update };
  }

  const own = (session.remoteTelemetry ??= {} as RemoteQuality);
  const report = readReport(ctx, update.values);
  if (!report) {
    // Nothing in it was accepted (e.g. rtt -1): it neither takes nor
    // refreshes the single slot, which would otherwise read as fresh.
    return { changed: false, sessionChanged: false, forward: null };
  }
  Object.assign(own, report);
  noteReadings(session, report);
  const hasSlot = claimTelemetrySlot(ctx, session, performance.now());
  if (hasSlot) {
    adoptOwnerRecord(remote, ctx.metrics, currentReadings(ctx, session));
  }
  // This update carries the telemetry source label, so every value in it is the
  // peer's own link telemetry — including the ones with no applier
  // (`linkQuality`, `sequenceNumber`, `compressionRatio`). Forwarding those into
  // the receiver's Signal K tree put the peer's figures on the same paths this
  // node publishes for itself, separated only by `$source`: two `linkQuality`
  // values under `networking.edgeLink.*`, one locally computed and one measured
  // by the other end of the link. Dropping them keeps a node's own tree about
  // its own link; the peer's numbers remain available through the ingested
  // fields and the network-quality endpoints.
  return { changed: hasSlot, sessionChanged: true, forward: null };
}

export function ingestRemoteTelemetry(
  ctx: ServerContext,
  deltaMessage: Delta,
  session: ClientSession
): void {
  const { metrics } = ctx;
  if (!deltaMessage || !Array.isArray(deltaMessage.updates)) {
    return;
  }
  let changed = false;
  let sessionChanged = false;
  const remote = metrics.remoteNetworkQuality || {};
  const filteredUpdates: Delta["updates"] = [];

  for (const update of deltaMessage.updates) {
    const result = consumeTelemetryUpdate(ctx, remote, update, session);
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
  if (sessionChanged && session.remoteTelemetry) {
    session.remoteTelemetry.lastUpdate = Date.now();
    // The client's RTT spaces this session's NAK retries (SequenceTracker backoff).
    if (typeof session.remoteTelemetry.rtt === "number") {
      session.sequenceTracker.setRttEstimate(session.remoteTelemetry.rtt);
    }
  }

  deltaMessage.updates = filteredUpdates;
}
