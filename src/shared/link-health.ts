/**
 * Shape of the link diagnosis the server computes and the dashboard renders.
 *
 * Kept free of imports so both the server and the webapp build can use it. The
 * wording travels with the diagnosis, so every reader of the API shows the
 * same explanation; `code` is the stable part for scripts and translations.
 */

/**
 * - `ok`: running, and data moves.
 * - `idle`: nothing is wrong, and nothing is moving yet or at the moment.
 * - `attention`: works in part, or needs someone to look at it.
 * - `down`: this link is not delivering.
 */
export type HealthLevel = "ok" | "idle" | "attention" | "down";

/** `info` findings are worth showing but never change the level. */
export type FindingSeverity = "info" | "idle" | "attention" | "down";

export interface HealthFinding {
  code: string;
  severity: FindingSeverity;
  title: string;
  detail: string;
  /** What to do, in the order to try it. Empty when nothing needs doing. */
  steps: string[];
}

/**
 * A sender is out of contact after this long without a packet. Above the
 * longest configurable heartbeat interval, so an idle but healthy sender is not
 * reported.
 */
export const CONTACT_LOST_MS = 150_000;

export type HealthCheckId = "running" | "contact" | "data";

export interface HealthCheck {
  id: HealthCheckId;
  label: string;
  /** `unknown` means this side has no way to tell. */
  state: "pass" | "waiting" | "fail" | "unknown";
}

export interface LinkHealth {
  level: HealthLevel;
  headline: string;
  /** Fixed order: each check only makes sense once the one before it passes. */
  checks: HealthCheck[];
  /** Most severe first. */
  findings: HealthFinding[];
}
