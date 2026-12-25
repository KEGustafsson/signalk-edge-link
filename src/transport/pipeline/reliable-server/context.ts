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
  /** The last ACK was not sent, because another client can be there ({@link isAt}). The next
   *  new DATA of the client brings it at once, if that shows where the client is. */
  isAckKeptBack: boolean;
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

/** What the last packet of a client from a place tells: also a HEARTBEAT, or DATA that has
 *  arrived before. */
export interface Sign extends Place {
  /** When it came, as {@link ClientRun.heard}. */
  at: number;
  /** The last DATA that the client has sent, by the numbers that came from there lately. */
  sequence: number;
}

/** Where a client has got to with its numbered METADATA envelopes of one kind. */
export interface EnvelopeOrder {
  /** The newest number, used to drop stale envelopes that UDP reorders. Null before the first. */
  last: number | null;
  /** Recent number -> the chunk `idx` values already applied for it. Lets us drop exact
   *  duplicates of a chunk we've already applied without rejecting other chunks (different
   *  idx, same number) of the same multi-chunk batch. A window of the most recent envelopes
   *  is retained rather than only the newest, so chunks of a recent envelope that UDP
   *  reordered behind the next one can still land; older entries are evicted in arrival
   *  order. */
  chunks: Map<number, Set<number>>;
}

/** A FULL_STATUS_REQUEST. When its client goes on in another run, it goes along. */
export interface StatusRequest {
  /**
   * "due": It is sent at the next DATA, HEARTBEAT or HELLO, also if the client has another
   * session by then. Another client can be there ({@link isAt}), the socket has refused it, or
   * nobody has tried yet.
   */
  state: "due" | "sending" | "sent";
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
  /** The connection epoch in its HELLO; 0 before that, or if it has none. */
  epoch: number;
  /** The DATA that arrived, from whichever address. */
  readonly received: ReceivedSequences;
  /** The sequence of the client's next DATA, or null before its first HELLO. */
  next: number | null;
  /** How many of the packets before that one it can send once more. */
  resent: number;
  /** Where its last new DATA or newer HELLO came from. Its address is that of the HELLO. */
  from: Place;
  /**
   * Order (epoch, then timestamp) of its newest HELLO. One that is not newer is a copy
   * or late, and does nothing.
   */
  lastHello: { epoch: number; ts: number } | null;
  /** Who its HELLO says that it is, for its next session. */
  identity?: Pick<ClientSession, "clientId" | "sourceClientInstanceId" | "sender">;
  /** The performance.now() of its last new DATA or newer HELLO. No two runs have the same. */
  heard: number;
  /** The same of its last HELLO; 0 before that. */
  greeted: number;
  /** The same of the HELLO with which it came to its address, or came back there after another
   *  client had it; 0 before that. */
  cameAt: number;
  /** When another client got its address ({@link takeAddress}), if nothing new has come from
   *  this one there since. Else Infinity. */
  replacedAt: number;
  /** The last signs that it is still at {@link from} and at its address, the newest first. */
  signs: Sign[];
  /** The last one to its client, and those to an unknown client that goes on in this run. */
  statusRequests: StatusRequest[];
  /** The vessel that the fleet has accepted its client for. */
  vessel?: string;
  /** Kept apart, so source resends cannot make in-flight metadata chunks look stale. */
  readonly envelopes: Record<"metadata" | "sources", EnvelopeOrder>;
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
  /** The newest {@link Sign.at}. */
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
  /**
   * The IP addresses that clients have said hello from, and each address and port that the
   * server has answered at ({@link isOpen}). The latest are last.
   */
  knownPlaces: Set<string>;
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

/**
 * Whether the server takes packets of unknown clients from a place, and answers there: if
 * nobody at that IP address has said hello, or if the server has answered there before. Else
 * a client has to say hello first, for example one that has restarted with another port.
 */
export const isOpen = ({ knownPlaces }: ServerContext, place: Place): boolean =>
  knownPlaces.has(peerKeyOf(place)) || !knownPlaces.has(place.address);

/** Whether a client was heard elsewhere since its HELLO, so it can have another address. */
const isAway = (run: ClientRun): boolean => !isSamePlace(run.from, run);

/** Of two runs at an address, the one heard later there first, and one that is away last. */
const byPresence = (a: ClientRun, b: ClientRun): number =>
  Number(isAway(a)) - Number(isAway(b)) || b.heard - a.heard;

export const runsAt = ({ runs }: ServerContext, place: Place): ClientRun[] =>
  [...runs.values()].filter((run) => isSamePlace(run, place)).sort(byPresence);

/**
 * Whether a session's run is the one heard last at its address, or was heard elsewhere since.
 * An earlier one there is of a client that restarted or left, or of the client that is there
 * if somebody has just sent a recorded packet from its address.
 */
export function isCurrent(ctx: ServerContext, session: ClientSession): boolean {
  const run = ctx.runs.get(session.key);
  return !run || isAway(run) || runsAt(ctx, run)[0] === run;
}

export const currentSessions = (ctx: ServerContext): ClientSession[] =>
  [...ctx.clientSessions.values()].filter((session) => isCurrent(ctx, session));

/** Whether two runs are of one client. It has a name and a vessel, as two can be on one vessel. */
function isSameClient(run: ClientRun, other: ClientRun): boolean {
  const [sender, otherSender] = [run, other].map(({ identity }) => identity?.sender);
  const vessel = sender?.vessel?.context;
  return !!vessel && vessel === otherSender?.vessel?.context && sender?.name === otherSender?.name;
}

/**
 * The times of the HELLOs tell, also for different clients. But the clock of a client can be
 * set back when it restarts. Its epoch only goes up.
 */
export function saidHelloLater(run: ClientRun, other: ClientRun): boolean {
  const [a, b] = [run, other].map(({ lastHello }) => lastHello ?? { epoch: 0, ts: 0 });
  return isSameClient(run, other) ? helloNewer(a, b) : a.ts > b.ts;
}

/**
 * A client is at its address, and others that were there have left. The server sends these no
 * NAK, META_REQUEST or fleet data there any more, until something new comes from them: a HELLO,
 * or DATA from there. An earlier start of a client does not take the address from the next one.
 */
export function takeAddress(
  ctx: ServerContext,
  run: ClientRun,
  hasLeft: (other: ClientRun) => boolean
): void {
  const now = performance.now();
  for (const other of ctx.runs.values()) {
    if (other === run || !isSamePlace(other, run) || !hasLeft(other)) continue;
    if (isSameClient(other, run) && !saidHelloLater(run, other)) continue;
    other.replacedAt = Math.min(other.replacedAt, now);
  }
}

/** Whether another client has the address of a session by now ({@link takeAddress}). */
export const isReplaced = ({ runs }: ServerContext, { key }: ClientSession): boolean =>
  (runs.get(key)?.replacedAt ?? Infinity) < Infinity;

/** Whether a client that has said hello from a place has been heard there since a time. */
const isTaken = (ctx: ServerContext, place: Place, since: number): boolean =>
  runsAt(ctx, place).some((run) => run.lastHello && !isAway(run) && run.heard > since);

/**
 * Where to answer a client: at its address and, if the server answers there ({@link isOpen}),
 * where it was heard last, unless another one is there by now.
 */
export function placesOf(ctx: ServerContext, session: ClientSession): Place[] {
  const { from, heard } = ctx.runs.get(session.key) ?? { from: session, heard: 0 };
  const isAlsoThere =
    !isSamePlace(from, session) && isOpen(ctx, from) && !isTaken(ctx, from, heard);
  return [...(isReplaced(ctx, session) ? [] : [session]), ...(isAlsoThere ? [from] : [])];
}

/** Longer than the longest heartbeatInterval: a client that is there has sent something. */
export const SILENT_MS = 150_000;

/** Hardly any network gives an address and port to somebody else this soon after a packet. */
export const LATELY_MS = 15_000;

/** The last sign of a client from a place. */
export const signFrom = ({ signs }: ClientRun, place: Place): Sign | undefined =>
  signs.find((sign) => isSamePlace(sign, place));

/** When that came. */
const lastSignAt = (run: ClientRun, place: Place): number => signFrom(run, place)?.at ?? -Infinity;

/** Where the last sign of a client came from: where it was heard last, or its address. */
export const lastPlaceOf = (run: ClientRun): Place => run.signs[0] ?? run.from;

/** When the last HELLO of a run came from a place, as {@link ClientRun.heard}. Else 0. */
const greetedAt = (run: ClientRun, place: Place): number =>
  isSamePlace(run, place) ? run.greeted : 0;

/**
 * Whether the client of a session is at a place, and no other one as far as is known. Only
 * then it gets what would do harm at another client. That one could take an ACK for one of
 * its own, and drop what has not arrived: before 4.5 it does so with any that is ahead of
 * what it has sent. And it could pass on a FULL_STATUS_REQUEST to all of its own clients.
 *
 * This client must have been heard there lately. Later, another one can have come unnoticed.
 *
 * Another one can be there if its last sign from there came after the last new packet of this
 * client. Or if its HELLO there is the later one, by its arrival or its time, or it has said
 * one and this client none there: then what comes from this client can be late or recorded.
 * That does not count if the other one was replaced there longer ago than SILENT_MS: what
 * still comes from that one can be recorded, too.
 */
export function isAt(ctx: ServerContext, session: ClientSession, place: Place): boolean {
  const own = ctx.runs.get(session.key);
  if (!own) return true;
  const now = performance.now();
  if (lastSignAt(own, place) < now - LATELY_MS) return false;
  const greeted = greetedAt(own, place);
  const since = isSamePlace(own.from, place) ? own.heard : greeted;
  const needsHello = (other: ClientRun) =>
    greetedAt(other, place) > greeted ||
    (greetedAt(other, place) > 0 && saidHelloLater(other, own)) ||
    (!greeted && !!other.lastHello);
  const hasLeft = (other: ClientRun) =>
    isSamePlace(other, place) && other.replacedAt < now - SILENT_MS;
  const isThere = (other: ClientRun) => {
    const sign = lastSignAt(other, place);
    if (other === own || sign < now - SILENT_MS) return false;
    return sign > since || (!hasLeft(other) && needsHello(other));
  };
  const isAnswered = isSamePlace(session, place) || isOpen(ctx, place);
  return isAnswered && ![...ctx.runs.values()].some(isThere);
}

/**
 * Whether a run goes on for the one that owns a vessel, because the client has restarted: the
 * fleet has accepted it for the vessel, or it is at the address of the owner. Not if it says
 * that it is on another vessel, or its HELLO is the older one.
 */
export function goesOnFor(owner: ClientRun, run: ClientRun, context: string): boolean {
  const { identity, lastHello } = run;
  const vessel = identity?.sender?.vessel?.context ?? run.vessel;
  if (vessel && vessel !== context) return false;
  if (lastHello && owner.lastHello && !helloNewer(lastHello, owner.lastHello)) return false;
  return run.vessel === context || isSamePlace(run, owner);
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
    knownPlaces: new Set<string>(),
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
