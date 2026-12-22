"use strict";

/**
 * Signal K Edge Link - Reliable Server Pipeline: who sends to this server
 *
 * Sessions are per source address. This tells which of them are the same boat,
 * and remembers the boats that have left.
 *
 * @module transport/pipeline/reliable-server/senders
 */

import type { ClientSession, DepartedSender, ServerContext } from "./context";

/** Senders remembered after their session was removed; the oldest are forgotten. */
const DEPARTED_SENDERS_MAX = 100;
/** Packets of a sender that changed its address can still arrive from the old one for this long. */
const HANDOVER_MS = 10_000;

/** The connection id a sender announced, without the address its session id carries. */
export function senderName(session: Pick<ClientSession, "sourceClientInstanceId">): string | null {
  const [name, address] = (session.sourceClientInstanceId ?? "").split("@");
  return name && address ? name : null;
}

type Sender = Omit<DepartedSender, "name"> & { name: string | null };

const toSender = (session: ClientSession): Sender => ({
  name: senderName(session),
  vessel: session.vessel,
  heardAt: session.heardAt,
  announcedAt: session.announcedAt ?? -Infinity
});

/**
 * Whether `newer` is the boat of `older`, heard again. The connection id alone
 * does not tell: boats that joined with the same pairing code share one. The
 * vessel does. An older client does not send it, and then an equal id is taken
 * as a return, but never for a boat that is known.
 */
const isReturn = (newer: Sender, older: Sender): boolean =>
  newer.name === older.name &&
  (older.vessel === null || newer.vessel?.context === older.vessel.context);

/** What to call a sender: its vessel's name, or else its connection id. */
export const displayName = ({ name, vessel }: Pick<Sender, "name" | "vessel">): string | null =>
  vessel?.name ?? name;

/**
 * Whether `sender` is now heard from another address, as after a restart, a
 * network change or a switch of bonding links. A sender that moved announces
 * itself at the new address and is silent at the old one from then on; a second
 * boat with the same name keeps talking.
 */
function heardElsewhere(ctx: ServerContext, sender: Sender): boolean {
  if (sender.name === null) return false;
  for (const session of ctx.clientSessions.values()) {
    const other = toSender(session);
    if (
      other.announcedAt > sender.announcedAt &&
      other.announcedAt >= sender.heardAt - HANDOVER_MS &&
      isReturn(other, sender)
    ) {
      return true;
    }
  }
  return false;
}

export const hasMoved = (ctx: ServerContext, session: ClientSession): boolean =>
  heardElsewhere(ctx, toSender(session));

/** The senders that are gone and have not come back. */
export const missingSenders = (
  ctx: ServerContext
): Array<{ name: string | null; heardAt: number }> =>
  [...ctx.departedSenders.values()]
    .filter((sender) => !heardElsewhere(ctx, sender))
    .map((sender) => ({ name: displayName(sender), heardAt: sender.heardAt }));

/**
 * One record for each boat, or for each address while the vessel is unknown.
 * Another sender can get the address of one that left.
 */
const historyKey = (session: ClientSession, { name, vessel }: Sender): string =>
  JSON.stringify([name, vessel?.context ?? session.key]);

/** Keep who left and when, so the operator can still see it once the session is gone. */
export function rememberDeparted(ctx: ServerContext, session: ClientSession): void {
  const sender = toSender(session);
  if (sender.name === null || heardElsewhere(ctx, sender)) return;
  for (const [key, old] of ctx.departedSenders) {
    if (isReturn(sender, old)) ctx.departedSenders.delete(key);
  }
  ctx.departedSenders.set(historyKey(session, sender), sender as DepartedSender);
  if (ctx.departedSenders.size > DEPARTED_SENDERS_MAX) {
    ctx.departedSenders.delete(ctx.departedSenders.keys().next().value!);
  }
}
