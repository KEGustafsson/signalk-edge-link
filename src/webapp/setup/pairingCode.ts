import type { Connection } from "./connections";

/**
 * A pairing code is the settings for the other end of a connection in one line of text: `EL1`,
 * their JSON in base64, and `=`. The digit changes when an older version would misread a newer code.
 * It contains the encryption key: whoever has it can join the connection.
 */
export function encodePairingCode(connection: Connection): string {
  const bytes = new TextEncoder().encode(JSON.stringify(connection));
  return `EL1${btoa(String.fromCharCode(...bytes))}=`;
}

/** The settings in a pasted text, or null when it has no complete code. */
export function decodePairingCode(text: string): Connection | null {
  // Mail and chat programs break the line, quote it, and add invisible characters. `eyJ` is `{"`.
  const [, code] = /EL1(eyJ[^=]*)/.exec(text.replace(/[^A-Za-z0-9+/=]/g, "")) ?? [];
  try {
    const bytes = Uint8Array.from(atob(code), (char) => char.charCodeAt(0));
    // Only these: anybody can write a code. The server checks the values when it stores them.
    const { serverType, name, udpAddress, udpPort, secretKey, stretchAsciiKey } = JSON.parse(
      new TextDecoder().decode(bytes)
    );
    // No key is shorter. The server would replace `[redacted]` by a key that it has stored.
    if (!["server", "client"].includes(serverType) || !/^\S{32}/.test(secretKey)) return null;
    return { serverType, name, udpAddress, udpPort, secretKey, stretchAsciiKey };
  } catch {
    return null;
  }
}
