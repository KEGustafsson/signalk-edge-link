import React from "react";
import type { HealthCheck, HealthFinding, HealthLevel, LinkHealth } from "../../shared/link-health";
import { StatusIcon } from "./StatusIcon";

const CHECK_LEVEL: Record<HealthCheck["state"], HealthLevel | "unknown"> = {
  pass: "ok",
  waiting: "idle",
  fail: "down",
  unknown: "unknown"
};

const CHECK_TEXT: Record<HealthCheck["state"], string> = {
  pass: "yes",
  waiting: "not yet",
  fail: "no",
  unknown: "cannot be checked"
};

function Steps({ steps }: { steps: string[] }) {
  if (steps.length === 0) return null;
  if (steps.length === 1) return <p className="health-step">{steps[0]}</p>;
  return (
    <ol className="health-steps">
      {steps.map((step) => (
        <li key={step}>{step}</li>
      ))}
    </ol>
  );
}

function OtherFinding({ finding }: { finding: HealthFinding }) {
  return (
    <details className="health-other">
      <summary>{finding.title}</summary>
      <p>{finding.detail}</p>
      <Steps steps={finding.steps} />
    </details>
  );
}

/**
 * The diagnosis of one connection: verdict, how far it gets, and what to do.
 * `stale` marks a verdict from before this page lost contact with the server.
 */
export function HealthPanel({ health, stale = false }: { health: LinkHealth; stale?: boolean }) {
  const [top, ...rest] = health.findings;
  const explainsLevel = top !== undefined && health.level !== "ok";
  const others = explainsLevel ? rest : health.findings;
  const level = stale ? "unknown" : health.level;
  return (
    <section className="health" data-level={level} aria-label="Connection status">
      <h2 className="health-headline">
        <StatusIcon level={level} />
        <span role="status">{stale ? `Last known: ${health.headline}` : health.headline}</span>
      </h2>

      {explainsLevel && (
        <div className="health-explanation">
          <p>{top.detail}</p>
          <Steps steps={top.steps} />
        </div>
      )}

      <ol className="health-checks">
        {health.checks.map((check) => (
          <li key={check.id} data-state={stale ? "unknown" : check.state}>
            <StatusIcon level={stale ? "unknown" : CHECK_LEVEL[check.state]} />
            <span>
              {check.label}
              <span className="visually-hidden">
                : {stale && "last known, "}
                {CHECK_TEXT[check.state]}
              </span>
            </span>
          </li>
        ))}
      </ol>

      {others.map((finding) => (
        <OtherFinding key={finding.code} finding={finding} />
      ))}
    </section>
  );
}
