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
 * - MessagePack lengths are capped by what fits in MAX_PARSE_PAYLOAD_SIZE
 *   bytes. With the library defaults (UINT32_MAX) a 5-byte array32 header
 *   declaring 2^28 elements makes the decoder allocate ~270 MB before it
 *   notices the input is truncated.
 * - Nesting depth is capped after decoding: the decoder itself is iterative,
 *   but the sanitizer and value-dedup stages that follow are not.
 *
 * @module codec/safe-decode
 */

import * as msgpack from "@msgpack/msgpack";
import { brotliDecompressAsync } from "./compression";
import { MAX_PARSE_PAYLOAD_SIZE } from "../foundation/constants";

/** Deepest container nesting accepted in a decoded payload. Compact deltas
 *  nest 5 levels before the value itself; Signal K values add a few more. */
export const MAX_DECODE_DEPTH = 32;

// Each array element takes at least 1 byte and each map entry at least 2, so
// a declared length beyond these cannot be backed by a payload that passed
// the MAX_PARSE_PAYLOAD_SIZE check.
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

/** Throw when `value` nests containers deeper than MAX_DECODE_DEPTH. */
function assertDepth(value: unknown): void {
  const stack: Array<{ v: unknown; d: number }> = [{ v: value, d: 0 }];
  while (stack.length > 0) {
    const { v, d } = stack.pop()!;
    if (v === null || typeof v !== "object" || ArrayBuffer.isView(v)) {
      continue;
    }
    if (d >= MAX_DECODE_DEPTH) {
      throw new Error(`MessagePack payload nests deeper than ${MAX_DECODE_DEPTH} levels`);
    }
    const children = Array.isArray(v) ? v : Object.values(v as Record<string, unknown>);
    for (const child of children) {
      if (child !== null && typeof child === "object") {
        stack.push({ v: child, d: d + 1 });
      }
    }
  }
}

/** MessagePack decode with lengths and depth bounded by MAX_PARSE_PAYLOAD_SIZE. */
export function safeMsgpackDecode(buffer: Uint8Array): unknown {
  const value = msgpack.decode(buffer, DECODE_OPTIONS);
  assertDepth(value);
  return value;
}

/**
 * Brotli-decompress with the output capped at MAX_PARSE_PAYLOAD_SIZE. Node
 * reports an over-cap output as a RangeError (ERR_BUFFER_TOO_LARGE); it is
 * rethrown as {@link PayloadTooLargeError} so callers keep their
 * "too large to parse" handling. Other errors propagate unchanged.
 */
export async function decompressForParse(compressed: Buffer): Promise<Buffer> {
  try {
    return (await brotliDecompressAsync(compressed, {
      maxOutputLength: MAX_PARSE_PAYLOAD_SIZE
    })) as Buffer;
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code === "ERR_BUFFER_TOO_LARGE") {
      throw new PayloadTooLargeError(MAX_PARSE_PAYLOAD_SIZE);
    }
    throw err;
  }
}
