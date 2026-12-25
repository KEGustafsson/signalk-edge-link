"use strict";

/**
 * Alert manager.
 *
 * Manages alert thresholds and emits Signal K notifications when network
 * metrics exceed configured limits.
 *
 * @module domain/monitoring/alert-manager
 */

import { MONITORING_ALERT_COOLDOWN } from "../../foundation/constants";
import { hasPassed } from "../../foundation/elapsed";

interface AlertApp {
  handleMessage(source: string, delta: unknown): void;
  error(msg: string): void;
  debug?(msg: string): void;
}

interface Threshold {
  warning?: number;
  critical?: number;
}

interface Alert {
  metric: string;
  level: string;
  value: number;
  threshold: number;
  timestamp: number;
}

/** Resolve the per-metric thresholds from a (possibly nested) config object. */
function resolveThresholds(config: Record<string, unknown>): Record<string, Threshold> {
  const thresholdsConfig =
    config &&
    typeof config === "object" &&
    config.thresholds &&
    typeof config.thresholds === "object"
      ? config.thresholds
      : config;
  const tc = thresholdsConfig as Record<string, Threshold | undefined>;
  return {
    rtt: tc?.rtt || { warning: 300, critical: 800 },
    packetLoss: tc?.packetLoss || { warning: 0.03, critical: 0.1 },
    retransmitRate: tc?.retransmitRate || { warning: 0.05, critical: 0.15 },
    jitter: tc?.jitter || { warning: 100, critical: 300 },
    queueDepth: tc?.queueDepth || { warning: 100, critical: 500 }
  };
}

/** Build the per-metric cooldown overrides map, e.g. { rtt: 30000, packetLoss: 120000 }. */
function resolvePerMetricCooldown(config: Record<string, unknown>): Map<string, number> {
  const perMetricCooldown = new Map<string, number>();
  if (config.cooldowns && typeof config.cooldowns === "object") {
    for (const [metric, cd] of Object.entries(config.cooldowns)) {
      if (typeof cd === "number" && cd > 0) {
        perMetricCooldown.set(metric, cd);
      }
    }
  }
  return perMetricCooldown;
}

const LEVEL_RANK: Record<string, number> = { warning: 1, critical: 2 };

function levelRank(level: string | undefined): number {
  return level === undefined ? 0 : (LEVEL_RANK[level] ?? 0);
}

export class AlertManager {
  app: AlertApp;
  instanceId: string;
  sourceLabel: string;
  thresholds: Record<string, Threshold>;
  cooldown: number;
  _perMetricCooldown: Map<string, number>;
  notificationsEnabled: boolean;
  activeAlerts: Map<string, Alert>;
  _lastAlertTime: Map<string, number>;
  /**
   * Severity most recently *announced* to the operator, per metric.
   *
   * Distinct from `activeAlerts`, which tracks the live condition. Separating
   * the two is what lets a breach stay visible in the API and the Prometheus
   * gauge while notifications about it stay rate-limited.
   */
  _notifiedLevel: Map<string, string>;
  /** Most severe level announced per metric since its cooldown window began. */
  _windowPeakLevel: Map<string, string>;

  /**
   * @param {Object} app - Signal K app instance
   * @param {Object} [config]
   * @param {Object} [config.thresholds] - Alert thresholds
   */
  constructor(app: AlertApp, config: Record<string, unknown> = {}) {
    this.app = app;
    // instanceId is used to namespace notification paths so multiple instances
    // don't overwrite each other's alerts in Signal K.
    this.instanceId = String((config && config.instanceId) || "");
    this.sourceLabel = this.instanceId
      ? `signalk-edge-link:${this.instanceId}`
      : "signalk-edge-link";
    this.thresholds = resolveThresholds(config);
    this.cooldown =
      typeof config.cooldown === "number" ? config.cooldown : MONITORING_ALERT_COOLDOWN;
    this._perMetricCooldown = resolvePerMetricCooldown(config);
    this.notificationsEnabled = config.enabled === true;

    // Track active alerts and last alert time for cooldown
    this.activeAlerts = new Map(); // metricName -> { level, timestamp, value }
    this._lastAlertTime = new Map(); // metricName -> timestamp
    this._notifiedLevel = new Map(); // metricName -> last announced level
    this._windowPeakLevel = new Map(); // metricName -> peak level this window
  }

  /**
   * Check a metric value against thresholds and emit alerts
   * @param {string} metricName - Name of the metric (e.g., 'rtt', 'packetLoss')
   * @param {number} value - Current metric value
   * @returns {Object|null} Alert object if threshold exceeded, null otherwise
   */
  check(metricName: string, value: number): Alert | null {
    const threshold = this.thresholds[metricName];
    if (!threshold) {
      return null;
    }

    let level: string | null = null;
    if (threshold.critical !== undefined && value >= threshold.critical) {
      level = "critical";
    } else if (threshold.warning !== undefined && value >= threshold.warning) {
      level = "warning";
    }

    const currentAlert = this.activeAlerts.get(metricName);

    // Alert STATE and operator NOTIFICATIONS are deliberately decoupled.
    //
    // `activeAlerts` mirrors the live condition, because `/monitoring/alerts`
    // and the `alert_<metric>` gauge read it — a breach that is real but
    // un-announced must still show as a breach, not as "ok".
    //
    // Notifications are what get rate-limited. `checkAll` runs once a second,
    // so a metric hovering at its threshold would otherwise emit an alert and
    // a clear every second for as long as it stayed marginal.
    if (level) {
      const alert = {
        metric: metricName,
        level,
        value,
        threshold: threshold[level as "warning" | "critical"] ?? 0,
        timestamp: Date.now()
      };
      this.activeAlerts.set(metricName, alert);

      if (this._claimNotification(metricName, level)) {
        this._emitAlert(alert);
        return alert;
      }
      return null;
    }

    if (currentAlert) {
      this.activeAlerts.delete(metricName);
    }
    // Only retract something the operator was actually told about. Without
    // this, a marginal metric would emit a clear every second even while its
    // alerts were being suppressed by the cooldown.
    if (this._notifiedLevel.has(metricName)) {
      this._notifiedLevel.delete(metricName);
      this._emitClear(metricName);
    }

    return null;
  }

  /**
   * Decide whether an alert at `level` is announced now, and record it if so.
   *
   * Only a severity above everything announced in the current cooldown window
   * skips the cooldown. De-escalation, and a re-alert after a clear at a level
   * already announced, wait for it; otherwise a value hovering at a threshold
   * notifies on every check.
   * @private
   */
  _claimNotification(metricName: string, level: string): boolean {
    const lastTime = this._lastAlertTime.get(metricName) || 0;
    const effectiveCooldown = this._perMetricCooldown.get(metricName) ?? this.cooldown;
    const cooldownExpired = hasPassed(lastTime, effectiveCooldown);
    const peak = cooldownExpired ? undefined : this._windowPeakLevel.get(metricName);
    if (!cooldownExpired && levelRank(level) <= levelRank(peak)) {
      return false;
    }
    if (cooldownExpired) {
      this._lastAlertTime.set(metricName, Date.now());
    }
    this._windowPeakLevel.set(metricName, level);
    this._notifiedLevel.set(metricName, level);
    return true;
  }

  /**
   * Check all metrics at once
   * @param {Object} metrics - { rtt, packetLoss, retransmitRate, jitter, queueDepth }
   * @returns {Array<Object>} Array of triggered alerts
   */
  checkAll(metrics: Record<string, number | undefined>): Alert[] {
    const alerts: Alert[] = [];
    for (const [name, value] of Object.entries(metrics)) {
      if (value !== undefined && this.thresholds[name]) {
        const alert = this.check(name, value);
        if (alert) {
          alerts.push(alert);
        }
      }
    }
    return alerts;
  }

  /**
   * Update threshold configuration
   * @param {string} metricName - Metric name
   * @param {Object} thresholds - { warning, critical }
   */
  setThreshold(metricName: string, thresholds: Threshold): void {
    if (!this.thresholds[metricName]) {
      this.thresholds[metricName] = {};
    }
    if (thresholds.warning !== undefined) {
      this.thresholds[metricName].warning = thresholds.warning;
    }
    if (thresholds.critical !== undefined) {
      this.thresholds[metricName].critical = thresholds.critical;
    }
  }

  /**
   * Get current alert state
   * @returns {Object} Active alerts and thresholds
   */
  getState(): {
    thresholds: Record<string, Threshold>;
    activeAlerts: Record<string, Alert>;
  } {
    const alerts: Record<string, Alert> = {};
    for (const [name, alert] of this.activeAlerts) {
      alerts[name] = { ...alert };
    }
    return {
      thresholds: { ...this.thresholds },
      activeAlerts: alerts
    };
  }

  /**
   * Send a Signal K notification for a given path and state
   * @private
   */
  _emitNotification(path: string, state: string, message: string, method: string[]): void {
    if (!this.notificationsEnabled) {
      return;
    }
    try {
      // Emit a `$source` string rather than a structured `source` object:
      // signalk-server derives `${label}.XX` from a label-only source object,
      // which would split this notification across a spurious
      // `signalk-edge-link.XX` bucket. See src/source-dispatch.ts.
      this.app.handleMessage(this.sourceLabel, {
        context: "vessels.self",
        updates: [
          {
            $source: "signalk-edge-link",
            timestamp: new Date().toISOString(),
            values: [{ path, value: { state, message, method } }]
          }
        ]
      });
    } catch (err: unknown) {
      this.app.debug?.(
        `[Alert] Failed to emit notification: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  /**
   * Emit an alert notification via Signal K
   * @private
   */
  _emitAlert(alert: Alert): void {
    const stateMap: Record<string, string> = { warning: "warn", critical: "alert" };
    const ns = this.instanceId ? `${this.instanceId}.` : "";
    this._emitNotification(
      `notifications.signalk-edge-link.${ns}${alert.metric}`,
      stateMap[alert.level] || "alert",
      `${alert.metric}: ${alert.value} exceeds ${alert.level} threshold (${alert.threshold})`,
      ["visual"]
    );
  }

  /**
   * Emit a clear notification when alert condition resolves
   * @private
   */
  _emitClear(metricName: string): void {
    const ns = this.instanceId ? `${this.instanceId}.` : "";
    this._emitNotification(
      `notifications.signalk-edge-link.${ns}${metricName}`,
      "normal",
      `${metricName}: returned to normal`,
      []
    );
  }

  /**
   * Reset all active alerts. Clears every notification still raised, so a
   * stopped, removed or renamed instance does not leave alerts in the tree.
   */
  reset(): void {
    for (const metricName of this._notifiedLevel.keys()) {
      this._emitClear(metricName);
    }
    this._notifiedLevel.clear();
    this._windowPeakLevel.clear();
    this.activeAlerts.clear();
    this._lastAlertTime.clear();
  }
}
