import { decodePairingCode, encodePairingCode } from "../../../src/webapp/setup/pairingCode";

const CONNECTION = {
  serverType: "client" as const,
  name: "Äiti – Åland 🚤",
  udpAddress: "shore.example.com",
  udpPort: 4446,
  secretKey: "a".repeat(43) + "=",
  stretchAsciiKey: undefined
};
const CODE = encodePairingCode(CONNECTION);

test("a code brings the settings to the other end, also through a mail or chat program", () => {
  expect(CODE).toMatch(/^EL1[A-Za-z0-9+/]+=+$/);
  expect(decodePairingCode(CODE)).toEqual(CONNECTION);
  const quoted = `Hello!\n> ${CODE.slice(0, 70)}\n> \u200b${CODE.slice(70)}\n`;
  expect(decodePairingCode(quoted)).toEqual(CONNECTION);
  expect(decodePairingCode(`EL1 = here is the EL1 code: ${CODE}`)).toEqual(CONNECTION);
  const spaces = { ...CONNECTION, secretKey: "7 small boats sail at 06:30, OK?" };
  expect(decodePairingCode(encodePairingCode(spaces))).toEqual(spaces);
  // Its end is clear at every length, and an "EL1" in the middle is no start.
  for (const name of ["D/PC", "AD/PC", "ABD/PC"]) {
    const text = `${encodePairingCode({ ...CONNECTION, name })}\nRegards, Karl`;
    expect(decodePairingCode(text)).toEqual({ ...CONNECTION, name });
  }
});

test("a part of a code is no code", () => {
  // Whoever pastes the whole code behind a part has it all.
  expect(decodePairingCode(CODE.slice(0, 60) + CODE)).toEqual(CONNECTION);
  // The end only separates it from text that follows.
  const needed = CODE.replace(/=+$/, "");
  expect(decodePairingCode(needed)).toEqual(CONNECTION);
  for (let end = 0; end < needed.length; end++) {
    expect(decodePairingCode(CODE.slice(0, end))).toBeNull();
  }
});

test("a code brings nothing but the settings that both ends must agree on", () => {
  const other = { ...CONNECTION, connectionId: "x", bonding: { enabled: true } };
  expect(decodePairingCode(encodePairingCode(other))).toEqual(CONNECTION);
});

test("a long text without a code takes no time", () => {
  const start = performance.now();
  expect(decodePairingCode("EL1eyJ".repeat(30_000))).toBeNull();
  expect(performance.now() - start).toBeLessThan(1000);
});

test.each([
  ["nothing", ""],
  ["another text", "hello"],
  ["no settings", `EL1${btoa("null")}`],
  ["settings of no end", encodePairingCode({ ...CONNECTION, serverType: undefined })],
  ["the mark for a stored key", encodePairingCode({ ...CONNECTION, secretKey: "[redacted]" })]
])("%s is no code", (_name, text) => {
  expect(decodePairingCode(text)).toBeNull();
});
