/**
 * IndexedDB persistence layer for WebPulse:
 * stores outbox items, cached lessons, notes, quiz results, and benchmark runs.
 * Falls back cleanly to in-memory storage when IndexedDB is unavailable (e.g. unit tests).
 */

const DB_NAME = 'webpulse-db';
const DB_VERSION = 1;
const STORES = ['outbox', 'lessons', 'notes', 'quizResults', 'benchRuns', 'meta'];

class MemoryStoreFallback {
  constructor() {
    this.tables = new Map(STORES.map((s) => [s, new Map()]));
  }
  async get(store, key) {
    return this.tables.get(store)?.get(key) ?? null;
  }
  async put(store, value, key) {
    const k = key ?? value.id ?? value.lessonId ?? value.key;
    this.tables.get(store)?.set(k, structuredClone(value));
    return k;
  }
  async delete(store, key) {
    this.tables.get(store)?.delete(key);
  }
  async getAll(store) {
    return Array.from(this.tables.get(store)?.values() ?? []);
  }
  async clear(store) {
    this.tables.get(store)?.clear();
  }
  async clearAll() {
    for (const s of STORES) this.tables.get(s)?.clear();
  }
}

export class WebPulseStore {
  constructor() {
    this.dbPromise = null;
    this.fallback = new MemoryStoreFallback();
  }

  _hasIDB() {
    return typeof indexedDB !== 'undefined';
  }

  async _open() {
    if (!this._hasIDB()) return null;
    if (this.dbPromise) return this.dbPromise;
    this.dbPromise = new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          resolve(null);
        }
      }, 1200);
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = (ev) => {
        const db = ev.target.result;
        if (!db.objectStoreNames.contains('outbox')) {
          db.createObjectStore('outbox', { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains('lessons')) {
          db.createObjectStore('lessons', { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains('notes')) {
          db.createObjectStore('notes', { keyPath: 'lessonId' });
        }
        if (!db.objectStoreNames.contains('quizResults')) {
          db.createObjectStore('quizResults', { keyPath: 'lessonId' });
        }
        if (!db.objectStoreNames.contains('benchRuns')) {
          db.createObjectStore('benchRuns', { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains('meta')) {
          db.createObjectStore('meta', { keyPath: 'key' });
        }
      };
      req.onsuccess = () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(req.result);
        }
      };
      req.onerror = () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(req.error);
        }
      };
    }).catch(() => null);
    return this.dbPromise;
  }

  async _tx(storeName, mode, fn) {
    const db = await this._open();
    if (!db) return null;
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, mode);
      const store = tx.objectStore(storeName);
      const res = fn(store);
      tx.oncomplete = () => resolve(res?.result ?? res);
      tx.onerror = () => reject(tx.error);
      if (res && typeof res === 'object' && 'onsuccess' in res) {
        res.onsuccess = () => {
          // resolved on tx.oncomplete
        };
      }
    });
  }

  async get(storeName, key) {
    const db = await this._open();
    if (!db) return this.fallback.get(storeName, key);
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, 'readonly');
      const req = tx.objectStore(storeName).get(key);
      req.onsuccess = () => resolve(req.result ?? null);
      req.onerror = () => reject(req.error);
    });
  }

  async put(storeName, value) {
    const db = await this._open();
    if (!db) return this.fallback.put(storeName, value);
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, 'readwrite');
      const req = tx.objectStore(storeName).put(value);
      tx.oncomplete = () => resolve(req.result);
      tx.onerror = () => reject(tx.error);
    });
  }

  async delete(storeName, key) {
    const db = await this._open();
    if (!db) return this.fallback.delete(storeName, key);
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, 'readwrite');
      tx.objectStore(storeName).delete(key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  async getAll(storeName) {
    const db = await this._open();
    if (!db) return this.fallback.getAll(storeName);
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, 'readonly');
      const req = tx.objectStore(storeName).getAll();
      req.onsuccess = () => resolve(req.result ?? []);
      req.onerror = () => reject(req.error);
    });
  }

  async clear(storeName) {
    const db = await this._open();
    if (!db) return this.fallback.clear(storeName);
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, 'readwrite');
      tx.objectStore(storeName).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  async clearAll() {
    for (const s of STORES) {
      await this.clear(s);
    }
  }
}

export const store = new WebPulseStore();
