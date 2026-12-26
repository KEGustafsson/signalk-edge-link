"use strict";

/** L0 foundation types — pipeline. */

import type { MonitoringState } from "./monitoring";
import type { Delta, MetaEntry } from "./signalk";

// ── Protocol Types ──────────────────────────────────────────────────────────

/** Packet flag bits. */
export interface PacketFlags {
  compressed: boolean;
  encrypted: boolean;
  messagepack: boolean;
  pathDictionary: boolean;
}

/** Parsed v2/v3 packet header. */
export interface PacketHeader {
  version: number;
  type: number;
  typeName: string;
  flags: PacketFlags;
  sequence: number;
  payloadLength: number;
  payload: Buffer;
}

// ── Pipeline API Interfaces ──────────────────────────────────────────────────

/** Structural interface for the bonding manager returned by getBondingManager(). */
export interface BondingManagerApi {
  getState(): {
    enabled: boolean;
    mode: string;
    activeLink: string;
    lastFailoverTime: number;
    failoverThresholds: Record<string, number>;
    links: Record<string, unknown>;
  };
  forceFailover(): void;
  getActiveLinkName(): string;
  getLinkHealth(): Record<
    string,
    {
      address: string;
      port: number;
      status: string;
      rtt: number;
      loss: number;
      quality: number;
      heartbeatsSent: number;
      heartbeatResponses: number;
    }
  >;
  failoverThresholds: Record<string, number>;
}

/** Structural interface for the congestion controller returned by getCongestionControl(). */
export interface CongestionControlApi {
  getState(): {
    enabled: boolean;
    manualMode: boolean;
    currentDeltaTimer: number;
    nominalDeltaTimer: number;
    avgRTT: number;
    avgLoss: number;
    targetRTT: number;
    minDeltaTimer: number;
    maxDeltaTimer: number;
    adjustInterval: number;
    maxAdjustment: number;
  };
  enableAutoMode(): void;
  getCurrentDeltaTimer(): number;
  setManualDeltaTimer(value: number): void;
}

/** Structural interface for the metrics publisher exposed by getMetricsPublisher(). */
export interface MetricsPublisherApi {
  calculateLinkQuality(params: {
    rtt: number;
    jitter: number;
    packetLoss: number;
    retransmitRate: number;
  }): number;
  publish(metrics: Record<string, number | string | undefined>): void;
  publishLinkMetrics(linkName: string, metrics: Record<string, number | undefined>): void;
}

/** Public API returned by createPipelineV2Client(). */
export interface ClientPipelineApi {
  sendDelta(
    deltas: Delta | Delta[],
    secretKey: string,
    address: string,
    port: number
  ): Promise<void>;
  /**
   * Send a batch of metadata entries to the receiver. Handles chunking, the
   * shared compress/encrypt pipeline, and the appropriate transport envelope
   * (METADATA packet type 0x06, Advanced/v3 only; v1 has no metadata transport).
   */
  sendMetadata?(
    entries: MetaEntry[],
    kind: "snapshot" | "diff",
    secretKey: string,
    address: string,
    port: number
  ): Promise<void>;
  /**
   * Transmit the current Signal K `/sources` tree to the receiver. The client
   * pipeline owns packetization and best-effort UDP sending; callers provide a
   * point-in-time snapshot and may omit the call when no sources are available.
   */
  sendSourceSnapshot?(
    sources: Record<string, unknown>,
    secretKey: string,
    address: string,
    port: number
  ): Promise<void>;
  /** Register a callback fired when the receiver sends a META_REQUEST packet. */
  setMetaRequestHandler?(handler: (() => void) | null): void;
  /**
   * Register a callback fired when the server sends a FULL_STATUS_REQUEST packet. If it calls
   * `again` later, the request is handled as if it had come only then.
   */
  setFullStatusRequestHandler?(handler: ((again: () => void) => void) | null): void;
  handleControlPacket(msg: Buffer, rinfo: import("dgram").RemoteInfo): Promise<void>;
  startMetricsPublishing(): void;
  stopMetricsPublishing(): void;
  startCongestionControl(): void;
  stopCongestionControl(): void;
  startHeartbeat(
    address: string,
    port: number,
    options?: { heartbeatInterval?: number }
  ): { stop(): void };
  /**
   * Send a HELLO packet, so that the server takes packets of this client from
   * where it is now. Required after socket creation and after every socket
   * recovery; safe to call periodically.
   */
  sendHello(address: string, port: number): Promise<void>;
  initBonding(config: Record<string, unknown>): Promise<BondingManagerApi>;
  stopBonding(): void;
  stop?(): void;
  getBondingManager(): BondingManagerApi | null;
  getCongestionControl(): CongestionControlApi;
  getMetricsPublisher(): MetricsPublisherApi;
  getPacketBuilder(): unknown;
  getRetransmitQueue(): unknown;
  setMonitoring(hooks: MonitoringState | null): void;
}

/** Public API returned by createPipelineV2Server(). */
export interface ServerPipelineApi {
  receivePacket(
    packet: Buffer,
    secretKey: string,
    rinfo: import("dgram").RemoteInfo
  ): Promise<void>;
  startACKTimer(): void;
  stopACKTimer(): void;
  startMetricsPublishing(): void;
  stopMetricsPublishing(): void;
  getSequenceTracker(): { reset(): void } | undefined;
  getMetrics(): unknown;
  getMetricsPublisher(): MetricsPublisherApi;
  requestFullStatusFromAllClients(): void;
  /** Full teardown: clears timers, resets all session trackers, drops sessions. */
  stop(): void;
}

export {};
