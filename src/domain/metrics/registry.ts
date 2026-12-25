"use strict";

import CircularBuffer = require("../../foundation/circular-buffer");
import {
  BANDWIDTH_HISTORY_INTERVAL_MS,
  BANDWIDTH_HISTORY_MAX,
  BANDWIDTH_RATE_MIN_INTERVAL_MS,
  PATH_STATS_MAX_SIZE,
  SMART_BATCH_INITIAL_ESTIMATE,
  calculateMaxDeltasPerBatch
} from "../../foundation/constants";
import { hasPassed } from "../../foundation/elapsed";
import { NO_LINK_EVIDENCE, noteLinkEvent } from "../../foundation/link-events";
import type { Metrics, MetricsApi, Delta, PathStat } from "../../foundation/types";

interface PathStatEntry {
  path: string;
  count: number;
  bytes: number;
  bytesFormatted: string;
  lastUpdate: number;
  updatesPerMinute: number;
}

type ErrorCategory =
  | "compression"
  | "encryption"
  | "subscription"
  | "udpSend"
  | "pingTimeout"
  | "sendFailure"
  | "crypto"
  | "general";

const RECENT_ERRORS_LIMIT = 20;

const DEFAULT_ERROR_COUNTS = {
  compression: 0,
  encryption: 0,
  subscription: 0,
  udpSend: 0,
  general: 0,
  pingTimeout: 0,
  sendFailure: 0,
  crypto: 0
};

/** Initial values for the core scalar counters/gauges on the metrics root. */
function buildCoreMetrics() {
  return {
    startedAt: performance.now(),
    deltasSent: 0,
    deltasReceived: 0,
    udpSendErrors: 0,
    udpRetries: 0,
    compressionErrors: 0,
    encryptionErrors: 0,
    subscriptionErrors: 0,
    malformedPackets: 0,
    errorCounts: { ...DEFAULT_ERROR_COUNTS },
    recentErrors: [],
    lastError: null,
    lastErrorTime: null
  };
}

/** Initial values for network-quality / reliability scalars and nested state. */
function buildReliabilityMetrics() {
  return {
    packetLoss: 0,
    rtt: 0,
    jitter: 0,
    // Zero means "no RTT measured yet"; `rtt: 0` above is a seed, not a sample.
    rttSamples: 0,
    retransmissions: 0,
    queueDepth: 0,
    acksSent: 0,
    naksSent: 0,
    duplicatePackets: 0,
    dataPacketsReceived: 0,
    replayedPackets: 0,
    epochAuthMismatches: 0,
    epochAuthPending: 0,
    rateLimitedPackets: 0,
    droppedDeltaBatches: 0,
    droppedDeltaCount: 0,
    // Unrecoverable gaps: sequences the receiver gave up on after exhausting
    // its NAK rounds (server), and packets the sender dropped from the
    // retransmit queue (client). Seeded so operators see a zero rather than
    // nothing at all when the link is healthy.
    abandonedSequences: 0,
    packetsAbandoned: 0,
    // Received updates whose source reference this server could not resolve
    // (codec/source-elision.ts); each one triggers a rate-limited request for
    // the client's sources.
    unknownSourceRefs: 0,
    // Control packets (ACK/NAK/requests) dropped because their source did not
    // match a configured peer. A rising value means the reliability layer is
    // being starved — no ACK can be timed, the cumulative ACK freezes and the
    // retransmit queue grows — so it must be observable rather than inferred
    // from the symptoms.
    rejectedControlPackets: 0,
    // Client: ACKs ignored because they acknowledged a sequence this client
    // never sent. Seeded so the counter-reachability test covers it.
    outOfRangeAcks: 0,
    suppressedOutboundDuplicates: 0,
    suppressedOutboundDuplicateStats: new Map(),
    processDeltaCalls: 0,
    snapshotsReplayed: {
      initialSubscribe: 0,
      subscriptionRetry: 0,
      socketRecovery: 0,
      fullStatusRequest: 0
    },
    snapshotReplayDeltas: 0,
    fullStatusCascadeFired: 0,
    deltasBufferHighWaterMark: 0
  };
}

/** Initial value for the remote-peer network-quality snapshot. */
function buildRemoteNetworkQuality() {
  return {
    // rtt and jitter are intentionally absent, not 0: a server must be able to
    // tell "the client has not reported a measurement" from "the client
    // measured 0 ms". See RemoteNetworkQuality.
    packetLoss: 0,
    retransmissions: 0,
    queueDepth: 0,
    retransmitRate: 0,
    activeLink: "primary",
    lastUpdate: 0
  };
}

/** Initial value for the bandwidth sub-object (excluding the history buffer). */
function buildBandwidthMetrics() {
  return {
    bytesOut: 0,
    bytesIn: 0,
    bytesOutRaw: 0,
    bytesInRaw: 0,
    packetsOut: 0,
    packetsIn: 0,
    lastBytesOut: 0,
    lastBytesIn: 0,
    lastRateCalcTime: Date.now(),
    lastHistoryPushTime: 0,
    rateOut: 0,
    rateIn: 0,
    compressionRatio: 0,
    metaBytesOut: 0,
    metaPacketsOut: 0,
    metaBytesIn: 0,
    metaPacketsIn: 0,
    metaSnapshotsSent: 0,
    metaDiffsSent: 0,
    metaRateLimitedPackets: 0
  };
}

/** Initial value for the smart-batching sub-object. */
function buildSmartBatchingMetrics() {
  return {
    earlySends: 0,
    timerSends: 0,
    oversizedPackets: 0,
    avgBytesPerDelta: SMART_BATCH_INITIAL_ESTIMATE,
    maxDeltasPerBatch: calculateMaxDeltasPerBatch(SMART_BATCH_INITIAL_ESTIMATE)
  };
}

// Keys in the Metrics interface that map to raw error counters.
type MetricCounterKey =
  | "compressionErrors"
  | "encryptionErrors"
  | "subscriptionErrors"
  | "udpSendErrors";

function normalizeErrorCategory(category: string): ErrorCategory {
  switch (category) {
    case "compression":
    case "encryption":
    case "subscription":
    case "udpSend":
    case "pingTimeout":
    case "sendFailure":
    case "crypto":
    case "general":
      return category as ErrorCategory;
    default:
      return "general";
  }
}

function recordError(metrics: Metrics, category: string, message: string): void {
  const counterMap = {
    compression: "compressionErrors",
    encryption: "encryptionErrors",
    subscription: "subscriptionErrors",
    udpSend: "udpSendErrors"
  } as const satisfies Record<string, MetricCounterKey>;

  const counter = (counterMap as Record<string, MetricCounterKey | undefined>)[category];
  if (counter !== undefined) {
    (metrics[counter] as number)++;
  }

  if (category === "udpSend") noteLinkEvent(metrics, "send-failed", message);
  else if (category === "encryption") noteLinkEvent(metrics, "refused-key");

  const normalizedCategory = normalizeErrorCategory(category);
  // Use ?? 0 to handle unknown categories that weren't seeded in DEFAULT_ERROR_COUNTS.
  metrics.errorCounts[normalizedCategory] = (metrics.errorCounts[normalizedCategory] ?? 0) + 1;

  metrics.recentErrors.push({
    category: normalizedCategory,
    message,
    timestamp: Date.now()
  });
  if (metrics.recentErrors.length > RECENT_ERRORS_LIMIT) {
    metrics.recentErrors.splice(0, metrics.recentErrors.length - RECENT_ERRORS_LIMIT);
  }

  metrics.lastError = message;
  metrics.lastErrorTime = Date.now();
}

function resetMetrics(metrics: Metrics): void {
  Object.assign(metrics, {
    ...buildCoreMetrics(),
    ...buildReliabilityMetrics(),
    remoteNetworkQuality: buildRemoteNetworkQuality(),
    ...NO_LINK_EVIDENCE
  });
  Object.assign(metrics.bandwidth, {
    ...buildBandwidthMetrics(),
    history: new CircularBuffer(BANDWIDTH_HISTORY_MAX)
  });
  metrics.pathStats.clear();
  metrics._pathStatsStalest = null;
  Object.assign(metrics.smartBatching, buildSmartBatchingMetrics());
}

/** The next sample of the data rate starts here. */
function startRateSample({ bandwidth }: Metrics, now: number): void {
  bandwidth.lastBytesOut = bandwidth.bytesOut;
  bandwidth.lastBytesIn = bandwidth.bytesIn;
  bandwidth.lastRateCalcTime = now;
}

/**
 * Recompute the bandwidth rate gauges from the bytes seen since the last
 * sample.
 *
 * Destructive by nature: it advances the byte cursors, so whoever calls it
 * consumes that interval. Both the 1 s pipeline timers and the HTTP metrics
 * handlers call it, and a scrape landing shortly after a tick used to divide
 * a few milliseconds of traffic and report ~0 B/s on a busy link. Sampling
 * windows shorter than {@link BANDWIDTH_RATE_MIN_INTERVAL_MS} are therefore
 * left alone, so a reader sees the last properly-measured rate instead of an
 * artefact of its own timing.
 */
function updateBandwidthRates(metrics: Metrics, isServerMode: boolean): void {
  const now = Date.now();
  const elapsedMs = now - metrics.bandwidth.lastRateCalcTime;

  if (elapsedMs < BANDWIDTH_RATE_MIN_INTERVAL_MS) {
    // The clock was set back, so nobody knows how long this sample took.
    if (elapsedMs < 0) startRateSample(metrics, now);
    return;
  }

  const elapsed = elapsedMs / 1000;
  const bytesDeltaOut = metrics.bandwidth.bytesOut - metrics.bandwidth.lastBytesOut;
  const bytesDeltaIn = metrics.bandwidth.bytesIn - metrics.bandwidth.lastBytesIn;

  // Clamp to >= 0: a counter reset (bytesOut dropping below lastBytesOut)
  // must never publish a negative rate into history or the Prometheus gauge.
  metrics.bandwidth.rateOut = Math.max(0, Math.round(bytesDeltaOut / elapsed));
  metrics.bandwidth.rateIn = Math.max(0, Math.round(bytesDeltaIn / elapsed));

  const compressed = isServerMode ? metrics.bandwidth.bytesIn : metrics.bandwidth.bytesOut;
  const raw = isServerMode ? metrics.bandwidth.bytesInRaw : metrics.bandwidth.bytesOutRaw;
  if (raw > 0) {
    metrics.bandwidth.compressionRatio = Math.round((1 - compressed / raw) * 100);
  }

  // Append on a fixed cadence rather than once per sample, so the fixed-size
  // buffer spans the documented 5 minutes regardless of how many readers are
  // polling.
  if (hasPassed(metrics.bandwidth.lastHistoryPushTime, BANDWIDTH_HISTORY_INTERVAL_MS, now)) {
    metrics.bandwidth.history.push({
      timestamp: now,
      rateOut: metrics.bandwidth.rateOut,
      rateIn: metrics.bandwidth.rateIn,
      compressionRatio: metrics.bandwidth.compressionRatio
    });
    metrics.bandwidth.lastHistoryPushTime = now;
  }

  startRateSample(metrics, now);
}

// Evict the stalest path entry when the map is at capacity. Uses the cached
// stalest pointer when still valid, otherwise falls back to a linear scan.
function evictStalestPathIfFull(metrics: Metrics, pathStats: Map<string, PathStat>): void {
  if (pathStats.size < PATH_STATS_MAX_SIZE) {
    return;
  }

  let stalestPath: string | null = null;
  const cached = metrics._pathStatsStalest as { path: string; ts: number } | null;

  if (cached !== null) {
    const entry = pathStats.get(cached.path);
    if (entry && (entry.lastUpdate || 0) === cached.ts) {
      stalestPath = cached.path;
    }
  }

  // Remembered across evictions so the scan below is amortised rather than
  // paid on every insertion past the cap. Track the runner-up too: after the
  // stalest entry is deleted the runner-up *is* the next stalest, which is the
  // only way the cached pointer above can ever be populated. Seeding it with
  // `null` (the previous behaviour) made that fast path unreachable and left
  // every insertion past PATH_STATS_MAX_SIZE doing a full linear scan.
  let runnerUpPath: string | null = null;
  let runnerUpTs = Infinity;

  if (!stalestPath) {
    let stalestTs = Infinity;
    for (const [existingPath, existingStats] of pathStats) {
      const ts = existingStats.lastUpdate || 0;
      if (ts < stalestTs) {
        runnerUpTs = stalestTs;
        runnerUpPath = stalestPath;
        stalestTs = ts;
        stalestPath = existingPath;
      } else if (ts < runnerUpTs) {
        runnerUpTs = ts;
        runnerUpPath = existingPath;
      }
    }
  }

  if (stalestPath !== null) {
    pathStats.delete(stalestPath);
    metrics._pathStatsStalest =
      runnerUpPath !== null && runnerUpTs !== Infinity
        ? { path: runnerUpPath, ts: runnerUpTs }
        : null;
  }
}

function trackPathValue(
  metrics: Metrics,
  pathStats: Map<string, PathStat>,
  path: string,
  bytesPerPath: number,
  now: number
): void {
  const stats = pathStats.get(path);
  if (stats) {
    stats.count++;
    stats.bytes += bytesPerPath;
    stats.lastUpdate = now;
    return;
  }

  evictStalestPathIfFull(metrics, pathStats);

  pathStats.set(path, {
    count: 1,
    bytes: bytesPerPath,
    lastUpdate: now,
    firstSeen: performance.now()
  });

  // Do not cache the newly added path as "stalest" — it has lastUpdate = now
  // (the most recent timestamp) and is never the actual stalest entry.
  // The cache was cleared during the eviction block above; the next
  // eviction will trigger a correct linear scan to find the true
  // stalest path.
}

/**
 * What this plugin publishes about its own links. It keeps flowing when the
 * instruments are off, so it does not count as vessel data.
 */
function isOwnTelemetryPath(path: string): boolean {
  return (
    path.startsWith("networking.") &&
    /^networking\.(?:edgeLink\.|modem\.(?:[^.]+\.)?rtt$)/.test(path)
  );
}

function trackPathStats(metrics: Metrics, delta: Delta, deltaSize: number | null = null): void {
  if (!delta || !delta.updates) {
    return;
  }

  const size = deltaSize !== null ? deltaSize : JSON.stringify(delta).length;
  const pathStats = metrics.pathStats;

  for (const update of delta.updates) {
    const values = update.values;
    if (!values || values.length === 0) {
      continue;
    }

    const bytesPerPath = Math.round(size / values.length);
    const now = Date.now();

    for (let i = 0; i < values.length; i++) {
      const path = values[i].path;
      if (!path) {
        continue;
      }
      trackPathValue(metrics, pathStats, path, bytesPerPath, now);
      if (!isOwnTelemetryPath(path)) metrics.lastVesselDataAt = performance.now();
    }
  }
}

function formatBytes(bytes: number): string {
  if (bytes === 0) {
    return "0 B";
  }
  if (bytes < 0) {
    return "-" + formatBytes(-bytes);
  }
  const k = 1024;
  const sizes = ["B", "KB", "MB", "GB", "TB"];
  const i = Math.min(Math.floor(Math.log(bytes) / Math.log(k)), sizes.length - 1);
  return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + " " + sizes[i];
}

/**
 * Update rate over the window this path has actually been tracked for.
 *
 * `stats.count` restarts at 1 when a path is first seen — or re-added after an
 * LRU eviction — so process uptime is the wrong divisor for anything but a
 * path present since startup.
 */
function computeUpdatesPerMinute(stats: PathStat): number {
  const windowMs = performance.now() - stats.firstSeen;
  // Below a second the sample is too short to extrapolate from; reporting the
  // raw count is honest and avoids a single early update reading as thousands
  // per minute.
  if (windowMs < 1000) {
    return stats.count;
  }
  return Math.round((stats.count / (windowMs / 1000)) * 60);
}

function getTopNPaths(metrics: Metrics, n: number, _uptimeSeconds: number): PathStatEntry[] {
  if (!Number.isInteger(n) || n <= 0) return [];
  const pathStats = metrics.pathStats;
  const entries = Array.from(pathStats.entries());
  const result: PathStatEntry[] = [];

  for (const [path, stats] of entries) {
    const item: PathStatEntry = {
      path,
      count: stats.count,
      bytes: stats.bytes,
      bytesFormatted: formatBytes(stats.bytes),
      lastUpdate: stats.lastUpdate,
      updatesPerMinute: computeUpdatesPerMinute(stats)
    };

    if (result.length < n) {
      result.push(item);
      if (result.length === n) {
        result.sort((a, b) => b.bytes - a.bytes);
      }
    } else if (item.bytes > result[n - 1].bytes) {
      result[n - 1] = item;
      for (let i = n - 1; i > 0 && result[i].bytes > result[i - 1].bytes; i--) {
        [result[i], result[i - 1]] = [result[i - 1], result[i]];
      }
    }
  }

  if (result.length < n && result.length > 0) {
    result.sort((a, b) => b.bytes - a.bytes);
  }

  return result;
}

/**
 * Creates the metrics tracking subsystem.
 * All metrics state and related functions are encapsulated here.
 */
function createMetrics(): MetricsApi {
  const metrics: Metrics = {
    ...buildCoreMetrics(),
    // Seed the optional network-quality / reliability scalars that
    // resetMetrics() also assigns, so a freshly created metrics object and a
    // reset one have the same shape.
    ...buildReliabilityMetrics(),
    remoteNetworkQuality: buildRemoteNetworkQuality(),
    bandwidth: {
      ...buildBandwidthMetrics(),
      // Explicit generic parameter so the type matches BandwidthMetrics.history
      // and removes the need for the `as any` cast on the whole object.
      history: new CircularBuffer<{
        timestamp: number;
        rateOut: number;
        rateIn: number;
        compressionRatio: number;
      }>(BANDWIDTH_HISTORY_MAX)
    },
    pathStats: new Map<string, PathStat>(),
    _pathStatsStalest: null,
    smartBatching: buildSmartBatchingMetrics()
  };
  return {
    metrics,
    recordError: (category: string, message: string) => recordError(metrics, category, message),
    resetMetrics: () => resetMetrics(metrics),
    updateBandwidthRates: (isServerMode: boolean) => updateBandwidthRates(metrics, isServerMode),
    trackPathStats: (delta: Delta, deltaSize: number | null = null) =>
      trackPathStats(metrics, delta, deltaSize),
    formatBytes,
    getTopNPaths: (n: number, uptimeSeconds: number) => getTopNPaths(metrics, n, uptimeSeconds)
  };
}

export = createMetrics;
