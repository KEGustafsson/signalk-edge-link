import React from "react";
import { BondingData } from "../../types";
import { Card, MetricItem, StatItem } from "./shared";

interface Props {
  data: BondingData | null;
  onFailover: () => void;
  /** True while a failover request is in flight; the button is disabled. */
  failoverPending?: boolean;
}

type Link = NonNullable<BondingData["links"]>[string];

// The server seeds rtt and loss with 0 before the first heartbeat answer, so
// a 0 next to zero heartbeats is "not measured", not a perfect link.
function rttText(link: Link): string {
  const measured =
    typeof link.heartbeatResponses === "number"
      ? link.heartbeatResponses > 0
      : typeof link.rtt === "number";
  return measured && Number.isFinite(link.rtt) ? `${link.rtt} ms` : "N/A";
}

function lossText(link: Link): string {
  const measured =
    typeof link.heartbeatsSent === "number"
      ? link.heartbeatsSent > 0
      : typeof link.loss === "number";
  return measured && Number.isFinite(link.loss)
    ? `${((link.loss as number) * 100).toFixed(1)}%`
    : "N/A";
}

// "unknown" is the state before the first health check; it is neither up nor
// down, so it must not wear the success colour.
function statusClass(status: string): string {
  if (status === "down") return "error";
  if (status === "active" || status === "standby") return "success";
  return "neutral";
}

export function BondingCard({ data, onFailover, failoverPending = false }: Props) {
  if (!data?.enabled) return null;

  const modeLabel = (data.mode || "main-backup").replace(/-/g, " ");
  const activeLink = data.activeLink || "primary";

  return (
    <Card title="Connection Bonding" subtitle="Multi-link bonding status and failover control">
      <div className="v2-dashboard">
        <div className="metrics-grid">
          <MetricItem label="Mode" value={modeLabel} />
          <MetricItem label="Active Link" value={activeLink} />
        </div>

        {data.links && (
          <div className="bonding-links">
            {Object.entries(data.links).map(([name, link]) => {
              const isActive = name === activeLink;
              const status = (link.status || "unknown").toLowerCase();
              return (
                <div key={name} className={`bonding-link${isActive ? " active" : ""}`}>
                  <div className="link-header">
                    <span className="link-name">{name}</span>
                    {isActive && <span className="link-badge active-badge">ACTIVE</span>}
                    <span className={`link-badge ${statusClass(status)}`}>
                      {status.toUpperCase()}
                    </span>
                  </div>
                  <div className="link-stats">
                    <StatItem label="RTT" value={rttText(link)} />
                    <StatItem label="Packet Loss" value={lossText(link)} />
                  </div>
                </div>
              );
            })}
          </div>
        )}

        <div style={{ marginTop: "1rem" }}>
          <button
            type="button"
            className="btn btn-secondary"
            onClick={onFailover}
            disabled={failoverPending}
          >
            {failoverPending ? "Failing over…" : "Force Failover"}
          </button>
        </div>
      </div>
    </Card>
  );
}
