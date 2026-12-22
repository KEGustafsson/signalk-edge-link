"use strict";

/**
 * Signal K Edge Link - Reliable Server Pipeline: who sends to this server
 *
 * Sessions are per source address. A boat can have several, after a restart, a
 * network change or a switch of bonding links, and it stays known after they
 * end. The list has one entry for each boat, with the latest time that any of
 * its sessions was heard.
 *
 * @module transport/pipeline/reliable-server/senders
 */

import type { SenderIdentity } from "../../../codec/sender-identity";
import type { ClientSession, SenderId, ServerContext } from "./context";

/** Senders remembered after their session was removed; the oldest are forgotten. */
const DEPARTED_SENDERS_MAX = 100;

export interface ListedSender {
  /** The vessel's name, or else the connection id. */
  name: string | null;
  /** performance.now() of the last authenticated packet. */
  heardAt: number;
  /** The link quality that it reported last. */
  remoteTelemetry: ClientSession["remoteTelemetry"];
}

/** Boats that joined with the same pairing code share a connection id, so the vessel counts too. */
const senderKey = ({ name, vessel }: SenderId): string =>
  JSON.stringify([name, vessel?.context ?? null]);

const displayName = (sender: SenderId | null): string | null =>
  sender && (sender.vessel?.name ?? sender.name);

/** The sender that a HELLO announced; null when it named none. */
export function announcedSender(
  { sourceClientInstanceId }: Pick<ClientSession, "sourceClientInstanceId">,
  vessel: SenderIdentity | null
): SenderId | null {
  const [name, address] = (sourceClientInstanceId ?? "").split("@");
  return name && address ? { name, vessel } : null;
}

/**
 * Everyone in contact, and everyone who was.
 *
 * A client that sends no vessel cannot be told from another one with its
 * connection id. While connected, each session is an entry of its own;
 * afterwards one entry is left, until a client with that id is back.
 */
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
  const connected = new Set<string>();
  for (const { key, sender, heardAt, remoteTelemetry } of ctx.clientSessions.values()) {
    if (sender) connected.add(senderKey(sender));
    add(sender?.vessel ? senderKey(sender) : key, {
      name: displayName(sender),
      heardAt,
      remoteTelemetry: remoteTelemetry && { ...remoteTelemetry }
    });
  }
  for (const [key, { heardAt, ...sender }] of ctx.departedSenders) {
    if (sender.vessel || !connected.has(key)) {
      add(key, { name: displayName(sender), heardAt, remoteTelemetry: null });
    }
  }
  return [...listed.values()];
}

/** Keep who left and when, so the operator can still see it once the session is gone. */
export function rememberDeparted(
  { departedSenders }: ServerContext,
  { sender, heardAt }: ClientSession
): void {
  if (!sender) return;
  const key = senderKey(sender);
  const before = departedSenders.get(key)?.heardAt ?? heardAt;
  // Set anew, so that the first entry is the one that left longest ago.
  departedSenders.delete(key);
  departedSenders.set(key, { ...sender, heardAt: Math.max(before, heardAt) });
  if (departedSenders.size > DEPARTED_SENDERS_MAX) {
    departedSenders.delete(departedSenders.keys().next().value!);
  }
}
