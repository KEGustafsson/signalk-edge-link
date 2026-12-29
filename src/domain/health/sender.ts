"use strict";

/** Diagnosis rules for the sending side (client). */

import type { HealthCheck, HealthFinding, LinkHealth } from "../../shared/link-health";
import { assemble, describeDuration, lossFinding, portText } from "./common";
import {
  DATA_STALE_MS,
  PACKET_LOSS_ATTENTION,
  STARTUP_GRACE_MS,
  type SenderSnapshot
} from "./snapshot";

const target = (snap: SenderSnapshot): string =>
  snap.address ? `${snap.address}, ${portText(snap)}` : portText(snap);

/** Nothing leaves this computer. */
function cannotSend(snap: SenderSnapshot, error: string): HealthFinding {
  const base = { code: "cannot-send", severity: "down" as const };
  if (/ENOTFOUND|EAI_AGAIN/.test(error)) {
    return {
      ...base,
      title: "The server's address cannot be found",
      detail: `This side looks up ${snap.address ?? "the server's address"} and gets no answer, so nothing is sent.`,
      steps: [
        "Check the spelling of the server address.",
        "Check that this server has a working network connection."
      ]
    };
  }
  if (/ENETUNREACH|EHOSTUNREACH|ENETDOWN|EADDRNOTAVAIL/.test(error)) {
    return {
      ...base,
      title: "This server has no network connection to the other end",
      detail: `There is no way to reach ${target(snap)} from here at the moment.`,
      steps: [
        "Check the network connection of this server.",
        "Sending resumes by itself when the network is back."
      ]
    };
  }
  return {
    ...base,
    title: "This server cannot send",
    detail: error,
    steps: ["Check the server address and the network connection of this server."]
  };
}

/** Replies arrive, but this side cannot use them. */
function unusableReplies(snap: SenderSnapshot): HealthFinding | null {
  if (snap.oldReplies) {
    return {
      code: "version-mismatch",
      severity: "down",
      title: "The other end runs an older version",
      detail: `Replies arrive from ${target(snap)}, but from a version of Edge Link before 5.0.0. Both ends need the same version.`,
      steps: ["Update Edge Link on the receiving side."]
    };
  }
  if (snap.unreadableReplies) {
    return {
      code: "reply-unreadable",
      severity: "down",
      title: "The other end answers, but its replies cannot be verified",
      detail: `Replies arrive from ${target(snap)}, but this side's key does not fit them.`,
      steps: [
        "Use the same encryption key on both ends.",
        "Set the option Stretch 32-char ASCII Key the same way on both ends."
      ]
    };
  }
  if (snap.foreignReplies) {
    return {
      code: "reply-address",
      severity: "down",
      title: "Replies come from an unexpected address",
      detail: `This side sends to ${target(snap)}, but the replies come from somewhere else and are ignored for safety.`,
      steps: [
        "Set the server address to the one the receiving side answers from.",
        "If you use a host name, check that it points to that address."
      ]
    };
  }
  return null;
}

function noReply(snap: SenderSnapshot): HealthFinding {
  return {
    code: "no-reply",
    severity: "down",
    title: "No answer from the other end",
    detail: `This side sends to ${target(snap)}, but nothing has come back yet.`,
    steps: [
      `Check that the receiving Signal K server is on and has an Edge Link connection that receives on ${portText(snap)}.`,
      `Forward ${portText(snap)} to that server in its router, and allow it in its firewall.`,
      "Use the same encryption key and the same mode (Basic or Advanced) on both ends."
    ]
  };
}

const CONNECTING: HealthFinding = {
  code: "connecting",
  severity: "idle",
  title: "Connecting to the other end",
  detail: "Waiting for the first answer.",
  steps: []
};

const UNCONFIRMED: HealthFinding = {
  code: "unconfirmed",
  severity: "info",
  title: "Basic mode cannot confirm delivery",
  detail:
    "In Basic mode the receiving side never answers, so this side cannot tell whether data arrives.",
  steps: [
    "Check the receiving side, or switch both ends to Advanced mode to see delivery, delay and losses here."
  ]
};

/** What stands between this side and an acknowledged delivery, or null. */
function contactFinding(snap: SenderSnapshot): HealthFinding | null {
  switch (snap.linkState) {
    case "connected":
    case "partial":
      return null;
    case "connecting":
      return CONNECTING;
    case "unacknowledged":
      return (
        unusableReplies(snap) ?? {
          code: "data-unacknowledged",
          severity: "down",
          title: "The other end answers, but confirms no data",
          detail:
            "The two ends reach each other, but none of the data sent has been acknowledged yet. The network loses most packets, or only lets small ones through.",
          steps: [
            "Check the connection on both ends.",
            "If a VPN or tunnel is in between, make sure that it lets UDP packets of 1400 bytes through."
          ]
        }
      );
    case "silent":
      return (
        unusableReplies(snap) ?? {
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
        }
      );
    default:
      return snap.uptimeMs < STARTUP_GRACE_MS
        ? CONNECTING
        : (unusableReplies(snap) ?? noReply(snap));
  }
}

/**
 * Send errors matter while nothing gets through. An acknowledgement since the
 * first of the repeated errors means that only some packets fail to leave. A
 * Basic sender has no acknowledgements, but counts a value only once it is sent.
 */
function sendFailureFinding(snap: SenderSnapshot): HealthFinding | null {
  const { sendFailure } = snap;
  if (!sendFailure) return null;
  const throughAgeMs = snap.reliable ? snap.lastAckAgeMs : snap.dataAgeMs;
  const gotThrough = typeof throughAgeMs === "number" && throughAgeMs < sendFailure.sinceMs;
  return gotThrough ? null : cannotSend(snap, sendFailure.error);
}

function bondingFinding({ bonding }: SenderSnapshot): HealthFinding | null {
  if (!bonding) return null;
  if (bonding.error !== null) {
    return {
      code: "one-link",
      severity: "attention",
      title: "Running on one link only",
      detail: `Bonding cannot start: ${bonding.error}. There is no backup until it does.`,
      steps: ["Check the network interface and address set for each link."]
    };
  }
  const down = bonding.down.filter((link) => link !== bonding.active);
  if (down.length === 0) return null;
  return {
    code: "one-link",
    severity: "attention",
    title: `The ${down.join(" and ")} link is down`,
    detail: `Data goes over the ${bonding.active} link. There is nothing to fall back on until the other one returns.`,
    steps: [`Check the network that the ${down.join(" and ")} link uses.`]
  };
}

function dataFinding(snap: SenderSnapshot): HealthFinding | null {
  if (snap.dataAgeMs === null) {
    return {
      code: "nothing-to-send",
      severity: "idle",
      title: "There is no data to send yet",
      detail: "This Signal K server has produced nothing that this connection is set to send.",
      steps:
        snap.uptimeMs < STARTUP_GRACE_MS
          ? []
          : [
              "This is normal while instruments are off. If they are on, open Data Browser in the Signal K admin page and check that values are arriving.",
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

const FLEET_FINDINGS: Record<string, HealthFinding> = {
  declined: {
    code: "fleet-off",
    severity: "attention",
    title: "The server does not share other vessels",
    detail: "Your own data is still sent. This side asks again every five minutes.",
    steps: [
      "On the other Signal K server, turn on fleet sharing for the connection that receives from here. Or turn it off here.",
      "If it is on there already, check that the two servers do not have the same MMSI or UUID."
    ]
  },
  "not-offered": {
    code: "fleet-unanswered",
    severity: "attention",
    title: "The server has not answered the request for other vessels",
    detail: "Your own data is still sent. This side asks again every minute.",
    steps: [
      "On the receiving server, check that Signal K knows its own vessel: set its MMSI or UUID.",
      "Check that no other connection sends for this vessel."
    ]
  }
};

function droppedFinding(count: number): HealthFinding | null {
  if (count === 0) return null;
  return {
    code: "updates-dropped",
    severity: "info",
    title: `${count.toLocaleString("en-US")} updates were not sent since the start`,
    detail: "They arrived while this side could not send, or faster than it could send them.",
    steps: [
      "If the number grows while the connection works, send fewer values or send them less often."
    ]
  };
}

function contactStates({
  code,
  severity
}: HealthFinding): Record<HealthCheck["id"], HealthCheck["state"]> {
  // The other end does answer here; what fails is the data.
  if (code === "data-unacknowledged") return { running: "pass", contact: "pass", data: "fail" };
  return {
    running: "pass",
    contact: severity === "down" ? "fail" : "waiting",
    data: "waiting"
  };
}

export function assessSender(snap: SenderSnapshot): LinkHealth {
  const contact = sendFailureFinding(snap) ?? (snap.reliable ? contactFinding(snap) : null);
  if (contact) {
    // While the other end does not answer, nothing about the data matters yet.
    return assemble("sender", "", contactStates(contact), [contact]);
  }
  const data = dataFinding(snap);
  return assemble(
    "sender",
    snap.reliable ? "Sending data" : "Sending data, delivery not confirmed",
    {
      running: "pass",
      contact: snap.reliable ? "pass" : "unknown",
      data: data ? "waiting" : "pass"
    },
    [
      bondingFinding(snap),
      snap.packetLoss !== undefined && snap.packetLoss >= PACKET_LOSS_ATTENTION
        ? lossFinding(snap.packetLoss)
        : null,
      data,
      (snap.fleetState && FLEET_FINDINGS[snap.fleetState]) || null,
      snap.reliable ? null : UNCONFIRMED,
      droppedFinding(snap.droppedUpdates)
    ]
  );
}
