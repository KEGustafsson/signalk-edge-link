"use strict";

/**
 * Signal K Edge Link - Reliable Server Pipeline: who sends to this server
 *
 * A vessel can have several sessions, with several clients, and it stays known
 * after they end. The list has one entry for each vessel: as it was heard last, with the
 * readings of its link that it reported last in any of its sessions. A client that
 * does not say which vessel it is on is listed by session, and only while it has one.
 *
 * @module transport/pipeline/reliable-server/senders
 */

import type { SenderIdentity } from "../../../codec/sender-identity";
import type { ClientSession, LinkReadings, Reading, SenderId, ServerContext } from "./context";

/** Vessels remembered after their session was removed; the oldest are forgotten. */
const DEPARTED_VESSELS_MAX = 100;

export interface ListedSender extends LinkReadings {
  /** The vessel's name, or else the connection id. */
  name: string | null;
  /** performance.now() of the last packet that shows it is there. */
  heardAt: number;
}

const displayName = ({ name, vessel }: SenderId): string | null => vessel?.name ?? name;

const entryOf = ({ run, readings }: ClientSession): ListedSender => ({
  name: displayName(run.sender),
  heardAt: run.heardAt,
  rtt: readings?.rtt,
  packetLoss: readings?.packetLoss
});

const newer = (a?: Reading, b?: Reading): Reading | undefined =>
  a && b ? (a.at > b.at ? a : b) : (a ?? b);

/** One entry for a vessel from two: the later contact, and the newer one of each reading. */
function merge(a: ListedSender, b: ListedSender): ListedSender {
  return {
    ...(a.heardAt > b.heardAt ? a : b),
    rtt: newer(a.rtt, b.rtt),
    packetLoss: newer(a.packetLoss, b.packetLoss)
  };
}

/** Keep a vessel as it was last, so the operator can still see it once the session is gone. */
export function rememberDeparted({ departedVessels }: ServerContext, session: ClientSession): void {
  const context = session.run.sender.vessel?.context;
  if (!context) return;
  const entry = entryOf(session);
  const before = departedVessels.get(context);
  // Set anew, so that the first entry is the one that left longest ago.
  departedVessels.delete(context);
  departedVessels.set(context, before ? merge(before, entry) : entry);
  if (departedVessels.size > DEPARTED_VESSELS_MAX) {
    departedVessels.delete(departedVessels.keys().next().value!);
  }
}

/** Everyone in contact, and the vessels that were: each as it was heard last. */
export function listSenders(ctx: ServerContext): ListedSender[] {
  const listed = new Map<string, ListedSender>();
  const add = (id: string, entry: ListedSender) => {
    const other = listed.get(id);
    listed.set(id, other ? merge(other, entry) : entry);
  };
  for (const session of ctx.clientSessions.values()) {
    add(session.run.sender.vessel?.context ?? session.key, entryOf(session));
  }
  ctx.departedVessels.forEach((entry, context) => add(context, entry));
  return [...listed.values()];
}
