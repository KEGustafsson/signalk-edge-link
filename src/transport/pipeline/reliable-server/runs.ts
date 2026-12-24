"use strict";

/**
 * Signal K Edge Link - Reliable Server Pipeline: the runs of the clients
 *
 * A run is what a client sends from one start to the next. The epoch in its HELLO
 * names it. A packet belongs to its run wherever it comes from: a HELLO by its epoch,
 * DATA by its sequence, or by the epoch that its tag is bound to. So DATA counts once
 * for its client, and no packet that somebody else sends, from whichever address,
 * changes what the server accepts from it.
 *
 * The address is only where the answers go. It changes when a mobile network gives the
 * client another one, or its router another port. The server goes on there with the
 * same run and session.
 *
 * @module transport/pipeline/reliable-server/runs
 */

import {
  HELLO_WAIT_MS,
  MAX_CLIENT_RUNS,
  MAX_RESENT_PACKETS,
  REPLAY_WINDOW_SIZE as WINDOW
} from "../../../foundation/constants";
import { serialAtOrAfter, serialDistance } from "../../../foundation/serial";
import { HALF, ReceivedSequences } from "../../reliability/received-sequences";
import {
  isSamePlace,
  peerKeyOf,
  runsAt,
  type ClientRun,
  type Place,
  type ServerContext
} from "./context";
import { confirmAnew } from "./fleet-confirm";
import { flushSession } from "./fleet-sender";
import { helloNewer, type HelloOrder } from "./fleet-replay";
import { resetMetadataOrder } from "./hello-resync";
import { makeRoomAt, removeSession } from "./sessions";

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

/** The place of the run for what is of nobody that the server knows. */
const NOWHERE = { address: "", port: 0 };

const isNamed = ({ epoch }: ClientRun): boolean => epoch > 0;

/** Of a client before 3.0. It sends no epoch and counts from 0 at every start. */
const isOfOldClient = ({ epoch, lastHello }: ClientRun): boolean => epoch === 0 && !!lastHello;

/** Of a client that the server does not know: it has not said hello, or that got lost. */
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
    return goesOn(here) ?? goesOn(runs) ?? unnamedRunAt(ctx, place);
  }
  const distanceOf = (run: ClientRun) => fromRun(run, sequence);
  const named = runs.filter(isNamed);
  const others = runs.filter((run) => isUnnamed(run) && !isSamePlace(run, NOWHERE));
  return (
    nearest(named, distanceOf) ??
    nearest(others, distanceOf) ??
    nearest(named, distanceOf, reachOf) ??
    unnamedRunAt(ctx, place)
  );
}

/**
 * Record DATA of a run. The client is where its packets go on from each other: one alone,
 * further ahead or behind, can be of somebody else.
 */
export function noteData(run: ClientRun, sequence: number): void {
  const { next, resent, received } = run;
  received.add(sequence);
  if (next === null) return;
  const behind = serialDistance(sequence, next);
  const isResent = behind > 0 && behind <= resent;
  const goesOn = serialDistance(next, sequence) <= WINDOW || received.has((sequence - 1) >>> 0);
  if (goesOn && !isResent) run.next = (sequence + 1) >>> 0;
}

/** Each one costs another try to verify a packet that is bound to an epoch. */
const MAX_LIKELY_RUNS = 4;

/** The runs that a packet can be bound to the epoch of, the best guess first. */
export function likelyRuns(ctx: ServerContext, place: Place, dataSequence?: number): ClientRun[] {
  const here = runsAt(ctx, place).filter(isNamed);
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

/**
 * Make room for another run: forget one that has no session. There are more runs than
 * sessions. One without a name goes first, because anybody can make those from packets
 * that they have recorded, and else the one that was heard the longest ago.
 */
function forgetOne({ runs, clientSessions }: ServerContext): void {
  const past = [...runs.values()].filter(
    (run) => !clientSessions.has(run.key) && !isSamePlace(run, NOWHERE)
  );
  const unnamed = past.filter((run) => !isNamed(run));
  const [first, ...others] = unnamed.length > 0 ? unnamed : past;
  runs.delete(others.reduce((a, b) => (b.heard < a.heard ? b : a), first).key);
}

/**
 * When the server answers a new run at an IP address, if that does not say hello. Where one
 * has said hello before, the client has probably restarted, and its HELLO got lost. Else the
 * server has, and the client goes on.
 */
function answerAtFrom({ runs }: ServerContext, address: string): number {
  const isKnown = [...runs.values()].some((run) => run.lastHello && run.address === address);
  return isKnown ? performance.now() + HELLO_WAIT_MS : 0;
}

/** Start a run at an address. */
function addRun(ctx: ServerContext, { address, port }: Place): ClientRun {
  const { runs } = ctx;
  const place = { address, port };
  // The one for nobody comes on top: the run that it takes something from has to stay.
  if (runs.size >= MAX_CLIENT_RUNS && !isSamePlace(place, NOWHERE)) forgetOne(ctx);
  const peerKey = peerKeyOf(place);
  let key = peerKey;
  for (let n = 2; runs.has(key); n++) key = `${peerKey}#${n}`;
  const run: ClientRun = {
    key,
    id: ++ctx.mut.lastRunId,
    answerAt: answerAtFrom(ctx, address),
    address,
    port,
    epoch: 0,
    received: new ReceivedSequences(),
    next: null,
    resent: WINDOW,
    lastHello: null,
    heard: 0,
    heardHere: 0
  };
  runs.set(key, run);
  return run;
}

/** There is one for each address. */
const unnamedRun = (ctx: ServerContext, place: Place): ClientRun | undefined =>
  [...ctx.runs.values()].find((run) => isUnnamed(run) && isSamePlace(run, place));

/** The run at an address for packets of a client that the server does not know. */
export const unnamedRunAt = (ctx: ServerContext, place: Place): ClientRun =>
  unnamedRun(ctx, place) ?? addRun(ctx, place);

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

/** Keep what is of nobody that the server knows. It does not count again either. */
function addToNobody(ctx: ServerContext, received: ReceivedSequences): void {
  if (!received.isEmpty()) unnamedRunAt(ctx, NOWHERE).received.takeOver(received);
}

/**
 * With a HELLO, a run gets what has arrived without a name where its client goes on: after
 * a restart of the server or a long outage, or from another address. Only there, new DATA
 * of the client is told from a copy by its place. What somebody else has sent from the
 * same address stays without a name.
 *
 * @param unnamed - the run at the address of the HELLO until now
 */
function claim(ctx: ServerContext, run: ClientRun, sequence: number, unnamed?: ClientRun): void {
  const { next, resent, received } = run;
  const first = sequence - resent;
  // Without authenticated headers, anybody can use the sequences that it goes on with.
  const sources = ctx.authenticatedHeaders ? [...ctx.runs.values()].filter(isUnnamed) : [unnamed];
  for (const other of sources) {
    if (!other || other === run) continue;
    // The packets after the HELLO can have overtaken it, or it is an old one.
    const canBeAhead = (next === null || other === unnamed) && !other.received.hasClosedGaps;
    received.takeOverPart(first, resent + (canBeAhead ? WINDOW : 0), other.received);
  }
  // Then some of the client's next sequences can seem to have arrived.
  if (received.hasClosedGaps) addToNobody(ctx, received.keep(sequence - HALF, HALF));
  if (next === null) addToNobody(ctx, received.keep(first, resent + WINDOW));
}

/**
 * The run of a HELLO, or null if the server has had a newer one of the same run.
 * `sequence`, in its header, is that of the next DATA of the client.
 */
export function runOfHello(
  ctx: ServerContext,
  place: Place,
  { order, sequence, resync }: { order: HelloOrder; sequence: number; resync: boolean }
): ClientRun | null {
  const known = knownRun(ctx, place, order, sequence);
  if (known?.lastHello && !helloNewer(order, known.lastHello)) {
    noteCopyFrom(ctx, known, place, sequence);
    return null;
  }
  // Its DATA can have come before: after a restart of the server, or after a long outage.
  const found = unnamedRun(ctx, place);
  const unnamed = found && fromRun(found, sequence) <= reachOf(found) ? found : undefined;
  const run = known ?? unnamed ?? addRun(ctx, place);
  run.resent = resync ? MAX_RESENT_PACKETS : WINDOW;
  if (order.epoch > 0) claim(ctx, run, sequence, unnamed);
  if (unnamed && unnamed !== run) removeSession(ctx, unnamed.key);
  run.next = sequence;
  if (run.epoch !== order.epoch) {
    run.epoch = order.epoch;
    // Both are in ms, and it sends a packet in each at most.
    run.received.begin(sequence, order.ts - order.epoch, run.resent);
  }
  run.lastHello = order;
  noteHeardFrom(ctx, run, place, sequence);
  return run;
}

/** The old address of a client is given up after this long. */
const QUIET_MS = 2000;

/** Until then, a client that reports its fleet data is asked there this often. */
const ASK_MS = 500;

/** Whether a client has reported fleet data from the address that the server sends to. */
const isReporting = ({ clientSessions }: ServerContext, { key }: ClientRun): boolean =>
  !!clientSessions.get(key)?.fleet?.confirmed;

/** Whether the fleet data that the server sends to a client does not arrive. */
function isOutOfReach({ clientSessions }: ServerContext, { key }: ClientRun): boolean {
  const awaiting = clientSessions.get(key)?.fleet?.awaiting;
  return !!awaiting && awaiting.since <= performance.now() - QUIET_MS;
}

/** New DATA or a newer HELLO of a run came from `place`, with `sequence` in its header. */
export function noteHeardFrom(
  ctx: ServerContext,
  run: ClientRun,
  place: Place,
  sequence: number
): void {
  // No two at the same time.
  ctx.mut.lastHeard = Math.max(performance.now(), ctx.mut.lastHeard + 0.001);
  run.heard = ctx.mut.lastHeard;
  run.from = { address: place.address, port: place.port };
  if (isSamePlace(run, place)) {
    run.heardHere = run.heard;
    // If nothing arrives there, somebody who is faster sends what the client sends.
    if (!isOutOfReach(ctx, run)) run.visit = undefined;
  } else if (!ctx.clientSessions.has(run.key)) {
    move(ctx, run, place);
  } else if (!run.visit || !isSamePlace(run.visit, place)) {
    noteVisit(ctx, run, place, sequence);
  }
}

/** A packet of a run came from `place` that has come before. Anybody can have sent it. */
export function noteCopyFrom(
  ctx: ServerContext,
  run: ClientRun,
  place: Place,
  sequence: number
): void {
  const isLost = isOutOfReach(ctx, run);
  const { visit } = run;
  if (!isSamePlace(run, place)) {
    if (isLost && !visit) noteVisit(ctx, run, place, sequence);
  } else if (visit && !isLost && !isReporting(ctx, run)) {
    // Somebody who is faster sends what the client sends. One from before that is just late.
    if (serialAtOrAfter(sequence, visit.sequence)) run.visit = undefined;
  }
}

function noteVisit(
  ctx: ServerContext,
  run: ClientRun,
  { address, port }: Place,
  sequence: number
): void {
  // Its packets can come from more than one, while nothing comes from the old address.
  const { stream, nextSeq } = ctx.clientSessions.get(run.key)?.fleet ?? {};
  const since = performance.now();
  run.visit = { since, sequence, stream, nextSeq, ...run.visit, address, port };
  askWhetherThere(ctx, run);
}

/** Send fleet data to the old address, if need be without values. noteArrival gets the answer. */
function askWhetherThere(ctx: ServerContext, run: ClientRun): void {
  const { key, visit, askAt = 0 } = run;
  const now = performance.now();
  if (!visit || !isReporting(ctx, run) || now < askAt) return;
  run.askAt = now + ASK_MS;
  void flushSession(ctx, ctx.clientSessions.get(key)!, true);
}

/**
 * Go on at the new address of each client that has not shown for a while that it is still
 * at the old one: with packets from there (noteHeardFrom, noteCopyFrom), or with a report of
 * what was sent there since (noteArrival), which the byte budget may not have allowed.
 */
export function followClients(ctx: ServerContext): void {
  const last = performance.now() - QUIET_MS;
  for (const run of ctx.runs.values()) {
    if (run.visit && run.visit.since <= last) move(ctx, run, run.visit);
    else askWhetherThere(ctx, run);
  }
}

function move(ctx: ServerContext, run: ClientRun, { address, port }: Place): void {
  ctx.app.debug(`[v2-server] client ${run.key} moved from ${peerKeyOf(run)} to ${address}:${port}`);
  const session = ctx.clientSessions.get(run.key);
  if (session) {
    makeRoomAt(ctx, address, run);
    Object.assign(session, { address, port });
    // Somebody else can have sent a packet of the client from there.
    if (session.fleet) confirmAnew(session, run);
    // And METADATA from the last address, which looked like the client's.
    if (!ctx.epochBoundAuth) resetMetadataOrder(session);
  }
  Object.assign(run, { address, port, visit: undefined, heardHere: run.heard });
  // The sooner it confirms the new address, the sooner it gets the values that wait.
  if (session) void flushSession(ctx, session);
}
