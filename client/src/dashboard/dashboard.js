/**
 * WebPulse Observatory Dashboard UI:
 * - Live Monitor: risk gauge + ETA, mode pill, telemetry charts, simulator controls
 * - Timeline & Logs: chronological prediction/action/degradation timeline & action log
 * - Benchmarks & Accuracy: OFF vs ON benchmark runner + Section 9 5-profile accuracy evaluator
 */

import { MODES, PROFILE_DEFS } from '../core/events.js';
import {
  drawBenchmarkBarChart,
  drawRiskGauge,
  drawTelemetryCharts,
} from './charts.js';
import {
  BenchmarkHarness,
  evaluatePredictionAccuracyAllProfiles,
} from '../bench/benchmark.js';

export class WebPulseDashboard {
  constructor(rootEl, runtime) {
    this.root = rootEl;
    this.runtime = runtime;
    this.harness = new BenchmarkHarness(runtime);
    this.activeTab = 'live';
    this.actionLog = [];
    this.timelineEvents = [];
    this.accuracyReport = null;
  }

  init() {
    this.render();
    this._bindEvents();
    this._refreshMetrics();
  }

  _bindEvents() {
    const { bus } = this.runtime;
    bus.on('telemetry:sample', () => this._refreshMetrics());
    bus.on('predictor:update', () => this._refreshMetrics());
    bus.on('simulator:update', (snap) => this._syncSimulatorControls(snap));
    bus.on('action:log', (entry) => {
      this.actionLog.unshift(entry);
      if (this.actionLog.length > 60) this.actionLog.pop();
      this._renderActionLog();
    });
    bus.on('timeline:event', (evt) => {
      this.timelineEvents.unshift(evt);
      if (this.timelineEvents.length > 60) this.timelineEvents.pop();
      this._renderTimeline();
    });
    bus.on('policy:adaptation', ({ enabled }) => {
      const toggle = this.root.querySelector('#wp-adapt-toggle');
      if (toggle) toggle.checked = enabled;
    });
  }

  render() {
    const profileButtons = Object.values(PROFILE_DEFS)
      .map(
        (p) =>
          `<button class="btn btn-profile" data-profile="${p.id}" title="${p.description}">${p.label}</button>`
      )
      .join('');

    this.root.innerHTML = `
      <div class="wp-header">
        <div>
          <h2>WebPulse Observatory</h2>
          <p class="wp-sub">Predicts bad networks 5–30s ahead &amp; adapts proactively</p>
        </div>
        <div class="wp-header-controls">
          <label class="switch-label" title="Toggle WebPulse adaptation ON/OFF">
            <input id="wp-adapt-toggle" type="checkbox" checked />
            <span>Adaptation ON</span>
          </label>
          <span id="wp-mode-pill" class="mode-pill mode-normal">Normal</span>
        </div>
      </div>

      <div class="wp-tabs">
        <button class="wp-tab active" data-tab="live">Live Monitor</button>
        <button class="wp-tab" data-tab="timeline">Timeline &amp; Logs</button>
        <button class="wp-tab" data-tab="bench">Benchmarks &amp; Accuracy</button>
      </div>

      <div id="wp-tab-live" class="wp-tab-pane">
        <div class="wp-top-grid">
          <div class="wp-card wp-gauge-card">
            <div class="wp-card-title">Prediction Risk &amp; ETA</div>
            <canvas id="wp-gauge-canvas" height="165"></canvas>
            <div id="wp-feature-pills" class="wp-feature-pills"></div>
          </div>

          <div class="wp-card wp-stats-card">
            <div class="wp-card-title">Live Telemetry &amp; Execution</div>
            <div class="wp-kpi-grid">
              <div class="kpi"><span>RTT / Base</span><strong id="kpi-rtt">--</strong></div>
              <div class="kpi"><span>Slope</span><strong id="kpi-slope">--</strong></div>
              <div class="kpi"><span>Jitter</span><strong id="kpi-jitter">--</strong></div>
              <div class="kpi"><span>Fail Rate</span><strong id="kpi-fail">--</strong></div>
              <div class="kpi"><span>Media Tier</span><strong id="kpi-media">high / high</strong></div>
              <div class="kpi"><span>Queued / Saved</span><strong id="kpi-exec">0 / 0 KB</strong></div>
            </div>
          </div>
        </div>

        <div class="wp-card">
          <div class="wp-card-title">Last 60s: RTT, Failure Rate &amp; Throughput</div>
          <canvas id="wp-chart-canvas" height="150"></canvas>
        </div>

        <div class="wp-card">
          <div class="wp-card-head">
            <div class="wp-card-title">Network Simulator</div>
            <div class="wp-sim-utils">
              <label class="chk-small"><input id="wp-bypass-sw" type="checkbox" /> Bypass SW</label>
              <button id="wp-reset-btn" class="btn btn-xs btn-secondary">Reset</button>
              <button id="wp-clear-btn" class="btn btn-xs btn-danger">Clear Everything</button>
            </div>
          </div>
          <div class="wp-profile-row">${profileButtons}</div>
          <div class="wp-sliders">
            <label>Latency <span id="val-lat">50 ms</span>
              <input id="sim-lat" type="range" min="10" max="2500" step="10" value="50" />
            </label>
            <label>Jitter <span id="val-jit">6 ms</span>
              <input id="sim-jit" type="range" min="0" max="500" step="5" value="6" />
            </label>
            <label>Bandwidth <span id="val-bw">10000 kbps</span>
              <input id="sim-bw" type="range" min="60" max="10000" step="20" value="10000" />
            </label>
            <label>Packet Loss <span id="val-loss">0%</span>
              <input id="sim-loss" type="range" min="0" max="60" step="1" value="0" />
            </label>
          </div>
          <div class="wp-outage-row">
            <label class="switch-label">
              <input id="sim-outage" type="checkbox" />
              <span>Hard Outage</span>
            </label>
            <span id="sim-active-label" class="wp-muted">Profile: Stable</span>
          </div>
        </div>
      </div>

      <div id="wp-tab-timeline" class="wp-tab-pane hidden">
        <div class="wp-card">
          <div class="wp-card-title">Prediction &rarr; Action &rarr; Degradation Timeline</div>
          <div id="wp-timeline-list" class="wp-log-list">
            <div class="wp-muted">Waiting for mode transitions or degradation events...</div>
          </div>
        </div>
        <div class="wp-card">
          <div class="wp-card-title">Executor Action Log</div>
          <div id="wp-action-list" class="wp-log-list">
            <div class="wp-muted">No adaptation actions logged yet.</div>
          </div>
        </div>
      </div>

      <div id="wp-tab-bench" class="wp-tab-pane hidden">
        <div class="wp-card">
          <div class="wp-card-title">Benchmark Harness (Adaptation OFF vs ON)</div>
          <div class="wp-bench-controls">
            <select id="bench-profile">
              <option value="gradual_decay">Gradual Decay</option>
              <option value="sudden_drop">Sudden Drop</option>
              <option value="tunnel">Tunnel (15s Outage)</option>
              <option value="flapping">Flapping</option>
            </select>
            <select id="bench-trials">
              <option value="1">1 trial each</option>
              <option value="3" selected>3 trials each</option>
              <option value="5">5 trials each</option>
            </select>
            <select id="bench-speed">
              <option value="6" selected>6x speed (~10s/trial)</option>
              <option value="1">1x real-time (60s/trial)</option>
            </select>
            <button id="bench-run-btn" class="btn btn-primary">Run OFF vs ON</button>
            <button id="bench-export-btn" class="btn btn-secondary hidden">Export JSON</button>
          </div>
          <div id="bench-progress-wrap" class="hidden">
            <div class="progress-bar"><div id="bench-progress-fill" style="width:0%"></div></div>
            <div id="bench-progress-text" class="wp-muted">Starting...</div>
          </div>
          <div id="bench-results" class="hidden">
            <div id="bench-summary" class="bench-summary"></div>
            <canvas id="bench-chart-canvas" height="175"></canvas>
            <div id="bench-table-wrap"></div>
          </div>
        </div>

        <div class="wp-card">
          <div class="wp-card-head">
            <div class="wp-card-title">Prediction Accuracy (All 5 Profiles)</div>
            <button id="acc-run-btn" class="btn btn-secondary">Measure Accuracy</button>
          </div>
          <div id="acc-results" class="wp-muted">Click "Measure Accuracy" to evaluate hits, misses, false alarms, precision, recall, and average lead time across all 5 seeded profiles.</div>
        </div>
      </div>
    `;

    this._bindDomControls();
  }

  _bindDomControls() {
    // Tabs
    this.root.querySelectorAll('.wp-tab').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.activeTab = btn.dataset.tab;
        this.root.querySelectorAll('.wp-tab').forEach((b) => b.classList.toggle('active', b === btn));
        this.root.querySelectorAll('.wp-tab-pane').forEach((p) => p.classList.add('hidden'));
        this.root.querySelector(`#wp-tab-${this.activeTab}`).classList.remove('hidden');
        if (this.activeTab === 'live') this._refreshMetrics();
      });
    });

    // Adaptation toggle
    this.root.querySelector('#wp-adapt-toggle').addEventListener('change', (e) => {
      this.runtime.policy.setAdaptationEnabled(e.target.checked);
      this._refreshMetrics();
    });

    // Profile buttons
    this.root.querySelectorAll('.btn-profile').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.runtime.simulator.setProfile(btn.dataset.profile);
      });
    });

    // Manual sliders
    const bindSlider = (id, key) => {
      this.root.querySelector(id).addEventListener('input', (e) => {
        this.runtime.simulator.setManual({ [key]: Number(e.target.value) });
      });
    };
    bindSlider('#sim-lat', 'latencyMs');
    bindSlider('#sim-jit', 'jitterMs');
    bindSlider('#sim-bw', 'bandwidthKbps');
    bindSlider('#sim-loss', 'lossPct');

    this.root.querySelector('#sim-outage').addEventListener('change', (e) => {
      this.runtime.simulator.setManual({ outage: e.target.checked });
    });

    this.root.querySelector('#wp-bypass-sw').addEventListener('change', (e) => {
      this.runtime.netClient.setBypassSw(e.target.checked);
    });

    this.root.querySelector('#wp-reset-btn').addEventListener('click', async () => {
      await this.runtime.resetAll({ keepProfile: false });
      this.actionLog = [];
      this.timelineEvents = [];
      this._renderActionLog();
      this._renderTimeline();
      this._refreshMetrics();
    });

    this.root.querySelector('#wp-clear-btn').addEventListener('click', async () => {
      await this.runtime.resetAll({ clearEverything: true });
      await fetch('/api/reset', { method: 'POST' }).catch(() => {});
      this.actionLog = [];
      this.timelineEvents = [];
      this._renderActionLog();
      this._renderTimeline();
      this._refreshMetrics();
    });

    // Benchmark runner
    this.root.querySelector('#bench-run-btn').addEventListener('click', async () => {
      const profileId = this.root.querySelector('#bench-profile').value;
      const trials = Number(this.root.querySelector('#bench-trials').value);
      const speed = Number(this.root.querySelector('#bench-speed').value);
      const runBtn = this.root.querySelector('#bench-run-btn');
      const progWrap = this.root.querySelector('#bench-progress-wrap');
      const progFill = this.root.querySelector('#bench-progress-fill');
      const progText = this.root.querySelector('#bench-progress-text');

      runBtn.disabled = true;
      progWrap.classList.remove('hidden');

      const comparison = await this.harness.runComparison({
        profileId,
        trials,
        speed,
        onStatus: (text, pct) => {
          progText.textContent = text;
          progFill.style.width = `${Math.round(pct)}%`;
        },
      });

      runBtn.disabled = false;
      if (comparison) this._renderBenchmarkResults(comparison);
    });

    this.root.querySelector('#bench-export-btn').addEventListener('click', () => {
      if (!this.harness.lastComparison) return;
      const blob = new Blob([JSON.stringify(this.harness.lastComparison, null, 2)], {
        type: 'application/json',
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `webpulse-bench-${this.harness.lastComparison.profileId}.json`;
      a.click();
      URL.revokeObjectURL(url);
    });

    // Prediction accuracy button
    this.root.querySelector('#acc-run-btn').addEventListener('click', () => {
      const report = evaluatePredictionAccuracyAllProfiles(42);
      this.accuracyReport = report;
      this._renderAccuracyReport(report);
    });
  }

  _syncSimulatorControls(snap) {
    const setVal = (sel, v) => {
      const el = this.root.querySelector(sel);
      if (el) el.value = v;
    };
    const setText = (sel, t) => {
      const el = this.root.querySelector(sel);
      if (el) el.textContent = t;
    };

    setVal('#sim-lat', snap.latencyMs);
    setVal('#sim-jit', snap.jitterMs);
    setVal('#sim-bw', snap.bandwidthKbps);
    setVal('#sim-loss', snap.lossPct);

    const outageEl = this.root.querySelector('#sim-outage');
    if (outageEl) outageEl.checked = Boolean(snap.outage);

    setText('#val-lat', `${snap.latencyMs} ms`);
    setText('#val-jit', `${snap.jitterMs} ms`);
    setText('#val-bw', `${snap.bandwidthKbps} kbps`);
    setText('#val-loss', `${snap.lossPct}%`);
    setText(
      '#sim-active-label',
      `Profile: ${PROFILE_DEFS[snap.profileId]?.label || 'Manual'} (t=${snap.elapsedSec}s)`
    );

    this.root.querySelectorAll('.btn-profile').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.profile === snap.profileId);
    });
  }

  _refreshMetrics() {
    const latest = this.runtime.telemetry.getLatest();
    const pred = this.runtime.predictor.history.slice(-1)[0];
    const mode = this.runtime.policy.adaptationEnabled
      ? this.runtime.policy.activeMode
      : MODES.NORMAL;

    const pill = this.root.querySelector('#wp-mode-pill');
    if (pill) {
      pill.textContent = this.runtime.policy.adaptationEnabled ? mode : 'OFF (Baseline)';
      pill.className = 'mode-pill';
      if (!this.runtime.policy.adaptationEnabled) pill.classList.add('mode-off');
      else if (mode === MODES.OFFLINE_FIRST) pill.classList.add('mode-offline');
      else if (mode === MODES.DEFENSIVE) pill.classList.add('mode-defensive');
      else if (mode === MODES.CAUTIOUS) pill.classList.add('mode-cautious');
      else pill.classList.add('mode-normal');
    }

    if (latest) {
      this.root.querySelector('#kpi-rtt').textContent = `${Math.round(latest.rtt)} / ${Math.round(latest.baselineRtt)} ms`;
      this.root.querySelector('#kpi-jitter').textContent = `${Math.round(latest.jitter)} ms`;
      this.root.querySelector('#kpi-fail').textContent = `${Math.round(latest.failRate * 100)}%`;
    }
    if (pred) {
      this.root.querySelector('#kpi-slope').textContent = `${pred.features.slope >= 0 ? '+' : ''}${pred.features.slope} ms/s`;
      const f = pred.features;
      this.root.querySelector('#wp-feature-pills').innerHTML = `
        <span>rttRatio ${f.rttRatio}x</span>
        <span>jitterN ${f.jitterNorm}</span>
        <span>tputDrop ${Math.round(f.tputDrop * 100)}%</span>
      `;
    }

    const media = this.runtime.media;
    this.root.querySelector('#kpi-media').textContent = `${media.imageTier} / ${media.videoTier}`;

    const sched = this.runtime.scheduler.getStats();
    const comp = this.runtime.compressor;
    const savedKb = Math.max(0, (comp.totalRawBytes - comp.totalSentBytes) / 1024).toFixed(1);
    this.root.querySelector('#kpi-exec').textContent = `${sched.queued} q / ${savedKb} KB saved`;

    if (this.activeTab === 'live') {
      const gaugeCanvas = this.root.querySelector('#wp-gauge-canvas');
      if (gaugeCanvas) {
        drawRiskGauge(gaugeCanvas, {
          risk: pred?.risk || 0,
          mode,
          etaSeconds: pred?.etaSeconds ?? null,
        });
      }
      const chartCanvas = this.root.querySelector('#wp-chart-canvas');
      if (chartCanvas) {
        drawTelemetryCharts(chartCanvas, this.runtime.telemetry.getHistory());
      }
    }
  }

  _renderTimeline() {
    const el = this.root.querySelector('#wp-timeline-list');
    if (!el) return;
    if (!this.timelineEvents.length) {
      el.innerHTML = `<div class="wp-muted">Waiting for mode transitions or degradation events...</div>`;
      return;
    }
    el.innerHTML = this.timelineEvents
      .map((ev) => {
        const ts = new Date(ev.t).toLocaleTimeString();
        const badgeCls =
          ev.kind === 'degradation'
            ? 'tl-bad'
            : ev.kind === 'recovery'
              ? 'tl-ok'
              : 'tl-mode';
        const actionsHtml = (ev.actions || []).map((a) => `<li>${a}</li>`).join('');
        return `
          <div class="tl-item ${badgeCls}">
            <div class="tl-head">
              <strong>${ev.label}</strong>
              <span>${ts} • risk ${(ev.risk ?? 0).toFixed(2)}${ev.etaSeconds !== null ? ` • ETA ${ev.etaSeconds}s` : ''}</span>
            </div>
            ${actionsHtml ? `<ul class="tl-actions">${actionsHtml}</ul>` : ''}
          </div>
        `;
      })
      .join('');
  }

  _renderActionLog() {
    const el = this.root.querySelector('#wp-action-list');
    if (!el) return;
    if (!this.actionLog.length) {
      el.innerHTML = `<div class="wp-muted">No adaptation actions logged yet.</div>`;
      return;
    }
    el.innerHTML = this.actionLog
      .map((a) => {
        const ts = new Date(a.t).toLocaleTimeString();
        return `<div class="log-row"><span class="log-time">${ts}</span><span class="log-cat">[${a.category}]</span> <span>${a.message}</span></div>`;
      })
      .join('');
  }

  _renderBenchmarkResults(comp) {
    this.root.querySelector('#bench-results').classList.remove('hidden');
    this.root.querySelector('#bench-export-btn').classList.remove('hidden');
    this.root.querySelector('#bench-summary').textContent = comp.summary;

    const canvas = this.root.querySelector('#bench-chart-canvas');
    drawBenchmarkBarChart(canvas, comp.avgOff, comp.avgOn);

    const rows = [
      ['Failed user-facing requests', comp.avgOff.failedUserRequests, comp.avgOn.failedUserRequests],
      ['Time to interactive (ms)', comp.avgOff.ttiMs, comp.avgOn.ttiMs],
      ['Perceived latency p50 (ms)', comp.avgOff.p50LatencyMs, comp.avgOn.p50LatencyMs],
      ['Perceived latency p95 (ms)', comp.avgOff.p95LatencyMs, comp.avgOn.p95LatencyMs],
      ['Blocked UI time (s)', comp.avgOff.blockedUiSec, comp.avgOn.blockedUiSec],
      ['Bytes transferred (KB)', Math.round(comp.avgOff.bytesTransferred / 1024), Math.round(comp.avgOn.bytesTransferred / 1024)],
      ['Actions completed', comp.avgOff.actionsCompleted, comp.avgOn.actionsCompleted],
      ['Data loss events', comp.avgOff.dataLossEvents, comp.avgOn.dataLossEvents],
    ];

    this.root.querySelector('#bench-table-wrap').innerHTML = `
      <table class="wp-table">
        <thead><tr><th>Metric (avg of ${comp.trials} trials)</th><th>Adaptation OFF</th><th>Adaptation ON</th></tr></thead>
        <tbody>
          ${rows.map(([m, off, on]) => `<tr><td>${m}</td><td>${off}</td><td><strong>${on}</strong></td></tr>`).join('')}
        </tbody>
      </table>
    `;
  }

  _renderAccuracyReport(report) {
    const el = this.root.querySelector('#acc-results');
    el.innerHTML = `
      <div class="bench-summary">
        Predicted <strong>${report.hits}/${report.totalEvents}</strong> drops •
        Precision <strong>${report.precision}%</strong> •
        Recall <strong>${report.recall}%</strong> •
        Avg lead time <strong>${report.avgLeadSec}s</strong> •
        False alarms: <strong>${report.falseAlarms}</strong>
      </div>
      <table class="wp-table">
        <thead><tr><th>Profile</th><th>Events</th><th>Hits</th><th>Misses</th><th>False Alarms</th><th>Avg Lead</th></tr></thead>
        <tbody>
          ${report.perProfile
            .map(
              (p) =>
                `<tr><td>${p.label}</td><td>${p.events}</td><td>${p.hits}</td><td>${p.misses}</td><td>${p.falseAlarms}</td><td>${p.avgLeadSec !== null ? `${p.avgLeadSec}s` : '—'}</td></tr>`
            )
            .join('')}
        </tbody>
      </table>
    `;
  }
}
