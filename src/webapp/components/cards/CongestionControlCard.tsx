import React from "react";
import { CongestionData } from "../../types";
import { Card, MetricItem, StatItem } from "./shared";

interface Props {
  data: CongestionData | null;
}

const ms = (v: number | undefined): string => (Number.isFinite(v) ? `${v} ms` : "N/A");

export function CongestionControlCard({ data }: Props) {
  if (!data) return null;

  // GET /congestion reports avgRTT and avgLoss as 0 until the first ACK feeds
  // the controller, and every ACK carries a loss sample. Both still 0 means
  // nothing has been measured; a measured RTT of exactly 0.00 ms does not
  // occur on a real link.
  const nothingMeasured = (data.avgRTT ?? 0) === 0 && (data.avgLoss ?? 0) === 0;
  const avgRtt =
    !nothingMeasured && Number.isFinite(data.avgRTT) && (data.avgRTT as number) > 0
      ? `${Math.round(data.avgRTT as number)} ms`
      : "N/A";
  const avgLoss =
    !nothingMeasured && Number.isFinite(data.avgLoss)
      ? `${((data.avgLoss as number) * 100).toFixed(1)}%`
      : "N/A";

  const stateLabel = data.enabled ? (data.manualMode ? "manual" : "active") : "disabled";
  // Off is the default, not a fault.
  const stateClass = data.enabled ? (data.manualMode ? "warning" : "success") : "";

  return (
    <Card
      title="Congestion Control"
      subtitle="AIMD congestion control state and delta timer auto-adjustment"
    >
      <div className="v2-dashboard">
        <div className="metrics-grid">
          <MetricItem
            label="State"
            value={<span className={`congestion-state ${stateClass}`}>{stateLabel}</span>}
          />
          <MetricItem label="Mode" value={data.manualMode ? "Manual Override" : "Automatic"} />
          <MetricItem label="Current Timer" value={ms(data.currentDeltaTimer)} />
          <MetricItem label="Nominal Timer" value={ms(data.nominalDeltaTimer)} />
        </div>
        <div className="metrics-stats">
          <h5>Congestion Details</h5>
          <div className="stats-grid">
            <StatItem label="Min Delta Timer" value={ms(data.minDeltaTimer)} />
            <StatItem label="Max Delta Timer" value={ms(data.maxDeltaTimer)} />
            <StatItem label="Target RTT" value={ms(data.targetRTT)} />
            <StatItem label="Avg RTT" value={avgRtt} />
            <StatItem
              label="Avg Packet Loss"
              value={avgLoss}
              hasError={(data.avgLoss ?? 0) > 0.05}
            />
          </div>
        </div>
      </div>
    </Card>
  );
}
