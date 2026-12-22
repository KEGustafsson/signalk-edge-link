import React from "react";
import { MetricsData } from "../../types";
import { formatRatioPercent, formatTimestampAge } from "../../utils";
import { Card, StatItem, MetricItem } from "./shared";

interface Props {
  metrics: MetricsData | null;
}

function qualityLabel(quality: number): string {
  if (quality >= 90) return "Excellent";
  if (quality >= 70) return "Good";
  if (quality >= 50) return "Fair";
  return "Poor";
}

export function NetworkQualityCard({ metrics }: Props) {
  const nq = metrics?.networkQuality;
  if (!nq) return null;

  const isClient = metrics?.mode === "client";
  // Loss is a ratio over observed traffic: with nothing sent or received it is
  // 0/0, and the seeded 0 would render as a confident "0.0%". Fresh client
  // telemetry counts on its own — the remote peer did the observing.
  const hasLossBasis =
    nq.dataSource === "remote-client" ||
    (metrics?.bandwidth?.packetsIn ?? 0) > 0 ||
    (metrics?.bandwidth?.packetsOut ?? 0) > 0;
  const quality = Number.isFinite(nq.linkQuality)
    ? Math.max(0, Math.min(100, Math.round(nq.linkQuality as number)))
    : null;

  return (
    <Card title="Network Quality" subtitle="Link quality score and network health indicators">
      <div className="network-quality-dashboard">
        <div className="nq-hero">
          <div className="nq-key-metrics">
            <MetricItem
              label="Link Quality"
              value={
                quality === null ? (
                  "—"
                ) : (
                  <>
                    <span>{quality} / 100</span> <span>{qualityLabel(quality)}</span>
                  </>
                )
              }
              statusClass={quality === null ? "" : quality < 50 ? "error" : ""}
            />
            {quality === null && (
              // The dash alone reads as a broken panel. Say which of the two
              // reasons applies: a server has no latency of its own and is
              // waiting on client telemetry, while a client has not yet had an
              // ACK to time — which, alongside a rising queue depth, is the
              // signature of traffic leaving and nothing coming back.
              <p className="metric-reason">
                {isClient ? "No round trip measured yet" : "Awaiting client telemetry"}
              </p>
            )}
            <MetricItem
              label="RTT"
              value={nq.rtt !== undefined ? `${nq.rtt} ms` : "N/A"}
              statusClass={
                nq.rtt !== undefined ? (nq.rtt > 500 ? "error" : nq.rtt > 200 ? "warning" : "") : ""
              }
            />
            <MetricItem
              label="Jitter"
              value={nq.jitter !== undefined ? `${nq.jitter} ms` : "N/A"}
              statusClass={
                nq.jitter !== undefined
                  ? nq.jitter > 100
                    ? "error"
                    : nq.jitter > 50
                      ? "warning"
                      : ""
                  : ""
              }
            />
            {/*
              Packet loss needs its own basis, not linkQuality's. A server
              derives it from sequence gaps in traffic it has actually
              received, so it can be real while RTT is still unknown — but
              with nothing received yet the seeded 0 renders as a confident
              "0.0%" beside three N/As, which reads as a healthy link on a
              link that has told us nothing. That is what a proxy's
              downstream-facing instance shows before its client connects.
            */}
            <MetricItem
              label="Packet Loss"
              value={
                hasLossBasis && nq.packetLoss !== undefined
                  ? formatRatioPercent(nq.packetLoss)
                  : "N/A"
              }
              statusClass={
                !hasLossBasis || nq.packetLoss === undefined
                  ? ""
                  : nq.packetLoss > 0.1
                    ? "error"
                    : nq.packetLoss > 0.03
                      ? "warning"
                      : ""
              }
            />
          </div>
        </div>

        <div className="nq-details">
          <h5>Reliability Statistics</h5>
          <div className="stats-grid">
            <StatItem label="Data Source" value={nq.dataSource || "local"} />
            {nq.activeLink && <StatItem label="Active Link" value={nq.activeLink} />}
            {/*
              `?? 0` at the display layer would undo the fix behind these
              fields. The API now reports "the peer never sent this" as
              undefined instead of substituting 0, precisely so a silent field
              stops reading as a measured zero; defaulting here would put the
              same invented number back on screen, one layer down.
            */}
            <StatItem
              label="Retransmit Rate"
              value={
                nq.retransmitRate !== undefined ? formatRatioPercent(nq.retransmitRate) : "N/A"
              }
              hasError={nq.retransmitRate !== undefined && nq.retransmitRate > 0.1}
            />
            {nq.lastRemoteUpdate && (
              <StatItem
                label="Last Remote Update"
                value={formatTimestampAge(nq.lastRemoteUpdate)}
              />
            )}
            {isClient ? (
              <>
                <StatItem
                  label="Retransmissions"
                  value={
                    nq.retransmissions !== undefined ? nq.retransmissions.toLocaleString() : "N/A"
                  }
                  hasError={nq.retransmissions !== undefined && nq.retransmissions > 0}
                />
                <StatItem
                  label="Queue Depth"
                  value={nq.queueDepth !== undefined ? nq.queueDepth.toLocaleString() : "N/A"}
                  hasError={nq.queueDepth !== undefined && nq.queueDepth > 100}
                />
              </>
            ) : (
              <>
                <StatItem label="ACKs Sent" value={(nq.acksSent ?? 0).toLocaleString()} />
                <StatItem
                  label="NAKs Sent"
                  value={(nq.naksSent ?? 0).toLocaleString()}
                  hasError={(nq.naksSent ?? 0) > 0}
                />
              </>
            )}
          </div>
        </div>
      </div>
    </Card>
  );
}
