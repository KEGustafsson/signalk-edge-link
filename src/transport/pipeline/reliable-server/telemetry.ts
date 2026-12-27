"use strict";

/**
 * Signal K Edge Link - Reliable Server Pipeline: remote telemetry ingest
 *
 * Extracts edge-link client telemetry values from inbound deltas. Every
 * session keeps its own record (`session.remoteTelemetry`, listed
 * per session in the pipeline metrics). The single-slot fields
 * (`remoteNetworkQuality` and the top-level rtt/jitter/retransmissions/
 * queueDepth) describe one owner: the first session to report,
 * held until it ends or has been silent for REMOTE_TELEMETRY_TTL_MS.
 *
 * @module transport/pipeline/reliable-server/telemetry
 */

import type { ServerContext, ClientSession } from "./context";
import type { Delta, DeltaValue, MetricsApi } from "../../../foundation/types";

type RemoteQuality = NonNullable<MetricsApi["metrics"]["remoteNetworkQuality"]>;

/** Null for all that is not a number: `null` or "" is no measurement of 0. */
function toFiniteNumber(value: unknown): number | null {
  return Number.isFinite(value) ? (value as number) : null;
}

export function isFreshRemoteTelemetry(ctx: ServerContext): boolean {
  const receivedAt = ctx.metrics.remoteNetworkQuality?.receivedAt;
  return receivedAt !== undefined && performance.now() - receivedAt <= ctx.REMOTE_TELEMETRY_TTL_MS;
}

type Metrics = MetricsApi["metrics"];
type TelemetryApplier = (record: RemoteQuality, value: unknown) => boolean;

/**
 * Path → applier table. Each applier validates the value and writes it to the
 * session's record, returning true when applied. Replaces a large switch so the
 * dispatch itself carries no branching cost.
 */
const TELEMETRY_APPLIERS: Record<string, TelemetryApplier> = {
  "networking.edgeLink.rtt": (record, value) => {
    const rtt = toFiniteNumber(value);
    if (rtt === null || rtt < 0) {
      return false;
    }
    record.rtt = rtt;
    return true;
  },
  "networking.edgeLink.jitter": (record, value) => {
    const jitter = toFiniteNumber(value);
    if (jitter === null || jitter < 0) {
      return false;
    }
    record.jitter = jitter;
    return true;
  },
  "networking.edgeLink.packetLoss": (record, value) => {
    const loss = toFiniteNumber(value);
    if (loss === null) {
      return false;
    }
    record.packetLoss = Math.max(0, Math.min(1, loss));
    return true;
  },
  "networking.edgeLink.retransmissions": (record, value) => {
    const retransmissions = toFiniteNumber(value);
    if (retransmissions === null || retransmissions < 0) {
      return false;
    }
    record.retransmissions = Math.round(retransmissions);
    return true;
  },
  "networking.edgeLink.queueDepth": (record, value) => {
    const queueDepth = toFiniteNumber(value);
    if (queueDepth === null || queueDepth < 0) {
      return false;
    }
    record.queueDepth = Math.round(queueDepth);
    return true;
  },
  "networking.edgeLink.retransmitRate": (record, value) => {
    const retransmitRate = toFiniteNumber(value);
    if (retransmitRate === null) {
      return false;
    }
    record.retransmitRate = Math.max(0, Math.min(1, retransmitRate));
    return true;
  },
  "networking.edgeLink.activeLink": (record, value) => {
    if (typeof value !== "string" || value.length === 0) {
      return false;
    }
    record.activeLink = value;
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
 * Exact match is tried first. A nested metric name such as `bandwidth.upload`
 * is no telemetry path in either form, so it is ignored.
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

/** Apply a single telemetry value. Returns false for an unknown path or an invalid value. */
function applyTelemetryValue(
  record: RemoteQuality,
  canonicalPath: string,
  value: unknown
): boolean {
  const applier = TELEMETRY_APPLIERS[canonicalPath];
  return applier ? applier(record, value) : false;
}

/** Apply the values of one telemetry update. Returns whether any of them was applied. */
function processTelemetryUpdateValues(
  ctx: ServerContext,
  record: RemoteQuality,
  values: DeltaValue[]
): boolean {
  let changed = false;
  for (const entry of values) {
    // Recognition and application must use the SAME normalisation. They did
    // not have to before, because both were exact matches on the unscoped
    // path; an instance-scoped client failed this membership test and never
    // reached the applier at all.
    const canonicalPath =
      entry && typeof entry.path === "string" ? canonicalTelemetryPath(ctx, entry.path) : undefined;
    // Applied when known and valid, otherwise dropped silently. Either way it is
    // never forwarded as a regular SK update (it carries the telemetry source
    // label and would confuse consumers).
    if (canonicalPath && applyTelemetryValue(record, canonicalPath, entry.value)) {
      changed = true;
    }
  }
  return changed;
}

type DeltaUpdate = Delta["updates"][number];

/** Whether `session` holds the single slot from now on. It cannot while another one reports. */
function claimTelemetrySlot(
  { mut, REMOTE_TELEMETRY_TTL_MS }: ServerContext,
  { key }: ClientSession
): boolean {
  const now = performance.now();
  const reports = now - mut.telemetryOwnerLastSeen <= REMOTE_TELEMETRY_TTL_MS;
  if (mut.telemetryOwnerSessionKey && mut.telemetryOwnerSessionKey !== key && reports) {
    return false;
  }
  mut.telemetryOwnerSessionKey = key;
  mut.telemetryOwnerLastSeen = now;
  return true;
}

/** Top-level metrics fields the single telemetry slot writes. */
const SLOT_TOP_LEVEL_FIELDS = ["rtt", "jitter", "retransmissions", "queueDepth"] as const;

/**
 * The single slot shows the record of its owner, or an empty one. The record has the last
 * value of each kind that this client has sent, before it took the slot, too.
 */
function showInSlot(metrics: Metrics, record: RemoteQuality): void {
  metrics.remoteNetworkQuality = record;
  for (const key of SLOT_TOP_LEVEL_FIELDS) {
    metrics[key] = record[key];
  }
}

/** The session ends. If it holds the single slot, that is free for the others. */
export function releaseSlot({ mut, metrics }: ServerContext, { key }: ClientSession): void {
  if (mut.telemetryOwnerSessionKey !== key) return;
  mut.telemetryOwnerSessionKey = null;
  mut.telemetryOwnerLastSeen = 0;
  showInSlot(metrics, {} as RemoteQuality);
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
 * Consume one update: pass through non-telemetry updates, and otherwise apply
 * the telemetry values to the session's own record, which the single slot
 * (`remoteNetworkQuality` and the top-level rtt/jitter/... fields) shows when the
 * session holds it. Returns whether the record changed and the update to forward
 * into the SK tree, or null to drop it.
 */
function consumeTelemetryUpdate(
  ctx: ServerContext,
  update: DeltaUpdate,
  session: ClientSession
): { changed: boolean; forward: DeltaUpdate | null } {
  const { CLIENT_TELEMETRY_SOURCE } = ctx;
  if (!update || !Array.isArray(update.values)) {
    return { changed: false, forward: update };
  }
  const sourceLabel = update.source && update.source.label;
  if (sourceLabel !== CLIENT_TELEMETRY_SOURCE) {
    return { changed: false, forward: update };
  }

  const own = (session.remoteTelemetry ??= {} as RemoteQuality);
  const report = {} as RemoteQuality;
  const changed = processTelemetryUpdateValues(ctx, report, update.values);
  // The record keeps a value that a report leaves out: one that the client's
  // `pathThrottle` holds back (with a `deadband`, for as long as it does not change) or,
  // with value dedup, one that has not changed since a lost packet.
  Object.assign(own, report);
  noteReadings(session, report);
  // With nothing accepted in it (e.g. rtt -1), it neither takes nor refreshes the
  // single slot, which would otherwise read as fresh.
  if (changed && claimTelemetrySlot(ctx, session)) {
    showInSlot(ctx.metrics, own);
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
  return { changed, forward: null };
}

export function ingestRemoteTelemetry(
  ctx: ServerContext,
  deltaMessage: Delta,
  session: ClientSession
): void {
  if (!deltaMessage || !Array.isArray(deltaMessage.updates)) {
    return;
  }
  let changed = false;
  const filteredUpdates: Delta["updates"] = [];

  for (const update of deltaMessage.updates) {
    const result = consumeTelemetryUpdate(ctx, update, session);
    changed ||= result.changed;
    if (result.forward) {
      filteredUpdates.push(result.forward);
    }
  }

  if (changed && session.remoteTelemetry) {
    session.remoteTelemetry.lastUpdate = Date.now();
    session.remoteTelemetry.receivedAt = performance.now();
    // The client's RTT spaces this session's NAK retries (SequenceTracker backoff).
    if (typeof session.remoteTelemetry.rtt === "number") {
      session.sequenceTracker.setRttEstimate(session.remoteTelemetry.rtt);
    }
  }

  deltaMessage.updates = filteredUpdates;
}
