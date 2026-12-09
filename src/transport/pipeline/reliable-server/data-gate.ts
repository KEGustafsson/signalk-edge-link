"use strict";

/**
 * Signal K Edge Link - Reliable Server Pipeline: DATA admission gates
 *
 * The anti-replay / unhandshaked-port gate that runs before a DATA packet
 * gets a session, and the duplicate / late-arrival gate after sequence
 * tracking. Both reflect an immediate ACK where the sender should stop
 * retransmitting.
 *
 * @module transport/pipeline/reliable-server/data-gate
 */

import { ParsedPacket } from "../../../codec/packet-codec";
import { buildSessionAck, sendUDP } from "./sessions";
import { getReplayGuard, handshakedPeerAddress } from "./context";
import type { ServerContext, ClientSession, ReplayGuard } from "./context";

/**
 * Send an immediate ACK in response to a duplicate DATA packet so the client
 * stops retransmitting without waiting for the next periodic ACK tick.
 */
async function ackDuplicate(
  ctx: ServerContext,
  session: ClientSession,
  rinfo: { address: string; port: number }
): Promise<void> {
  const { app, metrics } = ctx;
  const currentExpected = session.sequenceTracker.expectedSeq! >>> 0;
  const ackSeq = (currentExpected - 1) >>> 0;
  try {
    const ackPacket = buildSessionAck(ctx, session, ackSeq);
    await sendUDP(ctx, ackPacket, { address: rinfo.address, port: rinfo.port });
    session.lastAckSeq = ackSeq;
    session.lastAckSentAt = Date.now();
    metrics.acksSent = (metrics.acksSent ?? 0) + 1;
    app.debug(`Sent immediate ACK on duplicate to ${session.key}: seq=${ackSeq}`);
  } catch (ackErr: unknown) {
    app.error(
      `Failed to send immediate ACK to ${session.key}: ${ackErr instanceof Error ? ackErr.message : String(ackErr)}`
    );
  }
}

/**
 * A guard is created lazily per `address:port`, so a datagram arriving from a
 * source port we have never seen gets an empty window that accepts every
 * sequence, and an epoch of 0 that disables enforcement. Rotating the source
 * port would therefore bypass replay protection entirely — including while
 * the legitimate session is still live. Fail closed instead: a legitimate v3
 * peer always completes a HELLO handshake (retried until acknowledged) before
 * sending DATA, so an unhandshaked port on an address that has handshaked is
 * either a replay from a rotated port or DATA that overtook its own HELLO.
 *
 * Reads the guard without creating one, so a refused packet allocates
 * nothing. A guard that accepted DATA before the address's first handshake is
 * exempt (see ReplayGuard.grandfathered).
 *
 * @returns true when the packet is refused.
 */
function refusedUnhandshakedPort(
  ctx: ServerContext,
  guard: ReplayGuard | undefined,
  session: ClientSession | null,
  parsed: ParsedPacket,
  rinfo: { address: string; port: number }
): boolean {
  if (guard?.handshaked || guard?.grandfathered || !handshakedPeerAddress(ctx, rinfo.address)) {
    return false;
  }
  ctx.app.debug(
    `v2 replay rejected: unhandshaked source port ${rinfo.port} for known peer ${rinfo.address} (seq=${parsed.sequence >>> 0})`
  );
  ctx.metrics.replayedPackets = (ctx.metrics.replayedPackets ?? 0) + 1;
  if (session) {
    session.dataRefusedAt = Date.now();
  }
  return true;
}

/**
 * Whether a refusal by the guard's replay window drops the packet: once the
 * peer has an epoch, and for a guard exempted from the unhandshaked-port rule
 * (ReplayGuard.grandfathered) until its own HELLO. The exemption lets that
 * client keep sending; without the window it would also let a copy of its
 * DATA through after its session expired.
 */
function windowEnforced(guard: ReplayGuard): boolean {
  return guard.epoch > 0 || (guard.grandfathered === true && !guard.handshaked);
}

/**
 * Persistent anti-replay gate (H3). Unlike the per-session SequenceTracker, the
 * per-peer replay window survives session idle expiry and eviction, so a
 * captured DATA datagram cannot be replayed after the live session is gone.
 * Enforced once the peer has completed the epoch handshake (guard.epoch > 0)
 * and for a grandfathered guard; pre-H3 peers keep legacy behavior. A rejected sequence is
 * handled like a duplicate (ACK to suppress retransmit; never re-injected).
 *
 * @returns true when the packet was a replay and must be dropped.
 */
export async function rejectReplayedDataPacket(
  ctx: ServerContext,
  session: ClientSession | null,
  parsed: ParsedPacket,
  rinfo?: { address: string; port: number }
): Promise<boolean> {
  if (!rinfo) {
    return false;
  }
  const peerKey = `${rinfo.address}:${rinfo.port}`;
  const existingGuard = ctx.replayGuards.get(peerKey);
  if (refusedUnhandshakedPort(ctx, existingGuard, session, parsed, rinfo)) {
    return true;
  }

  // Past the refusal check: create the guard if needed and mark it recent, so
  // a client that keeps sending is not the first evicted at the guard cap.
  const guard = getReplayGuard(ctx, peerKey);
  const fresh = guard.window.accept(parsed.sequence >>> 0);
  if (fresh || !windowEnforced(guard)) {
    return false;
  }
  // Classify before counting: this gate runs ahead of processSequence, so an
  // ordinary in-window duplicate (a retransmit crossing an ACK, still in the
  // live session's seen-set) is a duplicate, not a suspected replay. Only a
  // sequence the session has no record of counts against replayedPackets.
  const knownDuplicate =
    session !== null && session.sequenceTracker.receivedSeqs.has(parsed.sequence >>> 0);
  ctx.app.debug(
    `v2 ${knownDuplicate ? "duplicate" : "replay/too-old"} DATA rejected: seq=${parsed.sequence >>> 0}`
  );
  if (knownDuplicate) {
    ctx.metrics.duplicatePackets = (ctx.metrics.duplicatePackets ?? 0) + 1;
  } else {
    ctx.metrics.replayedPackets = (ctx.metrics.replayedPackets ?? 0) + 1;
  }
  if (session && session.sequenceTracker.expectedSeq !== null) {
    await ackDuplicate(ctx, session, rinfo);
  }
  return true;
}

/**
 * Drop a packet the receive window has already accounted for.
 *
 * Besides an outright duplicate, this covers a *late arrival*: a retransmission
 * that reached us after the window advanced past it, so its entry had aged out
 * of the tracker's seen-set and the duplicate check cannot catch it. Its payload
 * was either already dispatched or declared lost, so dispatching it now would
 * re-inject a stale delta into the Signal K tree. Both cases still ACK, so the
 * sender stops retransmitting.
 *
 * @returns true when the packet was handled here and must not be processed.
 */
export async function rejectAlreadySeenPacket(
  ctx: ServerContext,
  session: ClientSession | null,
  parsed: ParsedPacket,
  seqResult: { duplicate: boolean; lateArrival?: boolean },
  rinfo?: { address: string; port: number }
): Promise<boolean> {
  if (!seqResult.duplicate && !seqResult.lateArrival) {
    return false;
  }
  const { app, metrics } = ctx;
  app.debug(`v2 ${seqResult.lateArrival ? "late" : "duplicate"} packet: seq=${parsed.sequence}`);
  metrics.duplicatePackets = (metrics.duplicatePackets ?? 0) + 1;
  if (session && session.sequenceTracker.expectedSeq !== null && rinfo) {
    await ackDuplicate(ctx, session, rinfo);
  }
  return true;
}
