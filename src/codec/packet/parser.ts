"use strict";

/** L1 codec — packet parsing + control-payload decoders. */

import {
  MAGIC,
  HEADER_SIZE,
  PacketType,
  PacketFlags,
  SUPPORTED_PROTOCOL_VERSIONS,
  VALID_PACKET_TYPES,
  crc16,
  getTypeName,
  isBound
} from "./constants";
import type { ParsedPacket } from "./constants";
import { verifyControlPacketAuthTag, CONTROL_AUTH_TAG_LENGTH } from "../crypto";

// --- Header field parsing / validation ---

/**
 * Parse and validate the fixed header fields (magic, version, type, flags,
 * sequence, payload length). Throws on any malformed/unsupported field.
 */
function parseHeaderFields(packet: Buffer): {
  version: number;
  type: number;
  flags: ParsedPacket["flags"];
  sequence: number;
  payloadLength: number;
} {
  if (packet[0] !== MAGIC[0] || packet[1] !== MAGIC[1]) {
    throw new Error("Invalid magic bytes");
  }

  const version = packet[2];
  if (!SUPPORTED_PROTOCOL_VERSIONS.has(version)) {
    throw new Error(`Unsupported protocol version: ${version}`);
  }

  const type = packet[3];
  if (!VALID_PACKET_TYPES.has(type as (typeof PacketType)[keyof typeof PacketType])) {
    throw new Error(`Unknown packet type: 0x${type.toString(16)}`);
  }

  const flagByte = packet[4];
  const flags = {
    compressed: !!(flagByte & PacketFlags.COMPRESSED),
    encrypted: !!(flagByte & PacketFlags.ENCRYPTED),
    messagepack: !!(flagByte & PacketFlags.MESSAGEPACK),
    pathDictionary: !!(flagByte & PacketFlags.PATH_DICTIONARY),
    authenticatedHeader: !!(flagByte & PacketFlags.AUTHENTICATED_HEADER),
    epochBoundAuth: !!(flagByte & PacketFlags.EPOCH_BOUND_AUTH)
  };

  return {
    version,
    type,
    flags,
    sequence: packet.readUInt32BE(5),
    payloadLength: packet.readUInt32BE(9)
  };
}

/**
 * Validate the header CRC16 and that the declared payload length matches the
 * actual payload bytes present. Throws on mismatch.
 */
function validateHeaderIntegrity(packet: Buffer, payloadLength: number): void {
  const expectedCRC = crc16(packet.subarray(0, 13));
  const actualCRC = packet.readUInt16BE(13);
  if (expectedCRC !== actualCRC) {
    throw new Error(
      `CRC mismatch: expected 0x${expectedCRC.toString(16)}, got 0x${actualCRC.toString(16)}`
    );
  }

  const actualPayloadLength = packet.length - HEADER_SIZE;
  if (payloadLength !== actualPayloadLength) {
    throw new Error(
      `Payload length mismatch: header says ${payloadLength}, actual ${actualPayloadLength}`
    );
  }
}

// --- PacketParser ---

/** Whether `data` starts like a packet of the reliable protocol; Basic (v1) has no header. */
export function hasReliableHeader(data: Buffer): boolean {
  return (
    Buffer.isBuffer(data) &&
    data.length >= HEADER_SIZE &&
    data[0] === MAGIC[0] &&
    data[1] === MAGIC[1] &&
    SUPPORTED_PROTOCOL_VERSIONS.has(data[2])
  );
}

interface VerifyOptions {
  secretKey?: string;
  stretchAsciiKey?: boolean;
  epoch?: number;
}

/** A packet of a version before 5.0.0: it does not say which client it is from, or for. */
export class UnboundPacketError extends Error {
  constructor() {
    super("Packet of a version before 5.0.0: it is not bound to a client");
  }
}

/**
 * Parses reliable-transport (v3) protocol packets
 */
export class PacketParser {
  _secretKey: string | null;
  _stretchAsciiKey: boolean;

  constructor(config: { secretKey?: string; stretchAsciiKey?: boolean } = {}) {
    this._secretKey = config.secretKey || null;
    this._stretchAsciiKey = !!config.stretchAsciiKey;
  }

  /**
   * Parse a packet header, and verify the packet.
   * @param {Buffer} packet - Raw packet data
   * @param {Object} [options] - See {@link verify}
   * @returns {Object} Parsed packet information, without the tag
   * @throws {Error} If the packet is invalid, or of another client
   */
  parseHeader(packet: Buffer, options: VerifyOptions = {}): ParsedPacket {
    const parsed = this.readHeader(packet);
    this.verify(packet, options);
    return parsed;
  }

  /**
   * Parse a packet header. Nothing in it can be trusted before {@link verify}.
   * @throws {Error} If the packet is invalid
   */
  readHeader(packet: Buffer): ParsedPacket {
    if (!Buffer.isBuffer(packet)) {
      throw new Error("Packet must be a Buffer");
    }
    if (packet.length < HEADER_SIZE) {
      throw new Error(`Packet too small: ${packet.length} bytes (minimum ${HEADER_SIZE})`);
    }

    const { version, type, flags, sequence, payloadLength } = parseHeaderFields(packet);
    validateHeaderIntegrity(packet, payloadLength);

    if (isBound(type) && !flags.epochBoundAuth) {
      throw new UnboundPacketError();
    }
    if (payloadLength < CONTROL_AUTH_TAG_LENGTH) {
      throw new Error("Packet authentication tag missing");
    }
    return {
      version,
      type,
      typeName: getTypeName(type),
      flags,
      sequence,
      payloadLength,
      payload: packet.subarray(HEADER_SIZE, -CONTROL_AUTH_TAG_LENGTH)
    };
  }

  /**
   * Verify the HMAC tag at the end of a packet whose header has been read.
   * @param {Buffer} packet - Raw packet data
   * @param {Object} [options]
   * @param {string} [options.secretKey] - Unless the parser has one
   * @param {boolean} [options.stretchAsciiKey] - Override the parser's
   *   constructor-time setting; both ends must agree
   * @param {number} [options.epoch=0] - The epoch of the client that the packet has to be from,
   *   or for. A HELLO tells it.
   * @throws {DecryptError} If the packet was changed, or is of another client or key
   */
  verify(packet: Buffer, options: VerifyOptions = {}): void {
    const secretKey = options.secretKey || this._secretKey;
    if (!secretKey) {
      throw new Error("Packet authentication requires secretKey");
    }
    const end = packet.length - CONTROL_AUTH_TAG_LENGTH;
    verifyControlPacketAuthTag(
      packet.subarray(0, 13),
      packet.subarray(HEADER_SIZE, end),
      packet.subarray(end),
      secretKey,
      {
        stretchAsciiKey: options.stretchAsciiKey ?? this._stretchAsciiKey,
        epoch: isBound(packet[3]) ? (options.epoch ?? 0) : undefined
      }
    );
  }

  /**
   * Check if a buffer looks like a supported reliable packet (v3)
   * @param {Buffer} data - Data to check
   * @returns {boolean} True if data starts with a supported packet header
   */
  isV2Packet(data: Buffer): boolean {
    return hasReliableHeader(data);
  }

  /**
   * Parse ACK payload (returns just the acknowledged sequence number)
   * @param {Buffer} payload - ACK packet payload
   * @returns {number} Acknowledged sequence number
   */
  parseACKPayload(payload: Buffer): number {
    if (payload.length < 4) {
      throw new Error("ACK payload too small");
    }
    return payload.readUInt32BE(0);
  }

  /**
   * Parse extended ACK payload: sequence, optional uint32 receive window
   * (bytes 4..7) and optional uint16 ackDelayMs (bytes 8..9), the time the
   * server held the ACK before sending it.
   * @param {Buffer} payload - ACK packet payload
   */
  parseACKPayloadFull(payload: Buffer): {
    sequence: number;
    receiveWindow?: number;
    ackDelayMs?: number;
  } {
    if (payload.length < 4) {
      throw new Error("ACK payload too small");
    }
    const result: { sequence: number; receiveWindow?: number; ackDelayMs?: number } = {
      sequence: payload.readUInt32BE(0)
    };
    if (payload.length >= 8) {
      result.receiveWindow = payload.readUInt32BE(4);
    }
    if (payload.length >= 10) {
      result.ackDelayMs = payload.readUInt16BE(8);
    }
    return result;
  }

  /**
   * Parse a FLEET_DATA payload: 4-byte stream id, then the AES-GCM ciphertext.
   */
  parseFleetDataPayload(payload: Buffer): { stream: number; encrypted: Buffer } {
    if (payload.length < 5) {
      throw new Error("FLEET_DATA payload too small");
    }
    return { stream: payload.readUInt32BE(0), encrypted: payload.subarray(4) };
  }

  /**
   * Parse a FLEET_ACK payload. Bytes after the first 8 are ignored so later
   * versions can append fields (protocol-v3-spec §15.5).
   */
  parseFleetAckPayload(payload: Buffer): { stream: number; sequence: number } {
    if (payload.length < 8) {
      throw new Error("FLEET_ACK payload too small");
    }
    return { stream: payload.readUInt32BE(0), sequence: payload.readUInt32BE(4) };
  }

  /** Parse a FLEET_NAK payload: stream id followed by uint32 sequences. */
  parseFleetNakPayload(payload: Buffer): { stream: number; missing: number[] } {
    if (payload.length < 4 || (payload.length - 4) % 4 !== 0) {
      throw new Error("FLEET_NAK payload length must be 4 + a multiple of 4");
    }
    const missing: number[] = [];
    for (let i = 4; i < payload.length; i += 4) {
      missing.push(payload.readUInt32BE(i));
    }
    return { stream: payload.readUInt32BE(0), missing };
  }

  /**
   * Parse NAK payload
   * @param {Buffer} payload - NAK packet payload
   * @returns {number[]} Array of missing sequence numbers
   */
  parseNAKPayload(payload: Buffer): number[] {
    if (payload.length % 4 !== 0) {
      throw new Error("NAK payload length must be a multiple of 4");
    }
    const missing: number[] = [];
    for (let i = 0; i < payload.length; i += 4) {
      missing.push(payload.readUInt32BE(i));
    }
    return missing;
  }
}
