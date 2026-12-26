"use strict";

/**
 * Signal K Edge Link — is a refused packet from this connection's own peer, in
 * the other mode?
 *
 * A receiver refuses such a packet by its format, before it knows who sent it.
 * Only a packet that was made with the connection's key says something about the
 * settings of the other end.
 *
 * @module transport/pipeline/peer-mode
 */

import { decryptBinary } from "../../codec/crypto";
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

/** How many a receiver looks at in a second. Three are enough to tell the mode. */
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

/**
 * `packet` comes from a client with this key in Advanced mode. Those that are bound to its epoch
 * do not tell, as that is unknown here. But the data in them is encrypted with the key.
 */
function isFromAdvancedPeer(packet: Buffer, secretKey: string, options: ReceiveOptions): boolean {
  const parser = new PacketParser({ secretKey, stretchAsciiKey: options.stretchAsciiKey });
  try {
    const { type, payload } = parser.readHeader(packet);
    if (type === PacketType.HELLO) {
      parser.verify(packet);
      return true;
    }
    if (type !== PacketType.DATA && type !== PacketType.METADATA) return false;
    decryptBinary(payload, secretKey, options);
    return true;
  } catch {
    return false;
  }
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
