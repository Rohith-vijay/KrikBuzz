import express from 'express';
import compression from 'compression';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BUCKETS } from './cricket/scoreboard.js';
import { moderate } from './ai/moderation.js';
import { askMatch } from './ai/ask.js';
import { createAssets } from './assets.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,}$/;

const bad = (res, status, error, extra = {}) => res.status(status).json({ error, ...extra });
// Delete zero-width characters (they hide a word from moderation without showing a gap),
// turn control and bidi-override characters into spaces, and collapse whitespace
const clean = (v) => String(v ?? '')
  .normalize('NFC')
  .replace(/[\u200B-\u200D\u2060\uFEFF]/g, '')
  .replace(/[\u0000-\u001F\u007F-\u009F\u200B-\u200F\u2028-\u202E\u2060-\u206F\uFEFF]/g, ' ')
  .replace(/\s+/g, ' ')
  .trim();
const SIM_ACTIONS = new Set(['start', 'pause', 'resume', 'stop', 'step', 'speed', 'status']);
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

export function createApp({ cfg, store, bus, auth, llm, sims, push, limiter, hub, startedAt = Date.now() }) {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);
  const publicDir = path.join(__dirname, '..', 'public');
  // the client renders the scorecard with the exact same pure module as the server
  const assets = createAssets({ publicDir, sharedScoreboard: path.join(__dirname, 'cricket', 'scoreboard.js') });
  app.use(compression({ threshold: 1024 }));
  app.use(express.json({ limit: '16kb' }));
  app.use((req, res, next) => {
    res.set({
      'X-Krikbuzz': '1', // tells the service worker this is our answer, not the host's "starting up" page
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'strict-origin-when-cross-origin',
      'X-Frame-Options': 'DENY',
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Resource-Policy': 'same-origin',
      // the mic is used by "Ask by voice"; nothing else needs device access
      'Permissions-Policy': 'microphone=(self), camera=(), geolocation=(), payment=(), usb=()',
      'Content-Security-Policy': [
        "default-src 'self'",
        `script-src 'self' ${assets.current().scriptHashes.join(' ')}`.trim(),
        "connect-src 'self' ws: wss:", "img-src 'self' data:", "style-src 'self' 'unsafe-inline'", "font-src 'self'",
        "object-src 'none'", "base-uri 'none'", "form-action 'self'", "frame-ancestors 'none'", "manifest-src 'self'", "worker-src 'self'",
      ].join('; '),
    });
    if (req.secure) res.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    next();
  });

  const limit = (name, max, windowMs, keyFn) => wrap(async (req, res, next) => {
    const r = await limiter.hit(`${name}:${keyFn(req)}`, max, windowMs);
    if (r.allowed) return next();
    const retry = Math.ceil((r.retryAfterMs || windowMs) / 1000);
    res.set('Retry-After', String(retry));
    return bad(res, 429, 'Too many requests, slow down.', { retryAfterSeconds: retry });
  });
  const byIp = (req) => req.ip;
  // signed-out fans share an IP on mobile networks and campus Wi-Fi, so an IP gets more room than one fan
  const askPerFan = limit('ask', 20, 60_000, (req) => req.user.id);
  const askPerIp = limit('ask-ip', 120, 60_000, byIp);
  const askLimit = (req, res, next) => (req.user ? askPerFan : askPerIp)(req, res, next);

  const matchParam = (req, res, next) => {
    const m = store.match(req.params.id);
    if (!m) return bad(res, 404, 'Match not found');
    req.match = m;
    next();
  };

  // ---------------- health ----------------
  app.get('/api/health', (_req, res) => res.json({ status: 'ok' }));
  app.get('/api/health/details', (_req, res) => res.json({
    status: 'ok',
    instance: cfg.instanceId,
    uptimeSeconds: Math.round((Date.now() - startedAt) / 1000),
    bus: bus.kind,
    leader: sims.leader,
    simulators: [...sims.sims.values()].map((s) => s.status()),
    websockets: hub?.stats,
    llm: llm.info,
    clientTelemetry: telemetrySummary(),
  }));

  // ---------------- client telemetry (real-user web vitals and JS errors) ----------------
  const VITALS = new Set(['LCP', 'CLS', 'INP', 'FCP', 'TTFB']);
  const vitals = new Map(); // name -> last 200 samples
  let clientErrors = 0;
  const p75 = (arr) => { const s = [...arr].sort((a, b) => a - b); return s[Math.floor(s.length * 0.75)] ?? null; };
  function telemetrySummary() {
    const out = { errors: clientErrors };
    for (const [k, v] of vitals) out[k] = { p75: p75(v), samples: v.length };
    return out;
  }
  app.post('/api/telemetry', limit('telemetry', 30, 60_000, byIp), (req, res) => {
    const items = Array.isArray(req.body?.events) ? req.body.events.slice(0, 20) : [];
    if (!items.length) return bad(res, 400, 'events[] is required');
    for (const e of items) {
      if (e?.kind === 'vital' && VITALS.has(e.name) && Number.isFinite(e.value) && e.value >= 0 && e.value < 600_000) {
        const arr = vitals.get(e.name) || [];
        arr.push(Math.round(e.value * 1000) / 1000);
        if (arr.length > 200) arr.shift();
        vitals.set(e.name, arr);
      } else if (e?.kind === 'error') {
        clientErrors++;
        console.warn(`[client error] ${clean(e.message).slice(0, 300)} @ ${clean(e.source).slice(0, 200)}`);
      }
    }
    res.status(204).end();
  });

  // ---------------- auth ----------------
  app.post('/api/auth/signup', limit('signup', cfg.authLimitPerMin, 60_000, byIp), wrap(async (req, res) => {
    const email = String(req.body?.email || '').trim().toLowerCase();
    const password = String(req.body?.password || '');
    const name = clean(req.body?.name);
    if (!EMAIL_RE.test(email)) return bad(res, 400, 'A valid email is required');
    if (password.length < 8 || password.length > 128) return bad(res, 400, 'Password must be 8-128 characters');
    if (!name || name.length > 40) return bad(res, 400, 'Name must be 1-40 characters');
    if (store.userByEmail(email)) return bad(res, 409, 'An account with this email already exists');
    // role is never taken from the request: every signup is a fan
    let user;
    try {
      user = store.createUser({ email, passwordHash: await auth.hash(password), name, role: 'fan' });
    } catch (e) {
      if (String(e.message).includes('UNIQUE')) return bad(res, 409, 'An account with this email already exists');
      throw e;
    }
    res.status(201).json({ token: auth.sign(user), user: auth.publicUser(user) });
  }));

  app.post('/api/auth/login', limit('login', cfg.authLimitPerMin, 60_000, byIp), wrap(async (req, res) => {
    const email = String(req.body?.email || '').trim().toLowerCase();
    const password = String(req.body?.password || '');
    const u = email && store.userByEmail(email);
    // compare against a dummy hash when the user doesn't exist: same timing either way
    const ok = await auth.compare(password, u ? u.password_hash : auth.dummyHash);
    if (!u || !ok) return bad(res, 401, 'Invalid email or password');
    res.json({ token: auth.sign(u), user: auth.publicUser(u) });
  }));

  app.get('/api/auth/me', auth.required, (req, res) => res.json({ user: auth.publicUser(req.user) }));

  // ---------------- matches & balls ----------------
  app.get('/api/matches', (_req, res) => {
    res.json({
      matches: store.matches().map((m) => ({ ...m, lastSeq: store.maxSeq(m.id), score: store.score(m.id) })),
    });
  });

  app.get('/api/matches/:id', matchParam, (req, res) => {
    const c = store.card(req.match.id);
    const pos = store.livePosition(req.match.id);
    res.json({
      match: req.match,
      lastSeq: c.lastSeq,
      firstSeq: c.balls[0]?.seq ?? null,
      score: store.score(req.match.id),
      scorecard: c.card,
      predictions: predictionWindow(pos, req.match.id),
      summaries: store.summaries(req.match.id, c.game),
      previousResult: store.previousResult(req.match.id, c.game),
    });
  });

  app.get('/api/matches/:id/balls', matchParam, (req, res) => {
    const since = Math.max(0, Number.parseInt(req.query.since ?? '0', 10) || 0);
    const max = Math.min(10_000, Math.max(1, Number.parseInt(req.query.limit ?? '10000', 10) || 10_000));
    const balls = store.ballsSince(req.match.id, since, max + 1);
    const hasMore = balls.length > max;
    res.json({ balls: hasMore ? balls.slice(0, max) : balls, hasMore, lastSeq: store.maxSeq(req.match.id) });
  });

  // ---------------- predictions ----------------
  function predictionWindow(pos, matchId) {
    // overs fans can still predict in the innings being bowled, plus the next innings' first over
    const open = [];
    if (pos.lastOverStarted < pos.overs) open.push({ game: pos.game, innings: pos.innings, over: pos.lastOverStarted + 1 });
    if (pos.innings === 1) open.push({ game: pos.game, innings: 2, over: 1 });
    // what other fans picked so far (the "fan split")
    for (const o of open) o.distribution = store.distribution(matchId, o.game, o.innings, o.over);
    return { game: pos.game, currentInnings: pos.innings, currentOver: pos.lastOverStarted || null, open, buckets: BUCKETS };
  }

  app.post('/api/matches/:id/predictions', auth.required, matchParam, (req, res) => {
    const innings = Number(req.body?.innings);
    const over = Number(req.body?.over);
    const bucket = String(req.body?.bucket ?? '');
    const m = req.match;
    if (!BUCKETS.includes(bucket)) return bad(res, 400, `bucket must be one of ${BUCKETS.join(', ')}`);
    if (![1, 2].includes(innings)) return bad(res, 400, 'innings must be 1 or 2');
    if (!Number.isInteger(over) || over < 1 || over > m.overs) return bad(res, 400, `over must be an integer from 1 to ${m.overs}`);

    const pos = store.livePosition(m.id);
    const win = predictionWindow(pos, m.id);
    if (innings < pos.innings || (innings === pos.innings && over <= pos.lastOverStarted)) {
      return bad(res, 423, 'Predictions for this over are locked: the over has started.', { code: 'locked', window: win });
    }
    // "before each over, predict the next over": only the upcoming over(s) are open
    if (!win.open.some((o) => o.innings === innings && o.over === over)) {
      return bad(res, 400, 'Predictions are open only for the next over.', { code: 'not_open', window: win });
    }
    try {
      const prediction = store.createPrediction({ matchId: m.id, userId: req.user.id, game: pos.game, innings, over, bucket });
      res.status(201).json({ prediction, distribution: store.distribution(m.id, pos.game, innings, over) });
    } catch (e) {
      if (e.status) return bad(res, e.status, e.message, { code: e.code });
      throw e;
    }
  });

  app.get('/api/matches/:id/predictions/me', auth.required, matchParam, (req, res) => {
    res.json({ predictions: store.myPredictions(req.match.id, req.user.id), window: predictionWindow(store.livePosition(req.match.id), req.match.id) });
  });

  app.get('/api/matches/:id/leaderboard', auth.optional, matchParam, (req, res) => {
    const limitN = Math.min(100, Math.max(1, Number.parseInt(req.query.limit, 10) || 50));
    const leaderboard = store.leaderboard(req.match.id, limitN);
    // signed-in fans always see their own rank, even outside the top N
    const me = req.user ? store.leaderboardRank(req.match.id, req.user.id) : undefined;
    res.json({ leaderboard, ...(req.user ? { me } : {}) });
  });

  // ---------------- chat ----------------
  app.get('/api/matches/:id/chat', matchParam, (req, res) => {
    res.json({ messages: store.chatHistory(req.match.id, Math.min(200, Math.max(1, Number.parseInt(req.query.limit, 10) || 50))) });
  });

  app.post('/api/matches/:id/chat', auth.required, matchParam, wrap(async (req, res) => {
    if (typeof req.body?.text !== 'string') return bad(res, 400, 'Message text is required');
    const text = clean(req.body.text);
    if (!text) return bad(res, 400, 'Message text is required');
    if (text.length > 280) return bad(res, 400, 'Messages are limited to 280 characters');

    const r = await limiter.hit(`chat:${req.match.id}:${req.user.id}`, cfg.chatLimit, cfg.chatWindowMs);
    if (!r.allowed) {
      const retry = Math.ceil((r.retryAfterMs || cfg.chatWindowMs) / 1000);
      res.set('Retry-After', String(retry));
      return bad(res, 429, `Slow down: max ${cfg.chatLimit} messages per ${cfg.chatWindowMs / 1000} seconds.`, { retryAfterSeconds: retry });
    }
    const verdict = await moderate(llm, text);
    if (!verdict.allowed) return bad(res, 422, 'Message blocked by moderation', { reason: verdict.reason, source: verdict.source });

    const message = store.addChat({ matchId: req.match.id, user: req.user, text });
    await bus.publish(req.match.id, { type: 'chat', ...message });
    res.status(201).json({ message });
  }));

  // ---------------- ask the match ----------------
  app.post('/api/matches/:id/ask', auth.optional, matchParam, askLimit, wrap(async (req, res) => {
    const question = clean(req.body?.question);
    if (!/[\p{L}\p{N}]/u.test(question)) return bad(res, 400, 'question is required');
    if (question.length > 300) return bad(res, 400, 'Questions are limited to 300 characters');
    const c = store.card(req.match.id);
    const out = await askMatch({ question, card: c.card, meta: c.meta, prevResult: store.previousResult(req.match.id, c.game), llm });
    res.json({ answer: out.answer, source: out.source, grounded: out.grounded, asOfSeq: c.lastSeq });
  }));

  // ---------------- admin: simulator control ----------------
  app.post('/api/matches/:id/simulate', auth.role('admin'), wrap(async (req, res) => {
    const id = req.params.id;
    if (!/^[a-z0-9-]{1,40}$/i.test(id)) return bad(res, 400, 'Invalid match id');
    const action = String(req.body?.action || 'start');
    if (!SIM_ACTIONS.has(action)) return bad(res, 400, `action must be one of ${[...SIM_ACTIONS].join(', ')}`);
    const rawInterval = req.body?.intervalMs;
    if (rawInterval !== undefined && rawInterval !== null) {
      const iv = Number(rawInterval);
      if (!Number.isInteger(iv) || iv < 100 || iv > 3000) return bad(res, 400, 'intervalMs must be an integer from 100 to 3000');
    }
    if (action === 'speed' && (rawInterval === undefined || rawInterval === null)) return bad(res, 400, 'speed needs intervalMs');
    if (!store.match(id)) {
      if (action !== 'start') return bad(res, 404, 'Match not found');
      const overs = req.body?.overs == null ? cfg.matchOvers : Number(req.body.overs);
      if (!Number.isInteger(overs) || overs < 1 || overs > 20) return bad(res, 400, 'overs must be an integer from 1 to 20');
      store.ensureMatch({ id, title: (clean(req.body?.title) || `Match ${id}`).slice(0, 80), teamA: 'Deccan Dynamos', teamB: 'Northern Strikers', overs });
    }
    const body = { action, intervalMs: rawInterval == null ? undefined : Number(rawInterval) };
    if (!sims.leader) {
      // another instance runs the simulators: forward over the bus
      await bus.publish(id, { type: 'control', ...body, from: cfg.instanceId });
      return res.status(202).json({ ok: true, forwarded: true });
    }
    try {
      res.json({ ok: true, simulator: sims.control(id, body) });
    } catch (e) {
      if (e.status) return bad(res, e.status, e.message);
      throw e;
    }
  }));

  // ---------------- push ----------------
  app.get('/api/push/key', (_req, res) => res.json({ publicKey: push?.publicKey || null }));
  app.post('/api/push/subscribe', auth.optional, limit('push', 60, 60_000, byIp), (req, res) => {
    const matchId = String(req.body?.matchId || 'demo');
    if (!store.match(matchId)) return bad(res, 404, 'Match not found');
    try {
      push.subscribe(matchId, req.body?.subscription);
      res.status(201).json({ ok: true });
    } catch (e) {
      bad(res, e.status || 500, e.message);
    }
  });
  app.post('/api/push/unsubscribe', (req, res) => {
    if (req.body?.endpoint) push.unsubscribe(String(req.body.endpoint));
    res.json({ ok: true });
  });

  // ---------------- static client ----------------
  app.use('/api', (_req, res) => bad(res, 404, 'Not found'));
  app.use(assets.serve);
  app.get(['/', '/index.html'], assets.sendIndex);
  app.get('/favicon.ico', (_req, res) => res.redirect(301, '/icons/icon.svg'));
  app.use(express.static(publicDir, {
    index: false,
    setHeaders: (res, file) => {
      if (/sw\.js$|\.webmanifest$/.test(file)) res.set('Cache-Control', 'no-cache');
      else if (file.includes(`${path.sep}icons${path.sep}`)) res.set('Cache-Control', 'public, max-age=604800');
      else res.set('Cache-Control', 'public, max-age=3600');
    },
  }));
  // client-side routes (e.g. /?match=x#chat) get the app; a missing file is a real 404
  app.get(/^\/(?!api\/|ws)[^.]*$/, assets.sendIndex);
  app.use((req, res) => {
    if (req.accepts(['html', 'json']) === 'json') return bad(res, 404, 'Not found');
    res.status(404).type('html').send('<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Not found · Krikbuzz Live</title><body style="font:16px system-ui;text-align:center;padding:15vh 1rem"><h1>Not found</h1><p>That page is not part of the match centre.</p><p><a href="/">Back to the live match</a></p></body>');
  });

  // errors
  app.use((err, _req, res, _next) => {
    if (err.type === 'entity.parse.failed') return bad(res, 400, 'Invalid JSON body');
    if (err.type === 'entity.too.large') return bad(res, 413, 'Body too large');
    // other client mistakes (malformed %-escapes, unsupported charset...) are 4xx, not server errors
    const status = err.status || err.statusCode;
    if (status >= 400 && status < 500) return bad(res, status, 'Bad request');
    console.error(err);
    bad(res, 500, 'Internal server error');
  });

  return app;
}
