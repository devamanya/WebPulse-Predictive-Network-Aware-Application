const express = require('express');
const compression = require('compression');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const app = express();
const PORT = process.env.PORT || 8787;

const ROOT_DIR = path.resolve(__dirname, '..');
const CLIENT_DIR = path.join(ROOT_DIR, 'client');
const DATA_PATH = path.join(__dirname, 'data', 'lessons.json');
const MEDIA_DIR = path.join(__dirname, 'media');

const LESSONS_DATA = JSON.parse(fs.readFileSync(DATA_PATH, 'utf-8')).lessons;
const LESSONS_BY_ID = new Map(LESSONS_DATA.map((l) => [l.id, l]));

const state = {
  processedKeys: new Map(),
  notes: new Map(),
  quizSubmissions: [],
  analyticsEvents: [],
};

app.use(compression());

// Parse JSON and gzip-encoded JSON request bodies
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Content-Encoding, X-Idempotency-Key');
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') return next();

  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const raw = Buffer.concat(chunks);
    req.bytesReceived = raw.length;
    const encoding = (req.headers['content-encoding'] || '').toLowerCase();
    req.wasCompressed = encoding.includes('gzip');
    try {
      const buf = req.wasCompressed && raw.length ? zlib.gunzipSync(raw) : raw;
      req.body = buf.length ? JSON.parse(buf.toString('utf-8')) : {};
      next();
    } catch (err) {
      res.status(400).json({ error: `Invalid request body: ${err.message}` });
    }
  });
});

function filterFields(obj, fieldsParam) {
  if (!fieldsParam) return obj;
  const allowed = new Set(fieldsParam.split(',').map((s) => s.trim()).filter(Boolean));
  if (!allowed.size) return obj;
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (allowed.has(k)) out[k] = v;
  }
  return out;
}

app.get('/api/ping', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json({ ok: true, ts: Date.now() });
});

app.get('/api/lessons', (req, res) => {
  const fields = req.query.fields;
  const q = (req.query.q || '').toString().trim().toLowerCase();
  const items = [];
  for (const lesson of LESSONS_DATA) {
    if (q) {
      const hay = [
        lesson.title,
        lesson.summary,
        lesson.category,
        ...(lesson.tags || []),
        ...(lesson.sections || []).map((s) => `${s.heading} ${s.body}`),
      ]
        .join(' ')
        .toLowerCase();
      if (!hay.includes(q)) continue;
    }
    const summaryObj = {
      id: lesson.id,
      title: lesson.title,
      category: lesson.category,
      durationMinutes: lesson.durationMinutes,
      level: lesson.level,
      summary: lesson.summary,
      tags: lesson.tags,
      heroImageId: lesson.heroImageId,
      videoId: lesson.videoId,
    };
    items.push(filterFields(summaryObj, fields));
  }
  res.setHeader('Cache-Control', 'public, max-age=60');
  res.json({ lessons: items, total: items.length, source: 'server' });
});

app.get('/api/lessons/:id', (req, res) => {
  const lesson = LESSONS_BY_ID.get(req.params.id);
  if (!lesson) return res.status(404).json({ error: 'Lesson not found' });
  res.setHeader('Cache-Control', 'public, max-age=120');
  res.json({ lesson: filterFields(lesson, req.query.fields), source: 'server' });
});

app.get('/api/media/:id', (req, res) => {
  const mediaId = req.params.id;
  let quality = (req.query.q || 'high').toString().toLowerCase();
  if (!['high', 'med', 'low'].includes(quality)) quality = 'high';
  let ext;
  if (mediaId.startsWith('img-')) {
    ext = 'png';
  } else if (mediaId.startsWith('vid-')) {
    ext = 'mp4';
    if (quality === 'med') quality = 'low';
  } else {
    return res.status(404).json({ error: 'Unknown media id' });
  }
  const filePath = path.join(MEDIA_DIR, `${mediaId}-${quality}.${ext}`);
  if (!fs.existsSync(filePath)) return res.status(404).json({ error: 'Media asset not found' });
  res.setHeader('Cache-Control', 'public, max-age=3600');
  res.sendFile(filePath);
});

app.get('/api/state', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json({
    notes: Object.fromEntries(state.notes),
    quizSubmissions: state.quizSubmissions,
    analyticsCount: state.analyticsEvents.length,
    processedKeys: state.processedKeys.size,
  });
});

app.post('/api/quiz/:id/submit', (req, res) => {
  const lesson = LESSONS_BY_ID.get(req.params.id);
  if (!lesson) return res.status(404).json({ error: 'Lesson not found' });
  const idemKey = req.headers['x-idempotency-key'] || req.body?.idempotencyKey;
  if (idemKey && state.processedKeys.has(idemKey)) {
    return res.json({ ...state.processedKeys.get(idemKey), duplicate: true });
  }
  const answers = req.body?.answers || {};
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
  const resp = {
    lessonId: lesson.id,
    score,
    total: lesson.quiz.length,
    results,
    gradedBy: 'server',
    reconciled: true,
    duplicate: false,
    bytesReceived: req.bytesReceived || 0,
    wasCompressed: Boolean(req.wasCompressed),
    ts: Date.now(),
  };
  state.quizSubmissions.push(resp);
  if (idemKey) state.processedKeys.set(idemKey, resp);
  res.json(resp);
});

app.post('/api/notes', (req, res) => {
  const items = Array.isArray(req.body?.items) ? req.body.items : [req.body];
  const headerKey = req.headers['x-idempotency-key'];
  let accepted = 0;
  let duplicates = 0;
  items.forEach((item, idx) => {
    if (!item || typeof item !== 'object') return;
    const key = item.idempotencyKey || item.id || (headerKey ? `${headerKey}:${idx}` : null);
    if (key && state.processedKeys.has(key)) {
      duplicates += 1;
      return;
    }
    const lessonId = item.lessonId || 'general';
    state.notes.set(lessonId, {
      lessonId,
      text: item.text || '',
      updatedAt: item.updatedAt || Date.now(),
      savedAt: Date.now(),
    });
    if (key) state.processedKeys.set(key, { ok: true });
    accepted += 1;
  });
  res.json({
    ok: true,
    accepted,
    duplicates,
    bytesReceived: req.bytesReceived || 0,
    wasCompressed: Boolean(req.wasCompressed),
  });
});

app.post('/api/analytics', (req, res) => {
  const events = Array.isArray(req.body?.events) ? req.body.events : [req.body];
  state.analyticsEvents.push(...events);
  res.json({
    ok: true,
    recorded: events.length,
    bytesReceived: req.bytesReceived || 0,
    wasCompressed: Boolean(req.wasCompressed),
  });
});

app.post('/api/reset', (req, res) => {
  state.processedKeys.clear();
  state.notes.clear();
  state.quizSubmissions = [];
  state.analyticsEvents = [];
  res.json({ ok: true });
});

app.get('/sw.js', (req, res) => {
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Service-Worker-Allowed', '/');
  res.sendFile(path.join(CLIENT_DIR, 'public', 'sw.js'));
});

app.use(express.static(CLIENT_DIR, { maxAge: '5m' }));

app.listen(PORT, () => {
  console.log(`WebPulse Express server listening on http://127.0.0.1:${PORT}`);
});
