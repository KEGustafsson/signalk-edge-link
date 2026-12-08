"use strict";

/**
 * F14: MessagePack lengths/depth and Brotli output are bounded by
 * MAX_PARSE_PAYLOAD_SIZE on every receive path.
 */

const zlib = require("zlib");
const msgpack = require("@msgpack/msgpack");
const compression = require("../../lib/pipeline-utils");
const {
  safeMsgpackDecode,
  decompressForParse,
  PayloadTooLargeError
} = require("../../lib/codec/safe-decode");
const { decodeFleetPayload } = require("../../lib/codec/fleet-payload");
const { decompressAndParse } = require("../../lib/transport/pipeline/v1-helpers");
const { encryptBinary } = require("../../lib/crypto");

const SECRET = "12345678901234567890123456789012";
// array32 header declaring 2^28 elements, no elements.
const ARRAY_BOMB = Buffer.from([0xdd, 0x10, 0x00, 0x00, 0x00]);

afterEach(() => {
  jest.restoreAllMocks();
});

describe("safeMsgpackDecode", () => {
  test("refuses a declared length no payload under the parse limit can hold", () => {
    expect(() => safeMsgpackDecode(ARRAY_BOMB)).toThrow(/maxArrayLength/);
  });

  test("refuses nesting deeper than MAX_DECODE_DEPTH and accepts shallow input", () => {
    let deep = 1;
    for (let i = 0; i < 40; i++) {
      deep = [deep];
    }
    expect(() => safeMsgpackDecode(msgpack.encode(deep))).toThrow(/deeper/);
    let shallow = 1;
    for (let i = 0; i < 10; i++) {
      shallow = [shallow];
    }
    expect(safeMsgpackDecode(msgpack.encode(shallow))).toEqual(shallow);
  });
});

describe("decompressForParse", () => {
  test("stops at the parse limit instead of the 10 MB decompression cap", async () => {
    const big = zlib.brotliCompressSync(Buffer.alloc(512 * 1024 + 1, 0x20));
    await expect(decompressForParse(big)).rejects.toBeInstanceOf(PayloadTooLargeError);
    const small = zlib.brotliCompressSync(Buffer.from("[]"));
    await expect(decompressForParse(small)).resolves.toEqual(Buffer.from("[]"));
  });
});

describe("receive sites", () => {
  test("FLEET_DATA decode uses the bounded msgpack decoder", async () => {
    const encrypted = encryptBinary(zlib.brotliCompressSync(ARRAY_BOMB), SECRET);
    await expect(
      decodeFleetPayload(
        encrypted,
        { messagepack: true, pathDictionary: false },
        { secretKey: SECRET }
      )
    ).rejects.toThrow(/maxArrayLength/);
  });

  test("v1 receive decompresses with the parse limit as the output cap", async () => {
    const spy = jest.spyOn(compression, "brotliDecompressAsync");
    const app = { error: jest.fn(), debug: jest.fn() };
    const recordError = jest.fn();
    const big = zlib.brotliCompressSync(Buffer.alloc(600 * 1024, 0x20));
    const result = await decompressAndParse(app, recordError, big, false);
    expect(result).toBeNull();
    expect(spy).toHaveBeenCalledWith(big, { maxOutputLength: 512 * 1024 });
    expect(app.error).toHaveBeenCalledWith(
      expect.stringContaining("decompressed payload too large to parse")
    );
  });
});
