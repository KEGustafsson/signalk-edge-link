"use strict";

/**
 * Signal K Edge Link - Reliable Server Pipeline: the runs of the clients
 *
 * A run is what a client sends from one start to the next. The epoch in its HELLO
 * names it. A packet belongs to its run wherever it comes from: a HELLO by its epoch,
 * DATA by its sequence, or by the epoch that its tag is bound to. So DATA counts once
 * for its client, and once that has said hello, no packet that somebody else sends, from
 * whichever address, changes what the server accepts from it.
 *
 * A run is where its last HELLO came from. If a mobile network gives the client another
 * IP address, the server answers its DATA there as well, unless a client has said hello
 * from there. At a new port of its router it gets no answer, and says hello again.
 *
 * @module transport/pipeline/reliable-server/runs
 */

import {
  MAX_CLIENT_RUNS,
  MAX_RESENT_PACKETS,
  REPLAY_WINDOW_SIZE as WINDOW
} from "../../../foundation/constants";
import { serialAhead, serialAtOrAfter, serialDistance } from "../../../foundation/serial";
import { ReceivedSequences } from "../../reliability/received-sequences";
import {
  isOpen,
  isSamePlace,
  LATELY_MS,
  peerKeyOf,
  runsAt,
  saidHelloLater,
  signFrom,
  SILENT_MS,
  takeAddress,
  type ClientRun,
  type ClientSession,
  type Place,
  type ServerContext
} from "./context";
import { leaveFleet } from "./fleet";
import { doubtStreamsAt, trustStreamAgain } from "./fleet-recovery";
import { helloNewer, type HelloOrder } from "./fleet-replay";
import { resetDedupBaseline, restartFarWindow } from "./hello-resync";
import { removeSession, sessionOf } from "./sessions";

/** After an outage of more packets than this, only the next HELLO tells whose they are. */
const MAX_UNHEARD = 2 ** 16;

/** How far the client can have got since it was heard: a burst, and one a millisecond. */
const reachOf = ({ heard }: ClientRun): number =>
  8 * WINDOW + Math.min(performance.now() - heard, MAX_UNHEARD);

/** How far a sequence is from the client's next one. Those that it can send again are near. */
function fromClient({ next, resent }: ClientRun, sequence: number): number {
  if (next === null) return Infinity;
  const behind = serialDistance(sequence, next);
  return behind <= resent ? Math.min(behind, WINDOW) : serialDistance(next, sequence);
}

/** How far it is from there, or ahead of something that has arrived in the run. */
const fromRun = (run: ClientRun, sequence: number): number =>
  Math.min(fromClient(run, sequence), run.received.ahead(sequence));

/** The nearest run that is no further than its reach behind: of equal ones, the first. */
function nearest(
  runs: ClientRun[],
  distanceOf: (run: ClientRun) => number,
  reach: (run: ClientRun) => number = () => WINDOW
): ClientRun | undefined {
  let best: ClientRun | undefined;
  let least = Infinity;
  for (const run of runs) {
    const distance = distanceOf(run);
    if (distance < least && distance <= reach(run)) [best, least] = [run, distance];
  }
  return best;
}

export const labelOf = ({ id }: ClientRun, sequence: number): string => `${id} ${sequence}`;

const isNamed = ({ epoch }: ClientRun): boolean => epoch > 0;

/** Of a client before 3.0. It sends no epoch and counts from 0 at every start. */
const isOfOldClient = ({ epoch, lastHello }: ClientRun): boolean => epoch === 0 && !!lastHello;

/** Of a client that the server does not know: no HELLO of it has arrived. */
const isUnnamed = ({ lastHello }: ClientRun): boolean => !lastHello;

/** Whether an old client can have sent this, also if it has restarted unnoticed. */
const canBeOfOldClient = (run: ClientRun, sequence: number): boolean =>
  isOfOldClient(run) && (sequence <= WINDOW || fromRun(run, sequence) <= reachOf(run));

/**
 * The run that DATA belongs to, by its sequence, or null when it is a copy.
 *
 * The runs start at random sequences, so what has not arrived is of the nearest client,
 * also if that has another address by now. If there is none, the server does not know it
 * yet. What has arrived, in whichever run, is a copy, unless a client goes on with it
 * from its address, or it was another packet: then somebody else has used the sequence.
 */
export function runOfData(ctx: ServerContext, place: Place, sequence: number): ClientRun | null {
  const here = runsAt(ctx, place);
  const has = ({ received }: ClientRun) => received.has(sequence);
  // Most packets are the next one of their client.
  const own =
    here.find((run) => run.next === sequence && !has(run)) ??
    here.find((run) => canBeOfOldClient(run, sequence));
  if (own) return own;
  // Without authenticated headers, anybody can give a recorded packet another sequence.
  const known = [...here, ...(ctx.authenticatedHeaders ? ctx.runs.values() : [])];
  const runs = known.filter((run) => !isOfOldClient(run));
  if (runs.some(has)) {
    const goesOn = (among: ClientRun[]) =>
      nearest(
        among.filter((run) => !has(run)),
        (run) => fromClient(run, sequence)
      );
    // The contents of the last packets are known: this is not the one that had it.
    const taken = runs.find((run) => ctx.recent.data.hasLabel(labelOf(run, sequence)));
    if (!taken || here.includes(taken)) return goesOn(here) ?? taken ?? null;
    // From elsewhere, it is of another client that has these sequences too.
    return goesOn(here) ?? goesOn(runs) ?? unknownRunAt(ctx, place);
  }
  const distanceOf = (run: ClientRun) => fromRun(run, sequence);
  const named = runs.filter(isNamed);
  return (
    nearest(named, distanceOf) ??
    nearest(here.filter(isUnnamed), distanceOf) ??
    nearest(named, distanceOf, reachOf) ??
    unknownRunAt(ctx, place)
  );
}

/** Longer than from one HELLO of a client to the next, which takes 5 minutes from 4.2 on. */
const GONE_MS = 600_000;

/**
 * Whether a client has left an address where another one is, whatever their clocks say. Nothing
 * that keeps its session has come lately, or, if anything has since the other one came, for
 * longer than an idle client is silent. Without new DATA or a HELLO, that only counts for a
 * while: it can be recorded.
 */
function hasFallenSilent(ctx: ServerContext, client: ClientRun, { cameAt }: ClientRun): boolean {
  const now = performance.now();
  const { lastPacketTime = -Infinity } = ctx.clientSessions.get(client.key) ?? {};
  const silence = Date.now() - lastPacketTime;
  return (
    silence > (silence >= now - cameAt ? LATELY_MS : SILENT_MS) || now - client.heard > GONE_MS
  );
}

/**
 * Record DATA of a run. The client is where its packets go on from each other: one alone,
 * further ahead or behind, can be of somebody else.
 */
export function noteData(ctx: ServerContext, run: ClientRun, sequence: number, place: Place): void {
  const { next, resent, received } = run;
  markHeard(ctx, run, place, sequence);
  if (run.cameAt && isSamePlace(run, place)) {
    takeAddress(ctx, run, (other) => hasFallenSilent(ctx, other, run));
  }
  received.add(sequence);
  if (next === null) return;
  const behind = serialDistance(sequence, next);
  const isResent = behind > 0 && behind <= resent;
  const goesOn = serialDistance(next, sequence) <= WINDOW || received.has((sequence - 1) >>> 0);
  if (goesOn && !isResent) run.next = (sequence + 1) >>> 0;
}

/**
 * The run that a HEARTBEAT comes from. It has the sequence of the client's next DATA, so it
 * tells which one is there, if several have been. None if the DATA would not be of that run
 * either: then it can be of another client.
 */
export function runOfHeartbeat(
  ctx: ServerContext,
  place: Place,
  sequence: number
): ClientRun | undefined {
  const there = [...ctx.runs.values()]
    .filter((run) => [run, run.from].some((known) => isSamePlace(known, place)))
    .sort((a, b) => b.heard - a.heard);
  return nearest(there, (run) => fromRun(run, sequence), reachOf);
}

/**
 * A packet shows that a client is still where it was heard last, or at its address.
 *
 * @param sequence - of the last DATA that the client has sent, as the packet tells: its own, or
 *   the one before the next in a HEARTBEAT or HELLO
 */
export function noteSign(
  ctx: ServerContext,
  run: ClientRun,
  { address, port }: Place,
  sequence: number
): void {
  const isKnown = (place: Place) => isSamePlace(place, run) || isSamePlace(place, run.from);
  const sign = { address, port, at: nextMoment(ctx), sequence };
  if (!isKnown(sign)) return;
  const last = signFrom(run, sign);
  // One that is late does not count. But after a silence, another client can be there.
  const isLate = last && last.at >= sign.at - LATELY_MS && serialAhead(last.sequence, sequence);
  if (isLate) sign.sequence = last.sequence;
  run.signs = [sign, ...run.signs.filter((other) => other !== last && isKnown(other))];
}

const MAX_KNOWN_PLACES = 2 * MAX_CLIENT_RUNS;
/** Each one costs another try to verify a packet that is bound to an epoch. */
const MAX_LIKELY_RUNS = 4;

/** The runs that a packet can be bound to the epoch of, the best guess first. */
export function likelyRuns(ctx: ServerContext, place: Place, dataSequence?: number): ClientRun[] {
  // Its tag tells the run, so it can also be of one that has been heard there.
  const there = [...ctx.runs.values()].filter((run) => isSamePlace(run.from, place));
  const here = [...runsAt(ctx, place), ...there].filter(isNamed);
  const runs = new Set<ClientRun | undefined>();
  if (dataSequence !== undefined) {
    const has = ({ received }: ClientRun) => received.has(dataSequence);
    const distanceOf = (run: ClientRun) => (has(run) ? Infinity : fromRun(run, dataSequence));
    const named = [...ctx.runs.values()].filter(isNamed);
    runs
      .add(nearest(here, distanceOf))
      .add([...here, ...named].find(has))
      .add(nearest(named, distanceOf, reachOf));
  }
  here.forEach((run) => runs.add(run));
  runs.delete(undefined);
  return ([...runs] as ClientRun[]).slice(0, MAX_LIKELY_RUNS);
}

/** The performance.now(), but later than the last time. So it tells which packet came first. */
function nextMoment({ mut }: ServerContext): number {
  mut.lastHeard = Math.max(performance.now(), mut.lastHeard + 0.001);
  return mut.lastHeard;
}

/** A new packet of a run has arrived. */
function markHeard(
  ctx: ServerContext,
  run: ClientRun,
  { address, port }: Place,
  sequence: number
): void {
  run.from = { address, port };
  noteSign(ctx, run, run.from, sequence);
  run.heard = run.signs[0].at;
  if (isSamePlace(run, run.from)) {
    run.replacedAt = Infinity;
    trustStreamAgain(ctx, run);
  }
  // Also after another client at that IP address has said hello.
  if (isOpen(ctx, run.from)) remember(ctx, peerKeyOf(run.from));
}

function remember({ knownPlaces }: ServerContext, ...places: string[]): void {
  for (const place of places) {
    knownPlaces.delete(place);
    knownPlaces.add(place);
  }
  while (knownPlaces.size > MAX_KNOWN_PLACES) {
    knownPlaces.delete(knownPlaces.values().next().value!);
  }
}

/**
 * Make room for another run: forget one that has no session. There are more runs than
 * sessions. One without a name goes first, because anybody can make those from packets
 * that they have recorded, and else the one that was heard the longest ago.
 */
function forgetOne({ runs, clientSessions }: ServerContext): void {
  const past = [...runs.values()].filter((run) => !clientSessions.has(run.key));
  const unnamed = past.filter((run) => !isNamed(run));
  const [first, ...others] = unnamed.length > 0 ? unnamed : past;
  runs.delete(others.reduce((a, b) => (b.heard < a.heard ? b : a), first).key);
}

/** Start a run at an address. */
function addRun(
  ctx: ServerContext,
  { address, port }: Place,
  received = new ReceivedSequences()
): ClientRun {
  const { runs } = ctx;
  if (runs.size >= MAX_CLIENT_RUNS) forgetOne(ctx);
  const peerKey = peerKeyOf({ address, port });
  let key = peerKey;
  for (let n = 2; runs.has(key); n++) key = `${peerKey}#${n}`;
  const run: ClientRun = {
    key,
    id: ++ctx.mut.lastRunId,
    address,
    port,
    from: { address, port },
    epoch: 0,
    received,
    next: null,
    resent: WINDOW,
    lastHello: null,
    heard: 0,
    greeted: 0,
    cameAt: 0,
    replacedAt: Infinity,
    signs: [],
    statusRequests: [],
    envelopes: {
      metadata: { last: null, chunks: new Map() },
      sources: { last: null, chunks: new Map() }
    }
  };
  runs.set(key, run);
  return run;
}

/**
 * The run at an address for packets of a client that the server does not know: it goes on
 * after a restart of the server, or after a long outage. Null if it has to say hello.
 */
export function unknownRunAt(ctx: ServerContext, place: Place): ClientRun | null {
  if (!isOpen(ctx, place)) return null;
  return runsAt(ctx, place).find(isUnnamed) ?? addRun(ctx, place);
}

/**
 * Whether a HELLO is of a run with the same epoch. Two clients can start in the same
 * millisecond, but at random sequences. From one HELLO to another, a client gets on by a
 * packet for each millisecond at most.
 */
function isOfRun({ received, next, lastHello }: ClientRun, sequence: number, ts: number): boolean {
  if (next === null || !lastHello) return false;
  const moved = Math.min(serialDistance(next, sequence), serialDistance(sequence, next));
  return moved <= Math.abs(ts - lastHello.ts) + WINDOW || received.ahead(sequence) <= WINDOW;
}

/** The run that a HELLO names, if the server knows it already. */
function knownRun(
  ctx: ServerContext,
  place: Place,
  { epoch, ts }: HelloOrder,
  sequence: number
): ClientRun | undefined {
  const runs = [...ctx.runs.values()];
  // A client before 3.0 sends no epoch, also when it restarts.
  return epoch === 0
    ? runs.find((run) => isOfOldClient(run) && isSamePlace(run, place))
    : runs.find((run) => run.epoch === epoch && isOfRun(run, sequence, ts));
}

/** A HELLO, with the sequence of the client's next DATA in its header. */
interface Hello {
  order: HelloOrder;
  sequence: number;
  resync: boolean;
}

/**
 * What has arrived without a name where the client goes on: after a restart of the server, or
 * from an address that it had not said hello from.
 *
 * @returns the runs that had something new
 */
function takeOverUnnamed(
  ctx: ServerContext,
  place: Place,
  { order, sequence }: Hello,
  received: ReceivedSequences,
  resent: number
): ClientRun[] {
  // Old clients all start at 0. And without authenticated headers, anybody can use the
  // sequences that this one goes on with.
  const isAnywhere = ctx.authenticatedHeaders && order.epoch > 0;
  const taken: ClientRun[] = [];
  for (const other of [...ctx.runs.values()].filter(isUnnamed)) {
    const isThere = isSamePlace(other, place);
    if (!isThere && !isAnywhere) continue;
    // What was sent after the HELLO can have overtaken it.
    const count = resent + (other.received.hasClosedGaps ? 0 : WINDOW);
    if (received.takeOver(other.received, sequence - resent, count)) taken.push(other);
    // Elsewhere, it can be of another client, which still waits for its answers.
    if (isThere) removeSession(ctx, other.key);
  }
  return taken;
}

/** Let the session of a run go on with what has arrived elsewhere, and ask for what is missing. */
function goOnInSession(ctx: ServerContext, run: ClientRun, sequence: number): void {
  const session = sessionOf(ctx, run);
  // Nothing tells which of the client's last values came to which session.
  resetDedupBaseline(session);
  restartFarWindow(session, sequence);
  const { sequenceTracker } = session;
  const { expectedSeq } = sequenceTracker;
  const { received } = run;
  const arrived = received.arrivedOf(sequence - WINDOW, WINDOW);
  // Those that have overtaken the HELLO.
  for (let next = sequence; received.has(next); next = (next + 1) >>> 0) arrived.push(next);
  arrived
    .filter((seq) => expectedSeq === null || serialAtOrAfter(seq, expectedSeq))
    .forEach((seq) => sequenceTracker.processSequence(seq));
  // Without any, the HELLO says where its window starts.
  session.hasReceivedData = arrived.length > 0;
}

/** The run of a HELLO, or null if the server has had a newer one of the same run. */
export function runOfHello(ctx: ServerContext, place: Place, hello: Hello): ClientRun | null {
  const { order, sequence, resync } = hello;
  const known = knownRun(ctx, place, order, sequence);
  if (known?.lastHello && !helloNewer(order, known.lastHello)) return null;
  const resent = resync ? MAX_RESENT_PACKETS : WINDOW;
  const received = known?.received ?? new ReceivedSequences();
  // Else some of the client's next ones could seem to have arrived.
  if (received.hasClosedGaps) received.forgetFrom(sequence);
  // Its session ends now. So a new run can take its place in the memory.
  const unknown = runsAt(ctx, place).find(isUnnamed);
  const taken = takeOverUnnamed(ctx, place, hello, received, resent);
  const run = known ?? addRun(ctx, place, received);
  if (!known) {
    run.epoch = order.epoch;
    // Both are in ms, and it sends a packet in each at most.
    received.begin(sequence, order.ts - order.epoch, resent);
  }
  const wasThere = !!known && isSamePlace(known, place) && known.replacedAt === Infinity;
  run.next = sequence;
  run.resent = resent;
  run.lastHello = order;
  remember(ctx, place.address, peerKeyOf(place));
  move(ctx, run, place);
  markHeard(ctx, run, place, (sequence - 1) >>> 0);
  run.greeted = run.heard;
  if (!wasThere) run.cameAt = run.heard;
  if (taken.length > 0) goOnInSession(ctx, run, sequence);
  // The unknown client that was here goes on in this run. One elsewhere can be another one.
  if (unknown) {
    const requests = unknown.statusRequests;
    run.statusRequests = [...run.statusRequests, ...requests].filter(
      ({ state }) => state !== "sent"
    );
    // Another unknown client can use its run next. If the server knows this client, and has
    // nothing new from it there, the unknown one can be another one that has yet to say hello.
    // So a request that is being sent is for both.
    const canBeAnother = known && !taken.includes(unknown);
    unknown.statusRequests = canBeAnother
      ? requests.filter(({ state }) => state === "sending")
      : [];
  }
  return run;
}

/**
 * Who the client of a HELLO says that it is. If it was not at its address before, or had been
 * replaced there, it takes that from those that have said hello earlier. Else it is there, and
 * takes it from those that have fallen silent.
 */
export function identify(
  ctx: ServerContext,
  run: ClientRun,
  { clientId, sourceClientInstanceId, sender }: ClientSession
): void {
  run.identity = { clientId, sourceClientInstanceId, sender };
  const isNewThere = run.cameAt === run.greeted;
  doubtStreamsAt(ctx, run);
  takeAddress(ctx, run, (other) =>
    isNewThere ? saidHelloLater(run, other) : hasFallenSilent(ctx, other, run)
  );
}

/** Send the answers to where the HELLO came from. The fleet stream starts anew there. */
function move(ctx: ServerContext, run: ClientRun, { address, port }: Place): void {
  if (isSamePlace(run, { address, port })) return;
  ctx.app.debug(`[v2-server] client ${run.key} moved from ${peerKeyOf(run)} to ${address}:${port}`);
  Object.assign(run, { address, port });
  const session = ctx.clientSessions.get(run.key);
  if (!session) return;
  // Metadata that it has sent on the way can have been refused. Its last ACK is due again, but
  // after the HELLO_ACK: when an ACK ends a silence, the client says hello once more.
  Object.assign(session, { address, port, metaRequested: false, lastAckSeq: null });
  leaveFleet(ctx, session);
}
