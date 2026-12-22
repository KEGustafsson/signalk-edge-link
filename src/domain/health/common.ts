"use strict";

/** Pieces the sender and receiver rules of the link diagnosis share. */

import type {
  FindingSeverity,
  HealthCheck,
  HealthFinding,
  HealthLevel,
  LinkHealth
} from "../../shared/link-health";
import { PACKET_LOSS_ATTENTION, type LinkSnapshot } from "./snapshot";

const LEVEL_ORDER: Record<FindingSeverity, number> = { info: 0, idle: 1, attention: 2, down: 3 };

/** "45 seconds", "3 minutes", "2 hours", "4 days". */
export function describeDuration(ms: number): string {
  const units: Array<[number, string]> = [
    [86_400_000, "day"],
    [3_600_000, "hour"],
    [60_000, "minute"],
    [1_000, "second"]
  ];
  for (const [size, name] of units) {
    if (ms >= size) {
      const count = Math.floor(ms / size);
      return `${count} ${name}${count === 1 ? "" : "s"}`;
    }
  }
  return "a moment";
}

/** "UDP port 4446" */
export const portText = (snap: LinkSnapshot): string =>
  snap.port === undefined ? "the UDP port" : `UDP port ${snap.port}`;

function lossFinding(snap: LinkSnapshot): HealthFinding | null {
  if (snap.packetLoss === undefined || snap.packetLoss < PACKET_LOSS_ATTENTION) return null;
  return {
    code: "packet-loss",
    severity: "attention",
    title: `Weak connection: ${Math.round(snap.packetLoss * 100)}% of packets get lost`,
    detail:
      "Lost packets are sent again, so data still arrives but later. On a very weak connection some of it can go missing.",
    steps: [
      "Move the antenna or modem, or switch to a better network if you can.",
      "Send less: fewer values, or less often."
    ]
  };
}

const FLEET_FINDINGS: Record<string, Pick<HealthFinding, "code" | "title" | "detail" | "steps">> = {
  declined: {
    code: "fleet-off",
    title: "The server does not share other vessels",
    detail: "Your own data is still sent.",
    steps: ["Turn on fleet sharing for the receiving connection, or turn it off here."]
  },
  "not-offered": {
    code: "fleet-unanswered",
    title: "The server has not answered the request for other vessels",
    detail: "Your own data is still sent. This side asks again every minute.",
    steps: ["Update Edge Link on the receiving server to 4.4.0 or later."]
  }
};

/** Findings about a link that is otherwise in contact. */
export function secondaryFindings(snap: LinkSnapshot): HealthFinding[] {
  const out: HealthFinding[] = [];
  const loss = lossFinding(snap);
  if (loss) out.push(loss);
  const fleet = snap.role === "sender" && snap.fleetState && FLEET_FINDINGS[snap.fleetState];
  if (fleet) out.push({ ...fleet, severity: "attention" });
  if (snap.droppedUpdates > 0) {
    out.push({
      code: "updates-dropped",
      severity: "info",
      title: `${snap.droppedUpdates.toLocaleString("en-US")} updates were skipped since the start`,
      detail: "They arrived faster than they could be sent.",
      steps: ["If the number keeps growing, send fewer values or send them less often."]
    });
  }
  if (snap.rateLimitedPackets > 0) {
    out.push({
      code: "rate-limited",
      severity: "info",
      title: `${snap.rateLimitedPackets.toLocaleString("en-US")} packets were refused since the start`,
      detail: "A sender sent more packets per second than this server accepts.",
      steps: ["If the number keeps growing, set that sender to send less often."]
    });
  }
  return out;
}

const CHECK_LABELS = {
  sender: {
    running: "Running on this server",
    contact: "The other end answers",
    data: "Data is being sent"
  },
  receiver: {
    running: "Running on this server",
    contact: "The sending side is in contact",
    data: "Data is arriving"
  }
} as const;

type CheckStates = Record<HealthCheck["id"], HealthCheck["state"]>;

/** Order the findings and derive the level and headline from the most severe one. */
export function assemble(
  snap: LinkSnapshot,
  okHeadline: string,
  states: CheckStates,
  findings: HealthFinding[]
): LinkHealth {
  const sorted = [...findings].sort((a, b) => LEVEL_ORDER[b.severity] - LEVEL_ORDER[a.severity]);
  const top = sorted[0];
  const level: HealthLevel = !top || top.severity === "info" ? "ok" : top.severity;
  const labels = CHECK_LABELS[snap.role];
  return {
    level,
    headline: level === "ok" ? okHeadline : top.title,
    checks: (["running", "contact", "data"] as const).map((id) => ({
      id,
      label: labels[id],
      state: states[id]
    })),
    findings: sorted
  };
}
