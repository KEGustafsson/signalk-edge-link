"use strict";

/** Input and thresholds of the link diagnosis (see link-health.ts). */

import type { ClientLinkStatus } from "../../foundation/types";

/** Time a new connection gets before silence counts as a problem. */
export const STARTUP_GRACE_MS = 20_000;
/** Data older than this is reported as "nothing new". */
export const DATA_STALE_MS = 120_000;
/** An error counts as current for this long. */
export const RECENT_ERROR_MS = 120_000;
/**
 * Unusable packets needed before they explain a silent link. A sender with the
 * wrong key reaches this within seconds; one stray packet from the internet
 * does not.
 */
export const UNUSABLE_PACKETS_MIN = 3;
/** Share of lost packets that is worth telling the operator about. */
export const PACKET_LOSS_ATTENTION = 0.1;

export interface LinkSnapshot {
  role: "sender" | "receiver";
  /** False for Basic (v1), which has no replies and so cannot confirm delivery. */
  reliable: boolean;
  uptimeMs: number;
  /** Port this side sends to or listens on. */
  port?: number;
  /** Sender: where it sends to. */
  address?: string;
  /**
   * Status text of a fault that keeps this side from running, or null. A link
   * status such as "No response from server" is not one: see `linkState`.
   */
  fault: string | null;
  /** Reliable sender only; undefined until its first metrics tick. */
  linkState?: ClientLinkStatus["state"];
  /** Reliable sender: time since the last confirmed delivery. */
  lastAckAgeMs?: number;
  /** Receiver: time since any sender was heard; null when none is known. */
  peerAgeMs?: number | null;
  /** Packets that decrypted and were accepted since start (receiver). */
  packetsReceived: number;
  /** Time since the last value other than this plugin's own; null when none. */
  dataAgeMs: number | null;
  packetLoss?: number;
  /** Errors recorded within {@link RECENT_ERROR_MS}. */
  recentErrors: Array<{ category: string; message: string }>;
  rejectedReplies: number;
  unreadableReplies: number;
  rateLimitedPackets: number;
  droppedUpdates: number;
  fleetState?: string;
}
