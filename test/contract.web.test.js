// Web-platform contract: security headers, CSP for the inline theme snippet,
// fingerprinted immutable assets, conditional requests, 404s, PWA files and telemetry.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import http from 'node:http';
import { startServer } from '../src/server.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'krikbuzz-web-'));
let srv;
let base;
before(async () => {
  srv = await startServer({
    PORT: '0', DATA_DIR: dir, BALL_INTERVAL_MS: '200', MATCH_OVERS: '2', LOG_LEVEL: 'silent', LLM_DISABLED: 'true', JWT_SECRET: 'web-secret',
  });
  base = `http://127.0.0.1:${srv.port}`;
});
after(async () => { await srv.close(); fs.rmSync(dir, { recursive: true, force: true }); });

const get = (url, headers = {}) => fetch(base + url, { headers, redirect: 'manual' });
// fetch() adds "cache-control: no-cache" to conditional requests (which rightly forces a 200),
// so revalidation is tested the way a browser cache does it: a plain request with If-None-Match
const revalidate = (url, etag) => new Promise((resolve, reject) => {
  http.get(base + url, { headers: { 'if-none-match': etag } }, (res) => { res.resume(); resolve(res.statusCode); }).on('error', reject);
});

test('every response carries the security headers', async () => {
  for (const url of ['/', '/api/health', '/api/matches', '/nope.png']) {
    const h = (await get(url)).headers;
    assert.equal(h.get('x-content-type-options'), 'nosniff', url);
    assert.equal(h.get('x-frame-options'), 'DENY', url);
    assert.equal(h.get('referrer-policy'), 'strict-origin-when-cross-origin', url);
    assert.equal(h.get('cross-origin-opener-policy'), 'same-origin', url);
    assert.match(h.get('permissions-policy'), /microphone=\(self\)/, url);
    const csp = h.get('content-security-policy');
    for (const d of ["object-src 'none'", "base-uri 'none'", "frame-ancestors 'none'", "default-src 'self'"]) assert.ok(csp.includes(d), `${url}: ${d}`);
    assert.ok(!/script-src[^;]*'unsafe-inline'/.test(csp), 'no unsafe-inline scripts');
    assert.equal(h.get('x-powered-by'), null);
  }
  // HSTS only over HTTPS (behind the proxy), never on plain http
  assert.equal((await get('/')).headers.get('strict-transport-security'), null);
  const viaTls = await get('/', { 'x-forwarded-proto': 'https' });
  assert.match(viaTls.headers.get('strict-transport-security'), /max-age=31536000/);
});

test('CSP allows exactly the inline scripts in index.html, by hash', async () => {
  const res = await get('/');
  const html = await res.text();
  const csp = res.headers.get('content-security-policy');
  const inline = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  assert.ok(inline.length >= 1, 'the no-flash theme snippet is inline');
  for (const code of inline) {
    const h = crypto.createHash('sha256').update(code).digest('base64');
    assert.ok(csp.includes(`'sha256-${h}'`), 'inline script hash is in script-src');
  }
});

test('index.html: no-cache, fingerprinted asset URLs, modulepreload, 304 on revalidation', async () => {
  const res = await get('/');
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('cache-control'), 'no-cache');
  assert.match(res.headers.get('content-type'), /text\/html/);
  const html = await res.text();
  assert.match(html, /<link rel="stylesheet" href="\/styles\.css\?v=[\w-]{10}">/);
  assert.match(html, /<script type="module" src="\/app\.js\?v=[\w-]{10}">/);
  assert.match(html, /<link rel="modulepreload" href="\/shared\/scoreboard\.js\?v=[\w-]{10}">/);
  assert.doesNotMatch(html, /<!--modulepreload-->/);
  assert.equal(await revalidate('/', res.headers.get('etag')), 304);
});

test('fingerprinted assets are immutable for a year; a stale ?v is served but not cached', async () => {
  const html = await (await get('/')).text();
  for (const url of [html.match(/\/app\.js\?v=[\w-]+/)[0], html.match(/\/styles\.css\?v=[\w-]+/)[0], html.match(/\/shared\/scoreboard\.js\?v=[\w-]+/)[0]]) {
    const r = await get(url);
    assert.equal(r.status, 200, url);
    assert.equal(r.headers.get('cache-control'), 'public, max-age=31536000, immutable', url);
    const etag = r.headers.get('etag');
    assert.equal(await revalidate(url, etag), 304, `${url} revalidates`);
  }
  const app = await (await get(html.match(/\/app\.js\?v=[\w-]+/)[0])).text();
  const sbUrl = html.match(/\/shared\/scoreboard\.js\?v=[\w-]+/)[0];
  assert.ok(app.includes(`'${sbUrl}'`), 'app.js imports the same versioned URL that is preloaded');
  const stale = await get('/app.js?v=old');
  assert.equal(stale.status, 200);
  assert.equal(stale.headers.get('cache-control'), 'no-cache');
});

test('static assets are compressed', async () => {
  const html = await (await get('/')).text();
  const url = html.match(/\/app\.js\?v=[\w-]+/)[0];
  const res = await new Promise((resolve, reject) => {
    http.get(base + url, { headers: { 'accept-encoding': 'gzip' } }, resolve).on('error', reject);
  });
  assert.equal(res.headers['content-encoding'], 'gzip');
  const chunks = [];
  for await (const c of res) chunks.push(c);
  assert.match(zlib.gunzipSync(Buffer.concat(chunks)).toString(), /import \{ buildScorecard/);
});

test('client routes get the app; missing files are real 404s', async () => {
  const route = await get('/some/client/route');
  assert.equal(route.status, 200);
  assert.match(await route.text(), /<title>Krikbuzz Live<\/title>/);
  const missingFile = await get('/missing.png', { accept: 'text/html' });
  assert.equal(missingFile.status, 404);
  assert.match(await missingFile.text(), /Back to the live match/);
  const missingJson = await get('/missing.js', { accept: 'application/json' });
  assert.equal(missingJson.status, 404);
  assert.deepEqual(await missingJson.json(), { error: 'Not found' });
  const api = await get('/api/nope');
  assert.equal(api.status, 404);
  assert.equal((await api.json()).error, 'Not found');
});

test('PWA and crawler files', async () => {
  const sw = await get('/sw.js');
  assert.equal(sw.status, 200);
  assert.equal(sw.headers.get('cache-control'), 'no-cache', 'the service worker must never be stuck in a cache');
  const man = await get('/manifest.webmanifest');
  assert.equal(man.headers.get('cache-control'), 'no-cache');
  const m = await man.json();
  assert.equal(m.display, 'standalone');
  assert.ok(m.icons.some((i) => i.sizes === '512x512'));
  const icon = await get('/icons/icon-192.png');
  assert.equal(icon.status, 200);
  assert.equal(icon.headers.get('cache-control'), 'public, max-age=604800');
  const robots = await get('/robots.txt');
  assert.match(await robots.text(), /Disallow: \/api\//);
  const fav = await get('/favicon.ico');
  assert.equal(fav.status, 301);
  assert.equal(fav.headers.get('location'), '/icons/icon.svg');
});

test('telemetry: vitals are aggregated as p75, bad input is ignored or rejected', async () => {
  const post = (body) => fetch(`${base}/api/telemetry`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  assert.equal((await post({})).status, 400);
  assert.equal((await post({ events: [] })).status, 400);
  const events = [100, 200, 300, 400].map((value) => ({ kind: 'vital', name: 'LCP', value }));
  events.push({ kind: 'vital', name: 'BOGUS', value: 1 }, { kind: 'vital', name: 'CLS', value: -1 }, { kind: 'vital', name: 'INP', value: 'x' });
  events.push({ kind: 'error', message: 'TypeError: boom\u0000\u202E', source: 'app.js:1' });
  assert.equal((await post({ events })).status, 204);
  const t = (await (await get('/api/health/details')).json()).clientTelemetry;
  assert.deepEqual(t.LCP, { p75: 400, samples: 4 });
  assert.equal(t.BOGUS, undefined);
  assert.equal(t.CLS, undefined, 'negative values are dropped');
  assert.equal(t.INP, undefined, 'non-numbers are dropped');
  assert.equal(t.errors, 1);
});

test('ask refuses players who are not in this match (no invented stats)', async () => {
  // wait for the first ball so the guard has a scorecard to check against
  for (let i = 0; i < 50; i++) {
    const m = await (await get('/api/matches/demo')).json();
    if (m.lastSeq > 0) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  const r = await fetch(`${base}/api/matches/demo/ask`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ question: 'What did Virat Kohli score?' }) });
  const body = await r.json();
  assert.equal(r.status, 200);
  assert.equal(body.source, 'guard');
  assert.match(body.answer, /Virat Kohli isn't playing in this match/);
});
