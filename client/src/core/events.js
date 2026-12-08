/**
 * Shared constants, mode definitions, and lightweight typed EventBus.
 */

export const MODES = {
  NORMAL: 'Normal',
  CAUTIOUS: 'Cautious',
  DEFENSIVE: 'Defensive',
  OFFLINE_FIRST: 'Offline-first',
};

export const MODE_ORDER = [
  MODES.NORMAL,
  MODES.CAUTIOUS,
  MODES.DEFENSIVE,
  MODES.OFFLINE_FIRST,
];

export const PRIORITIES = {
  P0: 0, // User-blocking: quiz submit, lesson body, search
  P1: 1, // Visible content: hero images, video
  P2: 2, // Background: analytics, thumbnails, recommendations
};

export const PROFILE_DEFS = {
  stable: {
    id: 'stable',
    label: 'Stable',
    description: '50 ms RTT, 0% loss, 10 Mbps',
  },
  gradual_decay: {
    id: 'gradual_decay',
    label: 'Gradual Decay',
    description: 'Healthy 12s, then RTT ramps 50 -> 1500 ms over 20s, loss -> 15%',
  },
  sudden_drop: {
    id: 'sudden_drop',
    label: 'Sudden Drop',
    description: 'Stable 15s, then sudden 2000 ms RTT and 30% loss',
  },
  flapping: {
    id: 'flapping',
    label: 'Flapping',
    description: 'Alternates good and bad every 4-6s',
  },
  tunnel: {
    id: 'tunnel',
    label: 'Tunnel',
    description: 'Stable 12s, offline 15s, then recovers',
  },
};

export class EventBus {
  constructor() {
    this.listeners = new Map();
  }

  on(event, fn) {
    if (!this.listeners.has(event)) {
      this.listeners.set(event, new Set());
    }
    this.listeners.get(event).add(fn);
    return () => this.off(event, fn);
  }

  off(event, fn) {
    const set = this.listeners.get(event);
    if (set) set.delete(fn);
  }

  emit(event, payload) {
    const set = this.listeners.get(event);
    if (!set) return;
    for (const fn of set) {
      try {
        fn(payload);
      } catch (err) {
        console.error(`[EventBus] listener error for ${event}:`, err);
      }
    }
  }
}

export function clamp(val, min, max) {
  return Math.max(min, Math.min(max, val));
}

export function median(values) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? (sorted[mid - 1] + sorted[mid]) / 2
    : sorted[mid];
}

export function stdDev(values) {
  if (values.length < 2) return 0;
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  const variance = values.reduce((acc, v) => acc + (v - mean) ** 2, 0) / values.length;
  return Math.sqrt(variance);
}
