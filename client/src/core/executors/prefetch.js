/**
 * Proactive prefetch planner: caches critical lesson bundles, local search corpus,
 * and low-tier media into the Service Worker Cache API before degradation hits.
 */

import { MODES } from '../events.js';

const MAX_PREFETCH_BUDGET_BYTES = 750 * 1024; // Cap so prefetching never saturates the link

export class PrefetchPlanner {
  constructor(bus, netClient, store) {
    this.bus = bus;
    this.netClient = netClient;
    this.store = store;
    this.prefetchedUrls = new Set();
    this.bytesPrefetched = 0;
    this.inProgress = false;
  }

  reset() {
    this.prefetchedUrls.clear();
    this.bytesPrefetched = 0;
    this.inProgress = false;
  }

  async runForMode(mode, currentLessonId = 'lesson-1', allLessonIds = []) {
    if (mode === MODES.NORMAL || mode === MODES.OFFLINE_FIRST || this.inProgress) {
      return null;
    }

    const candidates = [
      '/api/lessons',
      `/api/lessons/${currentLessonId}`,
    ];

    // Add next likely lessons
    const idx = allLessonIds.indexOf(currentLessonId);
    const orderedNext = idx >= 0
      ? [...allLessonIds.slice(idx + 1), ...allLessonIds.slice(0, idx)]
      : allLessonIds;

    for (const lid of orderedNext.slice(0, 3)) {
      candidates.push(`/api/lessons/${lid}`);
      const num = lid.replace('lesson-', '');
      candidates.push(`/api/media/img-lesson-${num}?q=low`);
    }

    const toFetch = candidates.filter((u) => !this.prefetchedUrls.has(u));
    if (!toFetch.length || this.bytesPrefetched >= MAX_PREFETCH_BUDGET_BYTES) {
      return null;
    }

    this.inProgress = true;
    let added = 0;

    try {
      // Ask SW to precache static shell & candidate URLs if available
      if (typeof navigator !== 'undefined' && navigator.serviceWorker?.controller) {
        navigator.serviceWorker.controller.postMessage({
          type: 'PREFETCH',
          urls: toFetch,
        });
      }

      for (const url of toFetch) {
        if (this.bytesPrefetched >= MAX_PREFETCH_BUDGET_BYTES) break;
        try {
          if (url.startsWith('/api/lessons/') && !url.includes('?')) {
            const resp = await this.netClient.fetchJson(url, { priority: 2, bypassScheduler: true, tag: 'prefetch' });
            if (resp?.lesson) {
              await this.store.put('lessons', resp.lesson);
              this.bus.emit('lessons:cached', resp.lesson);
            }
            this.bytesPrefetched += resp?._bytes || 4096;
          } else if (url === '/api/lessons') {
            const resp = await this.netClient.fetchJson(url, { priority: 2, bypassScheduler: true, tag: 'prefetch' });
            if (Array.isArray(resp?.lessons)) {
              for (const item of resp.lessons) {
                const existing = await this.store.get('lessons', item.id);
                if (!existing) await this.store.put('lessons', item);
              }
            }
            this.bytesPrefetched += resp?._bytes || 2048;
          } else {
            const blobResp = await this.netClient.fetchRaw(url, { priority: 2, bypassScheduler: true, tag: 'prefetch' });
            if (blobResp?.ok) {
              if (typeof caches !== 'undefined') {
                const cache = await caches.open('webpulse-media-v1');
                await cache.put(url, blobResp.clone());
              }
              const cl = Number(blobResp.headers.get('Content-Length') || 22000);
              this.bytesPrefetched += cl;
            }
          }
          this.prefetchedUrls.add(url);
          added += 1;
        } catch {
          // Best-effort speculative prefetch; ignore individual errors
        }
      }

      if (added > 0) {
        const msg = `Prefetched ${added} critical asset(s) into local cache`;
        this.bus.emit('action:log', { t: Date.now(), category: 'prefetch', message: msg });
        return msg;
      }
      return null;
    } finally {
      this.inProgress = false;
    }
  }
}
