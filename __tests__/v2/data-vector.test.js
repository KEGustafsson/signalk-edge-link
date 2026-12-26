"use strict";

/**
 * Authenticated DATA test vector from protocol-v3-spec §3 ("DATA test
 * vector"). The GCM output and the HMAC tag are recomputed here with
 * node:crypto, independently of the packet builder.
 */

const crypto = require("crypto");
const zlib = require("zlib");
const { PacketBuilder, PacketParser } = require("../../lib/packet");
const { decryptBinary } = require("../../lib/crypto");

const EPOCH = 3565158400123456;
const KEY_HEX = "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f";
const IV = Buffer.from("a0a1a2a3a4a5a6a7a8a9aaab", "hex");
const BROTLI = Buffer.from(
  "1b6600a02c0e6c1b49f61d415a08e291fce16a91ad99bdc5a2d3355d65765ac4e5a96f8ac8cde9e480fd3bfd01760ba84c8296dc028cab9d3cd8a75b892e49c1346267bb1e058aa7490736bb5e1da2a4b78b6b",
  "hex"
);
const PACKET =
  "534b030133000000640000007fb9e1a0a1a2a3a4a5a6a7a8a9aaabfd7e7c8d69c56ea42b939a925d72224f8c4d33813f2effa93edd13db1add2fc537df287567efbad9df613f35080c88510b99d094605cb1e37d86ac052d5ecc7180dee2d42ea06e47bde5c9a3d1d36e1e7a80c06ed6147d0ad89d8021ffeda10d0e05e6b1617f4452346acb5ad1d5b4b0890577";
const PLAINTEXT =
  '[{"context":"vessels.self","updates":[{"values":[{"path":"navigation.speedOverGround","value":3.5}]}]}]';

function gcm() {
  const cipher = crypto.createCipheriv("aes-256-gcm", Buffer.from(KEY_HEX, "hex"), IV);
  return Buffer.concat([IV, cipher.update(BROTLI), cipher.final(), cipher.getAuthTag()]);
}

describe("authenticated DATA test vector (spec §3)", () => {
  test("the spec documents this vector and the 59-byte overhead", () => {
    const spec = require("fs").readFileSync(
      require("path").join(__dirname, "../../docs/protocol-v3-spec.md"),
      "utf8"
    );
    expect(spec).toContain(PACKET);
    expect(spec).toContain(BROTLI.toString("hex"));
    expect(spec).toContain("= 59 bytes");
  });

  test("the Brotli stream decodes to the documented plaintext", () => {
    expect(zlib.brotliDecompressSync(BROTLI).toString()).toBe(PLAINTEXT);
  });

  test("the builder produces the documented bytes", () => {
    const builder = new PacketBuilder({
      protocolVersion: 3,
      secretKey: KEY_HEX,
      connectionEpoch: EPOCH,
      initialSequence: 100
    });
    const packet = builder.buildDataPacket(gcm(), { compressed: true, encrypted: true });
    expect(packet.toString("hex")).toBe(PACKET);
  });

  test("the trailing HMAC tag covers header bytes 0-12, the GCM output and the epoch", () => {
    const packet = Buffer.from(PACKET, "hex");
    const body = gcm();
    expect(packet.length).toBe(15 + body.length + 16);
    expect(packet.readUInt32BE(9)).toBe(body.length + 16);
    const epoch = Buffer.alloc(8);
    epoch.writeBigUInt64BE(BigInt(EPOCH));
    const tag = crypto
      .createHmac("sha256", Buffer.from(KEY_HEX, "hex"))
      .update(packet.subarray(0, 13))
      .update(body)
      .update(epoch)
      .digest()
      .subarray(0, 16);
    expect(packet.subarray(15 + body.length).equals(tag)).toBe(true);
  });

  test("the parser authenticates and the payload decrypts to the plaintext", () => {
    const parser = new PacketParser({ secretKey: KEY_HEX });
    const parsed = parser.parseHeader(Buffer.from(PACKET, "hex"), { epoch: EPOCH });
    expect(parsed.sequence).toBe(100);
    expect(parsed.flags).toMatchObject({ authenticatedHeader: true, epochBoundAuth: true });
    const decrypted = decryptBinary(parsed.payload, KEY_HEX);
    expect(zlib.brotliDecompressSync(decrypted).toString()).toBe(PLAINTEXT);
  });
});
