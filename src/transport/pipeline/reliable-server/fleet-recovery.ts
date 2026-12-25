"use strict";

/**
 * Signal K Edge Link - Reliable Server Pipeline: fleet loss recovery
 *
 * FLEET_ACK and FLEET_NAK from clients, and retransmission of FLEET_DATA on
 * a NAK or after a timeout, within each session's byte budget
 * (protocol-v3-spec §15.5, §15.9).
 *
 * @module transport/pipeline/reliable-server/fleet-recovery
 */

import { ParsedPacket } from "../../../codec/packet-codec";
import {
  FLEET_MAX_NAK_SEQUENCES,
  FLEET_NAK_RETRANSMIT_MIN_MS,
  FLEET_RETRANSMIT_AFTER_MS
} from "../../../foundation/constants";
import { ensureFleetMetrics } from "../../fleet/common";
import {
  isReplaced,
  runsAt,
  takeAddress,
  type ClientRun,
  type ClientSession,
  type Place,
  type ServerContext
} from "./context";
import type { FleetSessionState } from "./fleet";
import { keepSession, sendUDP } from "./sessions";
import { backOff, budgetCovers, refillTokens } from "./fleet-rate";
import { serialAhead, serialDistance } from "../../../foundation/serial";

/** Send one fleet packet to a session and count it as link traffic. */
export async function sendFleetPacket(
  ctx: ServerContext,
  session: ClientSession,
  packet: Buffer
): Promise<void> {
  await sendUDP(ctx, packet, { address: session.address, port: session.port });
  ctx.metrics.bandwidth.bytesOut += packet.length;
  ctx.metrics.bandwidth.packetsOut++;
}

/**
 * Resend `sequences` within the session's byte budget, each only when the
 * budget covers its packet. A sequence left over when the budget runs out
 * keeps its retry state and goes out on a later NAK or stale tick, so loss
 * recovery cannot overspend the budget and stall new values.
 */
export async function retransmit(
  ctx: ServerContext,
  session: ClientSession,
  sequences: number[]
): Promise<void> {
  const fleetSession = session.fleet;
  if (!fleetSession || sequences.length === 0) {
    return;
  }
  const metrics = ensureFleetMetrics(ctx.metrics);
  for (const sequence of sequences) {
    // Also while an earlier one was sent, another client can have got the address.
    if (isReplaced(ctx, session)) {
      return;
    }
    refillTokens(fleetSession, Date.now());
    const entry = fleetSession.retransmitQueue.get(sequence);
    // An ACK handled while an earlier send of this batch was awaited may
    // report this packet received since the batch was chosen.
    if (!entry || selectivelyAcked(fleetSession, sequence)) {
      continue;
    }
    if (!budgetCovers(fleetSession, entry.packet.length)) {
      return;
    }
    for (const item of fleetSession.retransmitQueue.retransmit([sequence])) {
      fleetSession.tokens -= item.packet.length;
      fleetSession.lastSentAt = Date.now();
      await sendFleetPacket(ctx, session, item.packet);
      metrics.retransmits++;
    }
  }
}

/**
 * Cut the rate for new loss only (§15.9). A sequence counts once, whether a
 * FLEET_NAK names it or it times out, and however often the client re-NAKs
 * it or the byte budget holds its retransmit back. NAKs and timeouts both
 * report gaps in order, so new loss is a held sequence past the highest one
 * already counted.
 */
function countLoss(
  ctx: ServerContext,
  fleetSession: FleetSessionState,
  sequences: number[],
  now: number
): void {
  let highest = fleetSession.highestLost;
  for (const sequence of sequences) {
    if (
      fleetSession.retransmitQueue.get(sequence) &&
      (highest === null || serialAhead(sequence, highest))
    ) {
      highest = sequence;
    }
  }
  if (highest !== fleetSession.highestLost) {
    fleetSession.highestLost = highest;
    backOff(ctx, fleetSession, now);
  }
}

/**
 * True when the client's latest FLEET_ACK reported `seq` as received beyond
 * its cumulative sequence. Such a packet stays queued until the cumulative
 * ACK covers it, but is neither retransmitted on timeout nor counted as loss.
 */
function selectivelyAcked(fleetSession: FleetSessionState, seq: number): boolean {
  const sack = fleetSession.sack;
  if (!sack || !serialAhead(seq, sack.base)) {
    return false;
  }
  const offset = serialDistance(sack.base, seq) - 1;
  return offset < 32 && ((sack.bits >>> offset) & 1) === 1;
}

/** Timed-out packets retransmitted per session per tick, oldest first. */
const STALE_RETRANSMITS_PER_TICK = 16;

/** Retransmit packets that stayed unacknowledged past the timeout. */
export async function retransmitStale(
  ctx: ServerContext,
  session: ClientSession,
  now: number
): Promise<void> {
  const fleetSession = session.fleet;
  if (!fleetSession || fleetSession.retransmitQueue.getSize() === 0) {
    return;
  }
  const queue = fleetSession.retransmitQueue;
  // Filter before taking the 16 oldest: packets the client reported received
  // would otherwise fill the window and hide a later gap behind them.
  const stale = queue
    .getOldestSequences(queue.getSize())
    .filter((seq) => {
      const entry = queue.get(seq);
      return (
        !!entry &&
        now - entry.timestamp >= FLEET_RETRANSMIT_AFTER_MS &&
        !selectivelyAcked(fleetSession, seq)
      );
    })
    .slice(0, STALE_RETRANSMITS_PER_TICK);
  countLoss(ctx, fleetSession, stale, now);
  await retransmit(ctx, session, stale);
}

/**
 * The session at an address that a fleet stream goes to. A packet of another is counted. One
 * that is bound to an epoch is only for a client with this epoch.
 */
function sessionOfStream(
  ctx: ServerContext,
  stream: number,
  rinfo?: Place,
  verified?: ClientRun
): (ClientSession & { fleet: FleetSessionState }) | null {
  const sessions = (rinfo ? runsAt(ctx, rinfo) : [])
    .filter(({ epoch }) => !verified || epoch === verified.epoch)
    .map(({ key }) => ctx.clientSessions.get(key));
  const session = sessions.find((other) => other?.fleet?.stream === stream);
  if (!session) {
    if (sessions.some((other) => other?.fleet)) {
      ensureFleetMetrics(ctx.metrics).staleStreamPackets++;
    }
    return null;
  }
  keepSession(ctx, session);
  return session as ClientSession & { fleet: FleetSessionState };
}

/**
 * A client has got the number of its stream at its address. That is random, so nobody can have
 * recorded it the first time: the client is there, and those that came earlier have left.
 */
function confirm(
  ctx: ServerContext,
  { key, fleet }: ClientSession & { fleet: FleetSessionState }
): void {
  const run = ctx.runs.get(key);
  if (run && !fleet.wasConfirmed && run.replacedAt === Infinity) {
    takeAddress(ctx, run, ({ cameAt }) => cameAt < run.cameAt);
  }
  Object.assign(fleet, { confirmed: true, wasConfirmed: true });
}

/** A client has said hello. The streams of others at its address have to be confirmed again. */
export function doubtStreamsAt(ctx: ServerContext, client: ClientRun): void {
  for (const run of runsAt(ctx, client)) {
    const fleet = run === client ? null : ctx.clientSessions.get(run.key)?.fleet;
    if (fleet?.confirmed) Object.assign(fleet, { confirmed: false, unconfirmedSentAt: 0 });
  }
}

/** Something new has come from a client at its address, so it is still there. */
export function trustStreamAgain(ctx: ServerContext, { key }: ClientRun): void {
  const fleet = ctx.clientSessions.get(key)?.fleet;
  if (fleet?.wasConfirmed) fleet.confirmed = true;
}

/** FLEET_ACK from a client: release acknowledged packets. */
export function handleFleetAck(
  ctx: ServerContext,
  parsed: ParsedPacket,
  rinfo?: Place,
  verified?: ClientRun
): void {
  const { stream, sequence } = ctx.packetParser.parseFleetAckPayload(parsed.payload);
  const session = sessionOfStream(ctx, stream, rinfo, verified);
  if (!session) {
    return;
  }
  confirm(ctx, session);
  session.fleet.retransmitQueue.acknowledge(sequence);
  // Optional bytes 8..11 (§15.5): bitmap of sequences received after the
  // cumulative one. A reordered older ACK does not replace a newer bitmap.
  // Two ACKs with the same cumulative sequence are merged: the client reports
  // only sequences it received, so whichever arrives last, both sets hold.
  if (parsed.payload.length >= 12) {
    const sack = session.fleet.sack;
    const bits = parsed.payload.readUInt32BE(8);
    if (!sack || serialAhead(sequence, sack.base)) {
      session.fleet.sack = { base: sequence >>> 0, bits };
    } else if (sack.base === sequence >>> 0) {
      sack.bits = (sack.bits | bits) >>> 0;
    }
  }
}

/** FLEET_NAK from a client: retransmit the named sequences. */
export async function handleFleetNak(
  ctx: ServerContext,
  parsed: ParsedPacket,
  rinfo?: Place,
  verified?: ClientRun
): Promise<void> {
  const { stream, missing } = ctx.packetParser.parseFleetNakPayload(parsed.payload);
  const session = sessionOfStream(ctx, stream, rinfo, verified);
  if (!session) {
    return;
  }
  confirm(ctx, session);
  const fleetSession = session.fleet;
  const queue = fleetSession.retransmitQueue;
  const now = Date.now();
  // A NAK sent before a packet arrived can reach the server after an ACK
  // that reports it received; that packet is neither lost nor resent.
  const lost = missing.filter((sequence) => !selectivelyAcked(fleetSession, sequence));
  countLoss(ctx, fleetSession, lost, now);
  // A repeat of a NAK already answered within the last second is the same
  // request still in flight; resending again would spend the packet's
  // retransmits inside one burst of loss.
  const due = lost.slice(0, FLEET_MAX_NAK_SEQUENCES).filter((sequence) => {
    const entry = queue.get(sequence);
    return (
      !!entry && (entry.attempts === 0 || now - entry.timestamp >= FLEET_NAK_RETRANSMIT_MIN_MS)
    );
  });
  await retransmit(ctx, session, due);
}
