import React from "react";
import type { HealthLevel } from "../../shared/link-health";

const SHAPES: Record<HealthLevel | "unknown", React.ReactNode> = {
  ok: <path d="M4.5 8.4l2.4 2.4 4.6-5" />,
  idle: <path d="M8 4.6V8l2.3 1.5" />,
  attention: <path d="M8 4.4v4.4M8 11.3v.1" />,
  down: <path d="M5.4 5.4l5.2 5.2M10.6 5.4l-5.2 5.2" />,
  unknown: <path d="M5.2 8h5.6" />
};

/** Each level has its own shape, so it reads without colour. Decorative: pair it with text. */
export function StatusIcon({ level }: { level: HealthLevel | "unknown" }) {
  return (
    <svg className="status-icon" data-level={level} viewBox="0 0 16 16" aria-hidden="true">
      {level === "attention" ? (
        <path className="status-icon-base" d="M8 .8 15.6 14.6H.4z" />
      ) : (
        <circle className="status-icon-base" cx="8" cy="8" r="7.4" />
      )}
      <g transform={level === "attention" ? "translate(0 1.1)" : undefined}>{SHAPES[level]}</g>
    </svg>
  );
}

const LEVEL_TEXT: Record<HealthLevel | "unknown", string> = {
  ok: "Working",
  idle: "Waiting",
  attention: "Needs attention",
  down: "Not working",
  unknown: "Unknown"
};

export function StatusPill({ level }: { level: HealthLevel | "unknown" }) {
  return (
    <span className="status-pill" data-level={level}>
      <StatusIcon level={level} />
      {LEVEL_TEXT[level]}
    </span>
  );
}
