"use strict";

/**
 * Signal K Edge Link - Reliable Server Pipeline: which session makes room for another one
 *
 * The server keeps only so many for an IP address, for one address and port, and in all.
 *
 * @module transport/pipeline/reliable-server/session-limits
 */

import { MAX_CLIENT_SESSIONS } from "../../../foundation/constants";
import {
  hasLeft,
  isSamePlace,
  saidHelloLater,
  type ClientSession,
  type Place,
  type ServerContext
} from "./context";

/** A client that gets no ACK for 30 s says hello again, so it needs its session no more. */
const SILENT_MS = 60_000;

/** When the client of a session said hello: 0 if it has not, and -1 if it is silent. */
const helloOf = (ctx: ServerContext, { key, lastPacketTime }: ClientSession): number =>
  lastPacketTime < Date.now() - SILENT_MS ? -1 : (ctx.runs.get(key)?.lastHello?.ts ?? 0);

/**
 * The session that makes room for another one: one that is silent, else one whose client
 * has not said hello, else the one that got no packet for the longest time. At one address
 * and port there is one client only: the one that said hello last. Recorded packets are of
 * runs that did so before.
 */
export function leastNeeded(
  ctx: ServerContext,
  sessions: ClientSession[],
  isOnePlace = false
): ClientSession {
  const rankOf = (session: ClientSession) =>
    isOnePlace ? helloOf(ctx, session) : Math.sign(helloOf(ctx, session));
  return sessions.reduce((a, b) =>
    (rankOf(b) - rankOf(a) || b.lastPacketTime - a.lastPacketTime) < 0 ? b : a
  );
}

/**
 * Whether a session makes room for one that moves: if its client is silent or has not said
 * hello, or if the other one has its address and port by now. That one has said hello
 * later then, and nothing new came from the first one since it is there.
 */
export function givesWay(
  ctx: ServerContext,
  session: ClientSession,
  moving: ClientSession
): boolean {
  if (helloOf(ctx, session) <= 0) return true;
  const run = ctx.runs.get(session.key)!;
  const other = ctx.runs.get(moving.key)!;
  const { visit } = other;
  return (
    !!visit && isSamePlace(run, visit) && run.heard < visit.since && saidHelloLater(other, run)
  );
}

/** The client that is there, and one that was or that somebody sends recorded packets of. */
const MAX_SESSIONS_AT_PLACE = 2;

/**
 * The session that has to make room for another one at `place`, if there are as many as the
 * server keeps. One whose client has left does not count, though it waits for a place.
 *
 * @param moving - the session that is to come there, if it exists already
 */
export function inTheWayAt(
  ctx: ServerContext,
  place: Place,
  moving?: ClientSession
): ClientSession | undefined {
  const { clientSessions, runs, MAX_SESSIONS_PER_IP } = ctx;
  const isThere = ({ key }: ClientSession) => !runs.has(key) || !hasLeft(runs.get(key)!);
  const sessions = [...clientSessions.values()].filter(
    (s) => s.address === place.address && s !== moving && isThere(s)
  );
  const there = sessions.filter((s) => isSamePlace(s, place));
  if (there.length >= MAX_SESSIONS_AT_PLACE) return leastNeeded(ctx, there, true);
  return sessions.length >= MAX_SESSIONS_PER_IP ? leastNeeded(ctx, sessions) : undefined;
}

/** Whether there is room for a session at `place` that takes none from another client. */
export const hasRoomAt = (ctx: ServerContext, place: Place): boolean =>
  ctx.clientSessions.size < MAX_CLIENT_SESSIONS && !inTheWayAt(ctx, place);
