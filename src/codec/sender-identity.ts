"use strict";

/**
 * Signal K Edge Link — which boat a client is on, carried in HELLO.
 *
 * A connection id does not tell: boats that joined with the same pairing code
 * share one. HELLO is authenticated but not encrypted, so the vessel and its
 * name are AES-256-GCM encrypted with the link key before they go into the
 * HELLO `vessel` field. See the HELLO section of
 * docs/protocol-v3-spec.md.
 *
 * @module codec/sender-identity
 */

import { decryptBinary, encryptBinary } from "./crypto";

export interface SenderIdentity {
  /** The client's own context, e.g. `vessels.urn:mrn:imo:mmsi:230123456`. */
  context: string;
  /** The vessel's name; absent when Signal K does not know one. */
  name?: string;
}

interface CryptoOptions {
  stretchAsciiKey?: boolean;
}

/** Bytes in the JSON, so that whatever is encoded also fits the field. */
const MAX_CONTEXT_BYTES = 256;
/** Characters. */
const MAX_NAME_LENGTH = 64;
const MAX_FIELD_LENGTH = 1024;

const isContext = (value: unknown): value is string =>
  typeof value === "string" &&
  value.startsWith("vessels.") &&
  value !== "vessels.self" &&
  Buffer.byteLength(JSON.stringify(value)) <= MAX_CONTEXT_BYTES;

/** A name to show: on one line, without control characters, and not too long. */
function cleanName(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const name = value.replace(/\p{Cc}+/gu, " ").trim();
  return Array.from(name).slice(0, MAX_NAME_LENGTH).join("") || undefined;
}

/** Encrypt an identity for the HELLO `vessel` field (base64), or null when there is none to send. */
export function encodeSenderIdentity(
  context: string | null,
  name: unknown,
  secretKey: string,
  options: CryptoOptions = {}
): string | null {
  if (!isContext(context)) return null;
  const identity: SenderIdentity = { context, name: cleanName(name) };
  return encryptBinary(Buffer.from(JSON.stringify(identity)), secretKey, options).toString(
    "base64"
  );
}

/** Decrypt and validate a HELLO `vessel` field; null for anything unusable. */
export function decodeSenderIdentity(
  field: unknown,
  secretKey: string,
  options: CryptoOptions = {}
): SenderIdentity | null {
  if (typeof field !== "string" || field === "" || field.length > MAX_FIELD_LENGTH) return null;
  try {
    const plaintext = decryptBinary(Buffer.from(field, "base64"), secretKey, options);
    const body = JSON.parse(plaintext.toString("utf8")) as Partial<SenderIdentity> | null;
    return isContext(body?.context) ? { context: body.context, name: cleanName(body.name) } : null;
  } catch {
    return null;
  }
}
