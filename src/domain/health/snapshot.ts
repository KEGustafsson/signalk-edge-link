"use strict";

/** Input and thresholds of the link diagnosis (see link-health.ts). */

import type { ClientLinkStatus } from "../../foundation/types";

/** Time a new connection gets before silence counts as a problem. */
export const STARTUP_GRACE_MS = 20_000;
/** Data older than this is reported as "nothing new". */
export const DATA_STALE_MS = 120_000;
/** A fault counts as current for this long after it last happened. */
export const RECENT_FAULT_MS = 120_000;
/** Share of lost packets that is worth telling the operator about. */
export const PACKET_LOSS_ATTENTION = 0.1;
/** Packets sent before a share of lost ones means anything. */
export const PACKET_LOSS_MIN_PACKETS = 50;

/** Why packets that reach a server cannot be used. */
export type RefusalReason = "mode" | "key" | "version" | "format";

/** A sender in contact with a server, or one that was. */
export interface PeerSnapshot {
  name: string | null;
  lastHeardMs: number;
  packetLoss?: number;
}

interface CommonSnapshot {
  /** False for Basic (v1), which has no replies and so cannot confirm delivery. */
  reliable: boolean;
  uptimeMs: number;
  /** Port this side sends to or listens on. */
  port?: number;
  /**
   * Status text of a fault that keeps this side from running, or null. A link
   * status such as "No response from server" is not one: see `linkState`.
   */
  fault: string | null;
  /** Time since the last value other than this plugin's own; null when none. */
  dataAgeMs: number | null;
}

export interface SenderSnapshot extends CommonSnapshot {
  role: "sender";
  /** Where it sends to. */
  address?: string;
  /** Reliable only; undefined until its first metrics tick. */
  linkState?: ClientLinkStatus["state"];
  /** Reliable only: time since the last confirmed delivery. */
  lastAckAgeMs?: number;
  /** Reliable only, and only once enough packets were sent. */
  packetLoss?: number;
  /** Repeated send errors that are recent, and when they began; null when there are none. */
  sendFailure: { sinceMs: number; error: string } | null;
  /** Replies arrive repeatedly, from an address other than the server's. */
  foreignReplies: boolean;
  /** Replies arrive repeatedly, and do not authenticate. */
  unreadableReplies: boolean;
  /** Replies arrive repeatedly, from a version before 5.0.0. */
  oldReplies: boolean;
  /** Bonding: the link in use, the ones that are down, and why bonding cannot run. */
  bonding?: { active: string; down: string[]; error: string | null };
  droppedUpdates: number;
  fleetState?: string;
}

export interface ReceiverSnapshot extends CommonSnapshot {
  role: "receiver";
  /** Time since any sender was heard, by data or heartbeat; null when none was. */
  heardAgeMs: number | null;
  /** Time since the last data, or Basic keepalive, this side could use; null when none. */
  acceptedAgeMs: number | null;
  /** What did not match in the packets refused recently, the most telling first. */
  refusals: RefusalReason[];
  peers: PeerSnapshot[];
  rateLimitedPackets: number;
}

export type LinkSnapshot = SenderSnapshot | ReceiverSnapshot;
