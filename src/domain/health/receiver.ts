"use strict";

/** Diagnosis rules for the receiving side (server). */

import { CONTACT_LOST_MS, type HealthFinding, type LinkHealth } from "../../shared/link-health";
import { assemble, describeDuration, lossFinding, portText } from "./common";
import {
  DATA_STALE_MS,
  PACKET_LOSS_ATTENTION,
  type PeerSnapshot,
  type ReceiverSnapshot,
  type RefusalReason
} from "./snapshot";

type Explanation = Pick<HealthFinding, "code" | "title" | "detail" | "steps">;

function refusal(snap: ReceiverSnapshot, reason: RefusalReason): Explanation {
  switch (reason) {
    case "mode":
      return {
        code: "mode-mismatch",
        title: "The two ends use different modes",
        detail: snap.reliable
          ? "This side uses Advanced mode, and the sending side uses Basic mode."
          : "This side uses Basic mode, and the sending side uses Advanced mode.",
        steps: ["Set the same mode on both ends. Advanced is the better choice over the internet."]
      };
    case "version":
      return {
        code: "version-mismatch",
        title: "The sending side runs an older version",
        detail:
          "It uses a version of Edge Link before 5.0.0, so its packets are refused. Both ends need the same version.",
        steps: ["Update Edge Link on the sending side."]
      };
    case "key":
      return {
        code: "wrong-key",
        title: "Data arrives, but it cannot be unlocked",
        detail: snap.reliable
          ? `Packets reach ${portText(snap)}, but they were locked with a different key.`
          : `Packets reach ${portText(snap)}, but this key does not open them. They were locked with another key, or do not come from an Edge Link; Basic mode cannot tell.`,
        steps: [
          "Copy the encryption key from one end to the other again.",
          "Use the same mode (Basic or Advanced) and the same setting of Stretch 32-char ASCII Key on both ends."
        ]
      };
    case "format":
      return {
        code: "foreign-traffic",
        title: `Unknown packets arrive on ${portText(snap)}`,
        detail: "They do not come from an Edge Link with this key and are ignored.",
        steps: [
          "If your sender does not get through, check its encryption key and mode.",
          `Otherwise something else sends to ${portText(snap)}. That does no harm.`
        ]
      };
  }
}

/**
 * Traffic that reaches this side's port but cannot be used. The causes other
 * than `key` and `format` are only noted for packets made with this side's key.
 */
function refusalFinding(snap: ReceiverSnapshot, inContact: boolean): HealthFinding | null {
  const [reason] = snap.refusals;
  if (!reason) return null;
  const explanation = refusal(snap, reason);
  // Anything on the internet can send these, so they say nothing about the link.
  if (reason === "format") return { ...explanation, severity: "info" };
  // The sender that is in contact has the right key, mode and version, so these come from another.
  const accepting = snap.acceptedAgeMs !== null && snap.acceptedAgeMs < DATA_STALE_MS;
  if (accepting || inContact) {
    return {
      ...explanation,
      severity: "info",
      title: `Some packets are refused: ${lowerFirst(explanation.title)}`,
      steps: ["If all your senders get through, ignore this.", ...explanation.steps]
    };
  }
  // Nothing shows who sent a packet with another key.
  return { ...explanation, severity: reason === "key" ? "attention" : "down" };
}

const lowerFirst = (text: string): string => text.charAt(0).toLowerCase() + text.slice(1);

function silenceFinding(snap: ReceiverSnapshot): HealthFinding {
  if (snap.heardAgeMs === null) {
    return {
      code: "never-heard",
      severity: "idle",
      title: "Waiting for the first data",
      detail: `This side is ready and listens on ${portText(snap)}. Nothing has arrived yet.`,
      steps: [
        "Set up the sending side with this server's address, port and encryption key.",
        `If it sends over the internet, forward ${portText(snap)} to this server in the router and allow it in the firewall.`
      ]
    };
  }
  return {
    code: "contact-lost",
    severity: "attention",
    title: "The sending side has gone quiet",
    detail: `It was last heard ${describeDuration(snap.heardAgeMs)} ago.`,
    steps: [
      "Check that the sending Signal K server is on and has a network connection.",
      "Data resumes by itself when it comes back."
    ]
  };
}

function staleFinding({ dataAgeMs }: ReceiverSnapshot): HealthFinding | null {
  if (dataAgeMs !== null && dataAgeMs < DATA_STALE_MS) return null;
  return {
    code: "data-stale",
    severity: "idle",
    title: "Connected, but no new data arrives",
    detail:
      dataAgeMs === null
        ? "The sending side is in contact but has not sent any values yet. This is normal while its instruments are off."
        : `The last new value arrived ${describeDuration(dataAgeMs)} ago. This is normal while instruments are off.`,
    steps: []
  };
}

const isQuiet = (peer: PeerSnapshot): boolean => peer.lastHeardMs >= CONTACT_LOST_MS;

/** The sender with the most lost packets, if that is worth reporting. */
function peerLossFinding(peers: PeerSnapshot[]): HealthFinding | null {
  const live = peers.filter((peer) => !isQuiet(peer));
  const worst = live.reduce<PeerSnapshot | null>(
    (max, peer) => ((peer.packetLoss ?? 0) > (max?.packetLoss ?? 0) ? peer : max),
    null
  );
  return worst && (worst.packetLoss ?? 0) >= PACKET_LOSS_ATTENTION
    ? lossFinding(worst.packetLoss as number, live.length > 1 ? (worst.name ?? "one sender") : null)
    : null;
}

/** Senders that went quiet while others are in contact. Boats come and go, so this is no fault. */
function quietPeersFinding(peers: PeerSnapshot[]): HealthFinding | null {
  const quiet = peers.filter((peer) => isQuiet(peer) && peer.name !== null);
  if (quiet.length === 0) return null;
  const heard = quiet.map((p) => `${p.name}: ${describeDuration(p.lastHeardMs)} ago`).join(", ");
  return {
    code: "peers-quiet",
    severity: "info",
    title:
      quiet.length === 1
        ? `${quiet[0].name} has gone quiet`
        : `${quiet.length} senders have gone quiet`,
    detail: `Last heard ${heard}. Other senders are in contact.`,
    steps: []
  };
}

function rateLimitedFinding(count: number): HealthFinding | null {
  if (count === 0) return null;
  return {
    code: "rate-limited",
    severity: "info",
    title: `${count.toLocaleString("en-US")} packets were refused since the start`,
    detail: "They came in faster than this server accepts, from a sender or from somewhere else.",
    steps: ["If the number keeps growing, set your senders to send less often."]
  };
}

export function assessReceiver(snap: ReceiverSnapshot): LinkHealth {
  const inContact = snap.heardAgeMs !== null && snap.heardAgeMs < CONTACT_LOST_MS;
  const refused = refusalFinding(snap, inContact);
  if (refused?.severity === "down") {
    return assemble("receiver", "", { running: "pass", contact: "fail", data: "waiting" }, [
      refused
    ]);
  }
  if (!inContact) {
    const neverHeard = snap.heardAgeMs === null;
    const otherKey = refused?.severity === "attention";
    const contact = neverHeard && !otherKey ? "waiting" : "fail";
    return assemble("receiver", "", { running: "pass", contact, data: "waiting" }, [
      refused,
      // "Nothing has arrived yet" would contradict packets with another key.
      neverHeard && otherKey ? null : silenceFinding(snap)
    ]);
  }
  const stale = staleFinding(snap);
  return assemble(
    "receiver",
    "Receiving data",
    { running: "pass", contact: "pass", data: stale ? "waiting" : "pass" },
    [
      peerLossFinding(snap.peers),
      stale,
      refused,
      quietPeersFinding(snap.peers),
      rateLimitedFinding(snap.rateLimitedPackets)
    ]
  );
}
