"use strict";

/**
 * Signal K Edge Link — is a refused packet from this connection's own peer,
 * with another mode or security option?
 *
 * A receiver refuses such a packet by its format, before it knows who sent it.
 * Only a packet that was made with the connection's key says something about the
 * settings of the other end.
 *
 * @module transport/pipeline/peer-mode
 */

import { CONTROL_AUTH_TAG_LENGTH, decryptBinary } from "../../codec/crypto";
import { PacketType } from "../../codec/packet/constants";
import { PacketParser } from "../../codec/packet/parser";
import { UDP_RATE_LIMIT_WINDOW } from "../../foundation/constants";
import { noteLinkEvent } from "../../foundation/link-events";
import type { Metrics, SignalKApp } from "../../foundation/types";

interface ReceiveOptions {
  stretchAsciiKey?: boolean;
  /** Where the packet came from. */
  address?: string;
}

/** How many a receiver looks at in a second. Three are enough to tell what differs. */
const MAX_LOOKS = 200;
const MAX_LOOKS_PER_ADDRESS = 20;

/** What each receiver has looked at in the current second, by its metrics. */
const looks = new WeakMap<Metrics, { since: number; total: number; by: Map<string, number> }>();

/**
 * Whether to look at one more refused packet. That is another try to decrypt it, too much
 * for each one of a flood. A flood from one address hides nothing from another.
 */
function mayLook(metrics: Metrics, { address = "" }: ReceiveOptions): boolean {
  const now = performance.now();
  let current = looks.get(metrics);
  if (!current || now - current.since >= UDP_RATE_LIMIT_WINDOW) {
    current = { since: now, total: 0, by: new Map() };
    looks.set(metrics, current);
  }
  const count = current.by.get(address) ?? 0;
  if (current.total >= MAX_LOOKS || count >= MAX_LOOKS_PER_ADDRESS) return false;
  current.total++;
  current.by.set(address, count + 1);
  return true;
}

/** For an Advanced receiver: `packet` comes from a client with this key in Basic mode. */
export function isFromBasicPeer(
  metrics: Metrics,
  packet: Buffer,
  secretKey: string,
  options: ReceiveOptions
): boolean {
  if (!mayLook(metrics, options)) return false;
  try {
    decryptBinary(packet, secretKey, options);
    return true;
  } catch {
    return false;
  }
}

/** `packet` comes from a client with this key in Advanced mode, whatever its security options. */
function isFromAdvancedPeer(packet: Buffer, secretKey: string, options: ReceiveOptions): boolean {
  try {
    // Checks the tag of every packet but DATA and METADATA. Theirs can be bound
    // to an epoch that is unknown here; their payload is encrypted with the key.
    const { type, flags, payload } = new PacketParser().parseHeader(packet, {
      secretKey,
      stretchAsciiKey: options.stretchAsciiKey
    });
    if (type === PacketType.DATA || type === PacketType.METADATA) {
      const tagLength = flags.authenticatedHeader ? CONTROL_AUTH_TAG_LENGTH : 0;
      decryptBinary(payload.subarray(0, payload.length - tagLength), secretKey, options);
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * For an Advanced receiver: note why `packet` was refused. `event` names the
 * option it lacks or has too much; with another key it says nothing about that.
 */
export function noteOptionMismatch(
  metrics: Metrics,
  event: "refused-epoch" | "refused-headers",
  packet: Buffer,
  secretKey: string,
  options: ReceiveOptions
): void {
  if (!mayLook(metrics, options)) return;
  noteLinkEvent(metrics, isFromAdvancedPeer(packet, secretKey, options) ? event : "refused-key");
}

/** Refuse a packet with a header on a Basic (v1) receiver. */
export function refuseAdvancedPacket(
  app: SignalKApp,
  metrics: Metrics,
  packet: Buffer,
  secretKey: string,
  options: ReceiveOptions
): void {
  metrics.malformedPackets = (metrics.malformedPackets || 0) + 1;
  if (!mayLook(metrics, options)) return;
  if (isFromAdvancedPeer(packet, secretKey, options)) {
    noteLinkEvent(metrics, "refused-mode");
    app.error("Refused a packet: the client uses Advanced mode and this connection Basic mode");
  } else {
    noteLinkEvent(metrics, "refused-format");
    app.debug("Received an Advanced packet that was not made with this connection's key, ignoring");
  }
}
