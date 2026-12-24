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
import { ClientWindow } from "../../reliability/client-window";
import { ReceivedSequences } from "../../reliability/received-sequences";
import { RecentPackets } from "../../reliability/recent-packets";
import { MetricsPublisher } from "../../metrics/publisher";
import type { SenderIdentity } from "../../../codec/sender-identity";
import type { ValueDedupState } from "../../../codec/value-dedup";
import type { SignalKApp, MetricsApi, InstanceState } from "../../../foundation/types";
import { createFleetServerState } from "./fleet";
import type { FleetServerState, FleetSessionState } from "./fleet";
import { helloNewer } from "./fleet-replay";

import {
  MAX_CLIENT_SESSIONS,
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
  sequenceTracker: ClientWindow;
  lastAckSeq: number | null;
  lastAckSentAt: number;
  hasReceivedData: boolean;
  lastPacketTime: number;
  /**
   * performance.now() of the last packet that shows its sender is there: a HELLO,
   * a heartbeat, a FLEET_ACK or FLEET_NAK, or new DATA. Null before the first one.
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

/** Where a packet comes from, or goes to. */
export interface Place {
  address: string;
  port: number;
}

/**
 * What a client sends from one start to the next (runs.ts), and what of it arrived:
 * the anti-replay guard (H3). It outlives its {@link ClientSession}, so a captured
 * DATA datagram cannot be replayed once that is gone.
 */
export interface ClientRun extends Place {
  /** Also the key of its session: the address it was first heard from, made unique. */
  readonly key: string;
  /** Another run can have the key once this one is forgotten, but not the number. */
  readonly id: number;
  /** Without a HELLO, it gets no answer before this performance.now() ({@link mayAnswer}). */
  readonly answerAt: number;
  /** The connection epoch in its HELLO; 0 before that, or if it has none. */
  epoch: number;
  /** The DATA that arrived, from whichever address. */
  readonly received: ReceivedSequences;
  /** The sequence of the client's next DATA, or null before its first HELLO. */
  next: number | null;
  /** How many of the packets before that one it can send once more. */
  resent: number;
  /**
   * Order (epoch, then timestamp) of its newest HELLO. One that is not newer is a copy
   * or late, and does nothing.
   */
  lastHello: { epoch: number; ts: number } | null;
  /** Who its HELLO says that it is, for its next session. */
  identity?: Pick<ClientSession, "clientId" | "sourceClientInstanceId" | "sender">;
  /** The performance.now() of its last new DATA or newer HELLO. No two runs have the same. */
  heard: number;
  /** The same of the last one from the address that the server sends to. */
  heardHere: number;
  /** The vessel that the fleet has accepted its client for. */
  vessel?: string;
  /** All values of its client are wanted, but it could not be asked yet. */
  statusWanted?: boolean;
  /** Where its last new DATA or newer HELLO came from. */
  from?: Place;
  /**
   * Another address that its packets come from lately, the performance.now() and the
   * sequence of the first, and its fleet stream with the next sequence then.
   */
  visit?: Place & { since: number; sequence: number; stream?: number; nextSeq?: number };
  /** Its client is not asked before this performance.now() whether it has left (runs.ts). */
  askAt?: number;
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
  /** The newest {@link ClientRun.heard}. */
  lastHeard: number;
  /** The last {@link ClientRun.id}. */
  lastRunId: number;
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
  epochBoundAuth: boolean;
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
  /** The runs of the clients that the server knows, by {@link ClientRun.key}. Outlive sessions. */
  runs: Map<string, ClientRun>;
  /** The packets that arrived last, to recognise a copy. */
  recent: { metadata: RecentPackets; data: RecentPackets };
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

export function peerKeyOf({ address, port }: Place): string {
  return `${address}:${port}`;
}

export const isSamePlace = (a: Place, b: Place): boolean =>
  a.port === b.port && a.address === b.address;

/** When new DATA or a newer HELLO of a run came from `place` last: 0 if only copies did. */
function heardAt(run: ClientRun, place: Place): number | undefined {
  const { from = run, visit = run } = run;
  if (isSamePlace(from, place)) return run.heard;
  if (isSamePlace(run, place)) return run.heardHere;
  return isSamePlace(visit, place) ? 0 : undefined;
}

/** The runs whose packets come from an address, the one heard there last first. */
export function runsAt({ runs }: ServerContext, place: Place): ClientRun[] {
  const found: { run: ClientRun; at: number }[] = [];
  // For every packet, and there can be 256 of them.
  for (const run of runs.values()) {
    const at = heardAt(run, place);
    if (at !== undefined) found.push({ run, at });
  }
  return found.sort((a, b) => b.at - a.at).map(({ run }) => run);
}

/** The run heard last at an address, unless only copies of its packets came from there. */
export function runHeardAt(ctx: ServerContext, place: Place): ClientRun | undefined {
  const [run] = runsAt(ctx, place);
  return run && heardAt(run, place) ? run : undefined;
}

/**
 * Whether a session's run is the one heard last at its address. An earlier one there is of
 * a client that restarted or left, or of the client that is there if somebody has just
 * sent a recorded packet from its address.
 */
export const isCurrent = (ctx: ServerContext, session: ClientSession): boolean =>
  (runsAt(ctx, session)[0]?.key ?? session.key) === session.key;

export const currentSessions = (ctx: ServerContext): ClientSession[] =>
  [...ctx.clientSessions.values()].filter((session) => isCurrent(ctx, session));

/**
 * The times of the HELLOs tell, also for different clients. But the clock of a client can
 * be set back when it restarts. Its epoch only goes up.
 */
function saidHelloLater(run: ClientRun, other: ClientRun): boolean {
  const [a, b] = [run, other].map(({ lastHello }) => lastHello ?? { epoch: 0, ts: 0 });
  const [vessel, otherVessel] = [run, other].map(({ identity }) => identity?.sender?.vessel);
  return vessel && vessel.context === otherVessel?.context ? helloNewer(a, b) : a.ts > b.ts;
}

/**
 * Whether another client is at a place by now: it was heard there after the run, and said
 * hello later as well. Recorded packets are of runs that did so before.
 */
export function isTaken({ runs }: ServerContext, run: ClientRun, place: Place): boolean {
  const last = heardAt(run, place) ?? 0;
  for (const other of runs.values()) {
    if ((heardAt(other, place) ?? 0) > last && saidHelloLater(other, run)) return true;
  }
  return false;
}

/**
 * Whether another client has the address of a session by now. But the client of the session
 * is not gone if it is just moving to another address.
 */
export function isReplaced(ctx: ServerContext, session: ClientSession): boolean {
  const run = ctx.runs.get(session.key);
  return !!run && !run.visit && isTaken(ctx, run, session);
}

/**
 * Whether the server answers the client of a session. A client repeats its HELLO only until
 * it gets an answer, of whichever kind. So one whose HELLO can have got lost gets none yet.
 */
export function mayAnswer({ runs }: ServerContext, { key }: Pick<ClientRun, "key">): boolean {
  const run = runs.get(key);
  return !run || !!run.lastHello || performance.now() >= run.answerAt;
}

/**
 * Whether a run goes on for the one that owns a vessel, because the client has restarted: the
 * fleet has accepted it for the vessel, or its packet comes from where the last new one of the
 * owner came from. Not if it says that it is on another vessel, or its HELLO is the older one.
 */
export function goesOnFor(
  owner: ClientRun,
  run: ClientRun,
  context: string,
  from: Place = run.from ?? run
): boolean {
  const { identity, lastHello } = run;
  const vessel = identity?.sender?.vessel?.context ?? run.vessel;
  if (vessel && vessel !== context) return false;
  if (lastHello && owner.lastHello && !helloNewer(lastHello, owner.lastHello)) return false;
  return run.vessel === context || isSamePlace(from, owner.from ?? owner);
}

/**
 * Whether an ACK of a session can go to `place`. Another client that is there by now would
 * take it for the answer to its own packets, and not send again what did not arrive. But
 * from the client's own address, somebody can have sent a recorded packet of another one.
 *
 * The server may not have heard the other one there yet. It can only mistake the ACK if it
 * has the same sequences. With an epoch they start at random, and without one at 0.
 */
export function canAckTo(ctx: ServerContext, session: ClientSession, place: Place): boolean {
  const run = ctx.runs.get(session.key);
  if (!run) return true;
  const [there = run] = runsAt(ctx, place);
  if (there === run) return run.epoch > 0 || isSamePlace(session, place);
  return isSamePlace(run.from ?? run, place) && !saidHelloLater(there, run);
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
export function bindBuilderEpochForPeer(ctx: ServerContext, runKey: string): void {
  ctx.packetBuilder.setConnectionEpoch(ctx.runs.get(runKey)?.epoch ?? 0);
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
    epochBoundAuth,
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
    runs: new Map<string, ClientRun>(),
    recent: { metadata: new RecentPackets(), data: new RecentPackets() },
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
    telemetryOwnerLastSeen: 0,
    lastHeard: 0,
    lastRunId: 0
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
