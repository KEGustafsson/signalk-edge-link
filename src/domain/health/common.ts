"use strict";

/** Pieces the sender and receiver rules of the link diagnosis share. */

import type {
  FindingSeverity,
  HealthCheck,
  HealthFinding,
  HealthLevel,
  LinkHealth
} from "../../shared/link-health";
import type { LinkSnapshot } from "./snapshot";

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
export const portText = (snap: Pick<LinkSnapshot, "port">): string =>
  snap.port === undefined ? "the UDP port" : `UDP port ${snap.port}`;

/** `from` names the sender when a server has more than one. */
export function lossFinding(loss: number, from?: string | null): HealthFinding {
  return {
    code: "packet-loss",
    severity: "attention",
    title: `Weak connection${from ? ` from ${from}` : ""}: ${Math.round(loss * 100)}% of packets get lost`,
    detail:
      "Lost packets are sent again, so data still arrives but later. On a very weak connection some of it can go missing.",
    steps: [
      "Move the antenna or modem, or switch to a better network if you can.",
      "Send less: fewer values, or less often."
    ]
  };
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
  role: LinkSnapshot["role"],
  okHeadline: string,
  states: CheckStates,
  findings: Array<HealthFinding | null>
): LinkHealth {
  const sorted = findings
    .filter((finding): finding is HealthFinding => finding !== null)
    .sort((a, b) => LEVEL_ORDER[b.severity] - LEVEL_ORDER[a.severity]);
  const top = sorted[0];
  const level: HealthLevel = !top || top.severity === "info" ? "ok" : top.severity;
  const labels = CHECK_LABELS[role];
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
