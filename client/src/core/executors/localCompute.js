/**
 * Local Compute executor:
 * - MiniSearch-style BM25/prefix local search index over cached lessons
 * - Local quiz grading using cached lesson answer keys, paired with outbox reconciliation
 */

export class LocalCompute {
  constructor(store, bus) {
    this.store = store;
    this.bus = bus;
    this.docs = new Map();       // lessonId -> doc
    this.invertedIndex = new Map(); // token -> Set<lessonId>
  }

  reset() {
    this.docs.clear();
    this.invertedIndex.clear();
  }

  _tokenize(text) {
    return (text || '')
      .toLowerCase()
      .replace(/[^a-z0-9\s-]/g, ' ')
      .split(/\s+/)
      .filter((t) => t.length >= 2);
  }

  indexLessons(lessons) {
    for (const lesson of lessons) {
      if (!lesson?.id) continue;
      const existing = this.docs.get(lesson.id) || {};
      const merged = { ...existing, ...lesson };
      this.docs.set(lesson.id, merged);

      const textBlob = [
        merged.title,
        merged.summary,
        merged.category,
        ...(merged.tags || []),
        ...(merged.sections || []).map((s) => `${s.heading} ${s.body}`),
      ].join(' ');

      for (const tok of this._tokenize(textBlob)) {
        if (!this.invertedIndex.has(tok)) {
          this.invertedIndex.set(tok, new Set());
        }
        this.invertedIndex.get(tok).add(merged.id);
      }
    }
  }

  async loadFromStore() {
    const cached = await this.store.getAll('lessons');
    this.indexLessons(cached);
    return cached;
  }

  searchLocal(query) {
    const q = (query || '').trim().toLowerCase();
    const allDocs = Array.from(this.docs.values());
    if (!q) {
      return { lessons: allDocs, source: 'local' };
    }

    const terms = this._tokenize(q);
    const scores = new Map();

    for (const term of terms) {
      // Exact & prefix token matches
      for (const [indexedTok, ids] of this.invertedIndex.entries()) {
        if (indexedTok === term || indexedTok.startsWith(term)) {
          const boost = indexedTok === term ? 2.0 : 1.0;
          for (const id of ids) {
            scores.set(id, (scores.get(id) || 0) + boost);
          }
        }
      }
    }

    // Extra boost for title/tag substring hits
    for (const doc of allDocs) {
      if ((doc.title || '').toLowerCase().includes(q)) {
        scores.set(doc.id, (scores.get(doc.id) || 0) + 4.0);
      } else if ((doc.summary || '').toLowerCase().includes(q)) {
        scores.set(doc.id, (scores.get(doc.id) || 0) + 1.5);
      }
    }

    const ranked = allDocs
      .filter((d) => (scores.get(d.id) || 0) > 0)
      .sort((a, b) => (scores.get(b.id) || 0) - (scores.get(a.id) || 0));

    this.bus.emit('action:log', {
      t: Date.now(),
      category: 'local',
      message: `Local search "${query}" -> ${ranked.length} hit(s)`,
    });

    return { lessons: ranked, source: 'local' };
  }

  async gradeQuizLocal(lessonId, answers) {
    let lesson = this.docs.get(lessonId);
    if (!lesson || !lesson.quiz) {
      lesson = await this.store.get('lessons', lessonId);
    }
    if (!lesson || !lesson.quiz) {
      throw new Error('Lesson quiz bundle not cached locally');
    }

    let score = 0;
    const results = lesson.quiz.map((q) => {
      const chosen = answers[q.id];
      const correct = chosen === q.correctIndex;
      if (correct) score += 1;
      return {
        questionId: q.id,
        chosen,
        correctIndex: q.correctIndex,
        correct,
        explanation: q.explanation,
      };
    });

    const result = {
      lessonId,
      score,
      total: lesson.quiz.length,
      results,
      gradedBy: 'local',
      reconciled: false,
      ts: Date.now(),
    };

    await this.store.put('quizResults', result);
    this.bus.emit('action:log', {
      t: Date.now(),
      category: 'local',
      message: `Graded quiz ${lessonId} locally (${score}/${lesson.quiz.length}); queued reconciliation`,
    });
    return result;
  }
}
