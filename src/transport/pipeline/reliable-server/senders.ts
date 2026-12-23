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
import { REMOTE_TELEMETRY_TTL_MS } from "../../../foundation/constants";
import type { ClientSession, SenderId, ServerContext } from "./context";
import { forgetTelemetry } from "./telemetry";

/** Vessels remembered after their session was removed; the oldest are forgotten. */
const DEPARTED_VESSELS_MAX = 100;

export interface ListedSender {
  /** The vessel's name, or else the connection id. */
  name: string | null;
  /** performance.now() of the last packet that shows it is there. */
  heardAt: number;
  /** The readings of its link that it reported last in any of its sessions, and when. */
  remoteTelemetry?: ClientSession["remoteTelemetry"];
  reportedAt?: number;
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

/**
 * One entry for a vessel from two: the later contact, and the later report of its link.
 * After a restart that can lack the round-trip time, so a current one is kept.
 */
function merge(a: ListedSender, b: ListedSender): ListedSender {
  const [earlier, later] = (a.reportedAt ?? 0) > (b.reportedAt ?? 0) ? [b, a] : [a, b];
  const before = earlier.remoteTelemetry;
  const last = later.remoteTelemetry;
  const isCurrent = performance.now() - (earlier.reportedAt ?? 0) <= REMOTE_TELEMETRY_TTL_MS;
  return {
    ...(a.heardAt > b.heardAt ? a : b),
    remoteTelemetry: before && last && isCurrent ? { ...before, ...last } : last,
    reportedAt: later.reportedAt
  };
}

/** Everyone in contact, and the vessels that were: each as it was heard last. */
export function listSenders(ctx: ServerContext): ListedSender[] {
  const listed = new Map<string, ListedSender>();
  const add = (id: string, entry: ListedSender) => {
    const other = listed.get(id);
    listed.set(id, other ? merge(other, entry) : entry);
  };
  for (const { key, sender, heardAt, remoteTelemetry, reportedAt } of ctx.clientSessions.values()) {
    if (heardAt === null) continue;
    add(sender?.vessel?.context ?? key, {
      name: displayName(sender),
      heardAt,
      remoteTelemetry: remoteTelemetry && { ...remoteTelemetry },
      reportedAt: remoteTelemetry ? reportedAt : undefined
    });
  }
  ctx.departedVessels.forEach((entry, context) => add(context, entry));
  return [...listed.values()];
}
