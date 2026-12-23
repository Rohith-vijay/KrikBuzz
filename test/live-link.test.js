// What a reviewer meets on the live link: the demo match cannot be switched off for good,
// the fan login works, and an API-only client still gets AI commentary.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startServer } from '../src/server.js';

const ADMIN = { email: 'admin@live.dev', password: 'admin-pass-123' };
const dir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'krikbuzz-live-'));
const env = (o = {}) => ({
  PORT: '0', DATA_DIR: dir(), BALL_INTERVAL_MS: '100', MATCH_OVERS: '3', LOG_LEVEL: 'silent', JWT_SECRET: 'live-secret',
  ADMIN_EMAIL: ADMIN.email, ADMIN_PASSWORD: ADMIN.password, LLM_DISABLED: 'true', DEMO_AUTO_RESUME_MS: '400', ...o,
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const open = new Set();
const boot = async (o) => { const s = await startServer(env(o)); open.add(s); return s; };
const stop = async (s) => { open.delete(s); await s.close(); };
after(async () => { for (const s of open) await s.close(); });

async function call(s, method, url, body, token) {
  const res = await fetch(`http://localhost:${s.port}${url}`, {
    method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body && JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}
const adminToken = async (s) => (await call(s, 'POST', '/api/auth/login', ADMIN)).body.token;

for (const action of ['pause', 'stop']) {
  test(`demo match: an admin ${action} holds it, then it goes live again by itself`, async () => {
    const s = await boot();
    const r = await call(s, 'POST', '/api/matches/demo/simulate', { action }, await adminToken(s));
    assert.equal(r.status, 200);
    const held = s.store.maxSeq('demo');
    await sleep(200);
    assert.equal(s.store.maxSeq('demo'), held, 'held while paused');
    await sleep(800);
    assert.ok(s.store.maxSeq('demo') > held, 'bowling again');
    assert.equal(s.store.match('demo').status, 'live');
    await stop(s);
  });
}

test('demo match: stopped, then the server restarts: it is live again', async () => {
  const DATA_DIR = dir();
  const a = await boot({ DATA_DIR, DEMO_AUTO_RESUME_MS: '60000' });
  await call(a, 'POST', '/api/matches/demo/simulate', { action: 'stop' }, await adminToken(a));
  const seq = a.store.maxSeq('demo');
  await stop(a);
  const b = await boot({ DATA_DIR, DEMO_AUTO_RESUME_MS: '60000' });
  await sleep(500);
  assert.ok(b.store.maxSeq('demo') > seq);
  await stop(b);
});

test('the shared fan login works, is only a fan, and can be switched off', async () => {
  const s = await boot();
  const r = await call(s, 'POST', '/api/auth/login', { email: 'fan@krikbuzz.dev', password: 'fan12345' });
  assert.equal(r.status, 200);
  assert.equal(r.body.user.role, 'fan');
  assert.equal((await call(s, 'POST', '/api/matches/demo/simulate', { action: 'pause' }, r.body.token)).status, 403);
  await stop(s);
  const off = await boot({ DEMO_FAN_PASSWORD: '' });
  assert.equal((await call(off, 'POST', '/api/auth/login', { email: 'fan@krikbuzz.dev', password: 'fan12345' })).status, 401);
  await stop(off);
});

test('AI commentary runs for a client that only reads the API, and not for nobody', async () => {
  const s = await boot({ LLM_DISABLED: 'false', GEMINI_API_KEY: 'fake', GROQ_API_KEY: '', OPENROUTER_API_KEY: '', LLM_COMMENTARY_GAP_MS: '50' });
  let calls = 0;
  s.llm.complete = async ({ user }) => {
    calls++;
    return JSON.parse(user).map((f) => `${f.id}|What a moment for the crowd`).join('\n');
  };
  await sleep(400);
  assert.equal(calls, 0, 'no audience, no quota spent');
  await call(s, 'GET', '/api/matches/demo/balls?since=0');
  await sleep(600);
  const { balls } = (await call(s, 'GET', '/api/matches/demo/balls?since=0')).body;
  assert.ok(calls > 0);
  assert.ok(balls.some((b) => b.commentary === 'What a moment for the crowd'));
  await stop(s);
});
