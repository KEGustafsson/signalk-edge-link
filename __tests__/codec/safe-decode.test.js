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
const { encodeCompactPayload } = require("../../lib/codec/compact-delta");
const { encodeDelta } = require("../../lib/codec/path-dictionary");

const SECRET = "12345678901234567890123456789012";
// array32 header declaring 2^28 elements, no elements.
const ARRAY_BOMB = Buffer.from([0xdd, 0x10, 0x00, 0x00, 0x00]);

afterEach(() => {
  jest.restoreAllMocks();
});

describe("safeMsgpackDecode", () => {
  test("refuses a declared length no payload under the parse limit can hold", () => {
    expect(() => safeMsgpackDecode(ARRAY_BOMB)).toThrow(/declares 268435456 elements/);
  });

  test("rejects repeated array32 headers before the decoder allocates", () => {
    // Each `dd00080000` declares 2^19 elements, within maxArrayLength; the
    // decoder allocates `new Array(524288)` per header before reading on.
    const payload = Buffer.from("dd00080000".repeat(16), "hex");
    const decodeSpy = jest.spyOn(msgpack.Decoder.prototype, "decode");
    expect(() => safeMsgpackDecode(payload)).toThrow(RangeError);
    expect(() => safeMsgpackDecode(payload)).toThrow(
      /array at buffer\[5\] declares 524288 elements but only 75 byte\(s\) remain/
    );
    expect(decodeSpy).not.toHaveBeenCalled();
    // The spy does see decoder calls for accepted input.
    safeMsgpackDecode(msgpack.encode([1]));
    expect(decodeSpy).toHaveBeenCalledTimes(1);
  });

  test.each([
    ["array16", "dc0003" + "01"],
    ["array32", "dd00000003" + "0101"],
    ["fixarray", "93" + "0101"],
    ["map16", "de0003" + "a161" + "01" + "a162"],
    ["map32", "df00000002" + "a16101"],
    ["fixmap", "82" + "a16101"]
  ])("rejects a %s declaring more items than bytes remain", (_name, hex) => {
    const decodeSpy = jest.spyOn(msgpack.Decoder.prototype, "decode");
    expect(() => safeMsgpackDecode(Buffer.from(hex, "hex"))).toThrow(/declares \d+ \w+ but only/);
    expect(decodeSpy).not.toHaveBeenCalled();
  });

  test.each([
    ["fixstr", "a3" + "6162"],
    ["str8", "d905" + "61626364"],
    ["str16", "da0100" + "61"],
    ["str32", "db00010000" + "61"],
    ["bin8", "c405" + "01020304"],
    ["bin16", "c50100" + "01"],
    ["bin32", "c600010000" + "01"],
    ["fixext4", "d601" + "010203"],
    ["ext8", "c70501" + "01020304"],
    ["ext16", "c8010001" + "01"],
    ["ext32", "c90001000001" + "01"],
    ["ext8 without type byte", "c700"]
  ])("rejects a %s whose length runs past the buffer", (_name, hex) => {
    const decodeSpy = jest.spyOn(msgpack.Decoder.prototype, "decode");
    expect(() => safeMsgpackDecode(Buffer.from(hex, "hex"))).toThrow(/Insufficient data/);
    expect(decodeSpy).not.toHaveBeenCalled();
  });

  test.each([
    ["empty input", ""],
    ["uint16 operand", "cd01"],
    ["float64 operand", "cb3ff00000"],
    ["array32 count", "dd0000"],
    ["str16 length", "da00"],
    ["missing last element", "92" + "01"],
    ["missing map value", "81" + "a161"]
  ])("rejects truncated input: %s", (_name, hex) => {
    expect(() => safeMsgpackDecode(Buffer.from(hex, "hex"))).toThrow(RangeError);
  });

  test("rejects the unused type byte and trailing bytes as decode does", () => {
    expect(() => safeMsgpackDecode(Buffer.from("c1", "hex"))).toThrow(msgpack.DecodeError);
    const twoObjects = Buffer.concat([msgpack.encode([1, 2]), msgpack.encode(3)]);
    expect(() => msgpack.decode(twoObjects)).toThrow(/Extra 1 of 4 byte/);
    expect(() => safeMsgpackDecode(twoObjects)).toThrow(/Extra 1 of 4 byte/);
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

  test("allows containers to depth 31 and rejects depth 32 before decoding", () => {
    const nest = (inner, levels, wrap) => {
      let v = inner;
      for (let i = 0; i < levels; i++) {
        v = wrap(v);
      }
      return v;
    };
    const decodeSpy = jest.spyOn(msgpack.Decoder.prototype, "decode");
    // 32 arrays around a scalar: the innermost array is at depth 31.
    const atLimit = nest(1, 32, (v) => [v]);
    expect(safeMsgpackDecode(msgpack.encode(atLimit))).toEqual(atLimit);
    const mapsAtLimit = nest("x", 32, (v) => ({ k: v }));
    expect(safeMsgpackDecode(msgpack.encode(mapsAtLimit))).toEqual(mapsAtLimit);
    decodeSpy.mockClear();

    for (const inner of [[], {}, new Date(0), new msgpack.ExtData(1, new Uint8Array(2))]) {
      const over = msgpack.encode(nest(inner, 32, (v) => [v]));
      expect(() => safeMsgpackDecode(over)).toThrow(/deeper than 32/);
    }
    // A deep chain of array headers is refused without the bytes to fill it.
    expect(() => safeMsgpackDecode(Buffer.alloc(100000, 0x91))).toThrow(/deeper than 32/);
    expect(decodeSpy).not.toHaveBeenCalled();
  });

  test("decodes real payloads identically to msgpack.decode", () => {
    const delta = {
      context: "vessels.urn:mrn:imo:mmsi:230099999",
      updates: [
        {
          $source: "n2k.115",
          source: { label: "n2k", type: "NMEA2000", pgn: 129025, src: "115" },
          timestamp: "2026-12-09T10:00:00.000Z",
          values: [
            { path: "navigation.position", value: { latitude: 60.1, longitude: 24.9 } },
            { path: "navigation.speedOverGround", value: 3.2 },
            { path: "navigation.courseOverGroundTrue", value: null },
            {
              path: "notifications.mob",
              value: { state: "alarm", method: ["visual", "sound"], message: "MOB" }
            }
          ],
          meta: [{ path: "navigation.speedOverGround", value: { units: "m/s" } }]
        }
      ]
    };
    const deltas = Array.from({ length: 20 }, (_, i) => ({
      ...delta,
      updates: [{ ...delta.updates[0], timestamp: new Date(1.7e12 + i).toISOString() }]
    }));
    const metaEnvelope = {
      v: 1,
      kind: "snapshot",
      seq: 3,
      entries: [
        {
          context: delta.context,
          path: "propulsion.main.temperature",
          meta: { units: "K", zones: [{ lower: 0, upper: 360, state: "warn" }] }
        }
      ]
    };
    const scalars = [
      0,
      127,
      -32,
      255,
      65535,
      2 ** 32 - 1,
      2 ** 53 - 1,
      -1,
      -129,
      -32769,
      -(2 ** 31) - 1,
      -(2 ** 53) + 1,
      1.5,
      -0.25,
      true,
      false,
      null,
      "",
      "x".repeat(31),
      "y".repeat(300),
      "z".repeat(70000),
      new Uint8Array(300),
      new Date(1.7e12)
    ];
    const payloads = [
      compression.encodeMsgpack(encodeCompactPayload(deltas)),
      compression.encodeMsgpack(deltas.map(encodeDelta)),
      compression.encodeMsgpack(deltas),
      compression.encodeMsgpack(metaEnvelope),
      msgpack.encode(scalars),
      msgpack.encode(Array.from({ length: 70000 }, (_, i) => i & 0x7f)),
      msgpack.encode(Object.fromEntries(Array.from({ length: 70000 }, (_, i) => [`k${i}`, i]))),
      msgpack.encode(new msgpack.ExtData(9, new Uint8Array(70000))),
      Buffer.from("ca3fc00000", "hex")
    ];
    for (const buf of payloads) {
      expect(safeMsgpackDecode(buf)).toEqual(msgpack.decode(buf));
    }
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
    ).rejects.toThrow(/declares 268435456 elements/);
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
