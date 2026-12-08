/**
 * Single gateway for all application HTTP requests.
 * Integrates Simulator, Scheduler, Compressor, Telemetry, and Retry with Exponential Backoff.
 */

import { PRIORITIES } from './events.js';
import { makeIdempotencyKey } from './executors/scheduler.js';

export class NetClient {
  constructor(bus, { simulator, scheduler, compressor }) {
    this.bus = bus;
    this.simulator = simulator;
    this.scheduler = scheduler;
    this.compressor = compressor;
    this.telemetry = null;
    this.bypassSw = false;
    this.totalBytesTransferred = 0;
    this.totalRequests = 0;
    this.failedUserRequests = 0;
  }

  attachTelemetry(telemetry) {
    this.telemetry = telemetry;
  }

  resetMetrics() {
    this.totalBytesTransferred = 0;
    this.totalRequests = 0;
    this.failedUserRequests = 0;
    this.compressor.resetStats();
  }

  setBypassSw(bypass) {
    this.bypassSw = Boolean(bypass);
    if (typeof navigator !== 'undefined' && navigator.serviceWorker?.controller) {
      navigator.serviceWorker.controller.postMessage({
        type: 'SET_BYPASS',
        bypass: this.bypassSw,
      });
    }
  }

  async ping() {
    const t0 = performance.now();
    // Apply simulator directly to /api/ping (SW passes /api/ping straight through without delaying it)
    await this.simulator.applyDelayAndLoss({ reqBytes: 32, respBytes: 48 });
    const resp = await fetch(`/api/ping?t=${Date.now()}`, { cache: 'no-store' });
    if (!resp.ok) throw new Error(`Ping HTTP ${resp.status}`);
    await resp.json();
    return performance.now() - t0;
  }

  async fetchRaw(url, options = {}) {
    const {
      method = 'GET',
      headers = {},
      body = undefined,
      priority = PRIORITIES.P0,
      retries = 0,
      bypassScheduler = false,
      userFacing = false,
      timeoutMs = 12000,
      tag = 'api',
    } = options;

    const runAttempt = async () => {
      let attempt = 0;
      while (true) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        const t0 = performance.now();
        try {
          const swControlled =
            typeof navigator !== 'undefined' &&
            Boolean(navigator.serviceWorker?.controller) &&
            !this.bypassSw;

          const reqBytes =
            typeof body === 'string'
              ? new TextEncoder().encode(body).byteLength
              : body instanceof ArrayBuffer
                ? body.byteLength
                : 128;

          // If SW is not controlling or bypassed, simulate delay/loss in page context
          if (!swControlled) {
            await this.simulator.applyDelayAndLoss({
              reqBytes,
              respBytes: url.includes('/api/media/') ? 120000 : 2500,
              signal: controller.signal,
            });
          }

          const fetchHeaders = { ...headers };
          if (this.bypassSw) fetchHeaders['X-WP-Bypass-SW'] = '1';

          const resp = await fetch(url, {
            method,
            headers: fetchHeaders,
            body,
            signal: controller.signal,
          });

          const simAppliedBySw = resp.headers.get('X-WP-Sim-Applied') === '1';
          const fromCache = resp.headers.get('X-WP-Cache') === 'HIT';

          if (!resp.ok) {
            throw new Error(`HTTP ${resp.status}`);
          }

          const clone = resp.clone();
          const buf = await clone.arrayBuffer();
          const respBytes = buf.byteLength;
          const elapsedMs = performance.now() - t0;

          this.totalRequests += 1;
          if (!fromCache) {
            this.totalBytesTransferred += reqBytes + respBytes;
          }

          if (this.telemetry) {
            this.telemetry.recordRequestOutcome({
              ok: true,
              rttMs: elapsedMs,
              bytes: respBytes,
              url,
              fromCache: fromCache && !simAppliedBySw,
            });
          }

          this.bus.emit('net:request', {
            url,
            method,
            ok: true,
            ms: Math.round(elapsedMs),
            bytes: respBytes,
            fromCache,
            tag,
          });

          return resp;
        } catch (err) {
          const elapsedMs = performance.now() - t0;
          if (this.telemetry) {
            this.telemetry.recordRequestOutcome({
              ok: false,
              rttMs: elapsedMs,
              bytes: 0,
              url,
              fromCache: false,
            });
          }

          if (attempt < retries) {
            attempt += 1;
            const backoff = Math.min(2500, 200 * 2 ** (attempt - 1)) + Math.random() * 120;
            await new Promise((r) => setTimeout(r, backoff));
            continue;
          }

          this.totalRequests += 1;
          if (userFacing) this.failedUserRequests += 1;
          this.bus.emit('net:request', {
            url,
            method,
            ok: false,
            ms: Math.round(elapsedMs),
            error: err.message,
            tag,
          });
          throw err;
        } finally {
          clearTimeout(timer);
        }
      }
    };

    if (bypassScheduler || !this.scheduler) {
      return runAttempt();
    }
    return this.scheduler.schedule(priority, `${method} ${url}`, runAttempt);
  }

  async fetchJson(url, options = {}) {
    const resp = await this.fetchRaw(url, options);
    const clone = resp.clone();
    const buf = await clone.arrayBuffer();
    const data = JSON.parse(new TextDecoder().decode(buf));
    if (data && typeof data === 'object' && !Array.isArray(data)) {
      data._bytes = buf.byteLength;
      data._fromCache = resp.headers.get('X-WP-Cache') === 'HIT';
    }
    return data;
  }

  async postJson(url, payload, options = {}) {
    const rawJson = JSON.stringify(payload);
    const { body, compressed, rawBytes, sentBytes } = await this.compressor.maybeCompressJson(rawJson);
    const idemKey = options.idempotencyKey || makeIdempotencyKey('req');
    const headers = {
      'Content-Type': 'application/json',
      'X-Idempotency-Key': idemKey,
      ...(options.headers || {}),
    };
    if (compressed) {
      headers['Content-Encoding'] = 'gzip';
    }

    const resp = await this.fetchRaw(url, {
      ...options,
      method: 'POST',
      headers,
      body,
      retries: options.retries ?? (this.scheduler?.adaptationEnabled ? 2 : 0),
    });
    const json = await resp.json();
    return {
      ...json,
      _compressed: compressed,
      _rawBytes: rawBytes,
      _sentBytes: sentBytes,
    };
  }
}
