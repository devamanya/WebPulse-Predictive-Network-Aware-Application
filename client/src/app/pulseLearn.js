/**
 * PulseLearn Host Application UI:
 * - Lesson Feed with search box and cached badges
 * - Lesson Detail with adaptive hero image, adaptive video (plus poster-only fallback),
 *   interactive quiz (server vs local grading), and autosaving notes editor (outbox-backed)
 * - Status chip (Online, Weak, Predicted drop, Offline), calm offline banner, and syncing indicator
 */

import { MODES, PRIORITIES } from '../core/events.js';

export class PulseLearnApp {
  constructor(rootEl, runtime) {
    this.root = rootEl;
    this.runtime = runtime;
    this.lessons = [];
    this.filteredLessons = [];
    this.activeLesson = null;
    this.searchQuery = '';
    this.searchSource = 'server';
    this.quizAnswers = {};
    this.quizResult = null;
    this.noteText = '';
    this.noteStatus = 'Ready';
    this.loadingMsg = '';
    this.errorMsg = '';
    this._noteDebounce = null;
    this.outboxCount = 0;
    this.syncingInfo = { syncing: false, count: 0, justSynced: 0 };
  }

  async init() {
    this.renderShell();
    this._bindEvents();
    await this.loadFeed();
  }

  _bindEvents() {
    const { bus } = this.runtime;
    bus.on('predictor:update', () => this.updateStatusUI());
    bus.on('policy:mode', () => {
      this.updateStatusUI();
      this.refreshAdaptiveMedia();
    });
    bus.on('policy:adaptation', () => {
      this.updateStatusUI();
      this.refreshAdaptiveMedia();
    });
    bus.on('outbox:update', ({ count }) => {
      this.outboxCount = count;
      this.updateSyncBadge();
    });
    bus.on('sync:state', (info) => {
      this.syncingInfo = info;
      this.updateSyncBadge();
    });
    bus.on('quiz:reconciled', (resp) => {
      if (this.activeLesson?.id === resp.lessonId) {
        this.quizResult = resp;
        this.renderQuizSection();
      }
    });
    bus.on('lessons:cached', () => {
      if (!this.activeLesson) this.renderFeedList();
    });
  }

  renderShell() {
    this.root.innerHTML = `
      <div class="pl-header">
        <div class="pl-brand">
          <span class="pl-logo">PL</span>
          <div>
            <h1>PulseLearn</h1>
            <p class="pl-sub">Adaptive Lesson Platform</p>
          </div>
        </div>
        <div class="pl-status-group">
          <span id="pl-sync-pill" class="pill pill-muted">Synced</span>
          <span id="pl-status-chip" class="pill pill-online">Online</span>
        </div>
      </div>

      <div id="pl-banner" class="pl-banner hidden"></div>

      <div class="pl-toolbar">
        <div class="pl-search-wrap">
          <input id="pl-search-input" type="search" placeholder="Search lessons (e.g. prefetch, outbox, gzip)..." />
          <button id="pl-search-btn" class="btn btn-secondary">Search</button>
          <span id="pl-search-badge" class="badge hidden">Local compute</span>
        </div>
      </div>

      <div id="pl-alert" class="pl-alert hidden"></div>
      <div id="pl-content" class="pl-content"></div>
    `;

    const searchInput = this.root.querySelector('#pl-search-input');
    const searchBtn = this.root.querySelector('#pl-search-btn');
    searchBtn.addEventListener('click', () => this.handleSearch(searchInput.value));
    searchInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') this.handleSearch(searchInput.value);
    });
  }

  updateStatusUI() {
    const chip = this.root.querySelector('#pl-status-chip');
    const banner = this.root.querySelector('#pl-banner');
    if (!chip || !banner) return;

    const pred = this.runtime.predictor.history.slice(-1)[0];
    const mode = this.runtime.policy.adaptationEnabled
      ? this.runtime.policy.activeMode
      : MODES.NORMAL;
    const sim = this.runtime.simulator.getSnapshot();

    chip.className = 'pill';
    if (sim.outage || mode === MODES.OFFLINE_FIRST) {
      chip.classList.add('pill-offline');
      chip.textContent = 'Offline';
    } else if (pred && pred.etaSeconds !== null && pred.etaSeconds > 0 && pred.risk >= 0.35) {
      chip.classList.add('pill-warn');
      chip.textContent = 'Predicted drop';
    } else if (sim.latencyMs >= 250 || sim.lossPct >= 5 || mode !== MODES.NORMAL) {
      chip.classList.add('pill-weak');
      chip.textContent = 'Weak';
    } else {
      chip.classList.add('pill-online');
      chip.textContent = 'Online';
    }

    if (!this.runtime.policy.adaptationEnabled) {
      banner.className = 'pl-banner pl-banner-info';
      banner.textContent = 'Adaptation is OFF — requests hit the raw network without prefetch, compression, or local fallback.';
      return;
    }

    if (mode === MODES.OFFLINE_FIRST) {
      banner.className = 'pl-banner pl-banner-offline';
      banner.textContent = 'Offline-first mode active: reading, search, quiz grading, and note autosave continue seamlessly from local storage.';
    } else if (pred && pred.etaSeconds !== null && pred.etaSeconds > 0 && pred.risk >= 0.35) {
      banner.className = 'pl-banner pl-banner-warn';
      banner.textContent = `Connectivity degradation likely in ~${pred.etaSeconds} s (${mode} mode) — prefetching critical assets and downsizing media.`;
    } else if (mode === MODES.DEFENSIVE) {
      banner.className = 'pl-banner pl-banner-warn';
      banner.textContent = 'Defensive mode: holding background P2 requests, compressing payloads with gzip, and running local compute.';
    } else {
      banner.className = 'pl-banner hidden';
    }
  }

  updateSyncBadge() {
    const pill = this.root.querySelector('#pl-sync-pill');
    if (!pill) return;
    if (this.syncingInfo.syncing) {
      pill.className = 'pill pill-warn';
      pill.textContent = `Syncing ${this.syncingInfo.count} change(s)...`;
    } else if (this.outboxCount > 0) {
      pill.className = 'pill pill-weak';
      pill.textContent = `Outbox: ${this.outboxCount} pending`;
    } else if (this.syncingInfo.justSynced > 0) {
      pill.className = 'pill pill-online';
      pill.textContent = `Confirmed ${this.syncingInfo.justSynced} change(s)`;
    } else {
      pill.className = 'pill pill-muted';
      pill.textContent = 'Synced';
    }
  }

  showAlert(message, isError = true) {
    const el = this.root.querySelector('#pl-alert');
    if (!el) return;
    if (!message) {
      el.className = 'pl-alert hidden';
      el.textContent = '';
      return;
    }
    el.className = `pl-alert ${isError ? 'pl-alert-error' : 'pl-alert-ok'}`;
    el.textContent = message;
  }

  async loadFeed() {
    this.activeLesson = null;
    this.showAlert('');
    const content = this.root.querySelector('#pl-content');
    content.innerHTML = `<div class="pl-loading">Loading lesson feed...</div>`;

    try {
      const fields = this.runtime.policy.compressor.trimFields
        ? '?fields=id,title,summary,category,durationMinutes,level,heroImageId,videoId,tags'
        : '';
      const data = await this.runtime.netClient.fetchJson(`/api/lessons${fields}`, {
        priority: PRIORITIES.P0,
        userFacing: true,
        tag: 'feed',
      });
      this.lessons = data.lessons || [];
      this.filteredLessons = this.lessons;
      this.searchSource = 'server';
      this.runtime.localCompute.indexLessons(this.lessons);
      for (const l of this.lessons) {
        const existing = await this.runtime.store.get('lessons', l.id);
        if (!existing) await this.runtime.store.put('lessons', l);
      }
      this.runtime.policy.setContext({ allLessonIds: this.lessons.map((l) => l.id) });
      this.renderFeedList();
    } catch (err) {
      // Fallback to local store if adaptation is ON
      if (this.runtime.policy.adaptationEnabled) {
        const cached = await this.runtime.localCompute.loadFromStore();
        if (cached.length) {
          this.lessons = cached;
          this.filteredLessons = cached;
          this.searchSource = 'local';
          this.renderFeedList();
          return;
        }
      }
      this.showAlert(`Failed to load lesson feed: ${err.message}`);
      content.innerHTML = `<div class="pl-empty">Unable to load feed. <button id="pl-retry-feed" class="btn btn-primary">Retry</button></div>`;
      content.querySelector('#pl-retry-feed')?.addEventListener('click', () => this.loadFeed());
    }
  }

  async handleSearch(query) {
    this.searchQuery = query.trim();
    this.showAlert('');
    const badge = this.root.querySelector('#pl-search-badge');

    if (this.runtime.policy.shouldUseLocalCompute()) {
      const res = this.runtime.localCompute.searchLocal(this.searchQuery);
      this.filteredLessons = res.lessons;
      this.searchSource = 'local';
      badge?.classList.remove('hidden');
      this.activeLesson = null;
      this.renderFeedList();
      return;
    }

    badge?.classList.add('hidden');
    try {
      const qParam = this.searchQuery ? `?q=${encodeURIComponent(this.searchQuery)}` : '';
      const res = await this.runtime.netClient.fetchJson(`/api/lessons${qParam}`, {
        priority: PRIORITIES.P0,
        userFacing: true,
        tag: 'search',
      });
      this.filteredLessons = res.lessons || [];
      this.searchSource = 'server';
      this.activeLesson = null;
      this.renderFeedList();
    } catch (err) {
      if (this.runtime.policy.adaptationEnabled) {
        const res = this.runtime.localCompute.searchLocal(this.searchQuery);
        this.filteredLessons = res.lessons;
        this.searchSource = 'local';
        badge?.classList.remove('hidden');
        this.activeLesson = null;
        this.renderFeedList();
      } else {
        this.showAlert(`Search failed: ${err.message}`);
      }
    }
  }

  async renderFeedList() {
    if (this.activeLesson) return;
    const content = this.root.querySelector('#pl-content');
    const cachedList = await this.runtime.store.getAll('lessons');
    const cachedFullIds = new Set(cachedList.filter((l) => Array.isArray(l.sections)).map((l) => l.id));

    if (!this.filteredLessons.length) {
      content.innerHTML = `<div class="pl-empty">No lessons match "${this.searchQuery}". <button id="pl-clear-search" class="btn btn-secondary">Show all</button></div>`;
      content.querySelector('#pl-clear-search')?.addEventListener('click', () => {
        this.root.querySelector('#pl-search-input').value = '';
        this.handleSearch('');
      });
      return;
    }

    const cardsHtml = this.filteredLessons
      .map((l) => {
        const thumbTier = this.runtime.media.imageTier === 'high' ? 'med' : this.runtime.media.imageTier;
        const imgUrl = `/api/media/${l.heroImageId}?q=${thumbTier}`;
        const isCached = cachedFullIds.has(l.id);
        return `
          <article class="pl-card" data-lesson-id="${l.id}">
            <img class="pl-card-thumb" src="${imgUrl}" alt="${l.title}" loading="lazy" />
            <div class="pl-card-body">
              <div class="pl-card-meta">
                <span class="tag">${l.category}</span>
                <span>${l.level} • ${l.durationMinutes} min</span>
                ${isCached ? '<span class="tag tag-cached">Cached</span>' : ''}
              </div>
              <h3>${l.title}</h3>
              <p>${l.summary}</p>
              <button class="btn btn-primary pl-open-btn" data-lesson-id="${l.id}">Open Lesson</button>
            </div>
          </article>
        `;
      })
      .join('');

    content.innerHTML = `<div class="pl-feed">${cardsHtml}</div>`;
    content.querySelectorAll('.pl-open-btn').forEach((btn) => {
      btn.addEventListener('click', () => this.openLesson(btn.dataset.lessonId));
    });
  }

  async openLesson(lessonId) {
    this.showAlert('');
    this.runtime.policy.setContext({ currentLessonId: lessonId });
    const content = this.root.querySelector('#pl-content');
    content.innerHTML = `<div class="pl-loading">Loading lesson...</div>`;

    let lesson = null;
    try {
      if (this.runtime.policy.isOfflineFirst()) {
        lesson = await this.runtime.store.get('lessons', lessonId);
      }
      if (!lesson || !lesson.sections) {
        const resp = await this.runtime.netClient.fetchJson(`/api/lessons/${lessonId}`, {
          priority: PRIORITIES.P0,
          userFacing: true,
          tag: 'lesson-detail',
        });
        lesson = resp.lesson;
        await this.runtime.store.put('lessons', lesson);
        this.runtime.localCompute.indexLessons([lesson]);
      }
    } catch (err) {
      if (this.runtime.policy.adaptationEnabled) {
        lesson = await this.runtime.store.get('lessons', lessonId);
      }
      if (!lesson || !lesson.sections) {
        this.showAlert(`Failed to open lesson: ${err.message}`);
        content.innerHTML = `<div class="pl-empty"><button id="pl-back-btn" class="btn btn-secondary">Back to Feed</button></div>`;
        content.querySelector('#pl-back-btn')?.addEventListener('click', () => this.loadFeed());
        return;
      }
    }

    this.activeLesson = lesson;
    this.quizAnswers = {};
    this.quizResult = await this.runtime.store.get('quizResults', lesson.id);
    const savedNote = await this.runtime.store.get('notes', lesson.id);
    this.noteText = savedNote?.text || '';
    this.noteStatus = savedNote
      ? savedNote.synced
        ? 'Synced to server'
        : 'Saved locally (pending sync)'
      : 'Autosave ready';

    this.renderLessonDetail();
    // Background P2 analytics event (demonstrates scheduler holding P2 in Defensive)
    this.runtime.netClient
      .postJson(
        '/api/analytics',
        { events: [{ type: 'lesson_view', lessonId, ts: Date.now() }] },
        { priority: PRIORITIES.P2, userFacing: false, tag: 'analytics' }
      )
      .catch(() => {});
  }

  renderLessonDetail() {
    const l = this.activeLesson;
    if (!l) return;
    const content = this.root.querySelector('#pl-content');
    const imgUrl = this.runtime.media.getImageUrl(l.heroImageId);
    const vidUrl = this.runtime.media.getVideoUrl(l.videoId);
    const posterUrl = `/api/media/${l.heroImageId}?q=low`;

    const sectionsHtml = (l.sections || [])
      .map(
        (s) => `
        <section class="pl-section">
          <h3>${s.heading}</h3>
          <p>${s.body}</p>
        </section>
      `
      )
      .join('');

    content.innerHTML = `
      <div class="pl-detail">
        <div class="pl-detail-top">
          <button id="pl-back-feed" class="btn btn-secondary">&larr; Back to Feed</button>
          <span class="tag">${l.category} • ${l.level}</span>
        </div>

        <h2>${l.title}</h2>
        <p class="pl-lead">${l.summary}</p>

        <div class="pl-media-grid">
          <div class="pl-media-card">
            <div class="pl-media-label">Hero Image <span id="pl-img-tier" class="badge">${this.runtime.media.imageTier}</span></div>
            <img id="pl-hero-img" src="${imgUrl}" alt="${l.title}" />
          </div>
          <div class="pl-media-card">
            <div class="pl-media-label">Lesson Clip <span id="pl-vid-tier" class="badge">${this.runtime.media.videoTier}</span></div>
            <div id="pl-video-wrap">
              ${
                vidUrl
                  ? `<video id="pl-lesson-video" controls muted playsinline loop poster="${posterUrl}" src="${vidUrl}"></video>`
                  : `<div class="pl-poster-fallback"><img src="${posterUrl}" alt="Poster fallback" /><span>Video paused in Offline-first mode</span></div>`
              }
            </div>
          </div>
        </div>

        <div class="pl-sections">${sectionsHtml}</div>

        <div class="pl-split-work">
          <div class="pl-panel" id="pl-quiz-box"></div>
          <div class="pl-panel">
            <div class="pl-panel-head">
              <h3>Lesson Notes</h3>
              <span id="pl-note-status" class="badge">${this.noteStatus}</span>
            </div>
            <textarea id="pl-note-editor" rows="7" placeholder="Take notes here — autosaved to IndexedDB outbox first...">${this.noteText}</textarea>
            <div class="pl-note-actions">
              <button id="pl-note-flush" class="btn btn-secondary">Sync Now</button>
              <span class="pl-muted-small">Outbox protects every keystroke</span>
            </div>
          </div>
        </div>
      </div>
    `;

    content.querySelector('#pl-back-feed').addEventListener('click', () => {
      this.activeLesson = null;
      this.renderFeedList();
    });

    const noteEditor = content.querySelector('#pl-note-editor');
    noteEditor.addEventListener('input', (e) => {
      this.noteText = e.target.value;
      this.setNoteStatus('Typing...');
      clearTimeout(this._noteDebounce);
      this._noteDebounce = setTimeout(() => this.saveNote(this.noteText), 500);
    });

    content.querySelector('#pl-note-flush').addEventListener('click', async () => {
      this.setNoteStatus('Flushing...');
      const res = await this.runtime.sync.flushNow();
      this.setNoteStatus(res.paused ? 'Paused (Offline-first)' : 'Synced to server');
    });

    this.renderQuizSection();
  }

  refreshAdaptiveMedia() {
    if (!this.activeLesson) {
      this.renderFeedList();
      return;
    }
    const imgEl = this.root.querySelector('#pl-hero-img');
    const imgBadge = this.root.querySelector('#pl-img-tier');
    const vidBadge = this.root.querySelector('#pl-vid-tier');
    const vidWrap = this.root.querySelector('#pl-video-wrap');

    const newImg = this.runtime.media.getImageUrl(this.activeLesson.heroImageId);
    if (imgEl && imgEl.getAttribute('src') !== newImg) {
      imgEl.setAttribute('src', newImg);
    }
    if (imgBadge) imgBadge.textContent = this.runtime.media.imageTier;
    if (vidBadge) vidBadge.textContent = this.runtime.media.videoTier;

    if (vidWrap) {
      const vidUrl = this.runtime.media.getVideoUrl(this.activeLesson.videoId);
      const posterUrl = `/api/media/${this.activeLesson.heroImageId}?q=low`;
      if (!vidUrl) {
        vidWrap.innerHTML = `<div class="pl-poster-fallback"><img src="${posterUrl}" alt="Poster fallback" /><span>Video paused in Offline-first mode</span></div>`;
      } else {
        const currentVid = vidWrap.querySelector('video');
        if (!currentVid || currentVid.getAttribute('src') !== vidUrl) {
          vidWrap.innerHTML = `<video id="pl-lesson-video" controls muted playsinline loop poster="${posterUrl}" src="${vidUrl}"></video>`;
        }
      }
    }
  }

  setNoteStatus(text) {
    this.noteStatus = text;
    const el = this.root.querySelector('#pl-note-status');
    if (el) el.textContent = text;
  }

  async saveNote(text) {
    if (!this.activeLesson) return;
    try {
      await this.runtime.sync.enqueueNote(this.activeLesson.id, text);
      this.setNoteStatus(
        this.runtime.policy.adaptationEnabled
          ? 'Saved to IndexedDB outbox'
          : 'Saved to server'
      );
    } catch (err) {
      this.setNoteStatus('Save failed!');
      this.showAlert(`Note autosave error: ${err.message}`);
    }
  }

  renderQuizSection() {
    const box = this.root.querySelector('#pl-quiz-box');
    const l = this.activeLesson;
    if (!box || !l) return;

    const resultBadge = this.quizResult
      ? `<span class="badge ${this.quizResult.gradedBy === 'local' ? 'badge-warn' : 'badge-ok'}">${
          this.quizResult.gradedBy === 'local'
            ? this.quizResult.reconciled
              ? 'Local -> Reconciled'
              : 'Graded locally (queued)'
            : 'Server graded'
        }</span>`
      : '';

    const questionsHtml = (l.quiz || [])
      .map((q, qIdx) => {
        const chosen = this.quizAnswers[q.id];
        const resItem = this.quizResult?.results?.find((r) => r.questionId === q.id);
        return `
          <div class="pl-question">
            <div class="pl-q-title">${qIdx + 1}. ${q.prompt}</div>
            <div class="pl-options">
              ${q.options
                .map(
                  (opt, idx) => `
                  <label class="pl-option">
                    <input type="radio" name="${q.id}" value="${idx}" ${chosen === idx ? 'checked' : ''} />
                    <span>${opt}</span>
                  </label>
                `
                )
                .join('')}
            </div>
            ${
              resItem
                ? `<div class="pl-q-feedback ${resItem.correct ? 'ok' : 'bad'}">${
                    resItem.correct ? 'Correct!' : 'Incorrect.'
                  } ${resItem.explanation}</div>`
                : ''
            }
          </div>
        `;
      })
      .join('');

    box.innerHTML = `
      <div class="pl-panel-head">
        <h3>Knowledge Check</h3>
        ${resultBadge}
      </div>
      ${questionsHtml}
      <div class="pl-quiz-footer">
        <button id="pl-submit-quiz" class="btn btn-primary">Submit Quiz</button>
        ${
          this.quizResult
            ? `<span class="pl-score">Score: <strong>${this.quizResult.score} / ${this.quizResult.total}</strong></span>`
            : ''
        }
      </div>
    `;

    box.querySelectorAll('input[type="radio"]').forEach((input) => {
      input.addEventListener('change', (e) => {
        this.quizAnswers[e.target.name] = Number(e.target.value);
      });
    });

    box.querySelector('#pl-submit-quiz').addEventListener('click', () => this.submitQuiz());
  }

  async submitQuiz() {
    if (!this.activeLesson) return;
    this.showAlert('');
    const lessonId = this.activeLesson.id;

    try {
      if (this.runtime.policy.shouldUseLocalCompute()) {
        const localRes = await this.runtime.localCompute.gradeQuizLocal(lessonId, this.quizAnswers);
        await this.runtime.sync.enqueueQuizReconcile(lessonId, this.quizAnswers, localRes);
        this.quizResult = localRes;
        this.renderQuizSection();
        return;
      }

      const resp = await this.runtime.netClient.postJson(
        `/api/quiz/${lessonId}/submit`,
        { answers: this.quizAnswers },
        { priority: PRIORITIES.P0, userFacing: true, tag: 'quiz-submit' }
      );
      await this.runtime.store.put('quizResults', { ...resp, lessonId });
      this.quizResult = resp;
      this.renderQuizSection();
    } catch (err) {
      if (this.runtime.policy.adaptationEnabled) {
        const localRes = await this.runtime.localCompute.gradeQuizLocal(lessonId, this.quizAnswers);
        await this.runtime.sync.enqueueQuizReconcile(lessonId, this.quizAnswers, localRes);
        this.quizResult = localRes;
        this.renderQuizSection();
      } else {
        this.showAlert(`Quiz submission failed: ${err.message}`);
      }
    }
  }
}
