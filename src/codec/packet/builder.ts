"use strict";

/** L1 codec — packet construction. */

import {
  MAGIC,
  HEADER_SIZE,
  PacketType,
  PacketFlags,
  isBound,
  normalizeProtocolVersion,
  crc16
} from "./constants";
import { createControlPacketAuthTag, CONTROL_AUTH_TAG_LENGTH } from "../crypto";

// --- Flag byte assembly ---

function buildFlagByte(
  flags: {
    compressed?: boolean;
    encrypted?: boolean;
    messagepack?: boolean;
    pathDictionary?: boolean;
  },
  type: number
): number {
  let flagByte = 0;
  if (flags.compressed) {
    flagByte |= PacketFlags.COMPRESSED;
  }
  if (flags.encrypted) {
    flagByte |= PacketFlags.ENCRYPTED;
  }
  if (flags.messagepack) {
    flagByte |= PacketFlags.MESSAGEPACK;
  }
  if (flags.pathDictionary) {
    flagByte |= PacketFlags.PATH_DICTIONARY;
  }
  if (type === PacketType.DATA || type === PacketType.METADATA) {
    flagByte |= PacketFlags.AUTHENTICATED_HEADER;
  }
  if (isBound(type)) {
    flagByte |= PacketFlags.EPOCH_BOUND_AUTH;
  }
  return flagByte;
}

// --- PacketBuilder ---

/**
 * Builds v2 protocol packets with headers
 */
export class PacketBuilder {
  _sequence: number;
  _metaSequence: number;
  _protocolVersion: number;
  _secretKey: string | null;
  _stretchAsciiKey: boolean;
  _connectionEpoch: number;
  _lastHelloTimestamp: number;

  /**
   * @param {Object} [config]
   * @param {number} [config.initialSequence=0] - Starting sequence number
   * @param {boolean} [config.stretchAsciiKey=false] - When true, 32-char
   *   ASCII keys are stretched via PBKDF2 before use. Both ends must agree.
   * @param {number} [config.connectionEpoch=0] - The epoch of the client that the packets are
   *   from, or for: they are bound to it
   */
  constructor(
    config: {
      initialSequence?: number;
      protocolVersion?: number;
      secretKey?: string;
      stretchAsciiKey?: boolean;
      connectionEpoch?: number;
    } = {}
  ) {
    this._sequence = config.initialSequence ?? 0;
    // METADATA lives in its own sequence space. DATA sequencing drives the
    // cumulative ACK/NAK protocol on the server; mixing METADATA into it
    // would create apparent gaps (receivers don't track METADATA sequences)
    // and trigger spurious NAKs / retransmit churn for real data traffic.
    this._metaSequence = 0;
    this._protocolVersion = normalizeProtocolVersion(config.protocolVersion);
    this._secretKey = config.secretKey || null;
    this._stretchAsciiKey = !!config.stretchAsciiKey;
    this._connectionEpoch = config.connectionEpoch ?? 0;
    this._lastHelloTimestamp = 0;
  }

  /**
   * Build a DATA packet
   * @param {Buffer} payload - Payload data
   * @param {Object} [flags] - Packet flags
   * @param {boolean} [flags.compressed=false]
   * @param {boolean} [flags.encrypted=false]
   * @param {boolean} [flags.messagepack=false]
   * @param {boolean} [flags.pathDictionary=false]
   * @returns {Buffer} Complete packet with header and payload
   */
  buildDataPacket(
    payload: Buffer,
    flags: {
      compressed?: boolean;
      encrypted?: boolean;
      messagepack?: boolean;
      pathDictionary?: boolean;
    } = {}
  ): Buffer {
    const packet = this._buildPacket(PacketType.DATA, payload, flags);
    this._advanceSequence();
    return packet;
  }

  /**
   * Build a METADATA packet. Shares the flag set and the build/encrypt
   * pipeline with buildDataPacket but uses packet type 0x06 and its own
   * sequence space so that METADATA never steals DATA sequence numbers.
   *
   * METADATA is not ACKed/NAKed on the wire — recovery is handled by the
   * application-level periodic snapshot and by META_REQUEST (0x07). The
   * separate sequence counter exists purely so a receiver can detect
   * duplicate or reordered METADATA packets within a single snapshot burst.
   */
  buildMetadataPacket(
    payload: Buffer,
    flags: {
      compressed?: boolean;
      encrypted?: boolean;
      messagepack?: boolean;
      pathDictionary?: boolean;
    } = {}
  ): Buffer {
    const packet = this._buildPacket(PacketType.METADATA, payload, flags, {
      sequence: this._metaSequence
    });
    this._metaSequence = (this._metaSequence + 1) >>> 0;
    return packet;
  }

  /**
   * Build a META_REQUEST control packet (receiver → client).
   * Payload is empty; control-packet authentication/CRC is applied by
   * _buildPacket the same way as ACK/NAK.
   */
  buildMetaRequestPacket(options: { secretKey?: string; protocolVersion?: number } = {}): Buffer {
    return this._buildPacket(PacketType.META_REQUEST, Buffer.alloc(0), {}, options);
  }

  /**
   * Build a FULL_STATUS_REQUEST control packet (server → client).
   * Payload is empty. Instructs the client to replay its full values snapshot
   * so the server can rebuild state after a restart.
   */
  buildFullStatusRequestPacket(
    options: { secretKey?: string; protocolVersion?: number } = {}
  ): Buffer {
    return this._buildPacket(PacketType.FULL_STATUS_REQUEST, Buffer.alloc(0), {}, options);
  }

  /**
   * Build an ACK packet
   * @param {number} ackedSequence - Sequence number being acknowledged
   * @param {Object} [options]
   * @param {number} [options.receiveWindow] - Receiver's available buffer capacity (packets)
   * @param {number} [options.ackDelayMs] - Time the receiver held this ACK
   *   after the acknowledged DATA arrived (uint16, clamped). Requires
   *   `receiveWindow`, which occupies the bytes before it.
   * @returns {Buffer} ACK packet
   */
  buildACKPacket(
    ackedSequence: number,
    options: {
      receiveWindow?: number;
      ackDelayMs?: number;
      secretKey?: string;
      protocolVersion?: number;
    } = {}
  ): Buffer {
    const hasWindow = options.receiveWindow !== undefined;
    const hasDelay = hasWindow && options.ackDelayMs !== undefined;
    const payload = Buffer.alloc(hasDelay ? 10 : hasWindow ? 8 : 4);
    payload.writeUInt32BE(ackedSequence >>> 0, 0);
    if (hasWindow) {
      payload.writeUInt32BE(options.receiveWindow! >>> 0, 4);
    }
    if (hasDelay) {
      payload.writeUInt16BE(Math.min(0xffff, Math.max(0, Math.round(options.ackDelayMs!))), 8);
    }
    return this._buildPacket(PacketType.ACK, payload, {}, options);
  }

  /**
   * Build a NAK packet
   * @param {number[]} missingSequences - Array of missing sequence numbers
   * @returns {Buffer} NAK packet
   */
  buildNAKPacket(
    missingSequences: number[],
    options: { secretKey?: string; protocolVersion?: number } = {}
  ): Buffer {
    const payload = Buffer.alloc(missingSequences.length * 4);
    for (let i = 0; i < missingSequences.length; i++) {
      payload.writeUInt32BE(missingSequences[i] >>> 0, i * 4);
    }
    return this._buildPacket(PacketType.NAK, payload, {}, options);
  }

  /**
   * Build a HEARTBEAT packet
   * @returns {Buffer} Heartbeat packet (no payload)
   */
  buildHeartbeatPacket(options: { secretKey?: string; protocolVersion?: number } = {}): Buffer {
    return this._buildPacket(PacketType.HEARTBEAT, Buffer.alloc(0), {}, options);
  }

  /**
   * Build a HELLO packet. It names the epoch that the other packets of this builder are bound to.
   * @param {Object} info - Hello information
   * @param {number} [info.protocolVersion] - Protocol version
   * @param {string} [info.clientId] - Client identifier
   * @param {string} [info.instanceId] - Plugin instance identifier (used by the
   *   server to namespace source-registry attribution; falls back to clientId
   *   when omitted)
   * @param {string[]} [info.capabilities] - Supported capabilities
   * @param {number} [info.oldest] - Sequence of the oldest DATA that the client still has, as it
   *   is not acknowledged; default: that of the next one
   * @returns {Buffer} Hello packet
   */
  buildHelloPacket(
    info: {
      protocolVersion?: number;
      clientId?: string;
      instanceId?: string;
      capabilities?: string[];
      oldest?: number;
      /** Encrypted fleet identity (protocol-v3-spec §15.2). Omitted when the
       *  client does not request fleet sharing, so HELLO bytes are unchanged. */
      fleet?: string;
      /** The client goes on over another bonding link, so what comes before `oldest` may have
       *  arrived at another server connection. */
      resync?: boolean;
      /** PATH_DICTIONARY_ID of the sender's path dictionary, sent when it
       *  encodes paths with the dictionary. */
      pathDictionary?: string;
      /** Encrypted vessel and its name (codec/sender-identity). */
      vessel?: string;
    } = {},
    options: { secretKey?: string; protocolVersion?: number } = {}
  ): Buffer {
    const protocolVersion = normalizeProtocolVersion(
      options.protocolVersion ?? info.protocolVersion ?? this._protocolVersion
    );
    // Strictly increasing, even within one millisecond or across a backward
    // clock step: a server takes a HELLO only if it is later than the last one.
    const timestamp = Math.max(Date.now(), this._lastHelloTimestamp + 1);
    this._lastHelloTimestamp = timestamp;
    const payload: Record<string, unknown> = {
      protocolVersion,
      clientId: info.clientId || "",
      timestamp,
      epoch: this._connectionEpoch,
      oldest: (info.oldest ?? this._sequence) >>> 0,
      capabilities: info.capabilities || [
        "compression",
        "encryption",
        "reliability",
        "authenticated-control"
      ]
    };
    if (info.instanceId) {
      payload.instanceId = info.instanceId;
    }
    if (typeof info.fleet === "string" && info.fleet.length > 0) {
      payload.fleet = info.fleet;
    }
    if (info.resync === true) {
      payload.resync = true;
    }
    if (typeof info.pathDictionary === "string" && info.pathDictionary.length > 0) {
      payload.pathDictionary = info.pathDictionary;
    }
    if (typeof info.vessel === "string" && info.vessel.length > 0) {
      payload.vessel = info.vessel;
    }
    return this._buildPacket(PacketType.HELLO, Buffer.from(JSON.stringify(payload)), {}, options);
  }

  /**
   * Build a HELLO_ACK control packet (server → client). The payload is the
   * JSON capability answer; the HMAC tag is applied like any control packet.
   */
  buildHelloAckPacket(
    info: Record<string, unknown>,
    options: { secretKey?: string; protocolVersion?: number } = {}
  ): Buffer {
    return this._buildPacket(PacketType.HELLO_ACK, Buffer.from(JSON.stringify(info)), {}, options);
  }

  /**
   * Build a FLEET_DATA packet (server → client). `encryptedPayload` is the
   * AES-GCM output; the 4-byte stream id is prefixed. The sequence is the
   * stream's own counter, passed explicitly so the builder's DATA sequence is
   * untouched.
   */
  buildFleetDataPacket(
    stream: number,
    sequence: number,
    encryptedPayload: Buffer,
    flags: { messagepack?: boolean; pathDictionary?: boolean } = {}
  ): Buffer {
    const payload = Buffer.allocUnsafe(4 + encryptedPayload.length);
    payload.writeUInt32BE(stream >>> 0, 0);
    encryptedPayload.copy(payload, 4);
    return this._buildPacket(
      PacketType.FLEET_DATA,
      payload,
      {
        compressed: true,
        encrypted: true,
        messagepack: !!flags.messagepack,
        pathDictionary: !!flags.pathDictionary
      },
      { sequence }
    );
  }

  /**
   * Build a FLEET_ACK control packet (client → server). `received`, when
   * given, is appended as bytes 8..11: bit i set means sequence
   * cumulativeSeq + 1 + i was received (protocol-v3-spec §15.5).
   */
  buildFleetAckPacket(
    stream: number,
    cumulativeSeq: number,
    options: { secretKey?: string; protocolVersion?: number; received?: number } = {}
  ): Buffer {
    const hasReceived = options.received !== undefined;
    const payload = Buffer.alloc(hasReceived ? 12 : 8);
    payload.writeUInt32BE(stream >>> 0, 0);
    payload.writeUInt32BE(cumulativeSeq >>> 0, 4);
    if (hasReceived) {
      payload.writeUInt32BE(options.received! >>> 0, 8);
    }
    return this._buildPacket(PacketType.FLEET_ACK, payload, {}, options);
  }

  /** Build a FLEET_NAK control packet (client → server). */
  buildFleetNakPacket(
    stream: number,
    missingSequences: number[],
    options: { secretKey?: string; protocolVersion?: number } = {}
  ): Buffer {
    const payload = Buffer.alloc(4 + missingSequences.length * 4);
    payload.writeUInt32BE(stream >>> 0, 0);
    for (let i = 0; i < missingSequences.length; i++) {
      payload.writeUInt32BE(missingSequences[i] >>> 0, 4 + i * 4);
    }
    return this._buildPacket(PacketType.FLEET_NAK, payload, {}, options);
  }

  /**
   * Get current sequence number
   * @returns {number}
   */
  getCurrentSequence(): number {
    return this._sequence;
  }

  /** The timestamp of the last HELLO that was built. */
  getLastHelloTimestamp(): number {
    return this._lastHelloTimestamp;
  }

  /**
   * Set the sequence number that the packets from now on carry. A server puts the timestamp of
   * the client's last HELLO there: it sends no DATA.
   * @param {number} seq - its low 32 bits count
   */
  setSequence(seq: number): void {
    this._sequence = seq >>> 0; // ensure uint32
  }

  /**
   * Build a packet with header
   * @private
   * @param {number} type - Packet type
   * @param {Buffer} payload - Payload data
   * @param {Object} flags - Flag options
   * @returns {Buffer} Complete packet
   */
  _buildPacket(
    type: number,
    payload: Buffer | string,
    flags: {
      compressed?: boolean;
      encrypted?: boolean;
      messagepack?: boolean;
      pathDictionary?: boolean;
    },
    options: {
      secretKey?: string | null;
      protocolVersion?: number;
      /** Explicit sequence number to write into the header. Defaults to
       *  `this._sequence` for DATA/ACK/NAK/HEARTBEAT/HELLO. METADATA passes
       *  `this._metaSequence` so it draws from its own sequence space
       *  without mutating the DATA counter. */
      sequence?: number;
    } = {}
  ): Buffer {
    const payloadBuffer = Buffer.isBuffer(payload) ? payload : Buffer.from(payload || "");
    const protocolVersion = normalizeProtocolVersion(
      options.protocolVersion ?? this._protocolVersion
    );
    const sequence = (options.sequence ?? this._sequence) >>> 0;

    // The wire payload is the caller's payload plus the trailing HMAC tag. Its
    // length is known up front, so the whole datagram is written into one
    // allocation: header, payload copy, tag.
    const finalPayloadLength = payloadBuffer.length + CONTROL_AUTH_TAG_LENGTH;
    const packet = Buffer.allocUnsafe(HEADER_SIZE + finalPayloadLength);

    // Magic bytes
    packet[0] = MAGIC[0];
    packet[1] = MAGIC[1];

    // Version
    packet[2] = protocolVersion;

    // Type
    packet[3] = type;

    // Flags
    packet[4] = buildFlagByte(flags, type);

    // Sequence number (uint32 big-endian) — DATA uses this._sequence, METADATA
    // uses this._metaSequence, control packets inherit this._sequence.
    packet.writeUInt32BE(sequence, 5);

    // Payload length (uint32 big-endian). Written before the HMAC because the
    // tag covers header bytes 0..12, length field included.
    packet.writeUInt32BE(finalPayloadLength, 9);

    payloadBuffer.copy(packet, HEADER_SIZE);
    this._computeAuthTag(packet.subarray(0, 13), payloadBuffer, type, options).copy(
      packet,
      HEADER_SIZE + payloadBuffer.length
    );

    // CRC16 over header bytes 0..12 (everything except the CRC field itself)
    const crcValue = crc16(packet.subarray(0, 13));
    packet.writeUInt16BE(crcValue, 13);

    return packet;
  }

  /**
   * Compute the trailing HMAC tag over header bytes 0..12, the payload and, if the packet is
   * bound, the epoch of its client. So an on-path attacker cannot flip header bits and
   * recompute only the CRC, and nobody can take the packet for one of another client.
   *
   * `header` must already carry the final payload length (payload + tag) in bytes 9-12.
   *
   * @private
   */
  _computeAuthTag(
    header: Buffer,
    payloadBuffer: Buffer,
    type: number,
    options: { secretKey?: string | null }
  ): Buffer {
    const secretKey = options.secretKey || this._secretKey;
    if (!secretKey) {
      throw new Error("Packets require a secretKey");
    }
    return createControlPacketAuthTag(header, payloadBuffer, secretKey, {
      stretchAsciiKey: this._stretchAsciiKey,
      epoch: isBound(type) ? this._connectionEpoch : undefined
    });
  }

  /**
   * Advance sequence number with wraparound
   * @private
   */
  _advanceSequence(): void {
    this._sequence = (this._sequence + 1) >>> 0;
  }
}
