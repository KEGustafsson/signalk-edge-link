import React from "react";
import { MetricsData } from "../../types";
import { formatBytes, formatBytesApprox, formatRatioPercent } from "../../utils";

const DAY_MS = 86_400_000;
/** Below this uptime a daily estimate mostly reflects the start-up burst. */
export const ESTIMATE_MIN_UPTIME_MS = 120_000;

/** Bytes per day at the average rate since the connection started. */
export function dailyBytes(bytes: number, uptimeMs: number | undefined): number | null {
  if (!uptimeMs || uptimeMs < ESTIMATE_MIN_UPTIME_MS || !Number.isFinite(bytes)) return null;
  return (bytes / uptimeMs) * DAY_MS;
}

function delayNote(rtt: number): string {
  if (rtt < 100) return "Very quick";
  if (rtt < 400) return "Normal for a mobile network";
  if (rtt < 1000) return "Normal for a satellite link";
  return "Slow: updates arrive late";
}

export function delayText(rtt: number): string {
  return rtt < 1 ? "< 1 ms" : `${Math.round(rtt)} ms`;
}

export function lossText(loss: number): string {
  return loss === 0 ? "0%" : formatRatioPercent(loss);
}

function Figure({ label, value, note }: { label: string; value: string; note: string }) {
  return (
    <div className="figure">
      <dt>{label}</dt>
      <dd>
        <span className="figure-value">{value}</span>
        <span className="figure-note">{note}</span>
      </dd>
    </div>
  );
}

export function KeyFigures({ metrics }: { metrics: MetricsData }) {
  const { bandwidth: bw, networkQuality: nq } = metrics;
  if (!bw) return null;
  const isSender = metrics.mode === "client";
  const isBasic = metrics.protocolVersion < 2;
  const total = isSender ? bw.bytesOut : bw.bytesIn;
  const perDay = dailyBytes(total, metrics.uptime.milliseconds);
  // The server's own figures describe one of its senders, not all of them.
  const severalSenders = (metrics.peers?.length ?? 0) > 1;
  const rtt = isBasic || severalSenders ? undefined : nq?.rtt;
  const loss = isBasic || severalSenders ? undefined : nq?.packetLoss;
  const unmeasured = isBasic
    ? "Only measured in Advanced mode"
    : severalSenders
      ? "Listed for each sender below"
      : "No measurement yet";
  const hasTraffic = (isSender ? bw.packetsOut : bw.packetsIn) > 0;

  return (
    <dl className="figures">
      <Figure
        label={isSender ? "Sending" : "Receiving"}
        value={isSender ? bw.rateOutFormatted : bw.rateInFormatted}
        note={
          perDay === null
            ? `${formatBytes(total)} since the start`
            : `About ${formatBytesApprox(perDay)} a day on average`
        }
      />
      <Figure
        label="Delay, there and back"
        value={rtt === undefined ? "–" : delayText(rtt)}
        note={rtt === undefined ? unmeasured : delayNote(rtt)}
      />
      <Figure
        label="Lost packets"
        value={loss === undefined || !hasTraffic ? "–" : lossText(loss)}
        note={
          loss === undefined || !hasTraffic
            ? unmeasured
            : loss > 0
              ? "Lost packets are sent again"
              : "Everything gets through"
        }
      />
      <Figure
        label="Saved by compression"
        value={hasTraffic ? `${bw.compressionRatio}%` : "–"}
        note={hasTraffic ? "Less data than the original" : "No data yet"}
      />
    </dl>
  );
}
