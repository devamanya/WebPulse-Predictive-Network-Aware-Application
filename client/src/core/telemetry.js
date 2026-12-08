/**
 * 1 Hz connection telemetry collector with rolling windows and baseline normalization.
 */

import { median, stdDev } from './events.js';

export class TelemetryCollector {
  constructor(bus, netClient) {
    this.bus = bus;
    this.netClient = netClient;
    this.samples = [];          // up to 60 samples (60s window for charts)
    this.recentRequests = [];   // last 20 request outcomes
    this.healthyBaselineSamples = [];
    this.baselineRtt = null;
    this.throughputSamples = [];
    this.medianThroughput = 450000; // 450 KB/s initial reference until measured
    this._timer = null;
    this._pingInFlight = false;
    this.tickCount = 0;

    if (typeof window !== 'undefined') {
      window.addEventListener('online', () => this.bus.emit('network:browser-status', { online: true }));
      window.addEventListener('offline', () => this.bus.emit('network:browser-status', { online: false }));
    }
  }

  start() {
    if (this._timer) return;
    this.sampleTick();
    this._timer = setInterval(() => this.sampleTick(), 1000);
  }

  stop() {
    if (this._timer) {
      clearInterval(this._timer);
      this._timer = null;
    }
  }

  reset() {
    this.samples = [];
    this.recentRequests = [];
    this.healthyBaselineSamples = [];
    this.baselineRtt = null;
    this.throughputSamples = [];
    this.medianThroughput = 450000;
    this.tickCount = 0;
  }

  recordRequestOutcome({ ok, rttMs, bytes = 0, url = '', fromCache = false }) {
    // Cache hits reflect fast local reads; exclude cache hits from network failure/RTT degradation
    if (fromCache) return;

    this.recentRequests.push({ ts: Date.now(), ok, rttMs, bytes, url });
    if (this.recentRequests.length > 20) this.recentRequests.shift();

    if (ok && bytes >= 512 && rttMs > 0) {
      const tput = (bytes / rttMs) * 1000; // bytes/sec
      this.throughputSamples.push(tput);
      if (this.throughputSamples.length > 20) this.throughputSamples.shift();
      if (this.throughputSamples.length >= 3) {
        this.medianThroughput = Math.max(40000, median(this.throughputSamples));
      }
    }
  }

  getBrowserHints() {
    const conn = typeof navigator !== 'undefined' ? navigator.connection : null;
    return {
      effectiveType: conn?.effectiveType || '4g',
      downlink: conn?.downlink ?? 10,
      rttHint: conn?.rtt ?? 50,
      saveData: Boolean(conn?.saveData),
      online: typeof navigator !== 'undefined' ? navigator.onLine : true,
    };
  }

  async sampleTick() {
    this.tickCount += 1;
    let pingRtt = null;
    let pingOk = false;

    if (!this._pingInFlight && this.netClient) {
      this._pingInFlight = true;
      const t0 = performance.now();
      try {
        await this.netClient.ping();
        pingRtt = Math.max(5, performance.now() - t0);
        pingOk = true;
      } catch {
        pingRtt = Math.max(1500, (this.baselineRtt || 55) * 6);
        pingOk = false;
      } finally {
        this._pingInFlight = false;
      }
    } else if (this.samples.length) {
      pingRtt = this.samples[this.samples.length - 1].rtt;
      pingOk = true;
    } else {
      pingRtt = 50;
      pingOk = true;
    }

    this.recordRequestOutcome({ ok: pingOk, rttMs: pingRtt, bytes: pingOk ? 64 : 0, url: '/api/ping' });

    // Baseline = median RTT over first 10 healthy seconds (min floor 25ms for reliable ratios)
    if (pingOk && this.healthyBaselineSamples.length < 10) {
      this.healthyBaselineSamples.push(pingRtt);
      this.baselineRtt = Math.max(25, median(this.healthyBaselineSamples));
    } else if (!this.baselineRtt) {
      this.baselineRtt = Math.max(25, pingRtt);
    }

    const last10Samples = this.samples.slice(-9).map((s) => s.rtt).concat([pingRtt]);
    const jitter = stdDev(last10Samples);

    const last10Reqs = this.recentRequests.slice(-10);
    const failures = last10Reqs.filter((r) => !r.ok).length;
    const failRate = last10Reqs.length ? failures / last10Reqs.length : 0;

    // Estimate current throughput from recent large responses or infer from ping RTT ratio
    const recentTput = this.throughputSamples.length
      ? this.throughputSamples[this.throughputSamples.length - 1]
      : this.medianThroughput * Math.min(1, (this.baselineRtt || 50) / Math.max(1, pingRtt));

    const hints = this.getBrowserHints();
    const sample = {
      t: Date.now(),
      tick: this.tickCount,
      rtt: Number(pingRtt.toFixed(1)),
      jitter: Number(jitter.toFixed(1)),
      failRate: Number(failRate.toFixed(3)),
      throughput: Math.round(pingOk ? recentTput : 0),
      baselineRtt: Number((this.baselineRtt || 50).toFixed(1)),
      medianThroughput: Math.round(this.medianThroughput),
      effectiveType: hints.effectiveType,
      online: hints.online,
      pingOk,
    };

    this.samples.push(sample);
    if (this.samples.length > 60) this.samples.shift();

    this.bus.emit('telemetry:sample', sample);
    return sample;
  }

  getHistory() {
    return this.samples;
  }

  getLatest() {
    return this.samples[this.samples.length - 1] || null;
  }
}
