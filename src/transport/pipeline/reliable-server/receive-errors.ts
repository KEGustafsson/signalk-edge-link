"use strict";

/**
 * Signal K Edge Link — what a server records about a packet it cannot use.
 *
 * @module transport/pipeline/reliable-server/receive-errors
 */

import { UnboundPacketError } from "../../../codec/packet-codec";
import { DecryptError } from "../../../foundation/result";
import { noteLinkEvent } from "../../../foundation/link-events";
import { peerKeyOf, type Place, type ServerContext } from "./context";

export const keyOptions = (
  ctx: ServerContext,
  from?: { address: string }
): { stretchAsciiKey: boolean; address?: string } => ({
  stretchAsciiKey: !!ctx.state.options?.stretchAsciiKey,
  address: from?.address
});

/** At most one line in the log per this interval, since every packet of such a client counts. */
const OLD_VERSION_WARN_INTERVAL_MS = 60_000;

/** A client runs a version before 5.0.0. Its packets do not say whose they are. */
function reportOldVersion(ctx: ServerContext, rinfo: Place): void {
  const { app, metrics, mut } = ctx;
  metrics.epochAuthMismatches = (metrics.epochAuthMismatches || 0) + 1;
  const now = performance.now();
  if (now - mut.lastOldVersionWarnAt < OLD_VERSION_WARN_INTERVAL_MS) {
    return;
  }
  mut.lastOldVersionWarnAt = now;
  app.error(
    `v2 packets refused from ${peerKeyOf(rinfo)}: the client runs a version before 5.0.0. ` +
      "Client and server need the same version of Signal K Edge Link."
  );
}

/**
 * Nothing tells whose packet this is: the server has restarted, or the client has another address
 * or port by now. The client gets no ACK, says HELLO and sends it again. So this is no fault.
 */
export function reportUnknownSender({ app, metrics }: ServerContext, rinfo: Place): void {
  metrics.epochAuthPending = (metrics.epochAuthPending || 0) + 1;
  app.debug(
    `v2 packet refused from ${peerKeyOf(rinfo)}: no HELLO of its sender has come from there yet. ` +
      "If this persists, HELLO packets do not arrive."
  );
}

/** Map a caught receivePacket error to the right log + recordError category. */
export function reportReceiveError(ctx: ServerContext, error: unknown, rinfo: Place): void {
  const { app, metrics, recordError } = ctx;
  if (error instanceof UnboundPacketError) {
    reportOldVersion(ctx, rinfo);
    return;
  }
  const msg = error instanceof Error ? error.message : String(error);
  if (error instanceof DecryptError) {
    const hint = error.keyMismatchHint
      ? " (possible stretchAsciiKey or key-format mismatch between peers)"
      : "";
    app.error(`v2 decryption/authentication failed${hint}: ${msg}`);
    recordError("encryption", `v2 decryption/authentication failed${hint}`);
  } else if (msg.includes("Unsupported state") || msg.includes("auth")) {
    app.error("v2 authentication failed: packet tampered or wrong key");
    recordError("encryption", "v2 authentication failed");
  } else if (msg.includes("decrypt")) {
    app.error(`v2 decryption error: ${msg}`);
    recordError("encryption", `v2 decryption error: ${msg}`);
  } else if (msg.includes("decompress")) {
    app.error(`v2 decompression error: ${msg}`);
    recordError("compression", `v2 decompression error: ${msg}`);
  } else if (msg.includes("CRC") || msg.includes("magic") || msg.includes("Packet")) {
    metrics.malformedPackets = (metrics.malformedPackets || 0) + 1;
    noteLinkEvent(metrics, "refused-format");
    app.error(`v2 packet error: ${msg}`);
    recordError("general", `v2 packet error: ${msg}`);
  } else {
    app.error(`v2 receivePacket error: ${msg}`);
    recordError("general", `v2 receivePacket error: ${msg}`);
  }
}
