"use strict";

/** Collects a connection's runtime state into the diagnosis the API reports. */

import { assessLinkHealth } from "../domain/health/link-health";
import { RECENT_ERROR_MS, type LinkSnapshot } from "../domain/health/snapshot";
import type { LinkHealth } from "../shared/link-health";
import type { EffectiveNetworkQuality, InstanceBundle, InstanceState, Metrics } from "./types";

/** A sender this receiver currently has a session with. */
export interface LinkPeer {
  /** The sender's connection id, or null when it did not give one. */
  name: string | null;
  lastSeenMs: number;
  rtt?: number;
}

/**
 * This plugin's own telemetry. It keeps flowing when the vessel's instruments
 * are off, so it must not count as vessel data.
 */
const OWN_PATHS = /^networking\.(?:edgeLink|modem)\./;

const age = (now: number, then: number): number => Math.max(0, now - then);

/** Time since the last value of any kind, and since the last one of the vessel. */
function dataAges(metrics: Metrics, now: number): { any: number | null; vessel: number | null } {
  let any = 0;
  let vessel = 0;
  for (const [path, { lastUpdate }] of metrics.pathStats) {
    if (lastUpdate > any) any = lastUpdate;
    if (lastUpdate > vessel && !OWN_PATHS.test(path)) vessel = lastUpdate;
  }
  return {
    any: any > 0 ? age(now, any) : null,
    vessel: vessel > 0 ? age(now, vessel) : null
  };
}

/**
 * Time since a sender was last heard. Basic (v1) has no sessions, so any value
 * that arrived, the sender's own telemetry included, is the sign of life.
 */
function peerAge(reliable: boolean, peers: LinkPeer[], anyDataAge: number | null): number | null {
  if (!reliable) return anyDataAge;
  return peers.length > 0 ? Math.min(...peers.map((peer) => peer.lastSeenMs)) : null;
}

/** The senders a reliable receiver has a session with; empty in every other mode. */
export function listLinkPeers(state: InstanceState, now: number = Date.now()): LinkPeer[] {
  const { sessions } = (state.pipelineServer?.getMetrics?.() ?? {}) as {
    sessions?: Array<{
      instanceId?: string | null;
      lastPacketTime: number;
      remoteTelemetry?: { rtt?: number } | null;
    }>;
  };
  return (sessions ?? []).map((session) => ({
    // Session ids are "<connection id>@<address>:<port>"; the address stays out.
    name: session.instanceId?.includes("@") ? session.instanceId.split("@")[0] || null : null,
    lastSeenMs: age(now, session.lastPacketTime),
    ...(typeof session.remoteTelemetry?.rtt === "number"
      ? { rtt: session.remoteTelemetry.rtt }
      : {})
  }));
}

/** A status that is not the link's own report: startup, socket or subscription trouble. */
function currentFault(state: InstanceState, metrics: Metrics): string | null {
  if (state.isHealthy || state.instanceStatus === metrics.linkStatus?.message) return null;
  return state.instanceStatus || "Not started";
}

export function buildLinkHealth(
  bundle: InstanceBundle,
  network: EffectiveNetworkQuality,
  now: number = Date.now()
): LinkHealth {
  const { state } = bundle;
  const { metrics } = bundle.metricsApi;
  const reliable = (state.options?.protocolVersion ?? 1) >= 2;
  const ages = dataAges(metrics, now);
  const snapshot: LinkSnapshot = {
    role: state.isServerMode ? "receiver" : "sender",
    reliable,
    uptimeMs: age(now, metrics.startTime),
    port: state.options?.udpPort,
    address: state.isServerMode ? undefined : state.options?.udpAddress,
    fault: currentFault(state, metrics),
    linkState: metrics.linkStatus?.state,
    lastAckAgeMs: metrics.ackAgeMs,
    peerAgeMs: peerAge(reliable, listLinkPeers(state, now), ages.any),
    packetsReceived: metrics.deltasReceived + (metrics.dataPacketsReceived ?? 0),
    dataAgeMs: ages.vessel,
    packetLoss: network.packetLoss,
    recentErrors: (metrics.recentErrors ?? []).filter(
      (error) => age(now, error.timestamp) < RECENT_ERROR_MS
    ),
    rejectedReplies: metrics.rejectedControlPackets ?? 0,
    unreadableReplies: state.isServerMode ? 0 : metrics.malformedPackets,
    rateLimitedPackets: metrics.rateLimitedPackets ?? 0,
    droppedUpdates: metrics.droppedDeltaCount ?? 0,
    fleetState: metrics.fleet?.state
  };
  return assessLinkHealth(snapshot);
}
