import React from "react";
import type { HealthLevel } from "../../shared/link-health";
import { routeHash } from "../hooks/useRoute";
import { ConnectionInfo } from "../types";
import { StatusPill } from "./StatusIcon";

/** "Sends to shore.example.com, UDP port 4446" */
export function roleText(connection: ConnectionInfo): string {
  const port = connection.port === undefined ? "" : `UDP port ${connection.port}`;
  if (connection.type === "server") return port ? `Receives on ${port}` : "Receives data";
  if (!connection.address) return port ? `Sends to ${port}` : "Sends data";
  return port ? `Sends to ${connection.address}, ${port}` : `Sends to ${connection.address}`;
}

const NEEDS_ACTION: ReadonlySet<HealthLevel> = new Set(["attention", "down"]);

export function summaryText(connections: ConnectionInfo[]): string {
  const total = connections.length;
  const problems = connections.filter((c) => c.health && NEEDS_ACTION.has(c.health.level)).length;
  const working = connections.filter((c) => c.health?.level === "ok").length;
  if (problems > 0) {
    return `${problems} of ${total} connections ${problems === 1 ? "needs" : "need"} your attention`;
  }
  if (working === total) return `All ${total} connections are working`;
  return `${working} of ${total} connections working, the others are waiting`;
}

const LEVEL_ORDER: Record<HealthLevel, number> = { down: 0, attention: 1, idle: 2, ok: 3 };
const order = (c: ConnectionInfo): number => (c.health ? LEVEL_ORDER[c.health.level] : 1);

/** Every connection with its verdict, the ones that need something done first. */
export function ConnectionsHome({ connections }: { connections: ConnectionInfo[] }) {
  // Array.prototype.sort is stable: equal levels keep their configured order.
  const sorted = [...connections].sort((a, b) => order(a) - order(b));
  return (
    <>
      <h2 className="page-title" tabIndex={-1}>
        <span role="status">{summaryText(connections)}</span>
      </h2>
      <ul className="connection-list">
        {sorted.map((connection) => {
          const { health } = connection;
          const finding = health && health.level !== "ok" ? health.findings[0] : undefined;
          return (
            <li key={connection.id}>
              <a href={routeHash({ connectionId: connection.id, tab: "overview" })}>
                <span className="connection-list-name">{connection.name || connection.id}</span>
                <StatusPill level={health?.level ?? "unknown"} />
                <span className="connection-list-role">{roleText(connection)}</span>
                {finding && (
                  <span className="connection-list-problem">
                    <strong>{finding.title}.</strong> {finding.detail}
                  </span>
                )}
              </a>
            </li>
          );
        })}
      </ul>
    </>
  );
}
