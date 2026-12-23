"use strict";

/**
 * Signal K Edge Link - Reliable Server Pipeline: who sends to this server
 *
 * Sessions are per source address. A vessel can have several, after a restart, a
 * network change or a switch of bonding links, and it stays known after they
 * end. The list has one entry for each vessel, from the session that was heard
 * last. A client that does not say which vessel it is on is listed by session,
 * and only while it has one.
 *
 * @module transport/pipeline/reliable-server/senders
 */

import type { SenderIdentity } from "../../../codec/sender-identity";
import type { ClientSession, SenderId, ServerContext } from "./context";
import { forgetTelemetry } from "./telemetry";

/** Vessels remembered after their session was removed; the oldest are forgotten. */
const DEPARTED_VESSELS_MAX = 100;

export interface ListedSender {
  /** The vessel's name, or else the connection id. */
  name: string | null;
  /** performance.now() of the last authenticated packet. */
  heardAt: number;
  /** The link quality that it reported last. */
  remoteTelemetry?: ClientSession["remoteTelemetry"];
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
 * Take over from a HELLO who sends from this session's address now. A client
 * raises its epoch at every start, so with the same epoch it is the same one,
 * whatever it calls itself. Clients before 3.0 send none: their name decides.
 */
export function identifySender(
  ctx: ServerContext,
  session: ClientSession,
  hello: { vessel: SenderIdentity | null; epoch: number; previousEpoch: number }
): void {
  const [name, address] = (session.sourceClientInstanceId ?? "").split("@");
  const sender = name && address ? { name, vessel: hello.vessel } : null;
  const sameClient = hello.epoch
    ? hello.epoch === hello.previousEpoch
    : session.sender?.name === sender?.name;
  if (!sameClient) {
    rememberDeparted(ctx, session);
    forgetTelemetry(ctx, session);
  } else if (session.sender && sender) {
    Object.assign(session.sender, sender);
    return;
  }
  session.sender = sender;
}

/** Everyone in contact, and the vessels that were. */
export function listSenders(ctx: ServerContext): ListedSender[] {
  const listed = new Map<string, ListedSender>();
  const add = (key: string, entry: ListedSender) => {
    const other = listed.get(key) ?? entry;
    const reportedAt = ({ remoteTelemetry }: ListedSender) => remoteTelemetry?.lastUpdate ?? 0;
    listed.set(key, {
      ...(other.heardAt > entry.heardAt ? other : entry),
      remoteTelemetry: (reportedAt(other) > reportedAt(entry) ? other : entry).remoteTelemetry
    });
  };
  for (const { key, sender, heardAt, remoteTelemetry } of ctx.clientSessions.values()) {
    if (heardAt === null) continue;
    add(sender?.vessel?.context ?? key, {
      name: displayName(sender),
      heardAt,
      remoteTelemetry: remoteTelemetry && { ...remoteTelemetry }
    });
  }
  ctx.departedVessels.forEach((entry, context) => add(context, entry));
  return [...listed.values()];
}
