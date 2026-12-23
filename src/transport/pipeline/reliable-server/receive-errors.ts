"use strict";

/**
 * Signal K Edge Link — what a server records about a packet it cannot use.
 *
 * @module transport/pipeline/reliable-server/receive-errors
 */

import { DecryptError } from "../../../foundation/result";
import { noteLinkEvent } from "../../../foundation/link-events";
import { noteOptionMismatch } from "../peer-mode";
import { preAuthRateLimited, type ServerContext } from "./context";

export const keyOptions = (ctx: ServerContext): { stretchAsciiKey: boolean } => ({
  stretchAsciiKey: !!ctx.state.options?.stretchAsciiKey
});

/**
 * Note the security option that a refused packet lacks or has too much. That takes a try to
 * decrypt it, so not for each packet of a flood. The limit is per address.
 */
export function noteRefusedOption(
  ctx: ServerContext,
  event: "refused-epoch" | "refused-headers",
  packet: Buffer,
  secretKey: string,
  rinfo?: { address: string }
): void {
  if (rinfo && preAuthRateLimited(ctx, rinfo.address)) return;
  noteOptionMismatch(ctx.metrics, event, packet, secretKey, keyOptions(ctx));
}

/**
 * Report the two ways epoch-bound authentication refuses a packet, which have
 * the same symptom and completely different remedies.
 *
 * Reporting them with one message was worse than reporting neither: it told
 * operators "the sender is not using it" while the sender was using it, which
 * points at the wrong machine and at a setting that is already correct.
 *
 * @returns true when the error was one of these, so the caller stops.
 */
function reportEpochAuthError(
  ctx: ServerContext,
  msg: string,
  packet: Buffer,
  secretKey: string,
  rinfo?: { address: string }
): boolean {
  const { app, metrics, recordError } = ctx;

  if (msg.includes("EPOCH_BOUND_AUTH flag not set")) {
    // The sender genuinely is not binding: a configuration mismatch, NOT an
    // attack and NOT a key problem. The generic auth branch reported it as
    // "packet tampered or wrong key", sending operators after a key mismatch
    // that does not exist.
    metrics.epochAuthMismatches = (metrics.epochAuthMismatches || 0) + 1;
    noteRefusedOption(ctx, "refused-epoch", packet, secretKey, rinfo);
    app.error(
      "v2 epoch-bound authentication mismatch: this receiver requires " +
        "epochBoundAuth and the sender is not using it. Set the same " +
        "epochBoundAuth value on both ends of this hop."
    );
    recordError("encryption", "v2 epoch-bound authentication mismatch (peer configuration)");
    return true;
  }

  if (msg.includes("requires an established peer epoch")) {
    // The sender IS binding, but no HELLO has established its epoch yet, so
    // there is nothing to verify against. That is the ordinary startup window:
    // a client whose first DATA overtakes its own HELLO produces a short burst
    // and then works. Reported as transient, at debug, because an error-level
    // line here reads as a fault on a link that is about to come up.
    metrics.epochAuthPending = (metrics.epochAuthPending || 0) + 1;
    app.debug(
      "v2 epoch-bound authentication: no established epoch for this peer yet; " +
        "packet refused until its HELLO completes. A brief burst at startup is " +
        "expected. Persisting means the HELLO is not arriving — check that this " +
        "peer's DATA and HELLO leave from the same address and port."
    );
    return true;
  }

  return false;
}

/** Map a caught receivePacket error to the right log + recordError category. */
export function reportReceiveError(
  ctx: ServerContext,
  error: unknown,
  packet: Buffer,
  secretKey: string,
  rinfo?: { address: string }
): void {
  const { app, metrics, recordError } = ctx;
  const msg = error instanceof Error ? error.message : String(error);
  if (reportEpochAuthError(ctx, msg, packet, secretKey, rinfo)) {
    return;
  }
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
    if (msg.includes("AUTHENTICATED_HEADER flag not set")) {
      noteRefusedOption(ctx, "refused-headers", packet, secretKey, rinfo);
    }
    app.error(`v2 receivePacket error: ${msg}`);
    recordError("general", `v2 receivePacket error: ${msg}`);
  }
}
