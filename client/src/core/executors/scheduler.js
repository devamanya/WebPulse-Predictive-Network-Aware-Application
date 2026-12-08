/**
 * Priority request scheduler (P0 user-blocking, P1 visible content, P2 background).
 * In Defensive mode, holds P2 and throttles P1 concurrency; releases on recovery.
 */

import { MODES, PRIORITIES } from '../events.js';

export function makeIdempotencyKey(prefix = 'wp') {
  const rand = Math.random().toString(36).slice(2, 10);
  return `${prefix}-${Date.now()}-${rand}`;
}

export class RequestScheduler {
  constructor(bus) {
    this.bus = bus;
    this.mode = MODES.NORMAL;
    this.adaptationEnabled = true;
    this.inFlight = 0;
    this.p1InFlight = 0;
    this.queue = []; // { priority, task, resolve, reject, label, enqueuedAt }
    this.heldCount = 0;
  }

  reset() {
    while (this.queue.length) {
      const item = this.queue.shift();
      item.reject(new Error('Scheduler reset'));
    }
    this.inFlight = 0;
    this.p1InFlight = 0;
    this.heldCount = 0;
    this.mode = MODES.NORMAL;
  }

  applyMode(mode, adaptationEnabled) {
    this.adaptationEnabled = adaptationEnabled;
    const prev = this.mode;
    this.mode = adaptationEnabled ? mode : MODES.NORMAL;
    this._pump();

    if (prev !== this.mode && this.mode === MODES.DEFENSIVE) {
      const msg = 'Scheduler holding P2 background requests & throttling P1';
      this.bus.emit('action:log', { t: Date.now(), category: 'scheduler', message: msg });
      return msg;
    }
    if (prev === MODES.DEFENSIVE && (this.mode === MODES.CAUTIOUS || this.mode === MODES.NORMAL)) {
      const pending = this.queue.length;
      if (pending > 0) {
        const msg = `Released ${pending} queued request(s) after recovery`;
        this.bus.emit('action:log', { t: Date.now(), category: 'scheduler', message: msg });
        return msg;
      }
    }
    return null;
  }

  schedule(priority, label, taskFn) {
    // When adaptation is OFF, execute immediately without priority holding/throttling
    if (!this.adaptationEnabled) {
      return taskFn();
    }

    return new Promise((resolve, reject) => {
      this.queue.push({
        priority,
        label,
        taskFn,
        resolve,
        reject,
        enqueuedAt: Date.now(),
      });
      this.queue.sort((a, b) => a.priority - b.priority || a.enqueuedAt - b.enqueuedAt);
      this._pump();
    });
  }

  _canRun(priority) {
    if (!this.adaptationEnabled || this.mode === MODES.NORMAL || this.mode === MODES.CAUTIOUS) {
      return this.inFlight < 6;
    }
    if (this.mode === MODES.DEFENSIVE) {
      if (priority === PRIORITIES.P2) return false; // Hold P2 in Defensive
      if (priority === PRIORITIES.P1) return this.p1InFlight < 1 && this.inFlight < 3; // Throttle P1
      return this.inFlight < 4; // Allow P0
    }
    // Offline-first: only P0 allowed to try cache/SW or fail fast; P1/P2 held
    if (priority === PRIORITIES.P0) return this.inFlight < 2;
    return false;
  }

  _pump() {
    let idx = 0;
    while (idx < this.queue.length) {
      const item = this.queue[idx];
      if (!this._canRun(item.priority)) {
        idx += 1;
        continue;
      }
      this.queue.splice(idx, 1);
      this._execute(item);
    }
    this.heldCount = this.queue.length;
    this.bus.emit('scheduler:stats', {
      queued: this.queue.length,
      inFlight: this.inFlight,
    });
  }

  async _execute(item) {
    this.inFlight += 1;
    if (item.priority === PRIORITIES.P1) this.p1InFlight += 1;
    try {
      const res = await item.taskFn();
      item.resolve(res);
    } catch (err) {
      item.reject(err);
    } finally {
      this.inFlight -= 1;
      if (item.priority === PRIORITIES.P1) this.p1InFlight -= 1;
      this._pump();
    }
  }

  getStats() {
    return {
      queued: this.queue.length,
      inFlight: this.inFlight,
      mode: this.mode,
    };
  }
}
