"use strict";

/**
 * Turns one connection's runtime state into a diagnosis: is it working, how
 * far does it get, and what should the operator do.
 *
 * Pure: the caller supplies a {@link LinkSnapshot} with ages already computed,
 * so every rule can be tested without sockets or clocks.
 *
 * Most counters behind this only ever grow, so a fault that was fixed hours ago
 * still shows in them. Rules that raise the level therefore look at recent
 * errors or at the current state; lifetime counters only add `info` findings or
 * explain a failure that is happening now.
 *
 * @module domain/health/link-health
 */

import type { HealthFinding, LinkHealth } from "../../shared/link-health";
import { assemble, portText } from "./common";
import { assessReceiver } from "./receiver";
import { assessSender } from "./sender";
import type { LinkSnapshot } from "./snapshot";

function faultFinding(snap: LinkSnapshot, fault: string): HealthFinding {
  const steps = /already in use/i.test(fault)
    ? [
        `Another connection or program on this computer already uses ${portText(snap)}. Stop it, or choose a different port here and on the sending side.`
      ]
    : /permission denied/i.test(fault)
      ? ["Choose a UDP port of 1024 or higher here and on the sending side."]
      : /subscri/i.test(fault)
        ? ["Check what this connection is set to send, then save it again."]
        : [
            "If this message stays, check the connection's settings and the Signal K server log for the cause."
          ];
  return {
    code: "not-running",
    severity: "down",
    title: "This connection is not running",
    detail: fault,
    steps
  };
}

/** Diagnose one connection. */
export function assessLinkHealth(snap: LinkSnapshot): LinkHealth {
  if (snap.fault !== null) {
    return assemble(snap, "", { running: "fail", contact: "waiting", data: "waiting" }, [
      faultFinding(snap, snap.fault)
    ]);
  }
  return snap.role === "sender" ? assessSender(snap) : assessReceiver(snap);
}
