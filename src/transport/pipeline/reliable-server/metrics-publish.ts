"use strict";

/**
 * Signal K Edge Link - Reliable Server Pipeline: metrics publishing
 *
 * Aggregates per-session packet-loss windows, blends in fresh remote telemetry,
 * and publishes the server-side network-quality snapshot to Signal K.
 *
 * @module transport/pipeline/reliable-server/metrics-publish
 */

import { isFreshRemoteTelemetry } from "./telemetry";
import type { ServerContext } from "./context";

/**
 * Aggregate per-session packet loss for the current period, then advance each
 * session's loss baselines for the next period. Returns the period's loss ratio
 * (falls back to the last-known metrics value when nothing was expected).
 */
function aggregatePacketLoss(ctx: ServerContext): number {
  const { metrics, clientSessions } = ctx;
  let aggPeriodExpected = 0;
  let aggPeriodReceived = 0;
  for (const session of clientSessions.values()) {
    if (session.lossBaseSeq === null || session.lossHighestSeq === null) {
      continue;
    }
    const totalExpected = (((session.lossHighestSeq - session.lossBaseSeq) >>> 0) + 1) >>> 0;
    const totalReceived = session.lossReceivedCount;
    aggPeriodExpected += Math.max(0, totalExpected - session.lastLossExpected);
    aggPeriodReceived += Math.max(0, totalReceived - session.lastLossReceived);
  }
  const packetLoss =
    aggPeriodExpected > 0
      ? Math.max(0, (aggPeriodExpected - aggPeriodReceived) / aggPeriodExpected)
      : metrics.packetLoss || 0;
  metrics.packetLoss = packetLoss;
  // Advance per-session baselines for the next period
  for (const session of clientSessions.values()) {
    if (session.lossBaseSeq === null) {
      continue;
    }
    session.lastLossExpected =
      session.lossBaseSeq !== null && session.lossHighestSeq !== null
        ? (((session.lossHighestSeq - session.lossBaseSeq) >>> 0) + 1) >>> 0
        : 0;
    session.lastLossReceived = session.lossReceivedCount;
  }
  return packetLoss;
}

/**
 * Log source-replication deltas (new missing-identity / conflict events) since
 * the last publish, and advance the baselines.
 */
function logSourceReplicationDeltas(
  ctx: ServerContext,
  sourceReplicationMetrics: {
    upserts: number;
    noops: number;
    missingIdentity: number;
    conflicts: number;
  }
): void {
  const { app, state, mut } = ctx;
  const deltaMissing = sourceReplicationMetrics.missingIdentity - mut.previousSourceMissingIdentity;
  const deltaConflicts = sourceReplicationMetrics.conflicts - mut.previousSourceConflicts;
  if (deltaMissing > 0 || deltaConflicts > 0) {
    app.debug(
      `[source-replication] +missingIdentity=${deltaMissing} +conflicts=${deltaConflicts} totalMissingIdentity=${sourceReplicationMetrics.missingIdentity} totalConflicts=${sourceReplicationMetrics.conflicts} size=${state.sourceRegistry!.snapshot().size}`
    );
  }
  mut.previousSourceMissingIdentity = sourceReplicationMetrics.missingIdentity;
  mut.previousSourceConflicts = sourceReplicationMetrics.conflicts;
}

interface NetworkQuality {
  rtt?: number;
  jitter?: number;
  packetLoss?: number;
  retransmissions?: number;
  queueDepth?: number;
  retransmitRate?: number;
  activeLink?: string;
}

/**
 * The network quality to publish: what the client reported or, without fresh
 * telemetry, neutral defaults with the locally measured packet loss.
 */
function resolveEffectiveQuality(
  remote: NetworkQuality | null,
  packetLoss: number
): NetworkQuality {
  if (!remote) {
    return {
      packetLoss,
      retransmissions: 0,
      queueDepth: 0,
      retransmitRate: 0,
      activeLink: "primary"
    };
  }
  // What the client has not reported stays undefined. A 0 would look like a
  // measurement: an unmeasured link would score a perfect 100 and outrank every
  // measured one. Jitter says nothing without a round-trip time.
  return { ...remote, jitter: remote.rtt === undefined ? undefined : remote.jitter };
}

/**
 * Collect and publish server-side metrics to Signal K.
 */
export function publishServerMetrics(ctx: ServerContext): void {
  const { app, state, metrics, mut, metricsPublisher, updateBandwidthRates } = ctx;
  updateBandwidthRates(true);

  const now = performance.now();
  const elapsed = (now - mut.lastMetricsTime) / 1000;
  if (elapsed <= 0) {
    return;
  }

  // Calculate rates
  const bytesReceived = metrics.bandwidth.bytesIn - mut.lastBytesReceived;
  const packetsReceived = metrics.bandwidth.packetsIn - mut.lastPacketsReceived;

  const downloadBandwidth = bytesReceived / elapsed;
  const packetsReceivedPerSec = packetsReceived / elapsed;

  const packetLoss = aggregatePacketLoss(ctx);

  const remote = isFreshRemoteTelemetry(ctx) ? metrics.remoteNetworkQuality : null;
  const effective = resolveEffectiveQuality(remote, packetLoss);
  const sourceReplicationMetrics = state.sourceRegistry
    ? state.sourceRegistry.getMetrics()
    : { upserts: 0, noops: 0, missingIdentity: 0, conflicts: 0 };
  logSourceReplicationDeltas(ctx, sourceReplicationMetrics);

  // Publish to Signal K
  metricsPublisher.setSource(remote);
  metricsPublisher.publish({
    rtt: effective.rtt,
    jitter: effective.jitter,
    downloadBandwidth: downloadBandwidth,
    packetsReceivedPerSec: packetsReceivedPerSec,
    packetLoss: effective.packetLoss,
    retransmissions: effective.retransmissions,
    queueDepth: effective.queueDepth,
    retransmitRate: effective.retransmitRate,
    activeLink: effective.activeLink,
    // Read the first session directly: getFirstSessionTracker allocates a
    // fresh throwaway tracker when no sessions exist, and this runs per tick.
    sequenceNumber:
      ctx.clientSessions.values().next().value?.sequenceTracker.expectedSeq ?? undefined,
    compressionRatio: metrics.bandwidth.compressionRatio || 0
  });

  // Update last values
  mut.lastMetricsTime = now;
  mut.lastBytesReceived = metrics.bandwidth.bytesIn;
  mut.lastPacketsReceived = metrics.bandwidth.packetsIn;
  // Per-session loss baselines are updated inside aggregatePacketLoss above.
}
