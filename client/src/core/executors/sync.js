/**
 * Adaptive synchronization manager backed by IndexedDB outbox.
 * Never loses user input: writes to outbox before any network attempt,
 * adapts flush interval (5s Normal, 10s Cautious, 20s Defensive, paused Offline-first),
 * batches note writes, and reconciles local quiz submissions on recovery.
 */

import { MODES } from '../events.js';
import { makeIdempotencyKey } from './scheduler.js';

export class SyncManager {
  constructor(bus, store, netClient) {
    this.bus = bus;
    this.store = store;
    this.netClient = netClient;
    this.mode = MODES.NORMAL;
    this.adaptationEnabled = true;
    this.flushIntervalMs = 5000;
    this._timer = null;
    this.isSyncing = false;
  }

  start() {
    this._rescheduleTimer();
  }

  stop() {
    if (this._timer) {
      clearInterval(this._timer);
      this._timer = null;
    }
  }

  reset() {
    this.mode = MODES.NORMAL;
    this.flushIntervalMs = 5000;
    this.isSyncing = false;
    this._rescheduleTimer();
  }

  applyMode(mode, adaptationEnabled) {
    this.adaptationEnabled = adaptationEnabled;
    const prevMode = this.mode;
    this.mode = adaptationEnabled ? mode : MODES.NORMAL;

    if (!adaptationEnabled || this.mode === MODES.NORMAL) {
      this.flushIntervalMs = 5000;
    } else if (this.mode === MODES.CAUTIOUS) {
      this.flushIntervalMs = 10000;
    } else if (this.mode === MODES.DEFENSIVE) {
      this.flushIntervalMs = 20000;
    } else {
      this.flushIntervalMs = null; // Paused in Offline-first
    }

    this._rescheduleTimer();

    // When recovering out of Offline-first (or Defensive -> Normal), flush queued changes
    if (
      prevMode === MODES.OFFLINE_FIRST &&
      this.mode !== MODES.OFFLINE_FIRST
    ) {
      this.flushNow();
    }

    if (prevMode !== this.mode) {
      const label = this.flushIntervalMs
        ? `Sync interval -> ${this.flushIntervalMs / 1000}s`
        : 'Sync paused (Offline-first outbox active)';
      this.bus.emit('action:log', { t: Date.now(), category: 'sync', message: label });
      return label;
    }
    return null;
  }

  _rescheduleTimer() {
    this.stop();
    if (this.flushIntervalMs) {
      this._timer = setInterval(() => this.flushNow(), this.flushIntervalMs);
    }
  }

  async enqueueNote(lessonId, text) {
    // Persist note immediately for instant local reads
    await this.store.put('notes', {
      lessonId,
      text,
      updatedAt: Date.now(),
      synced: false,
    });

    const item = {
      id: makeIdempotencyKey('note'),
      kind: 'note',
      payload: {
        lessonId,
        text,
        updatedAt: Date.now(),
      },
      createdAt: Date.now(),
      attempts: 0,
      status: 'pending',
    };
    await this.store.put('outbox', item);
    await this._emitOutboxStatus();

    // If adaptation is OFF, attempt immediate save so baseline behavior shows network fragility
    if (!this.adaptationEnabled) {
      return this.flushSingleDirect(item);
    }

    // If online & Normal, let quick flush handle or flush immediately if requested
    return { queued: true, id: item.id };
  }

  async enqueueQuizReconcile(lessonId, answers, localResult) {
    const item = {
      id: makeIdempotencyKey('quiz'),
      kind: 'quiz',
      payload: {
        lessonId,
        answers,
        localResult,
      },
      createdAt: Date.now(),
      attempts: 0,
      status: 'pending',
    };
    await this.store.put('outbox', item);
    await this._emitOutboxStatus();
    return item;
  }

  async flushSingleDirect(item) {
    try {
      const resp = await this.netClient.postJson(
        '/api/notes',
        {
          items: [{ ...item.payload, idempotencyKey: item.id }],
        },
        { priority: 0, idempotencyKey: item.id }
      );
      await this.store.delete('outbox', item.id);
      await this.store.put('notes', {
        ...item.payload,
        synced: true,
      });
      await this._emitOutboxStatus();
      return { ok: true, resp };
    } catch (err) {
      item.attempts += 1;
      item.status = 'error';
      await this.store.put('outbox', item);
      await this._emitOutboxStatus();
      throw err;
    }
  }

  async flushNow() {
    if (this.isSyncing) return { flushed: 0 };
    if (this.adaptationEnabled && this.mode === MODES.OFFLINE_FIRST) {
      return { flushed: 0, paused: true };
    }

    const all = await this.store.getAll('outbox');
    const pending = all
      .filter((i) => i.status !== 'confirmed')
      .sort((a, b) => a.createdAt - b.createdAt);

    if (!pending.length) {
      await this._emitOutboxStatus();
      return { flushed: 0 };
    }

    this.isSyncing = true;
    this.bus.emit('sync:state', { syncing: true, count: pending.length });

    let flushed = 0;
    try {
      // Batch notes together
      const noteItems = pending.filter((i) => i.kind === 'note');
      if (noteItems.length > 0) {
        const batchPayload = {
          items: noteItems.map((n) => ({
            ...n.payload,
            idempotencyKey: n.id,
          })),
        };
        try {
          await this.netClient.postJson('/api/notes', batchPayload, {
            priority: 0,
            idempotencyKey: `batch-${noteItems[0].id}`,
          });
          for (const n of noteItems) {
            await this.store.delete('outbox', n.id);
            await this.store.put('notes', { ...n.payload, synced: true });
            flushed += 1;
          }
        } catch {
          for (const n of noteItems) {
            n.attempts += 1;
            await this.store.put('outbox', n);
          }
        }
      }

      // Reconcile pending quiz submissions in order
      const quizItems = pending.filter((i) => i.kind === 'quiz');
      for (const q of quizItems) {
        try {
          const resp = await this.netClient.postJson(
            `/api/quiz/${q.payload.lessonId}/submit`,
            {
              answers: q.payload.answers,
              idempotencyKey: q.id,
            },
            { priority: 0, idempotencyKey: q.id }
          );
          await this.store.delete('outbox', q.id);
          await this.store.put('quizResults', {
            ...resp,
            lessonId: q.payload.lessonId,
          });
          this.bus.emit('quiz:reconciled', resp);
          flushed += 1;
        } catch {
          q.attempts += 1;
          await this.store.put('outbox', q);
        }
      }

      if (flushed > 0) {
        this.bus.emit('action:log', {
          t: Date.now(),
          category: 'sync',
          message: `Synced ${flushed} queued change(s) to server`,
        });
      }
      return { flushed };
    } finally {
      this.isSyncing = false;
      const remaining = (await this.store.getAll('outbox')).length;
      this.bus.emit('sync:state', { syncing: false, count: remaining, justSynced: flushed });
      await this._emitOutboxStatus();
    }
  }

  async _emitOutboxStatus() {
    const items = await this.store.getAll('outbox');
    this.bus.emit('outbox:update', { count: items.length, items });
  }
}
