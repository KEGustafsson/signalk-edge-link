"use strict";

/**
 * Signal K Edge Link v2.0 - Dynamic Congestion Control
 *
 * Uses an AIMD (Additive Increase, Multiplicative Decrease) algorithm
 * to dynamically adjust the delta timer based on network conditions.
 *
 * When the network is healthy (low RTT, low loss), the timer decreases
 * (increasing send rate). When congestion is detected (high RTT or loss),
 * the timer increases (decreasing send rate) more aggressively.
 *
 * @module transport/congestion
 */

import {
  CONGESTION_MIN_DELTA_TIMER,
  CONGESTION_MAX_DELTA_TIMER,
  CONGESTION_TARGET_RTT,
  CONGESTION_ADJUST_INTERVAL,
  CONGESTION_MAX_ADJUSTMENT,
  CONGESTION_SMOOTHING_FACTOR,
  CONGESTION_LOSS_THRESHOLD_LOW,
  CONGESTION_LOSS_THRESHOLD_HIGH,
  CONGESTION_RTT_MULTIPLIER_HIGH,
  CONGESTION_INCREASE_FACTOR,
  CONGESTION_DECREASE_FACTOR
} from "../foundation/constants";

interface CongestionConfig {
  enabled?: boolean;
  minDeltaTimer?: number;
  maxDeltaTimer?: number;
  targetRTT?: number;
  adjustInterval?: number;
  maxAdjustment?: number;
  initialDeltaTimer?: number;
  nominalDeltaTimer?: number;
  smoothingFactor?: number;
}

export class CongestionControl {
  private enabled: boolean;
  private minDeltaTimer: number;
  private maxDeltaTimer: number;
  private targetRTT: number;
  private adjustInterval: number;
  private maxAdjustment: number;
  private currentDeltaTimer: number;
  private nominalDeltaTimer: number;
  /** performance.now() ms of the last adjustment; immune to wall-clock steps. */
  private lastAdjustment: number;
  private avgRTT: number;
  private avgLoss: number;
  private alpha: number;
  private hasRTTSample: boolean;
  private hasLossSample: boolean;
  private _manualMode: boolean;

  /**
   * @param {Object} config
   * @param {boolean} [config.enabled=false] - Whether congestion control is active
   * @param {number} [config.minDeltaTimer] - Minimum delta timer (ms)
   * @param {number} [config.maxDeltaTimer] - Maximum delta timer (ms)
   * @param {number} [config.targetRTT] - Target RTT threshold (ms)
   * @param {number} [config.adjustInterval] - Interval between adjustments (ms)
   * @param {number} [config.maxAdjustment] - Maximum adjustment per step (fraction)
   * @param {number} [config.initialDeltaTimer] - Starting delta timer (ms)
   */
  constructor(config: CongestionConfig = {}) {
    this.enabled = config.enabled ?? false;
    this.minDeltaTimer = config.minDeltaTimer ?? CONGESTION_MIN_DELTA_TIMER;
    this.maxDeltaTimer = config.maxDeltaTimer ?? CONGESTION_MAX_DELTA_TIMER;
    this.targetRTT = config.targetRTT ?? CONGESTION_TARGET_RTT;
    this.adjustInterval = config.adjustInterval ?? CONGESTION_ADJUST_INTERVAL;
    this.maxAdjustment = config.maxAdjustment ?? CONGESTION_MAX_ADJUSTMENT;

    this.currentDeltaTimer = config.initialDeltaTimer ?? 1000;
    this.nominalDeltaTimer = config.nominalDeltaTimer ?? this.currentDeltaTimer;
    this.lastAdjustment = performance.now();

    // Exponential moving average state
    this.avgRTT = 0;
    this.avgLoss = 0;
    this.alpha = config.smoothingFactor ?? CONGESTION_SMOOTHING_FACTOR;
    this.hasRTTSample = false;
    this.hasLossSample = false;

    // Track whether we are in manual mode
    this._manualMode = false;
  }

  /**
   * Update network metrics using exponential moving average.
   *
   * @param {Object} params
   * @param {number} params.rtt - Latest RTT measurement (ms)
   * @param {number} params.packetLoss - Latest packet loss ratio (0-1)
   */
  updateMetrics({ rtt, packetLoss }: { rtt: number; packetLoss: number }): void {
    if (rtt !== undefined && Number.isFinite(rtt) && rtt >= 0) {
      this.avgRTT = !this.hasRTTSample ? rtt : this.alpha * rtt + (1 - this.alpha) * this.avgRTT;
      this.hasRTTSample = true;
    }

    if (packetLoss !== undefined && Number.isFinite(packetLoss) && packetLoss >= 0) {
      this.avgLoss = !this.hasLossSample
        ? packetLoss
        : this.alpha * packetLoss + (1 - this.alpha) * this.avgLoss;
      this.hasLossSample = true;
    }
  }

  /**
   * Check whether an adjustment is due based on the interval.
   *
   * @returns {boolean}
   */
  shouldAdjust(): boolean {
    if (!this.enabled || this._manualMode) {
      return false;
    }
    if (!this.hasRTTSample && !this.hasLossSample) {
      return false;
    }
    return performance.now() - this.lastAdjustment >= this.adjustInterval;
  }

  /**
   * Adjust the delta timer once per interval. React fast to congestion, and
   * otherwise move toward the nominal timer rather than the minimum. The steps
   * are multiplicative and can overshoot, so the timer may cycle within a few
   * percent of nominal (bands: docs/congestion-control.md).
   *
   * @returns {number} The (potentially adjusted) delta timer value
   */
  adjust(): number {
    if (!this.shouldAdjust()) {
      return this.currentDeltaTimer;
    }

    const oldTimer = this.currentDeltaTimer;
    const nominal = Math.max(
      this.minDeltaTimer,
      Math.min(this.maxDeltaTimer, this.nominalDeltaTimer)
    );
    let newTimer = oldTimer;
    const rtt = this.avgRTT;
    const loss = this.avgLoss;

    const severeCongestion =
      loss > CONGESTION_LOSS_THRESHOLD_HIGH ||
      rtt > this.targetRTT * CONGESTION_RTT_MULTIPLIER_HIGH;

    const veryHealthy =
      loss < CONGESTION_LOSS_THRESHOLD_LOW && rtt > 0 && rtt < this.targetRTT * 0.8;

    // Convergent control:
    // - React quickly to congestion
    // - Otherwise converge toward a nominal stable timer
    if (severeCongestion) {
      // Multiplicative decrease (increase timer = decrease rate)
      newTimer = oldTimer * CONGESTION_DECREASE_FACTOR;
    } else if (veryHealthy) {
      // Healthy link: gently move toward nominal, not always toward minimum.
      if (oldTimer > nominal) {
        // Recover toward nominal after congestion episode.
        newTimer = oldTimer * CONGESTION_INCREASE_FACTOR;
      } else if (oldTimer < nominal) {
        // Back off from overly aggressive low timer.
        newTimer = oldTimer * 1.05;
      } else {
        newTimer = oldTimer;
      }
    } else {
      // Middle band: apply weak restoring force toward nominal.
      if (oldTimer > nominal) {
        newTimer = oldTimer * 0.98;
      } else if (oldTimer < nominal) {
        newTimer = oldTimer * 1.02;
      }
    }

    // Backward compatibility: if explicitly configured with nominal at min,
    // preserve legacy "drive to minimum when healthy" behavior.
    if (nominal === this.minDeltaTimer && veryHealthy && !severeCongestion) {
      newTimer = oldTimer * CONGESTION_INCREASE_FACTOR;
    }

    // Apply max adjustment constraint
    const maxChange = oldTimer * this.maxAdjustment;
    const change = newTimer - oldTimer;
    if (Math.abs(change) > maxChange) {
      newTimer = oldTimer + Math.sign(change) * maxChange;
    }

    // Clamp to configured bounds (after adjustment constraint, so the timer
    // always converges back into [min, max] even when oldTimer was outside)
    newTimer = Math.max(this.minDeltaTimer, Math.min(this.maxDeltaTimer, newTimer));

    this.currentDeltaTimer = Math.round(newTimer);
    this.lastAdjustment = performance.now();

    return this.currentDeltaTimer;
  }

  /**
   * Get the current delta timer value.
   *
   * @returns {number} Current delta timer in ms
   */
  getCurrentDeltaTimer(): number {
    return this.currentDeltaTimer;
  }

  /**
   * Get the current averaged RTT.
   *
   * @returns {number} Smoothed average RTT
   */
  getAvgRTT(): number {
    return this.avgRTT;
  }

  /**
   * Get the current averaged loss.
   *
   * @returns {number} Smoothed average loss ratio
   */
  getAvgLoss(): number {
    return this.avgLoss;
  }

  /**
   * Check if congestion control is in manual mode.
   *
   * @returns {boolean}
   */
  isManualMode(): boolean {
    return this._manualMode;
  }

  /**
   * Set the delta timer to a manual override value.
   * Disables automatic congestion control adjustments.
   *
   * @param {number} value - Manual delta timer value (ms)
   */
  setManualDeltaTimer(value: number): void {
    this._manualMode = true;
    this.currentDeltaTimer = value;
  }

  /**
   * Re-enable automatic congestion control after manual override.
   */
  enableAutoMode(): void {
    this._manualMode = false;
    this.lastAdjustment = performance.now();
  }

  /**
   * Get the current state for diagnostics/API.
   *
   * @returns {Object} Current congestion control state
   */
  getState(): {
    enabled: boolean;
    manualMode: boolean;
    currentDeltaTimer: number;
    nominalDeltaTimer: number;
    avgRTT: number;
    avgLoss: number;
    targetRTT: number;
    minDeltaTimer: number;
    maxDeltaTimer: number;
    adjustInterval: number;
    maxAdjustment: number;
  } {
    return {
      enabled: this.enabled,
      manualMode: this._manualMode,
      currentDeltaTimer: this.currentDeltaTimer,
      nominalDeltaTimer: this.nominalDeltaTimer,
      avgRTT: Math.round(this.avgRTT * 100) / 100,
      avgLoss: Math.round(this.avgLoss * 10000) / 10000,
      targetRTT: this.targetRTT,
      minDeltaTimer: this.minDeltaTimer,
      maxDeltaTimer: this.maxDeltaTimer,
      adjustInterval: this.adjustInterval,
      maxAdjustment: this.maxAdjustment
    };
  }
}

export function createCongestionControl(config: CongestionConfig = {}): CongestionControl {
  return new CongestionControl(config);
}
