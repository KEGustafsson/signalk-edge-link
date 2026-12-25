"use strict";

/** L0 foundation types — metrics. */

import type { Delta } from "./signalk";

// ── Metrics Types ───────────────────────────────────────────────────────────

/** Per-path statistics entry. */
export interface PathStat {
  count: number;
  bytes: number;
  lastUpdate: number;
  /**
   * When this path was first seen, or last re-added after an LRU eviction.
   *
   * `count` restarts from 1 at that moment, so any rate derived from it must
   * be divided by the time since then rather than by process uptime.
   */
  firstSeen: number;
}

/** Bandwidth metrics. */
export interface BandwidthMetrics {
  bytesOut: number;
  bytesIn: number;
  bytesOutRaw: number;
  bytesInRaw: number;
  packetsOut: number;
  packetsIn: number;
  lastBytesOut: number;
  lastBytesIn: number;
  lastRateCalcTime: number;
  /** When the last point was appended to {@link BandwidthMetrics.history}. */
  lastHistoryPushTime: number;
  rateOut: number;
  rateIn: number;
  compressionRatio: number;
  /** Cumulative bytes sent as METADATA packets (0x06, v3 only). */
  metaBytesOut?: number;
  /** Count of METADATA packets emitted. */
  metaPacketsOut?: number;
  /** Cumulative bytes received as METADATA packets. */
  metaBytesIn?: number;
  /** Count of METADATA packets received. */
  metaPacketsIn?: number;
  /** Count of "snapshot" envelopes successfully sent (one envelope may span
   *  multiple chunks counted in metaPacketsOut). */
  metaSnapshotsSent?: number;
  /** Count of "diff" envelopes successfully sent. */
  metaDiffsSent?: number;
  /** Count of incoming META packets dropped by the per-session UDP rate
   *  limiter — separate from the shared rateLimitedPackets counter so a
   *  noisy meta channel can be distinguished from a noisy data channel. */
  metaRateLimitedPackets?: number;
  history: import("../circular-buffer")<{
    timestamp: number;
    rateOut: number;
    rateIn: number;
    compressionRatio: number;
  }>;
}

/** Smart batching metrics. */
export interface SmartBatchingMetrics {
  earlySends: number;
  timerSends: number;
  oversizedPackets: number;
  avgBytesPerDelta: number;
  maxDeltasPerBatch: number;
}

/** Remote network quality snapshot. */
export interface RemoteNetworkQuality {
  /**
   * Undefined until the peer has actually reported a measurement. Seeding these
   * to 0 made "the client has never timed a round trip" indistinguishable from
   * "the client measured 0 ms", which a server then displayed as a 0 ms link and
   * scored a perfect 100.
   */
  rtt?: number;
  jitter?: number;
  packetLoss: number;
  retransmissions: number;
  queueDepth: number;
  retransmitRate: number;
  activeLink: string;
  lastUpdate: number;
}

/**
 * What a reliable client knows about its server:
 * - `unanswered`: no authenticated reply yet;
 * - `connecting`: it replied, and the first data still waits for its ACK;
 * - `unacknowledged`: it replies, but never acknowledged any data;
 * - `silent`: it acknowledged data before and stopped;
 * - `partial`: bonding runs on one link only;
 * - `connected`: data is acknowledged.
 */
export interface ClientLinkStatus {
  state: "unanswered" | "connecting" | "unacknowledged" | "silent" | "partial" | "connected";
  message: string;
  /** `partial` only: why the other link cannot run. */
  cause?: string;
}

/**
 * Causes of a failing link that one counter lumps together. `refused-*`:
 * packets a server could not use, by what did not match. `reply-*`: a server's
 * replies a client could not use. `send-failed`: the operating system refused
 * to send.
 */
export type LinkEvent =
  | "refused-key"
  | "refused-epoch"
  | "refused-headers"
  | "refused-format"
  | "refused-mode"
  | "reply-unreadable"
  | "reply-foreign"
  | "send-failed";

export interface LinkEventRecord {
  /** performance.now() of the latest occurrences, oldest first. */
  times: number[];
  detail?: string;
}

/** Runtime metrics snapshot. */
export interface Metrics {
  /** performance.now() at the start: the clock of a boat can be set after that. */
  startedAt: number;
  deltasSent: number;
  deltasReceived: number;
  udpSendErrors: number;
  udpRetries: number;
  compressionErrors: number;
  encryptionErrors: number;
  subscriptionErrors: number;
  malformedPackets: number;
  errorCounts: Record<string, number>;
  recentErrors: Array<{ category: string; message: string; timestamp: number }>;
  lastError: string | null;
  lastErrorTime: number | null;
  packetLoss: number;
  remoteNetworkQuality: RemoteNetworkQuality;
  bandwidth: BandwidthMetrics;
  pathStats: Map<string, PathStat>;
  _pathStatsStalest: { path: string; ts: number } | null;
  smartBatching: SmartBatchingMetrics;
  rtt?: number;
  jitter?: number;
  /**
   * Number of RTT samples taken (one per freshly-ACKed, non-retransmitted
   * packet). `rtt` alone cannot distinguish "never measured" from "measured 0",
   * and treating the seed value as a measurement scores an unmeasured link as
   * a perfect one — see {@link EffectiveNetworkQuality.hasQualityBasis}.
   */
  rttSamples?: number;
  retransmissions?: number;
  queueDepth?: number;
  acksSent?: number;
  naksSent?: number;
  duplicatePackets?: number;
  dataPacketsReceived?: number;
  /** DATA, METADATA and HELLO packets refused because they have arrived before, or may have
   *  (H3), or because their client has to say HELLO first. DATA that its session has a
   *  record of counts in `duplicatePackets` instead. */
  replayedPackets?: number;
  /** Packets refused because the peers disagree about `epochBoundAuth`. */
  epochAuthMismatches?: number;
  /** Packets refused because the server does not know the epoch of their sender yet. */
  epochAuthPending?: number;
  /** Control packets dropped because their source was not a configured peer. */
  rejectedControlPackets?: number;
  /** Packets dropped after exhausting retransmit attempts (unrecoverable loss). */
  packetsAbandoned?: number;
  /** ACKs ignored because they acknowledge a sequence this client never sent. */
  outOfRangeAcks?: number;
  /** Client: ms since the last ACK that proved the active link delivers. */
  ackAgeMs?: number;
  /**
   * Reliable client: performance.now() of that ACK, unset before the first one.
   * `ackAgeMs` is its age at the last metrics tick, for display.
   */
  lastAckedAt?: number;
  /** Reliable client: link status from the last metrics tick. */
  linkStatus?: ClientLinkStatus;
  /** Recent faults by cause (foundation/link-events.ts). */
  linkEvents?: Partial<Record<LinkEvent, LinkEventRecord>>;
  /** Server: performance.now() of the last packet that shows that a sender is there. */
  lastHeardAt?: number;
  /** Server: performance.now() of the last data packet, or Basic keepalive, it could use. */
  lastAcceptedAt?: number;
  /** performance.now() of the last value that is not this plugin's own telemetry. */
  lastVesselDataAt?: number;
  /** Receive-side gaps given up on after exhausting NAK rounds. */
  abandonedSequences?: number;
  /** Received updates whose source reference named a source this server did
   *  not hold; each left out of the source registry. */
  unknownSourceRefs?: number;
  /** Received values dropped because their path-dictionary ID is unknown here. */
  unknownPathIdValues?: number;
  rateLimitedPackets?: number;
  droppedDeltaBatches?: number;
  droppedDeltaCount?: number;
  suppressedOutboundDuplicates?: number;
  suppressedOutboundDuplicateStats?: Map<
    string,
    { context: string; path: string; source: string; count: number; lastUpdate: number }
  >;
  /** Total invocations of processDelta on this instance. Should equal
   *  deltasSent + droppedDeltaCount + suppressedOutboundDuplicates +
   *  deltas-still-buffered + deltas-skipped-while-subscribing. A larger
   *  value indicates a delivery-doubling regression. */
  processDeltaCalls?: number;
  /** Snapshot replays performed, broken out by reason. */
  snapshotsReplayed?: {
    initialSubscribe: number;
    subscriptionRetry: number;
    socketRecovery: number;
    fullStatusRequest: number;
  };
  /** Total deltas emitted across all snapshot replays (sum of all reasons). */
  snapshotReplayDeltas?: number;
  /** Cascades emitted from this server instance to all connected clients. */
  fullStatusCascadeFired?: number;
  /** Peak observed length of state.deltas since reset. */
  deltasBufferHighWaterMark?: number;
  /** Fleet sharing counters (protocol-v3-spec §15). Absent until fleet
   *  sharing runs on this instance. */
  fleet?: FleetMetrics;
}

/** Client fleet state as reported in status and metrics. */
export type FleetClientState = "disabled" | "offered" | "active" | "declined" | "not-offered";

/** Fleet sharing counters. Server fields and client fields share one object;
 *  each side only increments its own. */
export interface FleetMetrics {
  // Server side
  /** Sessions currently accepted into the fleet. */
  members: number;
  packetsSent: number;
  bytesSent: number;
  valuesSent: number;
  retransmits: number;
  /** Flushes that left values pending because the session's byte budget ran out. */
  rateLimitedFlushes: number;
  /** Values dropped from a session's full pending queue before being sent;
   *  each one makes a snapshot due for that session. */
  pendingEvictions: number;
  /** Uplink deltas and METADATA entries dropped because their context belongs
   *  to another member. */
  originDrops: number;
  /** HELLOs whose vessel was already declared by another session at another address
   *  (newest wins). */
  identityConflicts: number;
  /** Fleet HELLOs refused: unreadable `fleet` field, or the server's own vessel. */
  identityRejected: number;
  /** Fleet HELLOs left unanswered because the server's own vessel ID is not
   *  resolved yet (no mmsi or uuid) and includeServerVessel is off. */
  helloDeferred: number;
  /**
   * Fleet HELLOs ignored as replays: from another session with a `timestamp`
   * not newer than the vessel owner's newest accepted HELLO, or on a fleet
   * session with a `timestamp` not newer than the HELLO it was accepted with.
   */
  replayedHellos: number;
  keepalivesSent: number;
  snapshotsSent: number;
  /** FLEET_ACK/FLEET_NAK naming a stream the session no longer uses. */
  staleStreamPackets: number;
  /** FLEET_DATA dropped after exhausting retransmits, evicted from the queue,
   *  or too large for one UDP datagram. */
  packetsAbandoned: number;
  /** Loss-driven rate cuts across all sessions. */
  rateBackoffs: number;
  /** Lowest current rate factor among members (1 = full configured rate). */
  minRateFactor: number;
  // Client side
  state: FleetClientState;
  packetsReceived: number;
  valuesReceived: number;
  /** Metadata entries (units, zones, display names) received. */
  metaReceived: number;
  /** Fleet contexts this client remembers: received within the last 24 h,
   *  across restarts, at most 10000 (never includes its own). */
  contextsKnown: number;
  /** Uplink deltas dropped because their context arrived over the fleet channel. */
  loopDrops: number;
  /** Fleet updates dropped because this client uplinked the same context and
   *  $source in the last 10 minutes: its own data coming back. */
  ownUplinkDrops: number;
  /** FLEET_DATA already received, replayed, or older than the replay window. */
  duplicatePackets: number;
  /** Values older than one already applied for the same (context, $source,
   *  path), e.g. from a retransmit overtaken by newer data. */
  staleValues: number;
  /** FLEET_DATA or HELLO_ACK rejected: wrong stream, stale nonce, over the
   *  inbound packet cap, or undecodable. */
  rejectedPackets: number;
  acksSent: number;
  naksSent: number;
}

/** Metrics API returned by createMetrics(). */
export interface MetricsApi {
  metrics: Metrics;
  recordError: (category: string, message: string) => void;
  resetMetrics: () => void;
  updateBandwidthRates: (isServerMode: boolean) => void;
  trackPathStats: (delta: Delta, deltaSize?: number | null) => void;
  formatBytes: (bytes: number) => string;
  getTopNPaths: (n: number, uptimeSeconds: number) => PathStatEntry[];
}

/** Top-N path stats entry (for API responses). */
export interface PathStatEntry {
  path: string;
  count: number;
  bytes: number;
  bytesFormatted: string;
  lastUpdate: number;
  updatesPerMinute: number;
  percentage?: number;
}
