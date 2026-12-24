"use strict";

const { encryptBinary } = require("../../lib/crypto");
const { decodeSenderIdentity, encodeSenderIdentity } = require("../../lib/codec/sender-identity");

const KEY = "12345678901234567890123456789012";
const CONTEXT = "vessels.urn:mrn:imo:mmsi:230000011";
const raw = (body) => encryptBinary(Buffer.from(JSON.stringify(body)), KEY).toString("base64");

test.each([
  ["Aurora", "Aurora"],
  ["Åkerö ⛵", "Åkerö ⛵"],
  ["  two\nlines\u0007 ", "two lines"],
  ["⛵".repeat(100), "⛵".repeat(64)],
  ["", undefined],
  [undefined, undefined],
  [{ value: "x" }, undefined]
])("name %j arrives as %j", (name, expected) => {
  const field = encodeSenderIdentity(CONTEXT, name, KEY);
  expect(field.length).toBeLessThan(1024);
  expect(decodeSenderIdentity(field, KEY)).toEqual({ context: CONTEXT, name: expected });
});

test("the field does not show the vessel to anyone without the key", () => {
  const field = encodeSenderIdentity(CONTEXT, "Aurora", KEY);
  expect(Buffer.from(field, "base64").toString("latin1")).not.toMatch(/Aurora|230000011/);
  expect(decodeSenderIdentity(field, `x${KEY.slice(1)}`)).toBeNull();
});

test("whatever is sent can also be read, also in a script of several bytes a character", () => {
  const longest = `vessels.${"船".repeat(82)}`;
  const field = encodeSenderIdentity(longest, "⛵".repeat(64), KEY);
  expect(decodeSenderIdentity(field, KEY)).toEqual({
    context: longest,
    name: "⛵".repeat(64)
  });
  expect(encodeSenderIdentity(`${longest}船`, "Aurora", KEY)).toBeNull();
});

test.each([null, "vessels.self", "aircraft.x", `vessels.${"x".repeat(256)}`])(
  "context %j is not sent",
  (context) => {
    expect(encodeSenderIdentity(context, "Aurora", KEY)).toBeNull();
  }
);

test.each([
  ["nothing", undefined],
  ["an empty field", ""],
  ["another type", 5],
  ["no base64", "%%%"],
  ["too much", "A".repeat(1025)],
  ["no object", raw(null)],
  ["no context", raw({ name: "Aurora" })],
  ["the reader's own context", raw({ context: "vessels.self" })]
])("%s is ignored", (_what, field) => {
  expect(decodeSenderIdentity(field, KEY)).toBeNull();
});

test("a received name is cleaned again, whatever the sender did", () => {
  const field = raw({ context: CONTEXT, name: "a\u0000b" });
  expect(decodeSenderIdentity(field, KEY)).toEqual({ context: CONTEXT, name: "a b" });
});
