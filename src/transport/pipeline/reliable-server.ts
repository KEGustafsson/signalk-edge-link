"use strict";

/**
 * Signal K Edge Link - Reliable Server Pipeline
 *
 * Handles delta reception over the v3 reliable transport:
 * - Packet parsing and validation
 * - Sequence tracking with loss detection
 * - Decryption and decompression (reuses v1 pipeline logic)
 * - Signal K message handling
 * - Periodic ACK generation for reliability
 * - NAK generation on packet loss detection
 *
 * Thin wiring layer: the inbound packet dispatcher, per-packet-type handlers,
 * session management, telemetry ingestion and metrics publishing live in
 * ./reliable-server/* and take a shared `ServerContext` as an explicit
 * parameter. This factory constructs the context and returns the public
 * `ServerPipelineApi`.
 *
 * @module transport/pipeline/reliable-server
 */

import { listSenders } from "./reliable-server/senders";
import { METRICS_PUBLISH_INTERVAL } from "../../foundation/constants";
import type { SignalKApp, MetricsApi, InstanceState } from "../../foundation/types";
import {
  createServerContext,
  currentSessions,
  isReplaced,
  peerKeyOf,
  type ServerContext
} from "./reliable-server/context";
import {
  getFirstSessionTracker,
  expireIdleSessions,
  sendPeriodicACKs,
  sendFullStatusRequest
} from "./reliable-server/sessions";
import { followClients } from "./reliable-server/runs";
import { publishServerMetrics } from "./reliable-server/metrics-publish";
import { receivePacket } from "./reliable-server/receive";
import { startFleet, stopFleet } from "./reliable-server/fleet-sender";

/** Start the periodic ACK timer (also expires idle sessions and follows moving clients each tick). */
function startACKTimer(ctx: ServerContext): void {
  if (ctx.mut.ackTimer) {
    return;
  }
  ctx.mut.ackTimer = setInterval(() => {
    expireIdleSessions(ctx);
    followClients(ctx);
    sendPeriodicACKs(ctx).catch((err: unknown) => {
      ctx.app.error(`Periodic ACK error: ${err instanceof Error ? err.message : String(err)}`);
    });
  }, ctx.ackInterval);
  // Fleet sharing follows the session engine's lifecycle: it starts and stops
  // with the ACK timer (socket listening / socket error / stop).
  startFleet(ctx);
}

/** Stop the periodic ACK timer. */
function stopACKTimer(ctx: ServerContext): void {
  if (ctx.mut.ackTimer) {
    clearInterval(ctx.mut.ackTimer);
    ctx.mut.ackTimer = null;
  }
  stopFleet(ctx);
}

/** Start periodic metrics publishing (every METRICS_PUBLISH_INTERVAL ms). */
function startMetricsPublishing(ctx: ServerContext): void {
  if (ctx.mut.metricsInterval) {
    return;
  }
  ctx.mut.lastMetricsTime = Date.now();
  ctx.mut.lastBytesReceived = ctx.metrics.bandwidth.bytesIn;
  ctx.mut.lastPacketsReceived = ctx.metrics.bandwidth.packetsIn;

  ctx.mut.metricsInterval = setInterval(() => {
    publishServerMetrics(ctx);
  }, METRICS_PUBLISH_INTERVAL);
}

/** Stop periodic metrics publishing. */
function stopMetricsPublishing(ctx: ServerContext): void {
  if (ctx.mut.metricsInterval) {
    clearInterval(ctx.mut.metricsInterval);
    ctx.mut.metricsInterval = null;
  }
}

/** Get server pipeline metrics including per-session state. */
function getServerMetrics(ctx: ServerContext): Record<string, unknown> {
  const { clientSessions, metrics, state, mut } = ctx;
  const owner = clientSessions.get(mut.telemetryOwnerSessionKey ?? "");
  const sessions = currentSessions(ctx).map((s) => ({
    address: peerKeyOf(s),
    clientId: s.clientId,
    instanceId: s.sourceClientInstanceId,
    expectedSeq: s.sequenceTracker.expectedSeq,
    receivedCount: s.sequenceTracker.receivedSeqs.size,
    pendingNAKs: s.sequenceTracker.nakTimers.size,
    lastAckSeq: s.lastAckSeq,
    hasReceivedData: s.hasReceivedData,
    lastPacketTime: s.lastPacketTime,
    // This client's own reported link telemetry; null until it reports.
    remoteTelemetry: s.remoteTelemetry ? { ...s.remoteTelemetry } : null
  }));
  return {
    sessions,
    totalSessions: sessions.length,
    senders: listSenders(ctx),
    // Session whose telemetry the single-slot fields (remoteNetworkQuality,
    // rtt, jitter, ...) currently describe; null when none is fresh.
    telemetryOwner:
      owner && Date.now() - mut.telemetryOwnerLastSeen <= ctx.REMOTE_TELEMETRY_TTL_MS
        ? peerKeyOf(owner)
        : null,
    acksSent: metrics.acksSent,
    naksSent: metrics.naksSent,
    unknownPathIdValues: metrics.unknownPathIdValues ?? 0,
    sourceReplication: state.sourceRegistry ? state.sourceRegistry.getMetrics() : null
  };
}

/**
 * Send FULL_STATUS_REQUEST to every currently-connected client session.
 * Called when this server instance itself receives a FULL_STATUS_REQUEST from
 * an upstream server, so the request cascades down the chain:
 * Cloud → Proxy (triggers this) → Boat.
 */
function requestFullStatusFromAllClients(ctx: ServerContext): void {
  const { app, state } = ctx;
  const secretKey = state.options?.secretKey ?? "";
  for (const session of ctx.clientSessions.values()) {
    // Also if somebody else was heard last at its address: that can be a recorded packet.
    if (isReplaced(ctx, session)) continue;
    sendFullStatusRequest(ctx, session, secretKey).catch((err: unknown) => {
      app.debug(
        `[v2-server] cascade FULL_STATUS_REQUEST to ${session.key} failed: ${err instanceof Error ? err.message : String(err)}`
      );
    });
  }
}

/**
 * Full teardown for plugin stop/restart. Clears the periodic ACK and metrics
 * timers, then resets EVERY per-session SequenceTracker (each may hold pending
 * NAK setTimeout handles) and drops all sessions so their buffers can be GC'd.
 */
function stopServer(ctx: ServerContext): void {
  stopACKTimer(ctx);
  stopMetricsPublishing(ctx);
  for (const session of ctx.clientSessions.values()) {
    session.sequenceTracker.reset();
    // A fleet flush still encoding checks session.fleet before it sends, so
    // clearing it here keeps that packet off the socket a restart installs.
    if (session.fleet) {
      session.fleet.retransmitQueue.clear();
      session.fleet = null;
    }
  }
  ctx.clientSessions.clear();
  ctx.runs.clear();
  ctx.fleet?.members.clear();
}

/**
 * Creates the v3 reliable server pipeline.
 * @param app        - SignalK app object (for logging)
 * @param state      - Shared mutable state
 * @param metricsApi - Metrics API from lib/metrics.js
 * @returns Pipeline API
 */
function createPipelineV2Server(app: SignalKApp, state: InstanceState, metricsApi: MetricsApi) {
  const ctx = createServerContext({ app, state, metricsApi });

  return {
    receivePacket: (packet: Buffer, secretKey: string, rinfo?: { address: string; port: number }) =>
      receivePacket(ctx, packet, secretKey, rinfo),
    getSequenceTracker: () => getFirstSessionTracker(ctx),
    getPacketBuilder: () => ctx.packetBuilder,
    getMetrics: () => getServerMetrics(ctx),
    getMetricsPublisher: () => ctx.metricsPublisher,
    startACKTimer: () => startACKTimer(ctx),
    stopACKTimer: () => stopACKTimer(ctx),
    startMetricsPublishing: () => startMetricsPublishing(ctx),
    stopMetricsPublishing: () => stopMetricsPublishing(ctx),
    requestFullStatusFromAllClients: () => requestFullStatusFromAllClients(ctx),
    stop: () => stopServer(ctx)
  };
}

export { createPipelineV2Server };
