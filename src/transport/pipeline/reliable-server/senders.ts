"use strict";

/**
 * Signal K Edge Link - Reliable Server Pipeline: who sends to this server
 *
 * Sessions are per source address. A vessel can have several, after a restart, a
 * network change or a switch of bonding links, and it stays known after they
 * end. The list has one entry for each vessel: as it was heard last, with the
 * readings of its link that it reported last in any of its sessions. A client that
 * does not say which vessel it is on is listed by session, and only while it has one.
 *
 * @module transport/pipeline/reliable-server/senders
 */

import type { SenderIdentity } from "../../../codec/sender-identity";
import type { ClientSession, LinkReadings, Reading, SenderId, ServerContext } from "./context";
import { forgetTelemetry } from "./telemetry";

/** Vessels remembered after their session was removed; the oldest are forgotten. */
const DEPARTED_VESSELS_MAX = 100;

export interface ListedSender extends LinkReadings {
  /** The vessel's name, or else the connection id. */
  name: string | null;
  /** performance.now() of the last packet that shows it is there. */
  heardAt: number;
}

const displayName = (sender: SenderId | null): string | null =>
  sender && (sender.vessel?.name ?? sender.name);

/** Keep which vessel left and when, so the operator can still see it once the session is gone. */
export function rememberDeparted(
  { departedVessels }: ServerContext,
  { sender, heardAt }: ClientSession
): void {
  const context = sender?.vessel?.context;
  if (!context || heardAt === null) return;
  if ((departedVessels.get(context)?.heardAt ?? -Infinity) > heardAt) return;
  // Set anew, so that the first entry is the one that left longest ago.
  departedVessels.delete(context);
  departedVessels.set(context, { name: displayName(sender), heardAt });
  if (departedVessels.size > DEPARTED_VESSELS_MAX) {
    departedVessels.delete(departedVessels.keys().next().value!);
  }
}

/**
 * Whether the sender that a HELLO names is the one known at its address. One that
 * did not know its vessel yet is recognised by its connection and run.
 */
function isSameClient(known: SenderId | null, sender: SenderId): known is SenderId {
  if (!known) return false;
  if (known.vessel && sender.vessel) return known.vessel.context === sender.vessel.context;
  return known.name === sender.name && known.epoch === sender.epoch;
}

/**
 * Take over from a HELLO who sends from this session's address now.
 *
 * This only decides what the dashboard shows. A HELLO can be a copy, so a name
 * alone never touches the data stream; that takes a higher epoch or `resync`.
 */
export function identifySender(ctx: ServerContext, session: ClientSession, sender: SenderId): void {
  const known = session.sender;
  if (isSameClient(known, sender)) {
    Object.assign(known, sender, { vessel: sender.vessel ?? known.vessel });
    return;
  }
  rememberDeparted(ctx, session);
  forgetTelemetry(ctx, session);
  session.sender = sender;
}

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

/** Everyone in contact, and the vessels that were: each as it was heard last. */
export function listSenders(ctx: ServerContext): ListedSender[] {
  const listed = new Map<string, ListedSender>();
  const add = (id: string, entry: ListedSender) => {
    const other = listed.get(id);
    listed.set(id, other ? merge(other, entry) : entry);
  };
  for (const { key, sender, heardAt, readings } of ctx.clientSessions.values()) {
    if (heardAt === null) continue;
    add(sender?.vessel?.context ?? key, {
      name: displayName(sender),
      heardAt,
      ...readings
    });
  }
  ctx.departedVessels.forEach((entry, context) => add(context, entry));
  return [...listed.values()];
}
