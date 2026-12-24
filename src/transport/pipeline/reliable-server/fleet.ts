"use strict";

/**
 * Signal K Edge Link - Reliable Server Pipeline: fleet sharing membership
 *
 * Who is in the fleet and what each member may receive (protocol-v3-spec
 * §15). Responsibilities:
 *
 * - Session state for an accepted member, and HELLO_ACK.
 * - Scope: select the contexts each session may receive (§15.6) and coalesce
 *   the newest value per (context, $source, path) into the session's queue.
 * - Join snapshots for a new member and for the members already present.
 * - Origin authority: uplink deltas for a context owned by another member are
 *   refused (§15.7).
 *
 * HELLO handling lives in `./fleet-hello`; sending, retransmission and
 * lifecycle in `./fleet-sender`; the snapshot tree walk and its bounded
 * queueing in `./fleet-snapshot`.
 *
 * @module transport/pipeline/reliable-server/fleet
 */

import { rememberSnapshot, type HelloOrder, type VesselMark } from "./fleet-replay";
import * as crypto from "node:crypto";
import { RetransmitQueue } from "../../reliability/retransmit-queue";
import type { FleetIdentity } from "../../../codec/fleet-identity";
import { resolveSelfContext } from "../../../codec/metadata/collect";
import {
  FLEET_CAPABILITY,
  FLEET_SNAPSHOT_MIN_INTERVAL_MS,
  FLEET_MAX_RETRANSMITS,
  FLEET_RETRANSMIT_QUEUE_SIZE,
  MAX_SAFE_UDP_PAYLOAD
} from "../../../foundation/constants";
import {
  ensureFleetMetrics,
  resolveFleetConfig,
  type ResolvedFleetConfig
} from "../../fleet/common";
import type { Delta, DeltaUpdate, PathFilterConfig } from "../../../foundation/types";
import type { ServerContext, ClientRun, ClientSession, Place } from "./context";
import { bindBuilderEpochForPeer, goesOnFor, isReplaced } from "./context";
import { sendUDP } from "./sessions";
import { collectUpdate, makeRoomInPending, pendingKey, type PutPending } from "./fleet-meta";
import {
  FLEET_SNAPSHOT_RESUME_AT,
  noteLiveDelta,
  queueSnapshotEntries,
  takeSnapshot
} from "./fleet-snapshot";

export { FLEET_MAX_PENDING_VALUES } from "./fleet-meta";
import { relaysContext } from "./fleet-relay";

/** One coalesced value (or metadata entry) waiting to be sent to a session. */
export interface PendingValue {
  /** `meta`: `value` is a Signal K meta object for `path`. */
  kind: "value" | "meta";
  context: string;
  $source: string | undefined;
  source: unknown;
  timestamp: string | undefined;
  path: string;
  value: unknown;
}

/** Per-session fleet state, present only while the session is accepted. */
export interface FleetSessionState {
  self: string;
  nonce: string;
  stream: number;
  nextSeq: number;
  pathFilter: PathFilterConfig | null;
  bytesPerSec: number;
  tokens: number;
  lastRefillAt: number;
  pending: Map<string, PendingValue>;
  retransmitQueue: RetransmitQueue;
  lastSentAt: number;
  lastSnapshotAt: number;
  /** A snapshot is owed (deferred join, dropped packet, or fleet restart);
   *  fleetTick sends it once the 10 s snapshot limit allows. */
  snapshotDue: boolean;
  /** The owed snapshot is a deferred join, so this member's own values also
   *  go to the other members. */
  fanOutDue: boolean;
  /**
   * A snapshot pass stopped at FLEET_SNAPSHOT_PENDING_LIMIT: its values with
   * pending keys after this one (in sort order; "" = from the start) are still
   * owed, and fleetTick queues them from a current snapshot once the queue
   * drains to FLEET_SNAPSHOT_RESUME_AT. Null when no pass is part-way.
   */
  snapshotCursor: string | null;
  /** Size of the last packet deferred for budget; no new packet is encoded
   *  until the token bucket covers it (0 = none deferred). */
  deferredBytes: number;
  /** Latest selective ACK: sequences base+1+i with bit i set were received. */
  sack: { base: number; bits: number } | null;
  flushing: boolean;
  /** `context\0path` keys whose metadata this session already has. */
  metaSent: Set<string>;
  /** Loss-adaptive share of `bytesPerSec` (0.1-1), see fleet-sender. */
  rateFactor: number;
  lastBackoffAt: number;
  lastRateIncreaseAt: number;
  /** Order of the newest fleet HELLO this session was accepted with. */
  lastHello: HelloOrder;
  /**
   * A FLEET_ACK or FLEET_NAK naming this stream has arrived, so the client
   * receives at its source address. After a change of address, it has to report a
   * packet that was sent there. Until then the stream has at most one
   * FLEET_DATA in flight and starts a new one at most once per keepalive
   * interval (§15.1), so a HELLO replayed with a spoofed source cannot make
   * the server stream fleet data to that address.
   */
  confirmed: boolean;
  /**
   * The first sequence whose arrival confirms it, after the client's address has
   * changed: somebody can send a copy of an older FLEET_ACK from there.
   */
  confirmFrom: number | null;
  /**
   * The first new FLEET_DATA that was sent since the client reported one, and when that was
   * (performance.now()). If it reports none from there on, it is elsewhere by now (runs.ts).
   */
  awaiting?: { sequence: number; since: number };
  /** The address that the client has left, if it had confirmed it. */
  confirmedAt?: Place;
  /** When the last new FLEET_DATA went out while unconfirmed (0: the next one need not wait). */
  unconfirmedSentAt: number;
  /** Highest sequence counted as lost on this stream, by NAK or timeout. */
  highestLost: number | null;
}

/** Server-wide fleet state, present only when `fleetSharing.enabled`. */
export interface FleetServerState {
  config: ResolvedFleetConfig;
  /** Declared vessel context → session key of its current owner. */
  members: Map<string, string>;
  /** Vessel context → order of its newest accepted HELLO (replay guard). */
  helloMarks: Map<string, VesselMark>;
  /** Context → member vessels that uplink it → when last seen (fleet-relay). */
  relays: Map<string, Map<string, number>>;
  /** Tree snapshot reused by joins within SNAPSHOT_REUSE_MS of each other,
   *  with the live deltas seen since it was taken (`tail`). */
  snapshotCache: {
    at: number;
    deltas: Delta[];
    tail: Delta[];
    /** Paths read from multi-source `values` maps (see readValuesSnapshot). */
    valuesMapPaths: Set<string>;
  } | null;
  unsubscribes: Array<() => void>;
  timer: ReturnType<typeof setInterval> | null;
  /** A tick is running; the next one is skipped rather than overlapping it. */
  ticking: boolean;
  serverSelf: string | null;
  /** When resolving serverSelf last failed; retried at most every few seconds. */
  serverSelfCheckedAt: number;
  /** When the operator was last warned that HELLOs wait for serverSelf. */
  unresolvedSelfWarnedAt: number;
}

/** Build the fleet state for a server whose options enable fleet sharing. */
export function createFleetServerState(ctx: Pick<ServerContext, "state">): FleetServerState | null {
  const fleetOptions = ctx.state.options?.fleetSharing;
  if (!fleetOptions?.enabled) {
    return null;
  }
  return {
    config: resolveFleetConfig(fleetOptions),
    members: new Map(),
    helloMarks: new Map(),
    relays: new Map(),
    snapshotCache: null,
    unsubscribes: [],
    timer: null,
    ticking: false,
    serverSelf: null,
    serverSelfCheckedAt: 0,
    unresolvedSelfWarnedAt: 0
  };
}

/**
 * Put values that were taken but not sent back at the head of `pending`, so
 * they go out first once the budget allows. A key that has since received a
 * newer value keeps the newer one.
 */
export function requeuePending(fleetSession: FleetSessionState, values: PendingValue[]): void {
  if (values.length === 0) {
    return;
  }
  const head = new Map<string, PendingValue>();
  for (const value of values) {
    const key = pendingKey(value.kind, value.context, value.$source, value.path);
    head.set(key, fleetSession.pending.get(key) ?? value);
  }
  for (const [key, value] of fleetSession.pending) {
    if (!head.has(key)) {
      head.set(key, value);
    }
  }
  fleetSession.pending = head;
}

export function secretKeyOf(ctx: ServerContext): string {
  return ctx.state.options?.secretKey ?? "";
}

/** The accepted session owning `context`, or null. Prunes stale entries. */
export function memberSession(ctx: ServerContext, context: string): ClientSession | null {
  const key = ctx.fleet?.members.get(context);
  if (!key) {
    return null;
  }
  const session = ctx.clientSessions.get(key);
  if (!session || session.fleet?.self !== context) {
    // Session expired, was evicted, or left the fleet.
    ctx.fleet!.members.delete(context);
    return null;
  }
  return session;
}

/** The members, but not those whose address another client has by now. */
export function acceptedSessions(ctx: ServerContext): ClientSession[] {
  return [...ctx.clientSessions.values()].filter(
    (session) => session.fleet && !isReplaced(ctx, session)
  );
}

export function refreshMemberCount(ctx: ServerContext): void {
  ensureFleetMetrics(ctx.metrics).members = acceptedSessions(ctx).length;
}

/** How often an unresolved server vessel ID is looked up again. */
const SERVER_SELF_RETRY_MS = 5000;

export function serverSelf(ctx: ServerContext): string | null {
  const fleet = ctx.fleet!;
  const now = Date.now();
  // Resolving can read the whole tree; while it fails, retry at most every
  // SERVER_SELF_RETRY_MS instead of on every delta.
  if (fleet.serverSelf === null && now - fleet.serverSelfCheckedAt >= SERVER_SELF_RETRY_MS) {
    fleet.serverSelfCheckedAt = now;
    try {
      fleet.serverSelf = resolveSelfContext(ctx.app);
    } catch {
      fleet.serverSelf = null;
    }
    if (fleet.serverSelf !== null) {
      dropServerSelfClaim(ctx, fleet.serverSelf);
    }
  }
  return fleet.serverSelf;
}

/** Take `session` out of the fleet, releasing its vessel claim. */
export function leaveFleet(ctx: ServerContext, session: ClientSession): void {
  if (!session.fleet) {
    return;
  }
  if (ctx.fleet?.members.get(session.fleet.self) === session.key) {
    ctx.fleet.members.delete(session.fleet.self);
  }
  session.fleet.retransmitQueue.clear();
  session.fleet = null;
  refreshMemberCount(ctx);
}

/**
 * With includeServerVessel on, HELLOs are accepted before the server knows
 * its own vessel, so a member may already claim it. Once the ID resolves,
 * that claim is refused like a new one: the member leaves the fleet and its
 * next HELLO is answered with a refusal.
 */
function dropServerSelfClaim(ctx: ServerContext, self: string): void {
  const claimant = memberSession(ctx, self);
  if (!claimant) {
    return;
  }
  ensureFleetMetrics(ctx.metrics).identityRejected++;
  ctx.app.debug(`[fleet] ${claimant.key} declared the server's own vessel; removed from the fleet`);
  leaveFleet(ctx, claimant);
}

/** §15.6 rules 1-2: may `context` be sent to `session`? */
function contextInScope(ctx: ServerContext, session: ClientSession, context: string): boolean {
  const fleet = ctx.fleet!;
  if (!session.fleet || context === session.fleet.self || context === "vessels.self") {
    return false;
  }
  // The hub's own vessel goes out only when it is shared, in either scope.
  const self = serverSelf(ctx);
  if (!session.fleet) {
    // Resolving the ID just removed this session's claim on the hub vessel.
    return false;
  }
  if (context === self) {
    return fleet.config.includeServerVessel;
  }
  // A member's own vessel always goes out: its data enters the hub only from
  // its owner (origin authority), so a copy this session once uplinked (an
  // AIS target, say) is not its own data.
  if (memberSession(ctx, context)) {
    return true;
  }
  // Scope `all` adds every other context, except those this session's vessel
  // uplinked itself: sending them back would make its loop guard drop them
  // from its own uplink (§15.6).
  // While the hub does not know its own vessel yet, any other context might
  // be it, so scope `all` withholds them unless the hub vessel is shared.
  if (self === null && !fleet.config.includeServerVessel) {
    return false;
  }
  return fleet.config.scope === "all" && !relaysContext(ctx, session, context);
}

/** Pass every in-scope value of `delta` for `session` to `put`. */
function collectDelta(
  ctx: ServerContext,
  session: ClientSession,
  delta: Delta,
  put: PutPending
): void {
  const context = delta.context;
  if (typeof context !== "string" || !Array.isArray(delta.updates)) {
    return;
  }
  if (!session.fleet || !contextInScope(ctx, session, context)) {
    return;
  }
  for (const update of delta.updates as DeltaUpdate[]) {
    if (update && typeof update === "object") {
      collectUpdate(ctx, session.fleet, context, update, put);
    }
  }
}

/** Queue every in-scope value of `delta` for `session`, newest value wins. */
function enqueueDelta(ctx: ServerContext, session: ClientSession, delta: Delta): void {
  const fleetSession = session.fleet;
  if (!fleetSession) {
    return;
  }
  collectDelta(ctx, session, delta, (key, value) => {
    makeRoomInPending(ctx, fleetSession, key);
    fleetSession.pending.set(key, value);
  });
}

/** Queue a snapshot's in-scope values for `session`; see queueSnapshotEntries. */
function queueSnapshotValues(
  ctx: ServerContext,
  session: ClientSession,
  snapshot: Delta[],
  after: string | null
): void {
  const entries = new Map<string, PendingValue>();
  for (const delta of snapshot) {
    collectDelta(ctx, session, delta, (key, value) => {
      if (after === null || key > after) {
        entries.set(key, value);
      }
    });
  }
  queueSnapshotEntries(session.fleet!, entries, after);
}

/**
 * Continue a snapshot pass that stopped at the queue limit, once the queue
 * has drained to FLEET_SNAPSHOT_RESUME_AT. Values come from a current
 * snapshot, so each path gets its newest value.
 */
export function resumeSnapshot(ctx: ServerContext, session: ClientSession): void {
  const fleetSession = session.fleet;
  if (
    !fleetSession ||
    fleetSession.snapshotCursor === null ||
    fleetSession.pending.size > FLEET_SNAPSHOT_RESUME_AT
  ) {
    return;
  }
  const snapshot = takeSnapshot(ctx);
  if (snapshot) {
    queueSnapshotValues(ctx, session, snapshot, fleetSession.snapshotCursor);
  }
  // Otherwise the tree could not be read: the cursor stays, and a later tick
  // resumes from it.
}

/** Live delta from the server's Signal K tree: fan out to accepted sessions. */
export function onFleetDelta(ctx: ServerContext, delta: Delta): void {
  if (!ctx.fleet || !delta) {
    return;
  }
  noteLiveDelta(ctx, delta);
  for (const session of ctx.clientSessions.values()) {
    if (session.fleet) {
      enqueueDelta(ctx, session, delta);
    }
  }
}

/** The session's byte-rate ceiling: the lower of the server's and the client's request. */
export function sessionRateCeiling(ctx: ServerContext, identity: FleetIdentity): number {
  const limit = ctx.fleet!.config.maxBytesPerSec;
  const requested = identity.maxBytesPerSec;
  return requested && requested > 0 ? Math.min(limit, requested) : limit;
}

export function createSessionState(ctx: ServerContext, identity: FleetIdentity): FleetSessionState {
  const bytesPerSec = sessionRateCeiling(ctx, identity);
  const metrics = ensureFleetMetrics(ctx.metrics);
  const metaSent = new Set<string>();
  const fleetSession: FleetSessionState = {
    self: identity.self,
    nonce: identity.nonce,
    stream: crypto.randomBytes(4).readUInt32BE(0),
    nextSeq: 0,
    pathFilter: identity.pathFilter ?? null,
    bytesPerSec,
    // Start with one packet's worth so the join snapshot starts immediately.
    tokens: Math.max(bytesPerSec, MAX_SAFE_UDP_PAYLOAD),
    lastRefillAt: Date.now(),
    pending: new Map(),
    retransmitQueue: new RetransmitQueue({
      maxSize: FLEET_RETRANSMIT_QUEUE_SIZE,
      maxRetransmits: FLEET_MAX_RETRANSMITS,
      onPacketDropped: () => {
        metrics.packetsAbandoned++;
        // The dropped packet may have carried first-sight metadata; forget
        // what was sent so the next value of each path carries it again.
        metaSent.clear();
        // Its values are not queued anywhere else: a value that does not
        // change would never reach the client. A snapshot (at most one per
        // 10 s) resends the current values.
        fleetSession.snapshotDue = true;
      }
    }),
    lastSentAt: 0,
    lastSnapshotAt: 0,
    snapshotDue: false,
    fanOutDue: false,
    snapshotCursor: null,
    deferredBytes: 0,
    sack: null,
    flushing: false,
    metaSent,
    rateFactor: 1,
    lastBackoffAt: 0,
    lastRateIncreaseAt: Date.now(),
    lastHello: { epoch: 0, ts: 0 },
    confirmed: false,
    confirmFrom: null,
    unconfirmedSentAt: 0,
    highestLost: null
  };
  return fleetSession;
}

/** Send HELLO_ACK: accepted (with stream) or an explicit refusal. */
export async function sendHelloAck(
  ctx: ServerContext,
  session: ClientSession,
  accepted: boolean,
  nonce: string | undefined
): Promise<void> {
  const body: Record<string, unknown> = {
    v: 1,
    accepted: accepted ? [FLEET_CAPABILITY] : []
  };
  if (nonce) {
    body.nonce = nonce;
  }
  if (accepted && session.fleet) {
    body.fleet = { stream: session.fleet.stream, maxBytesPerSec: session.fleet.bytesPerSec };
  }
  bindBuilderEpochForPeer(ctx, session.key);
  const packet = ctx.packetBuilder.buildHelloAckPacket(body, { secretKey: secretKeyOf(ctx) });
  await sendUDP(ctx, packet, { address: session.address, port: session.port });
  if (session.fleet) {
    session.fleet.lastSentAt = Date.now();
  }
}

/**
 * Snapshot for the session, and with `fanOut` (a join) the member's values
 * for the others. Inside the rate limit the snapshot is deferred, not
 * dropped: a client that restarted has an empty stream and would otherwise
 * wait for values to change.
 */
export function queueJoinSnapshots(
  ctx: ServerContext,
  session: ClientSession,
  self: string,
  fanOut = true
): void {
  const fleetSession = session.fleet!;
  const now = Date.now();
  if (now - fleetSession.lastSnapshotAt < FLEET_SNAPSHOT_MIN_INTERVAL_MS) {
    fleetSession.snapshotDue = true;
    fleetSession.fanOutDue ||= fanOut;
    return;
  }
  fleetSession.lastSnapshotAt = now;
  rememberSnapshot(ctx, self, now);
  const snapshot = takeSnapshot(ctx);
  if (!snapshot) {
    // The tree could not be read: keep the snapshot owed and try again after
    // the interval, instead of taking it as an empty tree.
    fleetSession.snapshotDue = true;
    fleetSession.fanOutDue ||= fanOut;
    return;
  }
  fleetSession.snapshotDue = false;
  fleetSession.fanOutDue = false;
  queueSnapshotValues(ctx, session, snapshot, null);
  if (!fanOut) {
    ensureFleetMetrics(ctx.metrics).snapshotsSent++;
    return;
  }
  // Also to one whose address another client has by now: it can be moving.
  for (const other of ctx.clientSessions.values()) {
    if (other === session) {
      continue;
    }
    for (const delta of snapshot) {
      if (delta.context === self) {
        enqueueDelta(ctx, other, delta);
      }
    }
  }
  ensureFleetMetrics(ctx.metrics).snapshotsSent++;
}

/**
 * §15.7 origin authority: true when an uplink delta must be dropped.
 *
 * @param from - where the packet came from, unless it was new DATA: its run knows that
 */
export function fleetOriginRejected(
  { fleet, runs, metrics }: ServerContext,
  { context }: Delta,
  sender: Pick<ClientRun, "key"> | null,
  from?: Place
): boolean {
  if (!fleet || !sender || typeof context !== "string") return false;
  // The run, because the session of the owner can just have made room for the sender's.
  const owner = runs.get(fleet.members.get(context) ?? "");
  const run = runs.get(sender.key);
  if (!owner || !run || run === owner || goesOnFor(owner, run, context, from)) return false;
  ensureFleetMetrics(metrics).originDrops++;
  return true;
}
