"use strict";

/**
 * Signal K Edge Link v2.0 - Metrics Publisher
 *
 * Publishes network quality metrics to Signal K paths.
 * Calculates link quality score from multiple factors.
 *
 * @module transport/metrics/publisher
 */

import CircularBuffer = require("../../foundation/circular-buffer");
import type { SignalKApp } from "../../foundation/types";

/** What is published as an average: its name, its samples, and the digits after the point. */
const AVERAGED = [
  ["rtt", "rttWindow", 1],
  ["jitter", "jitterWindow", 1],
  ["packetLoss", "lossWindow", 3]
] as const;

/** Collects RTT, jitter, and packet-loss samples and publishes link-quality metrics to Signal K paths. */
class MetricsPublisher {
  app: SignalKApp;
  config: Record<string, unknown>;
  pathPrefix: string;
  sourceLabel: string;
  windowSize: number;
  rttWindow: CircularBuffer<number>;
  jitterWindow: CircularBuffer<number>;
  lossWindow: CircularBuffer<number>;
  lastPublished: Record<string, unknown>;
  source: unknown = null;

  /**
   * @param {Object} app - Signal K app instance
   * @param {Object} config - Configuration
   * @param {string} [config.pathPrefix] - Base Signal K path prefix
   *   (default: "networking.edgeLink"). Set to
   *   "networking.edgeLink.<instanceId>" when running multiple instances so
   *   each instance publishes to its own namespace.
   */
  constructor(app: SignalKApp, config: Record<string, unknown> = {}) {
    this.app = app;
    this.config = config;
    this.pathPrefix = String(config.pathPrefix || "networking.edgeLink");
    // sourceLabel identifies this instance in Signal K source tracking.
    // Pass a per-instance label so Signal K can distinguish between multiple
    // concurrently running instances of this plugin.
    this.sourceLabel = String(config.sourceLabel || "signalk-edge-link");

    // Moving average windows (CircularBuffer for O(1) push, no splice overhead)
    this.windowSize = 10; // 10 seconds
    this.rttWindow = new CircularBuffer(this.windowSize);
    this.jitterWindow = new CircularBuffer(this.windowSize);
    this.lossWindow = new CircularBuffer(this.windowSize);

    // Last published values (for deduplication)
    this.lastPublished = {};
  }

  /** Say whose values come next. The averages are of one source: with another, they start anew. */
  setSource(source: unknown): void {
    if (source === this.source) {
      return;
    }
    this.source = source;
    this._clearWindows();
  }

  /**
   * Publish metrics to Signal K
   *
   * @param {Object} metrics - Metrics object
   */
  publish(metrics: Record<string, number | string | undefined>): void {
    const values: Array<{ path: string; value: unknown }> = [];

    this._collectCoreMetrics(metrics, values);
    this._collectThroughputMetrics(metrics, values);
    this._collectQualityMetrics(metrics, values);
    this._collectGone(values);

    if (this._hasChanged(values)) {
      // Use a `$source` string rather than a structured `source` object.
      // signalk-server's getSourceId() turns a label-only source object into
      // `${label}.XX` (and rewrites our `signalk-edge-link:<instanceId>` label
      // to the plugin id first), which would create a spurious
      // `signalk-edge-link.XX` source bucket alongside the canonical one. A
      // plain `$source` string is stored verbatim. See src/codec/source-dispatch.ts.
      this.app.handleMessage(this.sourceLabel, {
        context: "vessels.self",
        updates: [
          {
            $source: "signalk-edge-link",
            timestamp: new Date().toISOString(),
            values: values
          }
        ]
      });

      this._updateLastPublished(values);
    }
  }

  /**
   * Push RTT/jitter/packet-loss moving averages onto the values array.
   * @private
   */
  private _collectCoreMetrics(
    metrics: Record<string, number | string | undefined>,
    values: Array<{ path: string; value: unknown }>
  ): void {
    // Callers pass `undefined` for a latency that has not been measured — never
    // 0, which is a legitimate reading and cannot be told apart from "no data".
    for (const [name, window, digits] of AVERAGED) {
      const reading = metrics[name];
      if (typeof reading !== "number") {
        // The samples go with the value, or they would count again when it is back.
        this[window] = new CircularBuffer(this.windowSize);
        continue;
      }
      this[window].push(reading);
      const average = this._calculateAverage(this[window]);
      const value = parseFloat(average.toFixed(digits));
      values.push({ path: `${this.pathPrefix}.${name}`, value });
    }
  }

  /**
   * Push bandwidth and per-second performance counters onto the values array.
   * @private
   */
  private _collectThroughputMetrics(
    metrics: Record<string, number | string | undefined>,
    values: Array<{ path: string; value: unknown }>
  ): void {
    // Bandwidth
    if (typeof metrics.uploadBandwidth === "number") {
      values.push({
        path: `${this.pathPrefix}.bandwidth.upload`,
        value: parseFloat(metrics.uploadBandwidth.toFixed(2))
      });
    }

    if (typeof metrics.downloadBandwidth === "number") {
      values.push({
        path: `${this.pathPrefix}.bandwidth.download`,
        value: parseFloat(metrics.downloadBandwidth.toFixed(2))
      });
    }

    // Performance
    if (typeof metrics.packetsSentPerSec === "number") {
      values.push({
        path: `${this.pathPrefix}.packetsPerSecond.sent`,
        value: parseFloat(metrics.packetsSentPerSec.toFixed(2))
      });
    }

    if (typeof metrics.packetsReceivedPerSec === "number") {
      values.push({
        path: `${this.pathPrefix}.packetsPerSecond.received`,
        value: parseFloat(metrics.packetsReceivedPerSec.toFixed(0))
      });
    }

    if (typeof metrics.retransmissions === "number") {
      values.push({
        path: `${this.pathPrefix}.retransmissions`,
        value: parseFloat(metrics.retransmissions.toFixed(0))
      });
    }

    if (typeof metrics.sequenceNumber === "number") {
      values.push({
        path: `${this.pathPrefix}.sequenceNumber`,
        value: parseFloat(metrics.sequenceNumber.toFixed(0))
      });
    }

    if (typeof metrics.queueDepth === "number") {
      values.push({
        path: `${this.pathPrefix}.queueDepth`,
        value: parseFloat(metrics.queueDepth.toFixed(0))
      });
    }

    // Published alongside the other reliability counters. It feeds the link
    // quality score, so leaving it unpublished made one of the score's four
    // inputs invisible to anyone reading the Signal K tree.
    if (typeof metrics.retransmitRate === "number") {
      values.push({
        path: `${this.pathPrefix}.retransmitRate`,
        value: parseFloat(metrics.retransmitRate.toFixed(4))
      });
    }
  }

  /**
   * Push the computed link-quality score plus active-link and compression-ratio
   * values onto the values array.
   * @private
   */
  private _collectQualityMetrics(
    metrics: Record<string, number | string | undefined>,
    values: Array<{ path: string; value: unknown }>
  ): void {
    // Only publish a score when all four inputs are there, as the API does. One
    // that is missing would read as ideal, so a link that has never completed a
    // round trip would rank above every link that has been measured.
    const { retransmitRate } = metrics;
    const averaged = AVERAGED.every(([, window]) => this[window].length > 0);
    if (averaged && typeof retransmitRate === "number") {
      const quality = this.calculateLinkQuality({
        rtt: this._calculateAverage(this.rttWindow),
        jitter: this._calculateAverage(this.jitterWindow),
        packetLoss: this._calculateAverage(this.lossWindow),
        retransmitRate
      });

      values.push({
        path: `${this.pathPrefix}.linkQuality`,
        value: parseFloat(quality.toFixed(0))
      });
    }

    // Active link
    if (metrics.activeLink) {
      values.push({
        path: `${this.pathPrefix}.activeLink`,
        value: metrics.activeLink
      });
    }

    // Compression ratio (from v1)
    if (typeof metrics.compressionRatio === "number") {
      values.push({
        path: `${this.pathPrefix}.compressionRatio`,
        value: parseFloat(metrics.compressionRatio.toFixed(2))
      });
    }
  }

  /**
   * Clear each path that has no value any more: Signal K would keep the last one, and
   * takes null as "no longer available".
   * @private
   */
  private _collectGone(values: Array<{ path: string; value: unknown }>): void {
    const present = new Set(values.map(({ path }) => path));
    for (const [path, last] of Object.entries(this.lastPublished)) {
      if (last !== null && !present.has(path)) {
        values.push({ path, value: null });
      }
    }
  }

  /**
   * Calculate link quality score (0-100)
   *
   * @param {Object} params
   * @returns {number} Quality score
   */
  calculateLinkQuality({
    rtt,
    jitter,
    packetLoss,
    retransmitRate
  }: {
    rtt: number;
    jitter: number;
    packetLoss: number;
    retransmitRate: number;
  }): number {
    // Normalize to 0-1 scores
    const rttScore = this._clamp(1 - rtt / 1000, 0, 1);
    const jitterScore = this._clamp(1 - jitter / 500, 0, 1);
    const lossScore = this._clamp(1 - packetLoss, 0, 1);
    const retransmitScore = this._clamp(1 - retransmitRate / 0.1, 0, 1);

    // Weighted average
    const quality = lossScore * 40 + rttScore * 30 + jitterScore * 20 + retransmitScore * 10;

    return Math.round(quality);
  }

  /**
   * Publish per-link metrics (for bonding)
   *
   * @param {string} linkName - "primary" or "backup"
   * @param {Object} linkMetrics - Link-specific metrics
   */
  publishLinkMetrics(
    linkName: string,
    linkMetrics: {
      rtt?: number;
      jitter?: number;
      loss?: number;
      packetLoss?: number;
      retransmitRate?: number;
      status?: string;
    }
  ): void {
    const basePath = `${this.pathPrefix}.links.${linkName}`;
    const linkLoss =
      linkMetrics.loss !== undefined
        ? linkMetrics.loss
        : linkMetrics.packetLoss !== undefined
          ? linkMetrics.packetLoss
          : 0;

    const values = [
      { path: `${basePath}.status`, value: linkMetrics.status },
      { path: `${basePath}.rtt`, value: linkMetrics.rtt },
      { path: `${basePath}.loss`, value: linkLoss },
      {
        path: `${basePath}.quality`,
        value: this.calculateLinkQuality({
          rtt: linkMetrics.rtt || 0,
          jitter: linkMetrics.jitter || 0,
          packetLoss: linkLoss,
          retransmitRate: linkMetrics.retransmitRate || 0
        })
      }
    ];

    // See publish() above: emit a `$source` string so the leaf lands on the
    // canonical `signalk-edge-link` bucket instead of `signalk-edge-link.XX`.
    this.app.handleMessage(this.sourceLabel, {
      context: "vessels.self",
      updates: [
        {
          $source: "signalk-edge-link",
          timestamp: new Date().toISOString(),
          values: values
        }
      ]
    });
  }

  _calculateAverage(window: CircularBuffer<number>): number {
    if (window.length === 0) {
      return 0;
    }
    const arr = window.toArray();
    const sum = arr.reduce((a: number, b: number) => a + b, 0);
    return sum / arr.length;
  }

  _clamp(value: number, min: number, max: number): number {
    return Math.min(Math.max(value, min), max);
  }

  // Object.is so a NaN-to-NaN transition counts as "unchanged" and 0/-0 differ.
  _hasChanged(values: Array<{ path: string; value: unknown }>): boolean {
    for (const { path, value } of values) {
      if (!Object.is(this.lastPublished[path], value)) {
        return true;
      }
    }
    return false;
  }

  _updateLastPublished(values: Array<{ path: string; value: unknown }>): void {
    for (const { path, value } of values) {
      this.lastPublished[path] = value;
    }
  }

  _clearWindows(): void {
    this.rttWindow = new CircularBuffer(this.windowSize);
    this.jitterWindow = new CircularBuffer(this.windowSize);
    this.lossWindow = new CircularBuffer(this.windowSize);
  }

  /**
   * Reset all metrics
   */
  reset(): void {
    this._clearWindows();
    this.lastPublished = {};
  }
}

export { MetricsPublisher };
