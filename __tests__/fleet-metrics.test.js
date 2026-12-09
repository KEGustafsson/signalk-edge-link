"use strict";

/** Fleet sharing metrics in Prometheus output (protocol-v3-spec §15). */

const {
  formatPrometheusMetrics,
  validatePrometheusFormat
} = require("../src/domain/metrics/prometheus");
const { makeMetricsApi } = require("./helpers/metrics-fixture");
const { ensureFleetMetrics } = require("../src/transport/fleet/common");

function render(metrics) {
  return formatPrometheusMetrics(metrics, {
    isServerMode: true,
    instanceId: "hub",
    readyToSend: true,
    deltas: []
  });
}

describe("fleet Prometheus metrics", () => {
  test("absent until fleet sharing runs", () => {
    const { metrics } = makeMetricsApi();
    expect(render(metrics)).not.toContain("fleet_");
  });

  test("emits valid, label-free fleet series", () => {
    const { metrics } = makeMetricsApi();
    const fleet = ensureFleetMetrics(metrics);
    fleet.members = 3;
    fleet.packetsSent = 12;
    fleet.originDrops = 2;
    fleet.helloDeferred = 7;
    fleet.minRateFactor = 0.5;
    fleet.state = "active";
    const text = render(metrics);
    expect(validatePrometheusFormat(text).valid).toBe(true);
    expect(text).toMatch(
      /signalk_edge_link_fleet_members\{mode="server",instance="hub",connection="hub"\} 3/
    );
    expect(text).toMatch(/signalk_edge_link_fleet_packets_sent_total\{[^}]*\} 12/);
    expect(text).toMatch(/signalk_edge_link_fleet_origin_drops_total\{[^}]*\} 2/);
    expect(text).toContain("# TYPE signalk_edge_link_fleet_hello_deferred_total counter");
    expect(text).toMatch(
      /signalk_edge_link_fleet_hello_deferred_total\{mode="server",instance="hub",connection="hub"\} 7(?:\n|$)/
    );
    expect(text).toMatch(/signalk_edge_link_fleet_active\{[^}]*\} 1/);
    expect(text).toMatch(/signalk_edge_link_fleet_min_rate_factor\{[^}]*\} 0\.5(?:\n|$)/);
    for (const line of text
      .split("\n")
      .filter((l) => l.includes("_fleet_") && !l.startsWith("#"))) {
      expect(line).toMatch(/^\S+\{mode="server",instance="hub",connection="hub"\} \d+(?:\.\d+)?$/);
    }
  });
});

describe("counters added with the transport fixes", () => {
  test("own-uplink drops, out-of-range ACKs, unknown path IDs and ACK age are exported", () => {
    const { metrics } = makeMetricsApi();
    ensureFleetMetrics(metrics).ownUplinkDrops = 4;
    metrics.outOfRangeAcks = 2;
    metrics.unknownPathIdValues = 9;
    metrics.ackAgeMs = 1500;
    const text = render(metrics);
    expect(validatePrometheusFormat(text).valid).toBe(true);
    expect(text).toMatch(/signalk_edge_link_fleet_own_uplink_drops_total\{[^}]*\} 4/);
    expect(text).toMatch(/signalk_edge_link_out_of_range_acks_total\{[^}]*\} 2/);
    expect(text).toMatch(/signalk_edge_link_unknown_path_id_values_total\{[^}]*\} 9/);
    expect(text).toMatch(/signalk_edge_link_ack_age_milliseconds\{[^}]*\} 1500/);
  });

  test("pending-value evictions are exported as their own counter", () => {
    const { metrics } = makeMetricsApi();
    const fleet = ensureFleetMetrics(metrics);
    expect(fleet.pendingEvictions).toBe(0);
    fleet.pendingEvictions = 6;
    const text = render(metrics);
    expect(validatePrometheusFormat(text).valid).toBe(true);
    expect(text).toContain("# TYPE signalk_edge_link_fleet_pending_evictions_total counter");
    expect(text).toMatch(/signalk_edge_link_fleet_pending_evictions_total\{[^}]*\} 6(?:\n|$)/);
  });

  test("ack age is omitted before the client has measured it", () => {
    const { metrics } = makeMetricsApi();
    expect(render(metrics)).not.toContain("ack_age_milliseconds");
  });
});
