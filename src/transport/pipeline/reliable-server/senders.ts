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
  /** performance.now() of the last packet that shows it is there. */
  heardAt: number;
  /** The link quality that it reported there. */
  remoteTelemetry?: ClientSession["remoteTelemetry"];
}

const displayName = (sender: SenderId | null): string | null =>
  sender && (sender.vessel?.name ?? sender.name);

/** Keep which vessel left and when, so the operator can still see it once the session is gone. */
export function rememberDeparted(
  { departedVessels }: ServerContext,
  { sender, heardAt, isNameCurrent }: ClientSession
): void {
  const context = sender?.vessel?.context;
  // An outdated HELLO can name a vessel other than the one that was heard.
  if (!context || heardAt === null || !isNameCurrent) return;
  if ((departedVessels.get(context)?.heardAt ?? -Infinity) > heardAt) return;
  // Set anew, so that the first entry is the one that left longest ago.
  departedVessels.delete(context);
  departedVessels.set(context, { name: displayName(sender), heardAt });
  if (departedVessels.size > DEPARTED_VESSELS_MAX) {
    departedVessels.delete(departedVessels.keys().next().value!);
  }
}

/** Whether the sender that a HELLO names is the one known at its address. */
function isSameClient(known: SenderId | null, sender: SenderId): known is SenderId {
  if (!known) return false;
  if (known.vessel && sender.vessel) return known.vessel.context === sender.vessel.context;
  return known.epoch === sender.epoch && (sender.epoch > 0 || known.name === sender.name);
}

/**
 * Take over from a HELLO who sends from this session's address. An outdated one
 * can correct a name, but does not show that someone else sends now.
 */
export function identifySender(
  ctx: ServerContext,
  session: ClientSession,
  { vessel, epoch }: Pick<SenderId, "vessel" | "epoch">,
  isOld: boolean
): void {
  const [name, address] = (session.sourceClientInstanceId ?? "").split("@");
  const sender: SenderId = { name: name && address ? name : null, vessel, epoch };
  const known = session.sender;
  if (isSameClient(known, sender)) {
    Object.assign(known, sender, { vessel: vessel ?? known.vessel });
    return;
  }
  if (known && isOld) {
    Object.assign(known, sender);
    return;
  }
  rememberDeparted(ctx, session);
  forgetTelemetry(ctx, session);
  session.sender = sender;
}

/** Everyone in contact, and the vessels that were: each as it was heard last. */
export function listSenders(ctx: ServerContext): ListedSender[] {
  const listed = new Map<string, ListedSender>();
  const add = (key: string, entry: ListedSender) => {
    const other = listed.get(key);
    if (!other || other.heardAt < entry.heardAt) listed.set(key, entry);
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
