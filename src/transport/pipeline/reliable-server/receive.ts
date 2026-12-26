"use strict";

/**
 * Signal K Edge Link - Reliable Server Pipeline: packet dispatcher
 *
 * Thin entry point for inbound UDP packets: heartbeat-probe reflection, whose
 * packet it is, and per-packet-type dispatch (HELLO / METADATA / DATA /
 * control). Each packet type's logic lives in a focused handler.
 *
 * @module transport/pipeline/reliable-server/receive
 */

import { isFromBasicPeer } from "../peer-mode";
import { keyOptions, reportReceiveError, reportUnknownSender } from "./receive-errors";
import { decodeSenderIdentity } from "../../../codec/sender-identity";
import { PacketType, UnboundPacketError, type ParsedPacket } from "../../../codec/packet-codec";
import { DecryptError } from "../../../foundation/result";
import {
  evictIfTooMany,
  sendAck,
  sendFullStatusRequest,
  sendMetaRequest,
  sendUDP,
  sessionOf
} from "./sessions";
import { handleMetadataPacket } from "./metadata";
import { handleDataPacket } from "./data-handler";
import { handleFleetHello } from "./fleet-hello";
import { handleFleetAck, handleFleetNak } from "./fleet-recovery";
import { peerKeyOf, preAuthRateLimited, verifyHbProbe } from "./context";
import {
  endPredecessors,
  isComplete,
  runOfHello,
  runsAt,
  startAnewThere,
  type Hello
} from "./runs";
import type { ServerContext, ClientRun, ClientSession, Place } from "./context";

import { HELLO_PAYLOAD_MAX_BYTES } from "../../../foundation/constants";
import { noteLinkEvent } from "../../../foundation/link-events";
import { PATH_DICTIONARY_ID } from "../../../codec/path-dictionary";

/**
 * Handle a verified bonding heartbeat probe (HBPROBE). Returns true when the
 * packet was a probe (and was handled/dropped), so the dispatcher can stop.
 */
async function handleHeartbeatProbe(
  ctx: ServerContext,
  packet: Buffer,
  rinfo: Place
): Promise<boolean> {
  const { app, metrics } = ctx;
  if (!(packet.length >= 12 && packet.toString("ascii", 0, 7) === "HBPROBE")) {
    return false;
  }
  if (preAuthRateLimited(ctx, rinfo.address)) {
    metrics.rateLimitedPackets = (metrics.rateLimitedPackets || 0) + 1;
    return true;
  }
  if (!verifyHbProbe(ctx, packet)) {
    metrics.malformedPackets = (metrics.malformedPackets || 0) + 1;
    app.debug(`[v2-server] dropping unverified HBPROBE from ${peerKeyOf(rinfo)}`);
    return true;
  }
  await sendUDP(ctx, packet, rinfo);
  return true;
}

const textOrNull = (value: unknown): string | null =>
  (typeof value === "string" && value.trim()) || null;

/** Take over from a HELLO who the client is. True if the server did not know its vessel before. */
function identify(ctx: ServerContext, run: ClientRun, info: Record<string, unknown>): boolean {
  const { secretKey = "" } = ctx.state.options ?? {};
  run.clientId = textOrNull(info.clientId);
  const name = textOrNull(info.instanceId) ?? run.clientId;
  // With the key of the run, so a peer cannot claim another peer's instance bucket in the
  // source registry by faking instanceId.
  run.sourceClientInstanceId = name ? `${name}@${run.key}` : run.key;
  // It can have learnt its vessel since the last HELLO.
  const vessel = decodeSenderIdentity(info.vessel, secretKey, keyOptions(ctx));
  const known = run.sender.vessel;
  run.sender = { name, vessel: vessel ?? known };
  return run.sender.vessel?.context !== known?.context;
}

/** Log once per session when the client's path dictionary differs from ours. */
function checkPathDictionary(
  ctx: ServerContext,
  session: ClientSession,
  info: Record<string, unknown>
): void {
  const theirs = info.pathDictionary;
  if (typeof theirs !== "string" || theirs === PATH_DICTIONARY_ID || session.pathDictionaryWarned) {
    return;
  }
  session.pathDictionaryWarned = true;
  ctx.app.error(
    `v2 path dictionary mismatch with ${session.key}: peer ${theirs.slice(0, 16)}, local ${PATH_DICTIONARY_ID}. ` +
      "Values with dictionary IDs this side does not know are dropped (unknownPathIdValues); " +
      "run the same plugin version on both ends or disable usePathDictionary."
  );
}

/** Parse a HELLO payload; null when it is not an object. */
function parseHelloInfo(ctx: ServerContext, parsed: ParsedPacket): Record<string, unknown> | null {
  const { app } = ctx;
  try {
    const info = JSON.parse(parsed.payload.toString());
    app.debug(`v2 hello from client: ${JSON.stringify(info)}`);
    return info && typeof info === "object" ? info : null;
  } catch (parseErr: unknown) {
    const parseMsg = parseErr instanceof Error ? parseErr.message : String(parseErr);
    // Truncate so an attacker-controlled JSON parse error can't bloat the log.
    const truncated = parseMsg.length > 256 ? parseMsg.slice(0, 256) + "…" : parseMsg;
    app.error(`v2 failed to parse HELLO payload: ${truncated}`);
    return null;
  }
}

/**
 * After a HELLO, ask the client for its metadata and, if enabled, for its full state. Once, until
 * {@link startAnewThere} or {@link resumeData} makes it due again. Requests for another reason do
 * not count.
 */
function primeSessionRequests(ctx: ServerContext, session: ClientSession, secretKey: string): void {
  const { app, state } = ctx;
  const request = (
    label: string,
    made: "metaRequested" | "statusRequested",
    send: typeof sendMetaRequest
  ) => {
    if (session[made]) return;
    session[made] = true;
    send(ctx, session, secretKey).catch((err: unknown) => {
      // It has not left this host. So it is due again at the next HELLO.
      session[made] = false;
      app.debug(
        `[v2-server] ${label} send failed: ${err instanceof Error ? err.message : String(err)}`
      );
    });
  };
  request("META_REQUEST", "metaRequested", sendMetaRequest);
  if (state.options?.requestFullStatusOnRestart) {
    request("FULL_STATUS_REQUEST", "statusRequested", sendFullStatusRequest);
  }
}

/** Go on with the DATA of a client where its HELLO says. */
function resumeData(session: ClientSession, { oldest, resync }: Hello): void {
  const { run, sequenceTracker } = session;
  // After a switch of bonding links. The other one can end at another server connection. So this
  // one does not know what is lost, and asks for the full state again if it is to do so.
  const wasElsewhere = resync === true;
  if (wasElsewhere) {
    session.lossBaseSeq = null;
    session.statusRequested = false;
  }
  // The client does not send again what comes before that: it has arrived, or is lost for good.
  run.data.startAt(oldest);
  sequenceTracker.resume(run.data, wasElsewhere);
}

/** Handle a HELLO (0x05) packet: from now on, the server knows the client and where it is. */
function handleHelloPacket(
  ctx: ServerContext,
  parsed: ParsedPacket,
  secretKey: string,
  rinfo: Place
): void {
  const { app, metrics } = ctx;
  if (parsed.payload.length > HELLO_PAYLOAD_MAX_BYTES) {
    app.debug(
      `[v2-server] HELLO payload ${parsed.payload.length}B exceeds cap ${HELLO_PAYLOAD_MAX_BYTES}B — rejecting`
    );
    metrics.malformedPackets = (metrics.malformedPackets || 0) + 1;
    return;
  }
  const info = parseHelloInfo(ctx, parsed);
  if (!info) {
    return;
  }
  if (!isComplete(info)) {
    // Noted only here: the tags of its other packets are not verified.
    noteLinkEvent(metrics, "refused-version");
    throw new UnboundPacketError();
  }
  const greeting = runOfHello(ctx, rinfo, info);
  if (!greeting) {
    app.debug(`v2 replayed or late HELLO ignored from ${peerKeyOf(rinfo)}`);
    metrics.replayedPackets = (metrics.replayedPackets ?? 0) + 1;
    return;
  }
  const { run, isNewThere } = greeting;
  const isIdentified = identify(ctx, run, info);
  const session = sessionOf(ctx, run);
  if (isNewThere || isIdentified) endPredecessors(ctx, run);
  if (isNewThere) startAnewThere(ctx, session);
  resumeData(session, info);
  checkPathDictionary(ctx, session, info);
  // The answer. If the client has waited for it, it sends again what is not acknowledged.
  void sendAck(ctx, session);
  primeSessionRequests(ctx, session, secretKey);
  handleFleetHello(ctx, session, info);
}

/**
 * The client that a packet comes from: it is bound to its epoch. Several can have said HELLO
 * from one place, one after the other.
 *
 * This runs on EVERY inbound datagram, before any authentication has happened, so it must not
 * change anything.
 */
function senderOf(
  ctx: ServerContext,
  packet: Buffer,
  secretKey: string,
  rinfo: Place
): ClientRun | undefined {
  return runsAt(ctx, rinfo).find(({ epoch }) => {
    try {
      ctx.packetParser.verify(packet, { secretKey, epoch });
      return true;
    } catch (error: unknown) {
      if (error instanceof DecryptError) return false;
      throw error;
    }
  });
}

/** What comes from a client besides DATA and HELLO. By the sequence of these, each counts once. */
const OTHERS: readonly number[] = [
  PacketType.METADATA,
  PacketType.HEARTBEAT,
  PacketType.FLEET_ACK,
  PacketType.FLEET_NAK
];

/** Route a packet to its type's handler. */
async function dispatchByType(
  ctx: ServerContext,
  packet: Buffer,
  parsed: ParsedPacket,
  secretKey: string,
  run: ClientRun
): Promise<void> {
  const { app, metrics } = ctx;
  if (parsed.type === PacketType.DATA) {
    handleDataPacket(ctx, packet, parsed, secretKey, run);
    return;
  }
  // Somebody can send the server its own packets back. Their numbers must not count here.
  if (!OTHERS.includes(parsed.type)) {
    app.debug(`v2 unhandled packet type: ${parsed.typeName}`);
    return;
  }
  if (!run.others.accept(parsed.sequence)) {
    app.debug(`v2 replayed or late ${parsed.typeName} ignored from ${run.key}`);
    metrics.replayedPackets = (metrics.replayedPackets ?? 0) + 1;
    return;
  }
  // A late one can be from a client that is gone. So it keeps a session, but does not start one.
  if (!ctx.clientSessions.has(run.key)) {
    app.debug(`v2 ${parsed.typeName} ignored: ${run.key} has no session`);
    return;
  }
  const session = sessionOf(ctx, run);
  switch (parsed.type) {
    case PacketType.METADATA:
      handleMetadataPacket(ctx, parsed, secretKey, session);
      return;
    case PacketType.FLEET_ACK:
      handleFleetAck(ctx, parsed, session);
      return;
    case PacketType.FLEET_NAK:
      await handleFleetNak(ctx, parsed, session);
      return;
    default:
      app.debug("v2 heartbeat received");
  }
}

/**
 * Receive and process a v2 packet.
 * Pipeline: PacketParse → Verify → Decrypt → SequenceTrack → Decompress → Parse → handleMessage
 */
export async function receivePacket(
  ctx: ServerContext,
  packet: Buffer,
  secretKey: string,
  rinfo: Place
): Promise<void> {
  const { app, metrics, packetParser } = ctx;
  try {
    if (!ctx.state.options) {
      app.debug("receivePacket called but plugin is stopped, ignoring");
      return;
    }

    // Bonding health probes: verify (HMAC) + rate-limit BEFORE reflecting.
    if (await handleHeartbeatProbe(ctx, packet, rinfo)) {
      return;
    }

    // Track incoming bandwidth (all inbound UDP, counted before authentication).
    metrics.bandwidth.bytesIn += packet.length;
    metrics.bandwidth.packetsIn++;

    // Check if this is a v2 packet
    if (!packetParser.isV2Packet(packet)) {
      metrics.malformedPackets = (metrics.malformedPackets || 0) + 1;
      // A client in Basic mode sends no header, but its packets authenticate.
      const isBasic = isFromBasicPeer(metrics, packet, secretKey, keyOptions(ctx, rinfo));
      noteLinkEvent(metrics, isBasic ? "refused-mode" : "refused-format");
      app.debug("Received non-v2 packet, ignoring");
      return;
    }

    const parsed = packetParser.readHeader(packet);
    if (parsed.type === PacketType.HELLO) {
      packetParser.verify(packet, { secretKey });
      handleHelloPacket(ctx, parsed, secretKey, rinfo);
      return;
    }
    const run = senderOf(ctx, packet, secretKey, rinfo);
    if (!run) {
      reportUnknownSender(ctx, rinfo);
      return;
    }
    await dispatchByType(ctx, packet, parsed, secretKey, run);
  } catch (error: unknown) {
    reportReceiveError(ctx, error, rinfo);
  } finally {
    evictIfTooMany(ctx);
  }
}
