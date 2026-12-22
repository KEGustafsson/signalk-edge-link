"use strict";

/** Diagnosis rules for the receiving side (server). */

import {
  CONTACT_LOST_MS,
  type FindingSeverity,
  type HealthFinding,
  type LinkHealth
} from "../../shared/link-health";
import { assemble, describeDuration, portText, secondaryFindings } from "./common";
import { DATA_STALE_MS, UNUSABLE_PACKETS_MIN, type LinkSnapshot } from "./snapshot";

const isSecurityMismatch = (message: string): boolean => /epoch-bound/i.test(message);

/** Traffic that reaches a receiver's port but cannot be used. */
function unusableTraffic(snap: LinkSnapshot, dataFlows: boolean): HealthFinding | null {
  const locked = snap.recentErrors.filter((e) => e.category === "encryption");
  // With good data arriving, unusable packets are someone else's: a second
  // sender with another key, or stray internet traffic.
  const severity: FindingSeverity = dataFlows ? "info" : "down";
  const enough = (count: number): boolean => count >= (dataFlows ? 1 : UNUSABLE_PACKETS_MIN);
  if (locked.length > 0 && !enough(locked.length)) return null;
  if (locked.some((e) => isSecurityMismatch(e.message))) {
    return {
      code: "security-mismatch",
      severity,
      title: "The two ends use different security options",
      detail:
        "This side requires epoch-bound authentication, and packets arrive without it, so they are refused.",
      steps: ["Set the epoch-bound authentication option the same way on both ends."]
    };
  }
  if (locked.length > 0) {
    return {
      code: "wrong-key",
      severity,
      title: dataFlows
        ? "Some packets cannot be unlocked"
        : "Data arrives, but it cannot be unlocked",
      detail: `Packets reach ${portText(snap)}, but they were locked with a different key or security setting.`,
      steps: [
        "Copy the encryption key from one end to the other again.",
        "Use the same mode (Basic or Advanced) and the same advanced security options on both ends."
      ]
    };
  }
  const foreign = snap.recentErrors.filter((e) => /packet error/i.test(e.message));
  if (!dataFlows && enough(foreign.length)) {
    return {
      code: "foreign-traffic",
      severity: "down",
      title: "Packets arrive, but not from a matching Edge Link",
      detail: `Something sends to ${portText(snap)} in a format this side does not understand.`,
      steps: [
        "Use the same mode (Basic or Advanced) on both ends.",
        `Check that nothing else sends to ${portText(snap)}.`
      ]
    };
  }
  return null;
}

function receiverSilence(snap: LinkSnapshot): HealthFinding {
  if (snap.packetsReceived === 0) {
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
  const age = snap.peerAgeMs ?? snap.dataAgeMs;
  return {
    code: "contact-lost",
    severity: "attention",
    title: "The sending side has gone quiet",
    detail:
      age === null || age === undefined
        ? "It sent data before, but not any more."
        : `It was last heard ${describeDuration(age)} ago.`,
    steps: [
      "Check that the sending Signal K server is on and has a network connection.",
      "Data resumes by itself when it comes back."
    ]
  };
}

/** Whether any sender is currently in contact with this receiver. */
function receiverInContact({ peerAgeMs }: LinkSnapshot): boolean {
  return peerAgeMs !== null && peerAgeMs !== undefined && peerAgeMs < CONTACT_LOST_MS;
}

export function assessReceiver(snap: LinkSnapshot): LinkHealth {
  const inContact = receiverInContact(snap);
  const dataFlows = snap.dataAgeMs !== null && snap.dataAgeMs < DATA_STALE_MS;
  const unusable = unusableTraffic(snap, dataFlows || inContact);
  if (!inContact) {
    const silence = unusable?.severity === "down" ? unusable : receiverSilence(snap);
    return assemble(
      snap,
      "",
      {
        running: "pass",
        contact: silence.severity === "idle" ? "waiting" : "fail",
        data: "waiting"
      },
      [silence]
    );
  }
  const stale: HealthFinding | null = dataFlows
    ? null
    : {
        code: "data-stale",
        severity: "idle",
        title: "Connected, but no new data arrives",
        detail:
          snap.dataAgeMs === null
            ? "The sending side is in contact but has not sent any values yet."
            : `The last new value arrived ${describeDuration(snap.dataAgeMs)} ago. This is normal while instruments are off.`,
        steps: []
      };
  return assemble(
    snap,
    "Receiving data",
    { running: "pass", contact: "pass", data: dataFlows ? "pass" : "waiting" },
    [unusable, stale, ...secondaryFindings(snap)].filter((f): f is HealthFinding => f !== null)
  );
}
