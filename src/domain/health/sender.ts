"use strict";

/** Diagnosis rules for the sending side (client). */

import type { HealthCheck, HealthFinding, LinkHealth } from "../../shared/link-health";
import { assemble, describeDuration, portText, secondaryFindings } from "./common";
import { DATA_STALE_MS, STARTUP_GRACE_MS, type LinkSnapshot } from "./snapshot";

/** Why a sender gets no usable reply. */
function noReplyFinding(snap: LinkSnapshot): HealthFinding {
  const target = snap.address ? `${snap.address}, ${portText(snap)}` : portText(snap);
  if (snap.unreadableReplies > 0) {
    return {
      code: "reply-unreadable",
      severity: "down",
      title: "The other end answers, but its replies cannot be verified",
      detail: `Replies arrive from ${target}, but they do not match this side's encryption or security settings.`,
      steps: [
        "Use the same encryption key on both ends.",
        "Set the advanced security options the same way on both ends."
      ]
    };
  }
  if (snap.rejectedReplies > 0) {
    return {
      code: "reply-address",
      severity: "down",
      title: "Replies come from an unexpected address",
      detail: `This side sends to ${target}, but the replies come from somewhere else and are ignored for safety.`,
      steps: [
        "Set the server address to the one the receiving side answers from.",
        "If you use a host name, check that it points to that address."
      ]
    };
  }
  return {
    code: "no-reply",
    severity: "down",
    title: "No answer from the other end",
    detail: `This side sends to ${target}, but nothing has come back yet.`,
    steps: [
      `Check that the receiving Signal K server is on and has an Edge Link connection that receives on ${portText(snap)}.`,
      `Forward ${portText(snap)} to that server in its router, and allow it in its firewall.`,
      "Use the same encryption key and the same mode (Basic or Advanced) on both ends."
    ]
  };
}

function senderContact(snap: LinkSnapshot): HealthFinding | null {
  if (!snap.reliable) {
    return {
      code: "unconfirmed",
      severity: "info",
      title: "Basic mode cannot confirm delivery",
      detail:
        "In Basic mode the receiving side never answers, so this side cannot tell whether data arrives.",
      steps: [
        "Check the receiving side, or switch both ends to Advanced mode to see delivery, delay and losses here."
      ]
    };
  }
  switch (snap.linkState) {
    case "silent":
      return {
        code: "contact-lost",
        severity: "down",
        title: "The other end stopped answering",
        detail:
          snap.lastAckAgeMs === undefined
            ? "It answered before, but not any more."
            : `The last answer came ${describeDuration(snap.lastAckAgeMs)} ago.`,
        steps: [
          "Check the network connection on both ends.",
          "Check that the receiving Signal K server is still running.",
          "The link resumes by itself when the other end answers again."
        ]
      };
    case "partial":
      return {
        code: "one-link",
        severity: "attention",
        title: "Running on one link only",
        detail: "The second link used for bonding is not available, so there is no backup.",
        steps: ["Check the network interface and address set for the second link."]
      };
    case "connected":
      return null;
    default:
      return snap.uptimeMs < STARTUP_GRACE_MS
        ? {
            code: "connecting",
            severity: "idle",
            title: "Connecting to the other end",
            detail: "Waiting for the first answer.",
            steps: []
          }
        : noReplyFinding(snap);
  }
}

function senderData(snap: LinkSnapshot): HealthFinding | null {
  if (snap.dataAgeMs === null) {
    return snap.uptimeMs < STARTUP_GRACE_MS
      ? {
          code: "collecting",
          severity: "idle",
          title: "Waiting for data to send",
          detail: "This connection has just started.",
          steps: []
        }
      : {
          code: "nothing-to-send",
          severity: "attention",
          title: "There is no data to send",
          detail: "This Signal K server has produced nothing that this connection is set to send.",
          steps: [
            "Open Data Browser in the Signal K admin page and check that values are arriving.",
            "Check what this connection is set to send."
          ]
        };
  }
  if (snap.dataAgeMs >= DATA_STALE_MS) {
    return {
      code: "data-stale",
      severity: "idle",
      title: "No new data to send",
      detail: `The last new value was sent ${describeDuration(snap.dataAgeMs)} ago. This is normal while instruments are off.`,
      steps: []
    };
  }
  return null;
}

const stateOf = (finding: HealthFinding | null): HealthCheck["state"] =>
  !finding || finding.severity === "attention"
    ? "pass"
    : finding.severity === "down"
      ? "fail"
      : "waiting";

export function assessSender(snap: LinkSnapshot): LinkHealth {
  const contact = senderContact(snap);
  const data = senderData(snap);
  const contactState = snap.reliable ? stateOf(contact) : "unknown";
  // While the other end does not answer, nothing about the data matters yet.
  if (contactState === "fail" || contactState === "waiting") {
    return assemble(
      snap,
      "",
      { running: "pass", contact: contactState, data: "waiting" },
      contact ? [contact] : []
    );
  }
  return assemble(
    snap,
    snap.reliable ? "Sending data" : "Sending data, delivery not confirmed",
    { running: "pass", contact: contactState, data: data ? "waiting" : "pass" },
    [contact, data, ...secondaryFindings(snap)].filter((f): f is HealthFinding => f !== null)
  );
}
