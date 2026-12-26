"use strict";

/**
 * Signal K Edge Link - Reliable Server Pipeline: the runs of the clients
 *
 * A run is one start of a client ({@link ClientRun}). It begins with the first HELLO that
 * names its epoch. From then on the server knows whose the packets are that come from there.
 *
 * @module transport/pipeline/reliable-server/runs
 */

import { PacketBuilder } from "../../../codec/packet-codec";
import { DATA_REPLAY_WINDOW_SIZE, MAX_CLIENT_RUNS } from "../../../foundation/constants";
import { ReplayWindow } from "../../reliability/replay-window";
import { endStream, freeVessel } from "./fleet";
import { removeSession } from "./sessions";
import {
  isEarlierStart,
  isSamePlace,
  peerKeyOf,
  type ClientRun,
  type ClientSession,
  type Place,
  type ServerContext
} from "./context";

/** Each one costs a check for every packet that comes from there, so there is a limit. */
const MAX_RUNS_AT_A_PLACE = 8;

/**
 * The runs whose last HELLO came from a place. If there are too many: the last one to say HELLO,
 * and those that started last. So late or recorded HELLOs of earlier starts do not count.
 */
export function runsAt({ runs }: ServerContext, place: Place): ClientRun[] {
  const [last, ...others] = [...runs.values()].filter((run) => isSamePlace(run, place)).reverse();
  if (!last) return [];
  others.sort((a, b) => b.epoch - a.epoch);
  return [last, ...others.slice(0, MAX_RUNS_AT_A_PLACE - 1)];
}

/** Make room for another run: forget the one without a session that was silent for longest. */
function forgetOne(ctx: ServerContext): void {
  const { runs, clientSessions } = ctx;
  const [forgotten] = [...runs.values()]
    .filter(({ key }) => !clientSessions.has(key))
    .sort((a, b) => a.heardAt - b.heardAt);
  if (!forgotten) return;
  runs.delete(forgotten.epoch);
  freeVessel(ctx, forgotten);
}

function addRun(ctx: ServerContext, epoch: number, { address, port }: Place): ClientRun {
  const { runs, state, stretchAsciiKey } = ctx;
  if (runs.size >= MAX_CLIENT_RUNS) forgetOne(ctx);
  const keys = new Set([...runs.values()].map(({ key }) => key));
  const peerKey = peerKeyOf({ address, port });
  let key = peerKey;
  for (let n = 2; keys.has(key); n++) key = `${peerKey}#${n}`;
  return {
    epoch,
    key,
    address,
    port,
    greetedAt: 0,
    heardAt: performance.now(),
    inFleetAt: 0,
    clientId: null,
    sourceClientInstanceId: key,
    sender: { name: null, vessel: null },
    data: new ReplayWindow(DATA_REPLAY_WINDOW_SIZE),
    others: new ReplayWindow(),
    metaOrder: { newest: null, chunks: new Map() },
    sourceOrder: { newest: null, chunks: new Map() },
    packetBuilder: new PacketBuilder({
      secretKey: state.options?.secretKey ?? undefined,
      stretchAsciiKey,
      connectionEpoch: epoch
    })
  };
}

/** What a HELLO says about its run. */
export interface Hello {
  epoch: number;
  /** It rises with each HELLO of a run. */
  timestamp: number;
  /** The sequence of the oldest DATA that the client still has, or else of the next one. */
  oldest: number;
  /** True after a switch of bonding links. */
  resync?: unknown;
}

/** Whether a HELLO says all that. Those of versions before 5.0.0 do not. */
export function isComplete(info: Record<string, unknown>): info is Record<string, unknown> & Hello {
  const { epoch, timestamp, oldest } = info;
  return [epoch, timestamp, oldest].every((n) => Number.isSafeInteger(n) && (n as number) >= 0);
}

export interface Greeting {
  run: ClientRun;
  /** The client has just started, or it is somewhere else now. */
  isNewThere: boolean;
}

/**
 * The run of a HELLO, or null if the server has had this HELLO or a later one: then it is late,
 * or somebody has recorded it.
 */
export function runOfHello(
  ctx: ServerContext,
  place: Place,
  { epoch, timestamp }: Hello
): Greeting | null {
  const { runs } = ctx;
  const known = runs.get(epoch);
  if (known && timestamp <= known.greetedAt) return null;
  const run = known ?? addRun(ctx, epoch, place);
  run.greetedAt = timestamp;
  // So the client can tell an answer to its last HELLO from an older one.
  run.packetBuilder.setSequence(timestamp);
  const isNewThere = !known || !isSamePlace(known, place);
  Object.assign(run, { address: place.address, port: place.port });
  // In the order of their last HELLO, for runsAt().
  runs.delete(epoch);
  runs.set(epoch, run);
  return { run, isNewThere };
}

/**
 * A client has started, has come to another address, or says on which vessel it is, which it can
 * have learnt since. So its last start has ended, and whoever had the address before is gone: their
 * sessions end now, and not only when they expire. The last start also gives up the vessel, as this
 * one can have fleet sharing switched off.
 *
 * But not that of a client that started later, because this HELLO can be late, or a recorded one.
 * If one of the others is still there, its next DATA or HELLO starts a new session.
 */
export function endPredecessors(ctx: ServerContext, run: ClientRun): void {
  for (const other of ctx.runs.values()) {
    if (isEarlierStart(other, run)) {
      removeSession(ctx, other.key);
      freeVessel(ctx, other);
    } else if (other.epoch < run.epoch && isSamePlace(other, run)) {
      removeSession(ctx, other.key);
    }
  }
}

/** The client of a session is somewhere else now, where nothing has been sent to yet. */
export function startAnewThere(ctx: ServerContext, session: ClientSession): void {
  // What it has sent on the way was refused, and what was asked for can have got lost there.
  session.metaRequested = false;
  session.statusRequested = false;
  // Its fleet stream has to be confirmed at the new address.
  endStream(ctx, session);
}
