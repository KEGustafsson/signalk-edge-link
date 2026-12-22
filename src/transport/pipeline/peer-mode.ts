"use strict";

/**
 * Signal K Edge Link — is a refused packet from this connection's own peer in
 * the other mode?
 *
 * Basic (v1) packets have no header and Advanced (v3) packets do, so a receiver
 * refuses the other kind before it knows who sent it. Only a packet that
 * authenticates with the connection's key says something about the link.
 *
 * @module transport/pipeline/peer-mode
 */

import { CONTROL_AUTH_TAG_LENGTH, decryptBinary } from "../../codec/crypto";
import { PacketType } from "../../codec/packet/constants";
import { PacketParser } from "../../codec/packet/parser";
import { noteLinkEvent } from "../../foundation/link-events";
import type { Metrics, SignalKApp } from "../../foundation/types";

interface KeyOptions {
  stretchAsciiKey?: boolean;
}

/** For an Advanced receiver: `packet` comes from a client with this key in Basic mode. */
export function isFromBasicPeer(packet: Buffer, secretKey: string, options: KeyOptions): boolean {
  try {
    decryptBinary(packet, secretKey, options);
    return true;
  } catch {
    return false;
  }
}

/** For a Basic receiver: `packet` comes from a client with this key in Advanced mode. */
function isFromAdvancedPeer(packet: Buffer, secretKey: string, options: KeyOptions): boolean {
  try {
    // Checks the tag of every packet but DATA and METADATA. Theirs can be bound
    // to an epoch that is unknown here; their payload is encrypted with the key.
    const { type, flags, payload } = new PacketParser().parseHeader(packet, {
      secretKey,
      ...options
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

/** Refuse a packet with a header on a Basic (v1) receiver. */
export function refuseAdvancedPacket(
  app: SignalKApp,
  metrics: Metrics,
  packet: Buffer,
  secretKey: string,
  options: KeyOptions
): void {
  metrics.malformedPackets = (metrics.malformedPackets || 0) + 1;
  if (isFromAdvancedPeer(packet, secretKey, options)) {
    noteLinkEvent(metrics, "refused-mode");
    app.error("Refused a packet: the client uses Advanced mode and this connection Basic mode");
  } else {
    noteLinkEvent(metrics, "refused-format");
    app.debug("Received an Advanced packet that was not made with this connection's key, ignoring");
  }
}
