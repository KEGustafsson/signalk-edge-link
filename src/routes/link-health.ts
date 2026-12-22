"use strict";

/** Collects a connection's runtime state into the diagnosis the API reports. */

import { recentLinkEvent } from "../foundation/link-events";
import { assessLinkHealth } from "../domain/health/link-health";
import {
  PACKET_LOSS_MIN_PACKETS,
  RECENT_FAULT_MS,
  type LinkSnapshot,
  type RefusalReason
} from "../domain/health/snapshot";
import type { LinkEvent } from "../foundation/types";
import type { LinkHealth } from "../shared/link-health";
import type { EffectiveNetworkQuality, InstanceBundle, InstanceState, Metrics } from "./types";

/** A sender this receiver has a session with, or had one with before it went quiet. */
export interface LinkPeer {
  /** The sender's connection id, or null when it did not give one. */
  name: string | null;
  lastSeenMs: number;
  rtt?: number;
  packetLoss?: number;
}

interface PipelineSession {
  name: string | null;
  heardAt: number;
  remoteTelemetry?: { rtt?: number; packetLoss?: number } | null;
}

const since = (time: number | undefined): number | null =>
  time === undefined ? null : Math.max(0, performance.now() - time);

/**
 * The senders of a reliable receiver; empty in every other mode. A sender that
 * restarted or changed networks has several sessions for a while: only the
 * latest one counts.
 */
export function listLinkPeers(state: InstanceState): LinkPeer[] {
  const { sessions = [], departedSenders = [] } = (state.pipelineServer?.getMetrics?.() ?? {}) as {
    sessions?: PipelineSession[];
    departedSenders?: Array<{ name: string; heardAt: number }>;
  };
  const peers: LinkPeer[] = [];
  const named = new Set<string>();
  const add = (peer: LinkPeer): void => {
    if (peer.name !== null) {
      if (named.has(peer.name)) return;
      named.add(peer.name);
    }
    peers.push(peer);
  };
  for (const { name, heardAt, remoteTelemetry } of [...sessions].sort(
    (a, b) => b.heardAt - a.heardAt
  )) {
    add({
      name,
      lastSeenMs: since(heardAt) ?? 0,
      ...(typeof remoteTelemetry?.rtt === "number" && { rtt: remoteTelemetry.rtt }),
      ...(typeof remoteTelemetry?.packetLoss === "number" && {
        packetLoss: remoteTelemetry.packetLoss
      })
    });
  }
  for (const { name, heardAt } of departedSenders) add({ name, lastSeenMs: since(heardAt) ?? 0 });
  return peers;
}

/** A status that is not the link's own report: startup, socket or subscription trouble. */
function currentFault(state: InstanceState, metrics: Metrics): string | null {
  if (state.isHealthy || state.instanceStatus === metrics.linkStatus?.message) return null;
  return state.instanceStatus || "Not started";
}

/** The specific causes first: a mismatched option can also fail as a wrong key. */
const REFUSALS: Array<[LinkEvent, RefusalReason]> = [
  ["refused-epoch", "epoch"],
  ["refused-headers", "headers"],
  ["refused-key", "key"],
  ["refused-format", "format"]
];

function bondingState(state: InstanceState, metrics: Metrics) {
  const manager = state.pipeline?.getBondingManager?.();
  const { linkStatus } = metrics;
  if (linkStatus?.state === "partial") {
    return { active: "primary", down: [], error: linkStatus.cause ?? linkStatus.message };
  }
  if (!manager) return undefined;
  const { activeLink, links } = manager.getState() as {
    activeLink: string;
    links?: Record<string, { status?: string }>;
  };
  const down = Object.entries(links ?? {})
    .filter(([, link]) => link.status === "down")
    .map(([name]) => name);
  return { active: activeLink, down, error: null };
}

function takeSnapshot(
  { state, metricsApi: { metrics } }: InstanceBundle,
  network: EffectiveNetworkQuality
): LinkSnapshot {
  const repeated = (event: LinkEvent) => recentLinkEvent(metrics, event, RECENT_FAULT_MS);
  const common = {
    reliable: (state.options?.protocolVersion ?? 1) >= 2,
    uptimeMs: Math.max(0, Date.now() - metrics.startTime),
    port: state.options?.udpPort,
    fault: currentFault(state, metrics),
    dataAgeMs: since(metrics.lastVesselDataAt)
  };
  if (state.isServerMode) {
    return {
      ...common,
      role: "receiver",
      heardAgeMs: since(metrics.lastHeardAt),
      acceptedAgeMs: since(metrics.lastAcceptedAt),
      refusals: REFUSALS.filter(([event]) => repeated(event)).map(([, reason]) => reason),
      peers: listLinkPeers(state).map(({ name, lastSeenMs, packetLoss }) => ({
        name,
        lastHeardMs: lastSeenMs,
        packetLoss
      })),
      rateLimitedPackets: metrics.rateLimitedPackets ?? 0
    };
  }
  const failure = repeated("send-failed");
  return {
    ...common,
    role: "sender",
    address: state.options?.udpAddress,
    linkState: metrics.linkStatus?.state,
    lastAckAgeMs: metrics.ackAgeMs,
    packetLoss:
      metrics.bandwidth.packetsOut >= PACKET_LOSS_MIN_PACKETS ? network.packetLoss : undefined,
    sendFailure: failure && { ageMs: failure.ageMs, error: failure.detail ?? "Unknown error" },
    foreignReplies: repeated("reply-foreign") !== null,
    unreadableReplies: repeated("reply-unreadable") !== null,
    bonding: bondingState(state, metrics),
    droppedUpdates: metrics.droppedDeltaCount ?? 0,
    fleetState: metrics.fleet?.state
  };
}

export function buildLinkHealth(
  bundle: InstanceBundle,
  network: EffectiveNetworkQuality
): LinkHealth {
  return assessLinkHealth(takeSnapshot(bundle, network));
}
