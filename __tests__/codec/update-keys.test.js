"use strict";

const { encodeDelta, decodeDelta } = require("../../lib/pathDictionary");
const { deltaBuffer } = require("../../lib/pipeline-utils");

describe("path dictionary transform writes only defined update keys", () => {
  test("no source/timestamp/$source keys appear when absent", () => {
    const input = {
      context: "vessels.self",
      updates: [{ values: [{ path: "navigation.speedOverGround", value: 1 }] }]
    };
    for (const out of [encodeDelta(input), decodeDelta(input)]) {
      expect(Object.keys(out.updates[0])).toEqual(["values"]);
    }
    const full = {
      context: "vessels.self",
      updates: [
        {
          source: { label: "n2k-gateway", src: "3" },
          $source: "n2k-gateway.3",
          timestamp: "2026-01-01T00:00:00.000Z",
          values: [{ path: "navigation.speedOverGround", value: 1 }]
        }
      ]
    };
    expect(Object.keys(encodeDelta(full).updates[0])).toEqual([
      "source",
      "timestamp",
      "$source",
      "values"
    ]);
  });

  test("msgpack omits undefined keys like JSON does", () => {
    const withUndefined = { context: "vessels.self", updates: [{ source: undefined, values: [] }] };
    const msgpack = deltaBuffer(withUndefined, true);
    const plain = deltaBuffer({ context: "vessels.self", updates: [{ values: [] }] }, true);
    expect(msgpack.equals(plain)).toBe(true);
  });
});
