/**
 * WebPulse composition root: wires all 7 architectural layers,
 * registers the Service Worker, and starts PulseLearn + Observatory Dashboard.
 */

import { EventBus } from './core/events.js';
import { store } from './core/store.js';
import { NetworkSimulator } from './core/simulator.js';
import { TelemetryCollector } from './core/telemetry.js';
import { ConnectivityPredictor } from './core/predictor.js';
import { PolicyEngine } from './core/policy.js';
import { NetClient } from './core/netClient.js';
import { MediaSwitcher } from './core/executors/media.js';
import { Compressor } from './core/executors/compress.js';
import { RequestScheduler } from './core/executors/scheduler.js';
import { PrefetchPlanner } from './core/executors/prefetch.js';
import { SyncManager } from './core/executors/sync.js';
import { LocalCompute } from './core/executors/localCompute.js';
import { PulseLearnApp } from './app/pulseLearn.js';
import { WebPulseDashboard } from './dashboard/dashboard.js';

async function registerServiceWorker(simulator) {
  if (!('serviceWorker' in navigator)) return;
  try {
    const reg = await navigator.serviceWorker.register('/sw.js', { scope: '/' });
    if (reg.active) simulator.syncToServiceWorker();
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      simulator.syncToServiceWorker();
    });
  } catch (err) {
    console.warn('[WebPulse] SW registration skipped:', err.message);
  }
}

async function bootstrap() {
  const bus = new EventBus();
  const simulator = new NetworkSimulator(bus);
  const media = new MediaSwitcher(bus);
  const compressor = new Compressor(bus);
  const scheduler = new RequestScheduler(bus);
  const netClient = new NetClient(bus, { simulator, scheduler, compressor });
  const telemetry = new TelemetryCollector(bus, netClient);
  netClient.attachTelemetry(telemetry);

  const predictor = new ConnectivityPredictor(bus);
  const prefetch = new PrefetchPlanner(bus, netClient, store);
  const sync = new SyncManager(bus, store, netClient);
  const localCompute = new LocalCompute(store, bus);
  const policy = new PolicyEngine(bus, {
    media,
    compressor,
    scheduler,
    prefetch,
    sync,
  });

  const runtime = {
    bus,
    store,
    simulator,
    telemetry,
    predictor,
    policy,
    netClient,
    media,
    compressor,
    scheduler,
    prefetch,
    sync,
    localCompute,
    async resetAll({ clearEverything = false } = {}) {
      simulator.setProfile('stable');
      telemetry.reset();
      predictor.reset();
      scheduler.reset();
      prefetch.reset();
      sync.reset();
      netClient.resetMetrics();
      policy.reset();
      if (clearEverything) {
        localCompute.reset();
        await store.clearAll();
        if (typeof navigator !== 'undefined' && navigator.serviceWorker?.controller) {
          navigator.serviceWorker.controller.postMessage({ type: 'CLEAR_CACHES' });
        }
        if (typeof caches !== 'undefined') {
          const keys = await caches.keys();
          await Promise.all(keys.map((k) => caches.delete(k)));
        }
      }
    },
  };

  // Wire Telemetry -> Predictor -> Policy loop
  bus.on('telemetry:sample', (sample) => {
    const pred = predictor.evaluate(sample, telemetry.getHistory(), {
      forceOffline: simulator.state.outage,
    });
    policy.onPrediction(pred, simulator.getSnapshot());
  });

  // Register SW in background so UI never blocks if SW registration is slow or unavailable
  registerServiceWorker(simulator);
  await localCompute.loadFromStore();

  const app = new PulseLearnApp(document.getElementById('pulselearn-root'), runtime);
  const dash = new WebPulseDashboard(document.getElementById('dashboard-root'), runtime);

  dash.init();
  await app.init();

  simulator.start();
  telemetry.start();
  sync.start();

  // Expose runtime for console inspection / automated browser checks
  window.__WEBPULSE__ = runtime;
}

bootstrap();
