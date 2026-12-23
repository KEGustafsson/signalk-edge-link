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
import { SequenceTracker } from "../../reliability/sequence";
import { ReplayWindow } from "../../reliability/replay-window";
import { MetricsPublisher } from "../../metrics/publisher";
import type { SenderIdentity } from "../../../codec/sender-identity";
import type { ValueDedupState } from "../../../codec/value-dedup";
import type { SignalKApp, MetricsApi, InstanceState } from "../../../foundation/types";
import { createFleetServerState } from "./fleet";
import type { FleetServerState, FleetSessionState } from "./fleet";

import {
  MAX_CLIENT_SESSIONS,
  MAX_REPLAY_GUARDS,
  REMOTE_TELEMETRY_TTL_MS,
  UDP_RATE_LIMIT_WINDOW,
  UDP_RATE_LIMIT_MAX_PACKETS
} from "../../../foundation/constants";

/** A reading of its link that a client reported, and the performance.now() of that. */
export interface Reading {
  value: number;
  at: number;
}

export interface LinkReadings {
  rtt?: Reading;
  packetLoss?: Reading;
}

/** Who a client is, as its HELLO said. */
export interface SenderId {
  /** Its connection id; null when it has none. */
  name: string | null;
  /** The boat it is on; null when it did not say. */
  vessel: SenderIdentity | null;
  /** Raised at every start of the client; 0 for one before 3.0, which sends none. */
  epoch: number;
}

export interface ClientSession {
  key: string;
  sourceClientInstanceId: string | null;
  clientId: string | null;
  address: string;
  port: number;
  sequenceTracker: SequenceTracker;
  lastAckSeq: number | null;
  lastAckSentAt: number;
  hasReceivedData: boolean;
  lastPacketTime: number;
  /**
   * performance.now() of the last packet that shows its sender is there: a
   * HELLO, a heartbeat or new data. Null before the first one.
   */
  heardAt: number | null;
  /** Who sends here, for the dashboard. Null until a HELLO says so. */
  sender: SenderId | null;
  lossBaseSeq: number | null;
  lossHighestSeq: number | null;
  lossReceivedCount: number;
  lastLossExpected: number;
  lastLossReceived: number;
  rateLimitCount: number;
  rateLimitWindowStart: number;
  /** True once we have emitted a META_REQUEST to this client. Used to cap
   *  outbound META_REQUEST traffic at exactly one per session lifetime. */
  metaRequested: boolean;
  /** True once we have emitted a FULL_STATUS_REQUEST to this client. Used to
   *  cap outbound requests at exactly one per session lifetime. Reset on
   *  sender-restart detection so a restarted client gets re-primed. */
  statusRequested: boolean;
  /** Last observed meta-envelope seq, used to drop stale/duplicate envelopes
   *  that UDP reorders or replays. null until the first envelope from this
   *  session arrives. */
  lastMetaEnvSeq: number | null;
  /** Recent metadata envelope seq -> the chunk `idx` values already applied for
   *  it. Lets us drop exact duplicates of a chunk we've already applied without
   *  rejecting other chunks (different idx, same seq) of the same multi-chunk
   *  batch. A window of the most recent envelopes is retained rather than only
   *  the newest, so chunks of a recent envelope that UDP reordered behind the
   *  next one can still land; older entries are evicted in arrival order. */
  metaChunkWindow: Map<number, Set<number>>;
  /** Last observed source snapshot envelope seq; kept separate from metadata
   *  seq so source resends cannot make in-flight metadata chunks look stale. */
  lastSourceEnvSeq: number | null;
  /** Recent source-snapshot envelope seq -> chunk indexes already applied for
   *  it, windowed exactly like {@link metaChunkWindow}. */
  sourceChunkWindow: Map<number, Set<number>>;
  /** Per-(context, path) cache for same-as-last value dedup expansion.
   *  Created lazily on first sentinel/absolute-value receipt. */
  valueDedupState: ValueDedupState | null;
  /** When this session was last asked to resend its sources because a
   *  source reference it sent was unknown (0: never). */
  lastSourceRefRequestAt: number;
  /** A FULL_STATUS_REQUEST for abandoned gaps is queued for this turn of the
   *  event loop, so one loss burst sends one request. */
  gapResyncPending: boolean;
  /** Fleet sharing state while this session is accepted (protocol-v3-spec
   *  §15); null or absent otherwise. */
  fleet?: FleetSessionState | null;
  /** Receipt time of each accepted DATA sequence at or after the cumulative
   *  ACK point, for the ACK's ackDelayMs field. */
  ackRecvTimes?: Map<number, number>;
  /** When this session's DATA was last refused by the unhandshaked-port rule;
   *  0 once DATA is accepted again. Periodic ACKs pause while set, so the
   *  client's ACK-idle rehandshake can fire. */
  dataRefusedAt?: number;
  /** Telemetry this session's client reported (rtt, jitter, loss, ...). */
  remoteTelemetry?: NonNullable<MetricsApi["metrics"]["remoteNetworkQuality"]> | null;
  /** The newest of each reading in those reports, for the list of senders (senders.ts). */
  readings?: LinkReadings;
  /** A path dictionary mismatch was already logged for this session. */
  pathDictionaryWarned?: boolean;
  /** Last FULL_STATUS_REQUEST sent because a dedup sentinel had no usable
   *  baseline. Kept apart from `statusRequested`, so the eager request a HELLO
   *  or first DATA sends cannot hold this recovery request back: if that
   *  request and the absolute value after it are both lost, the sentinel
   *  still asks. Cleared with the baselines it protects. */
  dedupResyncRequestedAt?: number;
}

/**
 * Per-peer anti-replay guard (H3). Lives in a map that is **not** cleared on
 * session idle/eviction, so a captured DATA datagram cannot be replayed once
 * the live {@link ClientSession} is gone. `epoch` is the highest connection
 * epoch advertised by the peer's authenticated HELLO; the window is reset only
 * when the epoch increases (a legitimate peer restart).
 */
export interface ReplayGuard {
  epoch: number;
  window: ReplayWindow;
  /**
   * Separate window for the METADATA/source-snapshot channel: its header
   * sequences come from the builder's own meta counter, an independent
   * sequence space from DATA.
   */
  metaWindow: ReplayWindow;
  lastSeen: number;
  /**
   * True once an authenticated HELLO has arrived from this exact `address:port`,
   * whether or not it carried an epoch.
   *
   * Distinct from `epoch > 0`: a pre-H3 peer completes a real handshake but
   * advertises no epoch. Using the epoch as the handshake proxy meant such a
   * peer was indistinguishable from a never-seen source port, so as soon as any
   * H3 peer behind the same NAT address handshaked, the legacy peer's DATA was
   * rejected as a rotated-port replay and silently dropped.
   */
  handshaked: boolean;
  /**
   * Order (epoch, then timestamp) of the newest HELLO seen from this peer.
   * A HELLO `resync` request is honoured only on a HELLO newer than this, so
   * a replayed one does nothing (hello-resync.ts).
   */
  lastHello: { epoch: number; ts: number };
  /**
   * This guard had accepted DATA before any peer at its address handshaked.
   * The unhandshaked-port rule does not apply to it: it belongs to a client
   * that was already talking (e.g. a second client behind the same NAT after
   * a server restart), not to a port rotated to replay.
   */
  grandfathered?: boolean;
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
  lastProtocolVersionMismatchWarnAt: number;
  lastAuthHeaderMismatchWarnAt: number;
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

  protocolVersion: number;
  stretchAsciiKey: boolean;
  authenticatedHeaders: boolean;
  packetParser: PacketParser;
  packetBuilder: PacketBuilder;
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
  MAX_SESSIONS_PER_IP: number;
  META_RESTART_THRESHOLD: number;
  MAX_ENVELOPE_CHUNK_INDICES: number;
  BONDING_HMAC_TAG_LENGTH: number;
  PROTOCOL_VERSION_MISMATCH_WARN_INTERVAL_MS: number;

  // Shared state
  clientSessions: Map<string, ClientSession>;
  preAuthByIp: Map<string, { count: number; windowStart: number }>;
  /** Per-peer anti-replay guards, keyed by `address:port`. Outlives sessions. */
  replayGuards: Map<string, ReplayGuard>;
  /**
   * Source addresses that have completed at least one authenticated HELLO
   * handshake, keyed by address (no port). A pre-H3 peer advertises no epoch
   * and is still recorded here — the marker is about handshake completion, not
   * about epoch capability. Lets DATA arriving on an unknown port of a known peer
   * address fail closed instead of minting a fresh, unenforced guard — see
   * {@link handshakedPeerAddress}. LRU-bounded like {@link replayGuards}.
   */
  handshakedAddresses: Map<string, number>;
  /** Vessels whose session was removed, by context (see senders.ts). Some may be back by now. */
  departedVessels: Map<string, { name: string | null; heardAt: number }>;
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

/**
 * Get (or lazily create) the persistent anti-replay guard for a peer, refreshing
 * its LRU position. When the map is over {@link MAX_REPLAY_GUARDS}, the
 * least-recently-seen guard is evicted.
 */
export function getReplayGuard(ctx: ServerContext, peerKey: string): ReplayGuard {
  const { replayGuards } = ctx;
  let guard = replayGuards.get(peerKey);
  const now = Date.now();
  if (guard) {
    guard.lastSeen = now;
    return guard;
  }
  if (replayGuards.size >= MAX_REPLAY_GUARDS) {
    let oldestKey: string | null = null;
    let oldest = Infinity;
    for (const [k, g] of replayGuards) {
      if (g.lastSeen < oldest) {
        oldest = g.lastSeen;
        oldestKey = k;
      }
    }
    if (oldestKey !== null) {
      replayGuards.delete(oldestKey);
    }
  }
  guard = {
    epoch: 0,
    window: new ReplayWindow(),
    metaWindow: new ReplayWindow(),
    lastSeen: now,
    handshaked: false,
    lastHello: { epoch: 0, ts: 0 }
  };
  replayGuards.set(peerKey, guard);
  return guard;
}

/**
 * Point the shared packet builder at a specific peer's epoch before building a
 * packet destined for that peer.
 *
 * A server talks to many peers, each with its own epoch, so the epoch cannot be
 * fixed at construction the way it is on a client. Build is synchronous and Node
 * is single-threaded, so setting it immediately before `build*Packet()` cannot
 * interleave with another destination. Passing 0 (an unhandshaked peer) simply
 * produces a legacy, epoch-independent tag.
 */
export function bindBuilderEpochForPeer(ctx: ServerContext, destinationKey: string): void {
  const guard = ctx.replayGuards.get(destinationKey);
  ctx.packetBuilder.setConnectionEpoch(guard ? guard.epoch : 0);
}

/**
 * Apply a HELLO-advertised connection epoch to a peer's replay guard. A strictly
 * each epoch increase re-baselines the window so the new (random) sequence
 * space is accepted: the first HELLO (0 -> positive) discards any high-water
 * mark recorded from pre-handshake DATA, and a strictly higher epoch from a peer
 * that already handshaked handles a legitimate restart. A stale/equal epoch (a
 * replayed HELLO) is ignored. Epochs <= 0 / non-finite mean a pre-H3 peer that
 * does not participate — left at epoch 0 (window not strictly enforced) for
 * backward compatibility.
 *
 * `helloSequence` is the HELLO header sequence, which the client's builder
 * shares with its next DATA packet. On an epoch increase the DATA window is
 * seeded from it (see {@link ReplayWindow.seed}); a same-epoch HELLO only moves
 * a still-unconfirmed seed forward.
 */
export function applyHelloEpoch(
  ctx: ServerContext,
  peerKey: string,
  epoch: unknown,
  helloSequence?: number
): boolean {
  if (typeof epoch !== "number" || !Number.isFinite(epoch) || epoch <= 0) {
    return false;
  }
  const guard = getReplayGuard(ctx, peerKey);
  let advanced = false;
  if (epoch > guard.epoch) {
    advanced = true;
    // Re-baseline on any epoch increase so the newly-negotiated epoch starts
    // from a clean window — pre-handshake (epoch 0) DATA must not carry its
    // high-water mark into the first authenticated epoch.
    guard.window.reset();
    guard.metaWindow.reset();
    guard.epoch = epoch;
    if (helloSequence !== undefined) {
      guard.window.seed(helloSequence);
    }
  } else if (epoch === guard.epoch && helloSequence !== undefined) {
    guard.window.advanceSeed(helloSequence);
  }
  return advanced;
}

/**
 * Record that an authenticated HELLO completed for this exact peer, and that its
 * address is one the server has seen handshake.
 *
 * Called for EVERY authenticated HELLO, including one from a pre-H3 peer that
 * advertises no epoch — see {@link ReplayGuard.handshaked}.
 */
export function markPeerHandshaked(ctx: ServerContext, peerKey: string, address: string): void {
  getReplayGuard(ctx, peerKey).handshaked = true;
  markHandshakedAddress(ctx, address);
}

/**
 * Record that a source address has completed an epoch handshake.
 *
 * Kept separate from {@link replayGuards} (which is keyed by `address:port`) so
 * the lookup in {@link handshakedPeerAddress} stays O(1) on the per-packet path
 * instead of scanning every guard.
 */
export function markHandshakedAddress(ctx: ServerContext, address: string): void {
  const { handshakedAddresses } = ctx;
  const now = Date.now();
  if (!handshakedAddresses.has(address)) {
    grandfatherActiveGuards(ctx, address);
  }
  if (!handshakedAddresses.has(address) && handshakedAddresses.size >= MAX_REPLAY_GUARDS) {
    let oldestKey: string | null = null;
    let oldest = Infinity;
    for (const [k, lastSeen] of handshakedAddresses) {
      if (lastSeen < oldest) {
        oldest = lastSeen;
        oldestKey = k;
      }
    }
    if (oldestKey !== null) {
      handshakedAddresses.delete(oldestKey);
    }
  }
  handshakedAddresses.set(address, now);
}

/** Address part of an `address:port` guard key (IPv6 addresses contain colons). */
function addressOfPeerKey(peerKey: string): string {
  return peerKey.slice(0, peerKey.lastIndexOf(":"));
}

/**
 * Exempt from the unhandshaked-port rule every guard at `address` that has
 * already accepted DATA. Runs once, when the address's first handshake is
 * recorded.
 */
function grandfatherActiveGuards(ctx: ServerContext, address: string): void {
  for (const [peerKey, guard] of ctx.replayGuards) {
    if (!guard.window.isEmpty && addressOfPeerKey(peerKey) === address) {
      guard.grandfathered = true;
    }
  }
}

/**
 * True when this source address has previously completed an epoch handshake.
 *
 * Used to fail closed on DATA that arrives from a *new port* of an
 * already-handshaked address. A legitimate v3 peer always sends HELLO before
 * DATA (and retries it until acknowledged), so an unknown port on a known
 * address is either a replay from a rotated source port or DATA that raced
 * ahead of its own HELLO — both must be rejected rather than silently minting a
 * fresh guard whose empty window accepts everything.
 */
export function handshakedPeerAddress(ctx: ServerContext, address: string): boolean {
  const lastSeen = ctx.handshakedAddresses.get(address);
  if (lastSeen === undefined) {
    return false;
  }
  ctx.handshakedAddresses.set(address, Date.now());
  return true;
}

/**
 * Construct the shared server context. Mirrors the original factory's setup of
 * deps, config constants and shared mutable state.
 */
export function createServerContext(deps: CreateContextDeps): ServerContext {
  const { app, state, metricsApi } = deps;
  const { metrics, recordError, trackPathStats, updateBandwidthRates } = metricsApi;

  const protocolVersion = 3;
  const stretchAsciiKey = !!state.options?.stretchAsciiKey;
  // Default ON (v3): authenticate DATA/METADATA headers unless explicitly
  // disabled. Both ends must agree (see connection schema). Opt out with
  // `authenticatedHeaders: false` only when both peers are configured off.
  const authenticatedHeaders = state.options?.authenticatedHeaders !== false;
  // Opt-in epoch binding; both peers must agree (see connection schema).
  const epochBoundAuth = state.options?.epochBoundAuth === true;
  const packetParser = new PacketParser({
    secretKey: state.options?.secretKey ?? undefined,
    stretchAsciiKey,
    authenticatedHeaders,
    epochBoundAuth
  });
  const packetBuilder = new PacketBuilder({
    protocolVersion,
    secretKey: state.options?.secretKey ?? undefined,
    stretchAsciiKey,
    authenticatedHeaders,
    epochBoundAuth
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

    protocolVersion,
    stretchAsciiKey,
    authenticatedHeaders,
    packetParser,
    packetBuilder,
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
    MAX_SESSIONS_PER_IP: 5,
    META_RESTART_THRESHOLD: 8,
    MAX_ENVELOPE_CHUNK_INDICES: 8192,
    BONDING_HMAC_TAG_LENGTH: 8,
    PROTOCOL_VERSION_MISMATCH_WARN_INTERVAL_MS: 60_000,

    clientSessions: new Map<string, ClientSession>(),
    preAuthByIp: new Map<string, { count: number; windowStart: number }>(),
    replayGuards: new Map<string, ReplayGuard>(),
    handshakedAddresses: new Map<string, number>(),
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
    lastMetricsTime: Date.now(),
    lastBytesReceived: 0,
    lastPacketsReceived: 0,
    previousSourceMissingIdentity: 0,
    previousSourceConflicts: 0,
    lastProtocolVersionMismatchWarnAt: 0,
    lastAuthHeaderMismatchWarnAt: 0,
    telemetryOwnerSessionKey: null,
    telemetryOwnerLastSeen: 0
  };
}

/**
 * Pre-authentication per-source-IP packet limiter. Bounds the work an
 * unauthenticated peer can force before we have a long-lived session.
 */
export function preAuthRateLimited(ctx: ServerContext, address: string): boolean {
  const { preAuthByIp } = ctx;
  const now = Date.now();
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
