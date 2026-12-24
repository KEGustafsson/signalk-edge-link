import type { LinkHealth } from "../shared/link-health";

export interface ConnectionInfo {
  id: string;
  name?: string;
  type: "server" | "client";
  port?: number;
  /** Clients only: where the connection sends to. */
  address?: string;
  protocolVersion?: number;
  healthy?: boolean;
  readyToSend?: boolean;
  /** Absent only for the placeholder used when the connection list cannot load. */
  health?: LinkHealth;
}

/** A sender a server has a session with (GET /connections/:id/metrics `peers`). */
export interface LinkPeer {
  name: string | null;
  lastSeenMs: number;
  rtt?: number;
  packetLoss?: number;
}

export interface BandwidthData {
  bytesOut: number;
  bytesOutRaw: number;
  bytesOutFormatted: string;
  bytesOutRawFormatted: string;
  bytesIn: number;
  bytesInRaw: number;
  bytesInFormatted: string;
  bytesInRawFormatted?: string;
  packetsOut: number;
  packetsIn: number;
  rateOut?: number;
  rateIn?: number;
  rateOutFormatted: string;
  rateInFormatted: string;
  compressionRatio: number;
  avgPacketSizeFormatted: string;
  metaBytesOut?: number;
  metaBytesIn?: number;
  metaPacketsOut?: number;
  metaPacketsIn?: number;
  metaSnapshotsSent?: number;
  metaDiffsSent?: number;
  metaRateLimitedPackets?: number;
  metaBytesOutFormatted?: string;
  metaBytesInFormatted?: string;
  /** Latest points. A Basic connection records one only when it is asked for its rate. */
  history?: Array<{ rateOut: number; rateIn: number; timestamp?: number }>;
}

export interface NetworkQualityData {
  linkQuality?: number;
  rtt?: number;
  jitter?: number;
  packetLoss?: number;
  retransmitRate?: number;
  dataSource?: string;
  activeLink?: string;
  lastRemoteUpdate?: number;
  retransmissions?: number;
  queueDepth?: number;
  acksSent?: number;
  naksSent?: number;
}

export interface MetricsData {
  mode: "client" | "server";
  protocolVersion: number;
  stats: {
    deltasSent: number;
    deltasReceived: number;
    udpSendErrors: number;
    udpRetries: number;
    compressionErrors: number;
    encryptionErrors: number;
    subscriptionErrors: number;
    malformedPackets: number;
    errorCounts?: { crypto?: number };
    dataPacketsReceived?: number;
    rateLimitedPackets?: number;
    droppedDeltaBatches?: number;
    droppedDeltaCount?: number;
    duplicatePackets?: number;
    abandonedSequences?: number;
    unknownSourceRefs?: number;
    packetsAbandoned?: number;
    rejectedControlPackets?: number;
  };
  status: {
    readyToSend: boolean;
    deltasBuffered?: number;
  };
  uptime: { formatted: string; milliseconds?: number };
  health?: LinkHealth;
  peers?: LinkPeer[];
  bandwidth?: BandwidthData;
  networkQuality?: NetworkQualityData;
  pathStats?: Array<{
    path: string;
    updatesPerMinute: number;
    bytesFormatted: string;
    percentage: number;
  }>;
  smartBatching?: {
    avgBytesPerDelta: number;
    maxDeltasPerBatch: number;
    earlySends: number;
    timerSends: number;
    oversizedPackets: number;
  };
  lastError?: { message: string; timeAgo: number };
  recentErrors?: Array<{ category: string; message: string; timestamp: number }>;
  /** Fleet sharing counters; null when fleet sharing is not running. */
  fleet?: FleetMetricsData | null;
}

/** Mirrors `FleetMetrics` in src/foundation/types/metrics.ts (GET /metrics `fleet`). */
export interface FleetMetricsData {
  members: number;
  packetsSent: number;
  bytesSent: number;
  valuesSent: number;
  retransmits: number;
  rateLimitedFlushes: number;
  pendingEvictions?: number;
  originDrops: number;
  identityConflicts: number;
  identityRejected: number;
  helloDeferred?: number;
  replayedHellos?: number;
  keepalivesSent: number;
  snapshotsSent: number;
  staleStreamPackets: number;
  packetsAbandoned: number;
  rateBackoffs?: number;
  minRateFactor?: number;
  state: "disabled" | "offered" | "active" | "declined" | "not-offered";
  packetsReceived: number;
  valuesReceived: number;
  metaReceived?: number;
  contextsKnown: number;
  loopDrops: number;
  duplicatePackets: number;
  staleValues?: number;
  rejectedPackets: number;
  acksSent: number;
  naksSent: number;
}

export interface MonitoringData {
  alerts?: {
    activeAlerts: Record<string, string | { level: string; value?: unknown }>;
  };
  // These mirror GET /monitoring/packet-loss and /monitoring/retransmissions
  // verbatim: the counters live under `summary`, not at the top level. Since
  // every field is optional, a name that drifts from the producer type-checks
  // and resolves to undefined at runtime.
  packetLoss?: {
    summary?: {
      overallLossRate?: number;
      maxLossRate?: number;
      trend?: string;
      bucketCount?: number;
      totalLost?: number;
      totalExpected?: number;
    };
  };
  retransmissions?: {
    summary?: {
      avgRate?: number;
      maxRate?: number;
      currentRate?: number;
      entries?: number;
      totalRetransmissions?: number;
    };
  };
}

export interface CongestionData {
  enabled: boolean;
  manualMode?: boolean;
  currentDeltaTimer: number;
  nominalDeltaTimer: number;
  minDeltaTimer?: number;
  maxDeltaTimer?: number;
  targetRTT?: number;
  avgRTT?: number;
  avgLoss?: number;
}

export interface BondingData {
  enabled: boolean;
  mode?: string;
  activeLink?: string;
  links?: Record<
    string,
    {
      status: string;
      rtt?: number;
      loss?: number;
      /** Heartbeat counters (linkHealthSnapshot); 0 means the figure was never measured. */
      heartbeatsSent?: number;
      heartbeatResponses?: number;
    }
  >;
}

export interface DeltaTimerConfig {
  deltaTimer: number;
}

export interface SubscriptionConfig {
  context: string;
  /**
   * Signal K subscription entries. Beyond `path`, the backend subscription
   * manager honours `period`, `minPeriod`, `policy` and `format`; the type stays
   * open so those survive a UI round-trip instead of being silently dropped.
   */
  subscribe: Array<{ path: string } & Record<string, unknown>>;
  meta?: {
    enabled: boolean;
    intervalSec: number;
    includePathsMatching?: string | null;
    maxPathsPerPacket: number;
  };
}

export interface SentenceFilterConfig {
  excludedSentences: string[];
}

export type NotificationType = "success" | "warning" | "error";

/** Load result for one runtime config file (delta_timer.json and friends). */
export interface ConfigLoadState {
  loading: boolean;
  /** Set when the GET failed; Save stays disabled so defaults cannot overwrite the file. */
  error: string | null;
  /** The server answered but the file is missing, empty or not the expected shape. */
  empty: boolean;
}
