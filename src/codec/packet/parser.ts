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
  getTypeName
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

/**
 * Parses reliable-transport (v3) protocol packets
 */
export class PacketParser {
  _secretKey: string | null;
  _stretchAsciiKey: boolean;
  _authenticatedHeaders: boolean;
  _epochBoundAuth: boolean;

  constructor(
    config: {
      secretKey?: string;
      stretchAsciiKey?: boolean;
      authenticatedHeaders?: boolean;
      epochBoundAuth?: boolean;
    } = {}
  ) {
    this._secretKey = config.secretKey || null;
    this._stretchAsciiKey = !!config.stretchAsciiKey;
    this._authenticatedHeaders = !!config.authenticatedHeaders;
    this._epochBoundAuth = !!config.epochBoundAuth;
  }

  /**
   * Parse a packet header
   * @param {Buffer} packet - Raw packet data
   * @param {Object} [options]
   * @param {string} [options.secretKey] - Required for v3 control packets
   * @param {boolean} [options.stretchAsciiKey] - Override the parser's
   *   constructor-time setting; both ends must agree
   * @param {boolean} [options.epochBoundAuth] - Require the auth tag to be
   *   bound to the peer's connection epoch; both ends must agree
   * @param {number} [options.epoch] - The peer's established connection epoch,
   *   used to verify an epoch-bound tag
   * @returns {Object} Parsed packet information
   * @throws {Error} If packet is invalid
   */
  parseHeader(
    packet: Buffer,
    options: {
      secretKey?: string;
      stretchAsciiKey?: boolean;
      authenticatedHeaders?: boolean;
      epochBoundAuth?: boolean;
      epoch?: number;
    } = {}
  ): ParsedPacket {
    if (!Buffer.isBuffer(packet)) {
      throw new Error("Packet must be a Buffer");
    }
    if (packet.length < HEADER_SIZE) {
      throw new Error(`Packet too small: ${packet.length} bytes (minimum ${HEADER_SIZE})`);
    }

    const { version, type, flags, sequence, payloadLength } = parseHeaderFields(packet);
    validateHeaderIntegrity(packet, payloadLength);

    let payload = packet.subarray(HEADER_SIZE);

    // HELLO establishes the epoch, so it can never itself be epoch-bound: the
    // receiver has no epoch for this peer until the HELLO is processed.
    const authOptions = type === PacketType.HELLO ? { ...options, epochBoundAuth: false } : options;

    const isDataOrMeta = type === PacketType.DATA || type === PacketType.METADATA;
    if (isDataOrMeta) {
      const requireAuthHeader = options.authenticatedHeaders ?? this._authenticatedHeaders;
      if (requireAuthHeader) {
        payload = this._stripDataMetaAuthTag(packet, payload, flags, authOptions);
      }
    } else {
      payload = this._stripControlAuthTag(packet, payload, flags, authOptions);
    }

    return {
      version,
      type,
      typeName: getTypeName(type),
      flags,
      sequence,
      payloadLength,
      payload
    };
  }

  /**
   * Opt-in DATA/METADATA header authentication. When this parser is configured
   * to require it (both peers must agree, like stretchAsciiKey), every
   * DATA/METADATA packet must carry the AUTHENTICATED_HEADER flag and a valid
   * trailing HMAC tag over header[0..13)+ciphertext. A missing flag is treated
   * as a downgrade attempt and rejected; a bad tag fails authentication.
   */
  _stripDataMetaAuthTag(
    packet: Buffer,
    payload: Buffer,
    flags: ParsedPacket["flags"],
    options: {
      secretKey?: string;
      stretchAsciiKey?: boolean;
      epochBoundAuth?: boolean;
      epoch?: number;
    }
  ): Buffer {
    if (!flags.authenticatedHeader) {
      throw new Error("Authenticated header required but AUTHENTICATED_HEADER flag not set");
    }
    const epoch = this._resolveAuthEpoch(flags, options);
    if (payload.length < CONTROL_AUTH_TAG_LENGTH) {
      throw new Error("DATA/METADATA authentication tag missing");
    }
    const ciphertext = payload.subarray(0, payload.length - CONTROL_AUTH_TAG_LENGTH);
    const authTag = payload.subarray(payload.length - CONTROL_AUTH_TAG_LENGTH);
    const secretKey = options.secretKey || this._secretKey;
    if (!secretKey) {
      throw new Error("DATA/METADATA authentication requires secretKey");
    }
    const stretchAsciiKey = options.stretchAsciiKey ?? this._stretchAsciiKey;
    verifyControlPacketAuthTag(packet.subarray(0, 13), ciphertext, authTag, secretKey, {
      stretchAsciiKey,
      epoch
    });
    return ciphertext;
  }

  /**
   * Control packets (ACK/NAK/HEARTBEAT/HELLO/META_REQUEST/FULL_STATUS_REQUEST)
   * are HMAC-authenticated: verify the trailing auth tag and strip it so the
   * caller sees only the logical payload. DATA/METADATA are AEAD ciphertext.
   */
  _stripControlAuthTag(
    packet: Buffer,
    payload: Buffer,
    flags: ParsedPacket["flags"],
    options: {
      secretKey?: string;
      stretchAsciiKey?: boolean;
      epochBoundAuth?: boolean;
      epoch?: number;
    }
  ): Buffer {
    if (payload.length < CONTROL_AUTH_TAG_LENGTH) {
      throw new Error("Control packet authentication tag missing");
    }
    const epoch = this._resolveAuthEpoch(flags, options);
    const payloadData = payload.subarray(0, payload.length - CONTROL_AUTH_TAG_LENGTH);
    const authTag = payload.subarray(payload.length - CONTROL_AUTH_TAG_LENGTH);
    const secretKey = options.secretKey || this._secretKey;
    if (!secretKey) {
      throw new Error("Control packet authentication requires secretKey");
    }
    const stretchAsciiKey = options.stretchAsciiKey ?? this._stretchAsciiKey;
    verifyControlPacketAuthTag(packet.subarray(0, 13), payloadData, authTag, secretKey, {
      stretchAsciiKey,
      epoch
    });
    return payloadData;
  }

  /**
   * Decide which epoch (if any) the auth tag must be bound to.
   *
   * When this parser requires epoch-bound auth, a packet without the
   * EPOCH_BOUND_AUTH flag is a downgrade attempt and is rejected outright —
   * mirroring how a missing AUTHENTICATED_HEADER flag is handled. A packet that
   * sets the flag must be verified against an epoch the receiver actually
   * knows: if we have none (a source address that never completed a handshake,
   * which is exactly the replay case this closes), there is nothing valid to
   * verify against, so reject rather than silently falling back to the
   * epoch-independent tag.
   */
  _resolveAuthEpoch(
    flags: ParsedPacket["flags"],
    options: { epochBoundAuth?: boolean; epoch?: number }
  ): number | undefined {
    const require = options.epochBoundAuth ?? this._epochBoundAuth;
    if (!require) {
      // Legacy/interop mode: honour the sender's choice. A sender that bound the
      // epoch still needs us to bind the same value, so use it when supplied.
      if (!flags.epochBoundAuth) {
        return undefined;
      }
      // The sender bound an epoch we do not have — no completed handshake for
      // this source yet. Falling through with `undefined` (or a 0) verifies the
      // tag against the wrong value, which cannot match and surfaced as
      // "Control packet authentication failed (possible stretchAsciiKey or
      // key-format mismatch between peers)". The keys are fine and nothing is
      // tampered with; the handshake simply has not happened. Fail with the
      // same specific error the requiring path uses, so both routes report the
      // real cause instead of blaming the key.
      const senderEpoch = options.epoch;
      if (typeof senderEpoch !== "number" || !Number.isFinite(senderEpoch) || senderEpoch <= 0) {
        throw new Error("Epoch-bound authentication requires an established peer epoch");
      }
      return senderEpoch;
    }
    if (!flags.epochBoundAuth) {
      throw new Error("Epoch-bound authentication required but EPOCH_BOUND_AUTH flag not set");
    }
    const epoch = options.epoch;
    if (typeof epoch !== "number" || !Number.isFinite(epoch) || epoch <= 0) {
      throw new Error("Epoch-bound authentication requires an established peer epoch");
    }
    return epoch;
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
   * server held the ACK before sending it. Older servers send 4 or 8 bytes.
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
