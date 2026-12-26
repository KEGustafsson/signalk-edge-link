"use strict";

/**
 * Signal K Edge Link - Reliable Server Pipeline: shared context
 *
 * Holds the shared mutable state and dependencies for the v3 reliable server
 * pipeline. The factory (`createPipelineV2Server`) constructs one `ServerContext`
 * and the per-packet-type handlers and helpers in sibling modules take it as an
 * explicit parameter, replacing the closures that previously captured this state.
 *
 * @module transport/pipeline/reliable-server/context
 */

import * as crypto from "node:crypto";
import { normalizeKey } from "../../../codec/crypto";
import { createSourceRefCache, type SourceRefCache } from "../../../codec/source-elision";
import { PacketBuilder, PacketParser } from "../../../codec/packet-codec";
import type { ReplayWindow } from "../../reliability/replay-window";
import type { SequenceTracker } from "../../reliability/sequence";
import { MetricsPublisher } from "../../metrics/publisher";
import type { SenderIdentity } from "../../../codec/sender-identity";
import type { ValueDedupState } from "../../../codec/value-dedup";
import type { SignalKApp, MetricsApi, InstanceState } from "../../../foundation/types";
import type { ListedSender } from "./senders";
import { createFleetServerState } from "./fleet";
import type { FleetServerState, FleetSessionState } from "./fleet";

import {
  MAX_CLIENT_SESSIONS,
  REMOTE_TELEMETRY_TTL_MS,
  UDP_RATE_LIMIT_WINDOW,
  UDP_RATE_LIMIT_MAX_PACKETS
} from "../../../foundation/constants";

type RemoteQuality = MetricsApi["metrics"]["remoteNetworkQuality"];

/** A reading of its link that a client reported, and the performance.now() of that. */
export interface Reading<T = number> {
  value: T;
  at: number;
}

export type Readings = { [K in keyof RemoteQuality]?: Reading<NonNullable<RemoteQuality[K]>> };
export type LinkReadings = Pick<Readings, "rtt" | "packetLoss">;

/** Who a client is, as its HELLO said. */
export interface SenderId {
  /** Its connection id; null when it has none. */
  name: string | null;
  /** The boat it is on; null when it did not say. */
  vessel: SenderIdentity | null;
}

/** Where a packet comes from, or goes to. */
export interface Place {
  address: string;
  port: number;
}

/** Which envelopes of one kind have arrived. One that takes several packets has several chunks. */
export interface EnvelopeOrder {
  /** The newest `seq`. Null before the first one. */
  newest: number | null;
  /**
   * The `idx` of the chunks that have arrived, for the envelopes that came last. So a chunk that
   * comes twice is dropped, and one that is late is not, although the next envelope has begun.
   */
  readonly chunks: Map<number, Set<number>>;
}

/**
 * One start of a client, named by the epoch in its HELLO. All of its packets are bound to that,
 * so nobody else can send one for it, or use one that is meant for it (protocol-v3-spec §5.1).
 * The place is where its last HELLO came from: the server takes its packets only from there,
 * and answers there.
 *
 * It outlives its {@link ClientSession}. So what has arrived stays known, and none of it counts
 * again if somebody has recorded it (H3).
 */
export interface ClientRun extends Place {
  readonly epoch: number;
  /** Its name for the log, the API and the source registry: where it was first, made unique. */
  readonly key: string;
  /** The timestamp of its last HELLO. That of the next one is higher. */
  greetedAt: number;
  /** The performance.now() of its last packet that was no copy, and had or started a session. */
  heardAt: number;
  /** That of the last HELLO, FLEET_ACK or FLEET_NAK that showed that it is in the fleet. */
  inFleetAt: number;
  clientId: string | null;
  /** The name of its connection, made unique, for the source registry. */
  sourceClientInstanceId: string;
  sender: SenderId;
  /** The DATA that has arrived, and what else has, by its own sequence. */
  readonly data: ReplayWindow;
  readonly others: ReplayWindow;
  /** Apart, so a resend of the sources does not make metadata look stale that is on its way. */
  readonly metaOrder: EnvelopeOrder;
  readonly sourceOrder: EnvelopeOrder;
  /** Builds the packets for it. */
  readonly packetBuilder: PacketBuilder;
}

/** What the server does for a client that is in contact. */
export interface ClientSession {
  /** That of its run. */
  readonly key: string;
  readonly run: ClientRun;
  sequenceTracker: SequenceTracker;
  lastAckSeq: number | null;
  lastAckSentAt: number;
  hasReceivedData: boolean;
  /** Date.now() of its last packet. */
  lastPacketTime: number;
  lossBaseSeq: number | null;
  lossHighestSeq: number | null;
  lossReceivedCount: number;
  lastLossExpected: number;
  lastLossReceived: number;
  rateLimitCount: number;
  rateLimitWindowStart: number;
  /** True once we have emitted a META_REQUEST to this client where it is now. */
  metaRequested: boolean;
  /** The same for the one FULL_STATUS_REQUEST after a HELLO. A switch of bonding links makes it due again, too. */
  statusRequested: boolean;
  /** Per-(context, path) cache for same-as-last value dedup expansion.
   *  Created lazily on first sentinel/absolute-value receipt. */
  valueDedupState: ValueDedupState | null;
  /** When this session was last asked to resend its sources because a
   *  source reference it sent was unknown (-Infinity: never). */
  lastSourceRefRequestAt: number;
  /** A FULL_STATUS_REQUEST for abandoned gaps has gone out in this turn of the
   *  event loop, so one loss burst sends one request. */
  hasAskedForGaps: boolean;
  /** Fleet sharing state while this session is accepted (protocol-v3-spec
   *  §15); null or absent otherwise. */
  fleet?: FleetSessionState | null;
  /** Receipt time of each accepted DATA sequence at or after the cumulative
   *  ACK point, for the ACK's ackDelayMs field. */
  ackRecvTimes?: Map<number, number>;
  /** Telemetry this session's client reported (rtt, jitter, loss, ...). */
  remoteTelemetry?: RemoteQuality | null;
  /** The newest of each reading in those reports. */
  readings?: Readings;
  /** A path dictionary mismatch was already logged for this session. */
  pathDictionaryWarned?: boolean;
  /** Last FULL_STATUS_REQUEST sent because a dedup sentinel had no usable
   *  baseline. Kept apart from `statusRequested`, so the eager request a HELLO
   *  sends cannot hold this recovery request back: if that request and the
   *  absolute value after it are both lost, the sentinel still asks. */
  dedupResyncRequestedAt?: number;
}

/**
 * Mutable scalar state shared across handlers. Grouped into one object so
 * helper modules can mutate these "let"-style values by reference, exactly as
 * the original closures did.
 */
export interface ServerMutableState {
  ackTimer: ReturnType<typeof setInterval> | null;
  metricsInterval: ReturnType<typeof setInterval> | null;
  lastMetricsTime: number;
  lastBytesReceived: number;
  lastPacketsReceived: number;
  previousSourceMissingIdentity: number;
  previousSourceConflicts: number;
  /** performance.now() of the last line in the log about a client with an old version. */
  lastOldVersionWarnAt: number;
  telemetryOwnerSessionKey: string | null;
  telemetryOwnerLastSeen: number;
}

export interface ServerContext {
  app: SignalKApp;
  state: InstanceState;
  metricsApi: MetricsApi;
  metrics: MetricsApi["metrics"];
  recordError: MetricsApi["recordError"];
  trackPathStats: MetricsApi["trackPathStats"];
  updateBandwidthRates: MetricsApi["updateBandwidthRates"];

  stretchAsciiKey: boolean;
  packetParser: PacketParser;
  metricsPublisher: MetricsPublisher;

  // Config constants
  CLIENT_TELEMETRY_SOURCE: string;
  CLIENT_TELEMETRY_PATHS: Set<string>;
  REMOTE_TELEMETRY_TTL_MS: number;
  ackInterval: number;
  ackResendInterval: number;
  nakTimeout: number;
  maxNakRounds: number;
  SESSION_IDLE_TTL_MS: number;
  MAX_ENVELOPE_CHUNK_INDICES: number;
  BONDING_HMAC_TAG_LENGTH: number;

  // Shared state
  clientSessions: Map<string, ClientSession>;
  preAuthByIp: Map<string, { count: number; windowStart: number }>;
  /** The runs of the clients that the server knows, by their epoch: the last to say HELLO last. */
  runs: Map<number, ClientRun>;
  /** Vessels whose session was removed, by context (see senders.ts). Some may be back by now. */
  departedVessels: Map<string, ListedSender>;
  /** Structured sources received, by (client, digest), to resolve the
   *  references senders put in their place (codec/source-elision.ts). */
  sourceRefs: SourceRefCache;
  /** Fleet sharing state; null when `fleetSharing.enabled` is off. */
  fleet: FleetServerState | null;
  mut: ServerMutableState;
}

export interface CreateContextDeps {
  app: SignalKApp;
  state: InstanceState;
  metricsApi: MetricsApi;
}

/** Seed the reliability counters so consumers always see numeric zeros. */
function seedServerReliabilityMetrics(metrics: MetricsApi["metrics"]): void {
  metrics.acksSent = metrics.acksSent || 0;
  metrics.naksSent = metrics.naksSent || 0;
  metrics.duplicatePackets = metrics.duplicatePackets || 0;
  metrics.dataPacketsReceived = metrics.dataPacketsReceived || 0;
  metrics.replayedPackets = metrics.replayedPackets || 0;
}

export function peerKeyOf({ address, port }: Place): string {
  return `${address}:${port}`;
}

export const isSamePlace = (a: Place, b: Place): boolean =>
  a.port === b.port && a.address === b.address;

/** Whether a run is an earlier start of the client: the one with this name on this vessel. */
export function isEarlierStart(run: ClientRun, { epoch, sender }: ClientRun): boolean {
  const vessel = sender.vessel?.context;
  return (
    run.epoch < epoch &&
    !!vessel &&
    vessel === run.sender.vessel?.context &&
    sender.name === run.sender.name
  );
}

/**
 * Construct the shared server context. Mirrors the original factory's setup of
 * deps, config constants and shared mutable state.
 */
export function createServerContext(deps: CreateContextDeps): ServerContext {
  const { app, state, metricsApi } = deps;
  const { metrics, recordError, trackPathStats, updateBandwidthRates } = metricsApi;

  const stretchAsciiKey = !!state.options?.stretchAsciiKey;
  const packetParser = new PacketParser({
    secretKey: state.options?.secretKey ?? undefined,
    stretchAsciiKey
  });

  const reliabilityConfig = (state.options && state.options.reliability) || {};
  const ackInterval: number = reliabilityConfig.ackInterval ?? 100;
  const ackResendInterval: number = reliabilityConfig.ackResendInterval ?? 1000;
  const nakTimeout: number = reliabilityConfig.nakTimeout || 100;
  // How many NAKs a missing sequence gets before the receiver gives up and
  // advances the window. Previously hard-coded to the tracker's own default, so
  // raising `maxRetransmits` past it silently had no effect: the receiver
  // abandoned the gap while the sender still had budget to answer it.
  const maxNakRounds: number = reliabilityConfig.maxNakRounds || 5;

  seedServerReliabilityMetrics(metrics);

  const metricsPublisher = new MetricsPublisher(app, {
    pathPrefix: state.instanceId
      ? `networking.edgeLink.${state.instanceId}`
      : "networking.edgeLink",
    sourceLabel: state.instanceId ? `signalk-edge-link:${state.instanceId}` : "signalk-edge-link"
  });

  return {
    app,
    state,
    metricsApi,
    metrics,
    recordError,
    trackPathStats,
    updateBandwidthRates,

    stretchAsciiKey,
    packetParser,
    metricsPublisher,

    CLIENT_TELEMETRY_SOURCE: "signalk-edge-link-client-telemetry",
    CLIENT_TELEMETRY_PATHS: new Set([
      "networking.edgeLink.rtt",
      "networking.edgeLink.jitter",
      "networking.edgeLink.packetLoss",
      "networking.edgeLink.retransmissions",
      "networking.edgeLink.queueDepth",
      "networking.edgeLink.retransmitRate",
      "networking.edgeLink.activeLink"
    ]),
    REMOTE_TELEMETRY_TTL_MS,
    ackInterval,
    ackResendInterval,
    nakTimeout,
    maxNakRounds,
    SESSION_IDLE_TTL_MS: 300000,
    MAX_ENVELOPE_CHUNK_INDICES: 8192,
    BONDING_HMAC_TAG_LENGTH: 8,

    clientSessions: new Map<string, ClientSession>(),
    preAuthByIp: new Map<string, { count: number; windowStart: number }>(),
    runs: new Map<number, ClientRun>(),
    departedVessels: new Map(),
    sourceRefs: createSourceRefCache(),
    fleet: createFleetServerState({ state }),
    mut: createMutableState()
  };
}

/** Initial per-pipeline mutable scalars. Extracted to keep the factory small. */
function createMutableState(): ServerMutableState {
  return {
    ackTimer: null,
    metricsInterval: null,
    lastMetricsTime: performance.now(),
    lastBytesReceived: 0,
    lastPacketsReceived: 0,
    previousSourceMissingIdentity: 0,
    previousSourceConflicts: 0,
    lastOldVersionWarnAt: -Infinity,
    telemetryOwnerSessionKey: null,
    telemetryOwnerLastSeen: 0
  };
}

/**
 * Per-source-IP limiter for packets that need no session: bonding heartbeat
 * probes. Bounds the work that a peer can force.
 */
export function preAuthRateLimited(ctx: ServerContext, address: string): boolean {
  const { preAuthByIp } = ctx;
  const now = performance.now();
  let entry = preAuthByIp.get(address);
  if (!entry || now - entry.windowStart >= UDP_RATE_LIMIT_WINDOW) {
    entry = { count: 0, windowStart: now };
    preAuthByIp.set(address, entry);
    // Opportunistically prune stale IP entries so the map cannot grow without
    // bound under source-IP spoofing.
    if (preAuthByIp.size > MAX_CLIENT_SESSIONS * 4) {
      for (const [ip, e] of preAuthByIp) {
        if (now - e.windowStart >= UDP_RATE_LIMIT_WINDOW) {
          preAuthByIp.delete(ip);
        }
      }
    }
  }
  entry.count++;
  return entry.count > UDP_RATE_LIMIT_MAX_PACKETS;
}

/**
 * Verify a bonding heartbeat probe's truncated HMAC tag. Returns true when no
 * secret is configured (open mode) or when the tag is valid.
 */
export function verifyHbProbe(ctx: ServerContext, packet: Buffer): boolean {
  const secretKey = ctx.state.options?.secretKey;
  if (!secretKey) {
    // No shared secret: probes are not authenticated (open mode). Still
    // require the minimal 12-byte header so we don't reflect junk.
    return packet.length >= 12;
  }
  const minLen = 12 + ctx.BONDING_HMAC_TAG_LENGTH;
  if (packet.length < minLen) {
    return false;
  }
  try {
    const header = packet.subarray(0, 12);
    const keyBuffer = normalizeKey(secretKey, { stretchAsciiKey: ctx.stretchAsciiKey });
    const expectedTag = crypto
      .createHmac("sha256", keyBuffer)
      .update(header)
      .digest()
      .subarray(0, ctx.BONDING_HMAC_TAG_LENGTH);
    const receivedTag = packet.subarray(12, 12 + ctx.BONDING_HMAC_TAG_LENGTH);
    return crypto.timingSafeEqual(expectedTag, receivedTag);
  } catch {
    return false;
  }
}
