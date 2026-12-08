/* WebPulse Service Worker: precaching, versioned Cache API, and network-simulator-aware fetches */

const CACHE_VERSION = 'v1';
const SHELL_CACHE = `webpulse-shell-${CACHE_VERSION}`;
const API_CACHE = `webpulse-api-${CACHE_VERSION}`;
const MEDIA_CACHE = `webpulse-media-${CACHE_VERSION}`;
const ACTIVE_CACHES = [SHELL_CACHE, API_CACHE, MEDIA_CACHE];

const SHELL_URLS = [
  '/',
  '/index.html',
  '/styles.css',
  '/src/main.js',
  '/src/core/events.js',
  '/src/core/store.js',
  '/src/core/simulator.js',
  '/src/core/telemetry.js',
  '/src/core/predictor.js',
  '/src/core/policy.js',
  '/src/core/netClient.js',
  '/src/core/executors/media.js',
  '/src/core/executors/compress.js',
  '/src/core/executors/scheduler.js',
  '/src/core/executors/prefetch.js',
  '/src/core/executors/sync.js',
  '/src/core/executors/localCompute.js',
  '/src/app/pulseLearn.js',
  '/src/dashboard/charts.js',
  '/src/dashboard/dashboard.js',
  '/src/bench/benchmark.js',
];

let simProfile = {
  latencyMs: 50,
  jitterMs: 6,
  bandwidthKbps: 10000,
  lossPct: 0,
  outage: false,
};
let currentMode = 'Normal';
let bypassSw = false;

if (typeof BroadcastChannel !== 'undefined') {
  const ch = new BroadcastChannel('webpulse-sim');
  ch.onmessage = (ev) => {
    if (ev.data?.type === 'SET_SIM_PROFILE' && ev.data.profile) {
      simProfile = { ...simProfile, ...ev.data.profile };
    }
  };
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(SHELL_CACHE).then((cache) => cache.addAll(SHELL_URLS)).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys.filter((k) => !ACTIVE_CACHES.includes(k)).map((k) => caches.delete(k))
        )
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener('message', (event) => {
  const msg = event.data || {};
  if (msg.type === 'SET_SIM_PROFILE' && msg.profile) {
    simProfile = { ...simProfile, ...msg.profile };
  } else if (msg.type === 'SET_MODE') {
    currentMode = msg.mode || 'Normal';
  } else if (msg.type === 'SET_BYPASS') {
    bypassSw = Boolean(msg.bypass);
  } else if (msg.type === 'PREFETCH' && Array.isArray(msg.urls)) {
    event.waitUntil(prefetchUrls(msg.urls));
  } else if (msg.type === 'CLEAR_CACHES') {
    event.waitUntil(
      caches.keys().then((keys) => Promise.all(keys.map((k) => caches.delete(k))))
    );
  }
});

async function prefetchUrls(urls) {
  for (const url of urls) {
    try {
      const targetCache = url.includes('/api/media/') ? MEDIA_CACHE : API_CACHE;
      const cache = await caches.open(targetCache);
      const hit = await cache.match(url);
      if (hit) continue;
      const resp = await fetch(url);
      if (resp.ok) {
        await cache.put(url, resp.clone());
      }
    } catch {
      // best-effort prefetch
    }
  }
}

function sleep(ms) {
  return ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve();
}

async function applySimulatorDelayAndLoss(approxBytes = 2500) {
  if (simProfile.outage) {
    await sleep(60);
    throw new Error('SW: Simulated network outage');
  }
  const jitter = simProfile.jitterMs > 0 ? Math.random() * simProfile.jitterMs : 0;
  const bwMs =
    simProfile.bandwidthKbps > 0
      ? ((approxBytes * 8) / (simProfile.bandwidthKbps * 1000)) * 1000
      : 1000;
  const waitMs = Math.max(0, simProfile.latencyMs + jitter + bwMs);

  if (Math.random() * 100 < simProfile.lossPct) {
    await sleep(Math.min(waitMs, 800));
    throw new Error('SW: Simulated packet loss');
  }
  await sleep(waitMs);
}

function tagResponse(resp, headersObj) {
  const newHeaders = new Headers(resp.headers);
  for (const [k, v] of Object.entries(headersObj)) {
    newHeaders.set(k, v);
  }
  return new Response(resp.body, {
    status: resp.status,
    statusText: resp.statusText,
    headers: newHeaders,
  });
}

async function networkWithSim(request, approxBytes = 2500) {
  await applySimulatorDelayAndLoss(approxBytes);
  const resp = await fetch(request);
  return tagResponse(resp, { 'X-WP-Sim-Applied': '1', 'X-WP-Cache': 'MISS' });
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  const url = new URL(req.url);

  if (url.origin !== self.location.origin) return;

  // Never intercept /api/ping (page telemetry handles ping timing directly)
  if (url.pathname === '/api/ping') return;

  if (bypassSw || req.headers.get('X-WP-Bypass-SW') === '1') {
    return;
  }

  // Writes: network-only through simulator
  if (req.method !== 'GET') {
    event.respondWith(
      networkWithSim(req, 1200).catch(
        () =>
          new Response(JSON.stringify({ error: 'Network unavailable' }), {
            status: 503,
            headers: { 'Content-Type': 'application/json', 'X-WP-Sim-Applied': '1' },
          })
      )
    );
    return;
  }

  // Media assets: Cache-first (cache hits skip simulator!)
  if (url.pathname.startsWith('/api/media/')) {
    event.respondWith(
      (async () => {
        const cache = await caches.open(MEDIA_CACHE);
        const cached = await cache.match(req);
        if (cached) {
          return tagResponse(cached, { 'X-WP-Cache': 'HIT', 'X-WP-Sim-Applied': '0' });
        }
        const approx = url.searchParams.get('q') === 'low' ? 28000 : url.searchParams.get('q') === 'med' ? 170000 : 520000;
        const netResp = await networkWithSim(req, approx);
        if (netResp.ok && netResp.status === 200) {
          await cache.put(req, netResp.clone());
        }
        return netResp;
      })()
    );
    return;
  }

  // Lesson list (/api/lessons): Stale-while-revalidate
  if (url.pathname === '/api/lessons') {
    event.respondWith(
      (async () => {
        const cache = await caches.open(API_CACHE);
        const cached = await cache.match(req);
        const networkPromise = networkWithSim(req, 3200)
          .then(async (netResp) => {
            if (netResp.ok) await cache.put(req, netResp.clone());
            return netResp;
          })
          .catch(() => null);

        if (cached && currentMode !== 'Normal') {
          return tagResponse(cached, { 'X-WP-Cache': 'HIT', 'X-WP-Sim-Applied': '0' });
        }
        const net = await networkPromise;
        if (net) return net;
        if (cached) return tagResponse(cached, { 'X-WP-Cache': 'HIT', 'X-WP-Sim-Applied': '0' });
        return new Response(JSON.stringify({ error: 'Offline and uncached' }), {
          status: 503,
          headers: { 'Content-Type': 'application/json', 'X-WP-Sim-Applied': '1' },
        });
      })()
    );
    return;
  }

  // Other API GETs (/api/lessons/:id, etc.): Network-first with cache fallback (or cache-first in Offline-first)
  if (url.pathname.startsWith('/api/')) {
    event.respondWith(
      (async () => {
        const cache = await caches.open(API_CACHE);
        const cached = await cache.match(req);
        if (currentMode === 'Offline-first' && cached) {
          return tagResponse(cached, { 'X-WP-Cache': 'HIT', 'X-WP-Sim-Applied': '0' });
        }
        try {
          const netResp = await networkWithSim(req, 4500);
          if (netResp.ok) await cache.put(req, netResp.clone());
          return netResp;
        } catch {
          if (cached) {
            return tagResponse(cached, { 'X-WP-Cache': 'HIT', 'X-WP-Sim-Applied': '0' });
          }
          return new Response(JSON.stringify({ error: 'Offline and uncached' }), {
            status: 503,
            headers: { 'Content-Type': 'application/json', 'X-WP-Sim-Applied': '1' },
          });
        }
      })()
    );
    return;
  }

  // Static app shell: Cache-first (skips simulator completely)
  event.respondWith(
    (async () => {
      const cache = await caches.open(SHELL_CACHE);
      const cached = await cache.match(req);
      if (cached) {
        return tagResponse(cached, { 'X-WP-Cache': 'HIT', 'X-WP-Sim-Applied': '0' });
      }
      const resp = await fetch(req);
      if (resp.ok) await cache.put(req, resp.clone());
      return resp;
    })()
  );
});
