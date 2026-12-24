"use strict";

/**
 * Turns one connection's runtime state into a diagnosis: is it working, how
 * far does it get, and what should the operator do.
 *
 * Pure: the caller supplies a {@link LinkSnapshot} with ages already computed,
 * so every rule can be tested without sockets or clocks.
 *
 * Most counters only grow, so a fault that was fixed hours ago still shows in
 * them. Rules that raise the level look at what happens now; lifetime counters
 * only add `info` findings.
 *
 * @module domain/health/link-health
 */

import type { HealthFinding, LinkHealth } from "../../shared/link-health";
import { assemble, portText } from "./common";
import { assessReceiver } from "./receiver";
import { assessSender } from "./sender";
import type { LinkSnapshot } from "./snapshot";

function faultSteps(snap: LinkSnapshot, fault: string): string[] {
  if (/already in use|EADDRINUSE/i.test(fault)) {
    return [
      `Another connection or program on this computer already uses ${portText(snap)}. Stop it, or choose a different port here and on the sending side.`
    ];
  }
  if (/permission denied|EACCES/i.test(fault)) {
    return [
      `This computer does not let Signal K use ${portText(snap)}. Choose a different port here and on the sending side.`
    ];
  }
  if (/subscri/i.test(fault)) {
    return ["Check what this connection is set to send, then save it again."];
  }
  return [
    "If this message stays, check the connection's settings and the Signal K server log for the cause."
  ];
}

function faultFinding(snap: LinkSnapshot, fault: string): HealthFinding {
  return {
    code: "not-running",
    severity: "down",
    title: "This connection is not running",
    detail: fault,
    steps: faultSteps(snap, fault)
  };
}

/** Diagnose one connection. */
export function assessLinkHealth(snap: LinkSnapshot): LinkHealth {
  if (snap.fault !== null) {
    return assemble(snap.role, "", { running: "fail", contact: "waiting", data: "waiting" }, [
      faultFinding(snap, snap.fault)
    ]);
  }
  return snap.role === "sender" ? assessSender(snap) : assessReceiver(snap);
}
