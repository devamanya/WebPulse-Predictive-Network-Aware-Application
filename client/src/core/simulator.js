/**
 * Seeded network simulator with manual controls and 5 reproducible scripted profiles.
 * Shares active profile with the Service Worker so cache hits skip the penalty while
 * cache-miss network fetches pay the simulated latency, bandwidth, and packet-loss cost.
 */

export function createSeededRng(seed = 42) {
  let state = seed >>> 0;
  return function nextRandom() {
    state = (state + 0x6D2B79F5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Pure deterministic profile curve evaluator at elapsed seconds `t`.
 * Used both live by NetworkSimulator and offline by PredictionAccuracy evaluator.
 */
export function evaluateProfileAtTime(profileId, t, seed = 42) {
  if (profileId === 'stable') {
    return {
      latencyMs: 50,
      jitterMs: 6,
      bandwidthKbps: 10000,
      lossPct: 0,
      outage: false,
    };
  }

  if (profileId === 'gradual_decay') {
    // 0..12s healthy baseline -> 12..32s ramp -> 32..48s degraded -> 48..60s recover
    if (t < 12) {
      return { latencyMs: 50, jitterMs: 6, bandwidthKbps: 8000, lossPct: 0, outage: false };
    }
    if (t < 32) {
      const p = (t - 12) / 20;
      const curve = p * p; // accelerating bufferbloat ramp: early rising jitter/slope before 3x RTT
      return {
        latencyMs: Math.round(50 + curve * 1450),
        jitterMs: Math.round(6 + p * 220),
        bandwidthKbps: Math.round(8000 - p * 7820), // down to 180 kbps
        lossPct: Number((curve * 15).toFixed(1)),
        outage: false,
      };
    }
    if (t < 48) {
      return { latencyMs: 1500, jitterMs: 226, bandwidthKbps: 180, lossPct: 15, outage: false };
    }
    const rec = Math.min(1, (t - 48) / 8);
    return {
      latencyMs: Math.round(1500 - rec * 1450),
      jitterMs: Math.round(226 - rec * 220),
      bandwidthKbps: Math.round(180 + rec * 7820),
      lossPct: Number((15 * (1 - rec)).toFixed(1)),
      outage: false,
    };
  }

  if (profileId === 'sudden_drop') {
    if (t < 15) {
      return { latencyMs: 50, jitterMs: 6, bandwidthKbps: 8000, lossPct: 0, outage: false };
    }
    if (t < 45) {
      return { latencyMs: 2000, jitterMs: 320, bandwidthKbps: 140, lossPct: 30, outage: false };
    }
    return { latencyMs: 55, jitterMs: 8, bandwidthKbps: 8000, lossPct: 0, outage: false };
  }

  if (profileId === 'flapping') {
    if (t < 10) {
      return { latencyMs: 50, jitterMs: 5, bandwidthKbps: 8000, lossPct: 0, outage: false };
    }
    // Deterministic 4..6s phases using seeded RNG
    const rng = createSeededRng(seed + 101);
    let cursor = 10;
    let bad = true;
    while (cursor <= t) {
      const dur = 4 + rng() * 2;
      if (t < cursor + dur) {
        return bad
          ? { latencyMs: 1150, jitterMs: 260, bandwidthKbps: 200, lossPct: 22, outage: false }
          : { latencyMs: 55, jitterMs: 8, bandwidthKbps: 7500, lossPct: 0, outage: false };
      }
      cursor += dur;
      bad = !bad;
    }
    return { latencyMs: 55, jitterMs: 8, bandwidthKbps: 7500, lossPct: 0, outage: false };
  }

  if (profileId === 'tunnel') {
    if (t < 12) {
      return { latencyMs: 50, jitterMs: 6, bandwidthKbps: 8000, lossPct: 0, outage: false };
    }
    if (t < 27) {
      return { latencyMs: 2500, jitterMs: 0, bandwidthKbps: 0, lossPct: 100, outage: true };
    }
    return { latencyMs: 55, jitterMs: 8, bandwidthKbps: 8000, lossPct: 0, outage: false };
  }

  return { latencyMs: 50, jitterMs: 6, bandwidthKbps: 8000, lossPct: 0, outage: false };
}

export class NetworkSimulator {
  constructor(bus) {
    this.bus = bus;
    this.seed = 42;
    this.rng = createSeededRng(this.seed);
    this.activeProfileId = 'stable'; // 'manual' | 'stable' | 'gradual_decay' | 'sudden_drop' | 'flapping' | 'tunnel'
    this.profileStartedAt = Date.now();
    this.simElapsedOverrideSec = null;
    this.timeScale = 1;

    this.state = {
      latencyMs: 50,
      jitterMs: 6,
      bandwidthKbps: 10000,
      lossPct: 0,
      outage: false,
    };

    this.channel = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel('webpulse-sim') : null;
    this._timer = null;
  }

  start() {
    if (this._timer) return;
    this._timer = setInterval(() => this.tick(), 500);
    this.syncToServiceWorker();
  }

  stop() {
    if (this._timer) {
      clearInterval(this._timer);
      this._timer = null;
    }
  }

  setSeed(seed) {
    this.seed = Number(seed) || 42;
    this.rng = createSeededRng(this.seed);
  }

  setProfile(profileId, seed = this.seed) {
    this.setSeed(seed);
    this.activeProfileId = profileId;
    this.profileStartedAt = Date.now();
    this.simElapsedOverrideSec = null;
    this.tick();
    this.bus.emit('simulator:profile', { profileId, seed: this.seed });
  }

  setManual(partial) {
    this.activeProfileId = 'manual';
    this.state = { ...this.state, ...partial };
    this.syncToServiceWorker();
    this.bus.emit('simulator:update', this.getSnapshot());
  }

  setElapsedOverride(sec) {
    this.simElapsedOverrideSec = sec;
    this.tick();
  }

  getElapsedSeconds() {
    if (this.simElapsedOverrideSec !== null) return this.simElapsedOverrideSec;
    return ((Date.now() - this.profileStartedAt) / 1000) * this.timeScale;
  }

  tick() {
    if (this.activeProfileId !== 'manual') {
      const elapsed = this.getElapsedSeconds();
      this.state = evaluateProfileAtTime(this.activeProfileId, elapsed, this.seed);
    }
    this.syncToServiceWorker();
    this.bus.emit('simulator:update', this.getSnapshot());
  }

  getSnapshot() {
    return {
      profileId: this.activeProfileId,
      seed: this.seed,
      elapsedSec: Number(this.getElapsedSeconds().toFixed(1)),
      ...this.state,
    };
  }

  syncToServiceWorker() {
    const payload = {
      type: 'SET_SIM_PROFILE',
      profile: { ...this.state, profileId: this.activeProfileId },
    };
    if (this.channel) {
      this.channel.postMessage(payload);
    }
    if (typeof navigator !== 'undefined' && navigator.serviceWorker?.controller) {
      navigator.serviceWorker.controller.postMessage(payload);
    }
  }

  /**
   * Simulate latency, jitter, packet loss, and bandwidth transfer delay in page context
   * when a request is not already delayed by the Service Worker.
   */
  async applyDelayAndLoss({ reqBytes = 0, respBytes = 512, signal = null } = {}) {
    const { latencyMs, jitterMs, bandwidthKbps, lossPct, outage } = this.state;

    if (outage || (typeof navigator !== 'undefined' && navigator.onLine === false)) {
      await this._wait(Math.min(250, Math.max(40, latencyMs * 0.15)), signal);
      throw new Error('Simulated network outage');
    }

    const jitter = jitterMs > 0 ? this.rng() * jitterMs : 0;
    const totalBytes = reqBytes + respBytes;
    const bwDelayMs =
      bandwidthKbps > 0 ? ((totalBytes * 8) / (bandwidthKbps * 1000)) * 1000 : 1200;
    const waitMs = Math.max(0, latencyMs + jitter + bwDelayMs);

    if (this.rng() * 100 < lossPct) {
      await this._wait(Math.min(waitMs, 900), signal);
      throw new Error(`Simulated packet loss (${lossPct}%)`);
    }

    if (waitMs > 0) {
      await this._wait(waitMs, signal);
    }
    return { simulatedDelayMs: waitMs };
  }

  _wait(ms, signal) {
    if (ms <= 0) return Promise.resolve();
    return new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(new DOMException('Aborted', 'AbortError'));
      const id = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      const onAbort = () => {
        clearTimeout(id);
        reject(new DOMException('Aborted', 'AbortError'));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }
}
