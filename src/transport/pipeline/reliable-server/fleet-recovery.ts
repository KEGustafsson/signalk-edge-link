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
import { runsAt, type ServerContext, type ClientSession, type Place } from "./context";
import type { FleetSessionState } from "./fleet";
import { noteCopyFrom } from "./runs";
import { sendUDP } from "./sessions";
import { backOff, budgetCovers, refillTokens } from "./fleet-rate";
import { serialAhead, serialAtOrAfter, serialDistance } from "../../../foundation/serial";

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
    refillTokens(fleetSession, Date.now());
    const entry = fleetSession.retransmitQueue.get(sequence);
    // An ACK handled while an earlier send of this batch was awaited may
    // report this packet received since the batch was chosen, or the client's
    // address have changed.
    if (!entry || !canRepeat(fleetSession, sequence)) {
      continue;
    }
    if (!budgetCovers(fleetSession, entry.packet.length)) {
      return;
    }
    for (const item of fleetSession.retransmitQueue.retransmit([sequence])) {
      fleetSession.tokens -= item.packet.length;
      fleetSession.lastSentAt = Date.now();
      awaitReport(fleetSession, sequence);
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

/**
 * Whether a packet can go to the client again. If the client has not confirmed its
 * address, only what was sent there can.
 */
function canRepeat(fleetSession: FleetSessionState, seq: number): boolean {
  const { confirmed, confirmFrom } = fleetSession;
  const isForHere = confirmed || confirmFrom === null || serialAtOrAfter(seq, confirmFrom);
  return isForHere && !selectivelyAcked(fleetSession, seq);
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
  // Filter before taking the 16 oldest: packets the client reported received,
  // or that wait for it to confirm its address, would otherwise fill the window
  // and hide a later gap behind them.
  const stale = queue
    .getOldestSequences(queue.getSize())
    .filter((seq) => {
      const entry = queue.get(seq);
      return (
        !!entry &&
        now - entry.timestamp >= FLEET_RETRANSMIT_AFTER_MS &&
        canRepeat(fleetSession, seq)
      );
    })
    .slice(0, STALE_RETRANSMITS_PER_TICK);
  countLoss(ctx, fleetSession, stale, now);
  await retransmit(ctx, session, stale);
}

/** The session at an address that a fleet stream goes to. A packet of another is counted. */
function sessionOfStream(
  ctx: ServerContext,
  stream: number,
  rinfo?: Place
): (ClientSession & { fleet: FleetSessionState }) | null {
  const sessions = (rinfo ? runsAt(ctx, rinfo) : [])
    .map(({ key }) => ctx.clientSessions.get(key))
    .filter((session) => session?.fleet);
  const session = sessions.find((s) => s!.fleet!.stream === stream);
  if (session) {
    session.lastPacketTime = Date.now();
    session.heardAt = performance.now();
  } else if (sessions.length > 0) {
    ensureFleetMetrics(ctx.metrics).staleStreamPackets++;
  }
  return (session as ClientSession & { fleet: FleetSessionState }) ?? null;
}

/** The client reports a packet that arrived. If it was sent to its address, it is there. */
function confirm(fleetSession: FleetSessionState, arrived: number): void {
  const { confirmFrom } = fleetSession;
  if (confirmFrom === null || serialAtOrAfter(arrived, confirmFrom)) {
    fleetSession.confirmed = true;
  }
}

/** A packet was sent. */
export function awaitReport(fleetSession: FleetSessionState, sequence: number): void {
  fleetSession.awaiting ??= { sequence, since: performance.now() };
}

/** Whether the client has reported the awaited packet, which no copy of an older ACK does. */
function noteReport(fleetSession: FleetSessionState, acknowledged: number): void {
  const { awaiting } = fleetSession;
  if (
    awaiting &&
    (serialAtOrAfter(acknowledged, awaiting.sequence) ||
      selectivelyAcked(fleetSession, awaiting.sequence))
  ) {
    fleetSession.awaiting = undefined;
  }
}

/** FLEET_ACK from a client: release acknowledged packets. */
export function handleFleetAck(
  ctx: ServerContext,
  parsed: ParsedPacket,
  rinfo?: { address: string; port: number }
): void {
  const { stream, sequence } = ctx.packetParser.parseFleetAckPayload(parsed.payload);
  const session = sessionOfStream(ctx, stream, rinfo);
  if (!session) {
    return;
  }
  session.fleet.retransmitQueue.acknowledge(sequence);
  const bits = parsed.payload.length >= 12 ? parsed.payload.readUInt32BE(8) : 0;
  confirm(session.fleet, sequence + 32 - Math.clz32(bits));
  // Optional bytes 8..11 (§15.5): bitmap of sequences received after the
  // cumulative one. A reordered older ACK does not replace a newer bitmap.
  // Two ACKs with the same cumulative sequence are merged: the client reports
  // only sequences it received, so whichever arrives last, both sets hold.
  if (parsed.payload.length >= 12) {
    const sack = session.fleet.sack;
    if (!sack || serialAhead(sequence, sack.base)) {
      session.fleet.sack = { base: sequence >>> 0, bits };
    } else if (sack.base === sequence >>> 0) {
      sack.bits = (sack.bits | bits) >>> 0;
    }
  }
  noteReport(session.fleet, sequence);
  noteCopyFrom(ctx, ctx.runs.get(session.key)!, rinfo!);
}

/** FLEET_NAK from a client: retransmit the named sequences. */
export async function handleFleetNak(
  ctx: ServerContext,
  parsed: ParsedPacket,
  rinfo?: { address: string; port: number }
): Promise<void> {
  const { stream, missing } = ctx.packetParser.parseFleetNakPayload(parsed.payload);
  const session = sessionOfStream(ctx, stream, rinfo);
  if (!session || missing.length === 0) {
    return;
  }
  const fleetSession = session.fleet;
  const latest = missing.reduce((a, b) => (serialAhead(b, a) ? b : a));
  // It noticed the gap when a later one arrived.
  confirm(fleetSession, latest + 1);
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
