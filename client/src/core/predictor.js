/**
 * Transparent heuristic connectivity predictor with linear-regression slope,
 * EWMA smoothing, risk score (0..1), ETA to degradation, and hysteresis.
 */

import { MODES, MODE_ORDER, clamp } from './events.js';

export function linearRegressionSlope(values) {
  const n = values.length;
  if (n < 3) return 0;
  let sumX = 0;
  let sumY = 0;
  let sumXY = 0;
  let sumXX = 0;
  for (let i = 0; i < n; i++) {
    sumX += i;
    sumY += values[i];
    sumXY += i * values[i];
    sumXX += i * i;
  }
  const denom = n * sumXX - sumX * sumX;
  if (denom === 0) return 0;
  return (n * sumXY - sumX * sumY) / denom; // ms per 1-second tick
}

function norm(value, low, high) {
  if (high <= low) return 0;
  return clamp((value - low) / (high - low), 0, 1);
}

export class ConnectivityPredictor {
  constructor(bus) {
    this.bus = bus;
    this.rttEwma = null;
    this.alpha = 0.3;
    this.currentMode = MODES.NORMAL;
    this.upStreak = 0;
    this.downStreak = 0;
    this.lastCandidateUp = null;
    this.history = [];
  }

  reset() {
    this.rttEwma = null;
    this.currentMode = MODES.NORMAL;
    this.upStreak = 0;
    this.downStreak = 0;
    this.lastCandidateUp = null;
    this.history = [];
  }

  evaluate(sample, recentHistory, { forceOffline = false } = {}) {
    const baseline = Math.max(25, sample.baselineRtt || 50);
    if (this.rttEwma === null) {
      this.rttEwma = sample.rtt;
    } else {
      this.rttEwma = this.alpha * sample.rtt + (1 - this.alpha) * this.rttEwma;
    }

    const rttRatio = this.rttEwma / baseline;
    const window10 = recentHistory.slice(-10).map((s) => s.rtt);
    const slope = linearRegressionSlope(window10); // ms/s
    const jitterNorm = sample.jitter / baseline;
    const failRate = sample.failRate || 0;
    const medTput = Math.max(1, sample.medianThroughput || 450000);
    const tputDrop = clamp(1 - sample.throughput / medTput, 0, 1);

    // Weighted risk heuristic (Section 6.3)
    const rawRisk =
      0.30 * norm(rttRatio, 1.0, 6.0) +
      0.25 * norm(slope, 0, 100) +
      0.15 * norm(jitterNorm, 0, 2.5) +
      0.20 * clamp(failRate, 0, 1) +
      0.10 * tputDrop;

    const risk = clamp(
      forceOffline || !sample.online ? Math.max(0.92, rawRisk) : rawRisk,
      0,
      1
    );

    // ETA to degraded threshold (3x baseline)
    const targetRtt = 3 * baseline;
    let etaSeconds = null;
    if (forceOffline || !sample.online || failRate > 0.2 || this.rttEwma >= targetRtt) {
      etaSeconds = 0;
    } else if (slope > 1.2) {
      const rawEta = (targetRtt - this.rttEwma) / slope;
      etaSeconds = Math.round(clamp(rawEta, 1, 30));
    }

    // Target mode from thresholds
    let targetMode = MODES.NORMAL;
    if (forceOffline || !sample.online || risk >= 0.80) {
      targetMode = MODES.OFFLINE_FIRST;
    } else if (risk >= 0.60) {
      targetMode = MODES.DEFENSIVE;
    } else if (risk >= 0.35) {
      targetMode = MODES.CAUTIOUS;
    }

    // Hysteresis: escalate after 2 consecutive ticks (immediate on hard offline);
    // de-escalate only after staying below lower threshold for 10 consecutive ticks.
    const curIdx = MODE_ORDER.indexOf(this.currentMode);
    const tgtIdx = MODE_ORDER.indexOf(targetMode);

    if (forceOffline || !sample.online) {
      this.currentMode = MODES.OFFLINE_FIRST;
      this.upStreak = 0;
      this.downStreak = 0;
    } else if (tgtIdx > curIdx) {
      this.downStreak = 0;
      if (this.lastCandidateUp === targetMode) {
        this.upStreak += 1;
      } else {
        this.lastCandidateUp = targetMode;
        this.upStreak = 1;
      }
      if (this.upStreak >= 2) {
        this.currentMode = targetMode;
        this.upStreak = 0;
        this.lastCandidateUp = null;
      }
    } else if (tgtIdx < curIdx) {
      this.upStreak = 0;
      this.lastCandidateUp = null;
      const lowerThresholds = {
        [MODES.CAUTIOUS]: 0.28,
        [MODES.DEFENSIVE]: 0.52,
        [MODES.OFFLINE_FIRST]: 0.72,
      };
      const mustStayBelow = lowerThresholds[this.currentMode] ?? 0.30;
      if (risk < mustStayBelow) {
        this.downStreak += 1;
        if (this.downStreak >= 10) {
          this.currentMode = targetMode;
          this.downStreak = 0;
        }
      } else {
        this.downStreak = 0;
      }
    } else {
      this.upStreak = 0;
      this.downStreak = 0;
      this.lastCandidateUp = null;
    }

    const prediction = {
      t: sample.t,
      tick: sample.tick,
      risk: Number(risk.toFixed(3)),
      etaSeconds,
      mode: this.currentMode,
      targetMode,
      features: {
        rttEwma: Number(this.rttEwma.toFixed(1)),
        rttRatio: Number(rttRatio.toFixed(2)),
        slope: Number(slope.toFixed(1)),
        jitterNorm: Number(jitterNorm.toFixed(2)),
        failRate: Number(failRate.toFixed(2)),
        tputDrop: Number(tputDrop.toFixed(2)),
      },
    };

    this.history.push(prediction);
    if (this.history.length > 60) this.history.shift();
    this.bus.emit('predictor:update', prediction);
    return prediction;
  }
}
