"use strict";

/**
 * Signal K Edge Link - packets that arrived lately
 *
 * METADATA and DATA are encrypted with a random IV, so a packet that equals an earlier
 * one is a copy.
 *
 * @module transport/reliability/recent-packets
 */

import { hash } from "node:crypto";

const MAX_REMEMBERED = 10_000;

const digestOf = (packet: Buffer): string => hash("sha256", packet, "base64");

export class RecentPackets {
  /** The label of each packet, by its digest. */
  private readonly packets = new Map<string, string>();
  /** The digest of the last packet with each label. */
  private readonly labels = new Map<string, string>();

  has(packet: Buffer): boolean {
    return this.packets.has(digestOf(packet));
  }

  labelOf(packet: Buffer): string | undefined {
    return this.packets.get(digestOf(packet));
  }

  /** Whether a packet with this label is among them. */
  hasLabel(label: string): boolean {
    return this.labels.has(label);
  }

  /** Remember an encrypted payload. Returns false if it has arrived before. */
  add(packet: Buffer, label = ""): boolean {
    const digest = digestOf(packet);
    if (this.packets.has(digest)) return false;
    this.packets.set(digest, label);
    this.labels.set(label, digest);
    if (this.packets.size > MAX_REMEMBERED) this.delete(this.packets.keys().next().value!);
    return true;
  }

  forget(packet: Buffer): void {
    this.delete(digestOf(packet));
  }

  private delete(digest: string): void {
    const label = this.packets.get(digest);
    if (label !== undefined && this.labels.get(label) === digest) this.labels.delete(label);
    this.packets.delete(digest);
  }
}
