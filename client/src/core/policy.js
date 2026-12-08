/**
 * Policy engine: maps predictor risk & mode into concrete executor actions,
 * manages Adaptation ON/OFF toggle, emits ModeEvent timeline records, and
 * notifies the Service Worker of mode changes.
 */

import { MODES } from './events.js';

export class PolicyEngine {
  constructor(bus, { media, compressor, scheduler, prefetch, sync }) {
    this.bus = bus;
    this.media = media;
    this.compressor = compressor;
    this.scheduler = scheduler;
    this.prefetch = prefetch;
    this.sync = sync;

    this.adaptationEnabled = true;
    this.activeMode = MODES.NORMAL;
    this.currentLessonId = 'lesson-1';
    this.allLessonIds = ['lesson-1', 'lesson-2', 'lesson-3', 'lesson-4', 'lesson-5'];
    this.timeline = [];
    this.lastDegradedEmitted = false;
  }

  reset() {
    this.activeMode = MODES.NORMAL;
    this.timeline = [];
    this.lastDegradedEmitted = false;
    this.media.applyMode(MODES.NORMAL);
    this.compressor.applyMode(MODES.NORMAL, this.adaptationEnabled);
    this.scheduler.applyMode(MODES.NORMAL, this.adaptationEnabled);
    this.sync.applyMode(MODES.NORMAL, this.adaptationEnabled);
    this._syncModeToSW(MODES.NORMAL);
  }

  setAdaptationEnabled(enabled) {
    this.adaptationEnabled = Boolean(enabled);
    this.media.setAdaptationEnabled(this.adaptationEnabled);
    this.compressor.applyMode(this.activeMode, this.adaptationEnabled);
    this.scheduler.applyMode(this.activeMode, this.adaptationEnabled);
    this.sync.applyMode(this.activeMode, this.adaptationEnabled);
    this._syncModeToSW(this.adaptationEnabled ? this.activeMode : MODES.NORMAL);

    this.bus.emit('policy:adaptation', { enabled: this.adaptationEnabled });
    this.bus.emit('action:log', {
      t: Date.now(),
      category: 'policy',
      message: `Adaptation ${this.adaptationEnabled ? 'ENABLED' : 'DISABLED'}`,
    });
  }

  setContext({ currentLessonId, allLessonIds }) {
    if (currentLessonId) this.currentLessonId = currentLessonId;
    if (Array.isArray(allLessonIds) && allLessonIds.length) {
      this.allLessonIds = allLessonIds;
    }
  }

  async onPrediction(prediction, simulatorSnapshot) {
    const isDegradedNow =
      simulatorSnapshot.outage ||
      simulatorSnapshot.latencyMs >= 300 ||
      simulatorSnapshot.lossPct >= 10;

    if (isDegradedNow && !this.lastDegradedEmitted) {
      this.lastDegradedEmitted = true;
      this._pushTimeline({
        t: Date.now(),
        kind: 'degradation',
        label: simulatorSnapshot.outage ? 'Outage started' : 'Actual degradation started',
        risk: prediction.risk,
        etaSeconds: prediction.etaSeconds,
        mode: this.adaptationEnabled ? this.activeMode : MODES.NORMAL,
        actions: [`RTT=${simulatorSnapshot.latencyMs}ms, loss=${simulatorSnapshot.lossPct}%`],
      });
    } else if (!isDegradedNow && this.lastDegradedEmitted) {
      this.lastDegradedEmitted = false;
      this._pushTimeline({
        t: Date.now(),
        kind: 'recovery',
        label: 'Network recovered',
        risk: prediction.risk,
        etaSeconds: null,
        mode: this.adaptationEnabled ? this.activeMode : MODES.NORMAL,
        actions: ['Simulated link back to healthy baseline'],
      });
    }

    if (!this.adaptationEnabled) {
      // Even with adaptation OFF, keep UI aware of baseline mode
      return;
    }

    const nextMode = prediction.mode;
    if (nextMode === this.activeMode) {
      // Opportunistically prefetch if still in Cautious/Defensive and budget remains
      if (nextMode === MODES.CAUTIOUS || nextMode === MODES.DEFENSIVE) {
        this.prefetch.runForMode(nextMode, this.currentLessonId, this.allLessonIds);
      }
      return;
    }

    const prevMode = this.activeMode;
    this.activeMode = nextMode;
    this._syncModeToSW(nextMode);

    const actions = [];
    const mediaMsg = this.media.applyMode(nextMode);
    if (mediaMsg) actions.push(mediaMsg);

    const compMsg = this.compressor.applyMode(nextMode, true);
    if (compMsg) actions.push(compMsg);

    const schedMsg = this.scheduler.applyMode(nextMode, true);
    if (schedMsg) actions.push(schedMsg);

    const syncMsg = this.sync.applyMode(nextMode, true);
    if (syncMsg) actions.push(syncMsg);

    if (nextMode === MODES.CAUTIOUS || nextMode === MODES.DEFENSIVE) {
      const pfMsg = await this.prefetch.runForMode(
        nextMode,
        this.currentLessonId,
        this.allLessonIds
      );
      if (pfMsg) actions.push(pfMsg);
    }

    if (nextMode === MODES.DEFENSIVE) {
      actions.push('Switched quiz grading & search to local compute');
    } else if (nextMode === MODES.OFFLINE_FIRST) {
      actions.push('Serving from Cache API + IndexedDB; media paused');
    }

    const modeEvent = {
      t: Date.now(),
      kind: nextMode === MODES.NORMAL ? 'recovery' : 'mode',
      from: prevMode,
      to: nextMode,
      label: `${prevMode} -> ${nextMode}`,
      risk: prediction.risk,
      etaSeconds: prediction.etaSeconds,
      actions,
    };

    this._pushTimeline(modeEvent);
    this.bus.emit('policy:mode', modeEvent);
  }

  _pushTimeline(evt) {
    this.timeline.push(evt);
    if (this.timeline.length > 100) this.timeline.shift();
    this.bus.emit('timeline:event', evt);
  }

  _syncModeToSW(mode) {
    if (typeof navigator !== 'undefined' && navigator.serviceWorker?.controller) {
      navigator.serviceWorker.controller.postMessage({ type: 'SET_MODE', mode });
    }
  }

  shouldUseLocalCompute() {
    return (
      this.adaptationEnabled &&
      (this.activeMode === MODES.DEFENSIVE || this.activeMode === MODES.OFFLINE_FIRST)
    );
  }

  isOfflineFirst() {
    return this.adaptationEnabled && this.activeMode === MODES.OFFLINE_FIRST;
  }
}
