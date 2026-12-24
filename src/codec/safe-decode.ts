"use strict";

/**
 * Bounded decoding for authenticated-but-untrusted payloads.
 *
 * Every receive path rejects a decompressed payload above
 * MAX_PARSE_PAYLOAD_SIZE, so nothing larger needs to be produced or decoded:
 *
 * - Brotli output is capped at MAX_PARSE_PAYLOAD_SIZE instead of
 *   MAX_DECOMPRESSED_SIZE (10 MB), which only cost memory for a payload that
 *   was then discarded.
 * - MessagePack input is walked by {@link preflightMsgpack} before the
 *   decoder runs. The decoder allocates `new Array(size)` for each array
 *   header before reading its elements, so without the walk 16 repeated
 *   array32 headers declaring 2^19 elements (80 bytes) allocate about 64 MB
 *   before the decoder reaches the end of the input.
 * - Nesting depth is capped by the same walk: the decoder itself is
 *   iterative, but the sanitizer and value-dedup stages that follow are not.
 *
 * @module codec/safe-decode
 */

import * as zlib from "zlib";
import * as msgpack from "@msgpack/msgpack";
import { MAX_PARSE_PAYLOAD_SIZE } from "../foundation/constants";

/** Deepest container nesting accepted in a decoded payload. Compact deltas
 *  nest 5 levels before the value itself; Signal K values add a few more. */
export const MAX_DECODE_DEPTH = 32;

// Each array element takes at least 1 byte and each map entry at least 2, so
// a declared length beyond these cannot be backed by a payload that passed
// the MAX_PARSE_PAYLOAD_SIZE check. The preflight already holds every length
// to the bytes present; these limits also cover a caller that passes a
// buffer above MAX_PARSE_PAYLOAD_SIZE.
const DECODE_OPTIONS = {
  maxStrLength: MAX_PARSE_PAYLOAD_SIZE,
  maxBinLength: MAX_PARSE_PAYLOAD_SIZE,
  maxArrayLength: MAX_PARSE_PAYLOAD_SIZE,
  maxMapLength: Math.floor(MAX_PARSE_PAYLOAD_SIZE / 2),
  maxExtLength: MAX_PARSE_PAYLOAD_SIZE
};

/** Thrown when a decompressed payload would exceed MAX_PARSE_PAYLOAD_SIZE. */
export class PayloadTooLargeError extends Error {
  constructor(limit: number) {
    super(`decompressed payload exceeds ${limit} bytes`);
    this.name = "PayloadTooLargeError";
  }
}

// How each MessagePack type byte is followed, for preflightMsgpack.
const HEAD_FIXED = 0; // HEAD_ARG payload bytes follow
const HEAD_LENGTH = 1; // str/bin: HEAD_ARG-byte length, then that many bytes
const HEAD_EXT_FIXED = 2; // fixext: type byte and data, HEAD_ARG bytes in all
const HEAD_EXT_LENGTH = 3; // ext: HEAD_ARG-byte length, type byte, data
const HEAD_ARRAY = 4; // HEAD_ARG-byte element count (0: count in low nibble)
const HEAD_MAP = 5; // HEAD_ARG-byte entry count (0: count in low nibble)
const HEAD_INVALID = 6; // 0xc1, never used

const HEAD_KIND = new Uint8Array(256); // 0 = HEAD_FIXED: fixint, nil, bool
const HEAD_ARG = new Uint8Array(256);

function setHeads(first: number, last: number, kind: number, arg: number): void {
  HEAD_KIND.fill(kind, first, last + 1);
  HEAD_ARG.fill(arg, first, last + 1);
}

setHeads(0x80, 0x8f, HEAD_MAP, 0); // fixmap
setHeads(0x90, 0x9f, HEAD_ARRAY, 0); // fixarray
for (let head = 0xa0; head <= 0xbf; head++) {
  setHeads(head, head, HEAD_FIXED, head & 0x1f); // fixstr
}
setHeads(0xc1, 0xc1, HEAD_INVALID, 0);
for (const [head, kind, arg] of [
  [0xc4, HEAD_LENGTH, 1], // bin 8
  [0xc5, HEAD_LENGTH, 2], // bin 16
  [0xc6, HEAD_LENGTH, 4], // bin 32
  [0xc7, HEAD_EXT_LENGTH, 1], // ext 8
  [0xc8, HEAD_EXT_LENGTH, 2], // ext 16
  [0xc9, HEAD_EXT_LENGTH, 4], // ext 32
  [0xca, HEAD_FIXED, 4], // float 32
  [0xcb, HEAD_FIXED, 8], // float 64
  [0xcc, HEAD_FIXED, 1], // uint 8
  [0xcd, HEAD_FIXED, 2], // uint 16
  [0xce, HEAD_FIXED, 4], // uint 32
  [0xcf, HEAD_FIXED, 8], // uint 64
  [0xd0, HEAD_FIXED, 1], // int 8
  [0xd1, HEAD_FIXED, 2], // int 16
  [0xd2, HEAD_FIXED, 4], // int 32
  [0xd3, HEAD_FIXED, 8], // int 64
  [0xd4, HEAD_EXT_FIXED, 2], // fixext 1
  [0xd5, HEAD_EXT_FIXED, 3], // fixext 2
  [0xd6, HEAD_EXT_FIXED, 5], // fixext 4
  [0xd7, HEAD_EXT_FIXED, 9], // fixext 8
  [0xd8, HEAD_EXT_FIXED, 17], // fixext 16
  [0xd9, HEAD_LENGTH, 1], // str 8
  [0xda, HEAD_LENGTH, 2], // str 16
  [0xdb, HEAD_LENGTH, 4], // str 32
  [0xdc, HEAD_ARRAY, 2], // array 16
  [0xdd, HEAD_ARRAY, 4], // array 32
  [0xde, HEAD_MAP, 2], // map 16
  [0xdf, HEAD_MAP, 4] // map 32
]) {
  setHeads(head, head, kind, arg);
}

/** One value header as read by {@link readHeader}. */
interface ValueHeader {
  /** Offset after the type byte and any length or count field. */
  pos: number;
  /** Bytes of payload that follow (0 for a container). */
  skip: number;
  /** Items a container header opens, map entries counted twice; -1 if none. */
  items: number;
  /** The value decodes to an object: an array, map or ext value. */
  isObject: boolean;
  isMap: boolean;
}

function insufficientData(pos: number): RangeError {
  return new RangeError(`Insufficient data in MessagePack payload at buffer[${pos}]`);
}

/** Unsigned big-endian integer of `width` bytes at `pos`. */
function readUint(buf: Uint8Array, pos: number, width: number): number {
  if (width > buf.length - pos) {
    throw insufficientData(pos);
  }
  let n = 0;
  for (let i = 0; i < width; i++) {
    n = n * 256 + buf[pos + i];
  }
  return n;
}

/** Read the header of the value at `pos` (which must be in range) into `out`. */
function readHeader(buf: Uint8Array, pos: number, out: ValueHeader): void {
  const head = buf[pos];
  const kind = HEAD_KIND[head];
  const arg = HEAD_ARG[head];
  out.pos = pos + 1;
  out.skip = 0;
  out.items = -1;
  out.isObject = kind !== HEAD_FIXED && kind !== HEAD_LENGTH;
  out.isMap = kind === HEAD_MAP;
  switch (kind) {
    case HEAD_INVALID:
      throw new msgpack.DecodeError(`Unrecognized MessagePack type byte 0x${head.toString(16)}`);
    case HEAD_FIXED:
    case HEAD_EXT_FIXED:
      out.skip = arg;
      return;
    case HEAD_LENGTH:
    case HEAD_EXT_LENGTH:
      // ext data is preceded by its type byte.
      out.skip = readUint(buf, out.pos, arg) + (kind === HEAD_EXT_LENGTH ? 1 : 0);
      out.pos += arg;
      return;
    default: {
      const count = arg === 0 ? head & 0x0f : readUint(buf, out.pos, arg);
      out.pos += arg;
      out.items = out.isMap ? count * 2 : count;
    }
  }
}

/** Count one finished value against the open containers, closing each one it
 *  fills. True once the top-level value is finished. */
function finishValue(remaining: number[]): boolean {
  let open = remaining.length;
  while (open > 0 && --remaining[open - 1] === 0) {
    remaining.pop();
    open--;
  }
  return open === 0;
}

/**
 * Walk one MessagePack object without building it. Reads only type bytes and
 * length fields, keeping one remaining-item count per open container (at most
 * MAX_DECODE_DEPTH), so it runs in one pass with memory independent of the
 * declared lengths. Throws on:
 *
 * - an array, map or ext value at depth MAX_DECODE_DEPTH (the top-level value
 *   is depth 0; ext values decode to objects, so they count like containers);
 * - an array declaring more elements, or a map more entries x 2, than bytes
 *   remain after its header (every item takes at least one byte);
 * - a str, bin or ext length that runs past the end, or any other truncation;
 * - the unused type byte 0xc1;
 * - bytes after the first object, which `msgpack.decode` also rejects.
 *
 * The walk reaches the end of the object before the decoder runs, so every
 * array the decoder then allocates has its elements present in the input.
 */
function preflightMsgpack(buf: Uint8Array): void {
  const end = buf.length;
  const remaining: number[] = [];
  const header: ValueHeader = { pos: 0, skip: 0, items: -1, isObject: false, isMap: false };
  let pos = 0;
  let done = false;
  while (!done) {
    if (pos >= end) {
      throw insufficientData(pos);
    }
    readHeader(buf, pos, header);
    pos = header.pos;
    if (header.isObject && remaining.length >= MAX_DECODE_DEPTH) {
      throw new Error(`MessagePack payload nests deeper than ${MAX_DECODE_DEPTH} levels`);
    }
    const { items, isMap } = header;
    if (items > end - pos) {
      throw new RangeError(
        `MessagePack ${isMap ? "map" : "array"} at buffer[${pos}] declares ` +
          `${isMap ? items / 2 : items} ${isMap ? "entries" : "elements"} ` +
          `but only ${end - pos} byte(s) remain`
      );
    }
    if (items > 0) {
      remaining.push(items);
      continue;
    }
    if (header.skip > end - pos) {
      throw insufficientData(pos);
    }
    pos += header.skip;
    done = finishValue(remaining);
  }
  if (pos < end) {
    throw new RangeError(`Extra ${end - pos} of ${end} byte(s) found at buffer[${pos}]`);
  }
}

/**
 * MessagePack decode with lengths bounded by the bytes present and depth by
 * MAX_DECODE_DEPTH. Malformed input throws before the decoder allocates.
 */
export function safeMsgpackDecode(buffer: Uint8Array): unknown {
  preflightMsgpack(buffer);
  return msgpack.decode(buffer, DECODE_OPTIONS);
}

/**
 * Brotli-decompress with the output capped at MAX_PARSE_PAYLOAD_SIZE. Node
 * reports an over-cap output as a RangeError (ERR_BUFFER_TOO_LARGE); it is
 * rethrown as {@link PayloadTooLargeError} so callers keep their
 * "too large to parse" handling. Other errors propagate unchanged.
 *
 * Synchronous, so that packets are handled in the order they arrive. In the
 * background a small packet overtakes a large one that came before it, and a
 * HELLO the DATA before it. It blocks for less time as well: a packet of usual
 * size takes about 20 µs, starting the background work 40-60 µs. At the cap it is
 * about 1 ms, less than parsing the result.
 */
export function decompressForParse(compressed: Buffer): Buffer {
  try {
    return zlib.brotliDecompressSync(compressed, { maxOutputLength: MAX_PARSE_PAYLOAD_SIZE });
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code === "ERR_BUFFER_TOO_LARGE") {
      throw new PayloadTooLargeError(MAX_PARSE_PAYLOAD_SIZE);
    }
    throw err;
  }
}
