// G1: two real app instances sharing one database, joined by the Redis bus.
import { spawn } from 'node:child_process';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import { startServer } from '../src/server.js';
import { startFakeRedis } from './helpers/fake-redis.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'krikbuzz-scale-'));
const ADMIN = { email: 'admin@scale.dev', password: 'admin-pass-123' };
let redis;
let a; // leader
let b;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const boot = (id) => startServer({
  PORT: '0', DATA_DIR: dir, REDIS_URL: redis.url, INSTANCE_ID: id, BALL_INTERVAL_MS: '150', MATCH_OVERS: '3', LOG_LEVEL: 'silent',
  ADMIN_EMAIL: ADMIN.email, ADMIN_PASSWORD: ADMIN.password, LLM_DISABLED: 'true', JWT_SECRET: 'scale-secret',
});
async function call(srv, method, url, body, token) {
  const res = await fetch(`http://localhost:${srv.port}${url}`, {
    method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body && JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}
function listen(srv, since = '') {
  const ws = new WebSocket(`ws://localhost:${srv.port}/ws?matchId=demo&since=${since}`);
  const msgs = [];
  ws.on('message', (m) => msgs.push(JSON.parse(m)));
  return { ws, msgs, balls: () => msgs.filter((m) => m.type === 'ball') };
}
async function until(fn, ms = 5000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(20)) { const v = fn(); if (v) return v; }
  throw new Error('timeout');
}

before(async () => { redis = await startFakeRedis(); a = await boot('a'); b = await boot('b'); });
after(async () => { await b?.close(); await redis?.close(); fs.rmSync(dir, { recursive: true, force: true }); });

test('exactly one instance runs the simulator, and fans on both get every ball', async () => {
  assert.equal(redis.leader(), 'a');
  assert.deepEqual([a.sims.leader, b.sims.leader], [true, false]);
  const onA = listen(a);
  const onB = listen(b);
  await until(() => onA.balls().length >= 6 && onB.balls().length >= 6);
  onA.ws.close(); onB.ws.close();
  const from = Math.max(onA.balls()[0].seq, onB.balls()[0].seq);
  const seqs = (c) => c.balls().map((x) => x.seq).filter((s) => s >= from).slice(0, 4);
  assert.deepEqual(seqs(onA), seqs(onB));
  assert.deepEqual(seqs(onB), [from, from + 1, from + 2, from + 3]);
});

test('chat crosses instances, and the 5-per-10-s limit is shared between them', async () => {
  const fan = (await call(a, 'POST', '/api/auth/signup', { email: 'f@scale.dev', password: 'password123', name: 'Fan' })).body;
  const onB = listen(b);
  await until(() => onB.msgs.some((m) => m.type === 'replay_done'));
  const codes = [];
  for (let i = 0; i < 6; i++) codes.push((await call(i % 2 ? b : a, 'POST', '/api/matches/demo/chat', { text: `message ${i}` }, fan.token)));
  assert.deepEqual(codes.map((c) => c.status), [201, 201, 201, 201, 201, 429]);
  assert.ok(codes[5].body.retryAfterSeconds >= 1 && codes[5].body.retryAfterSeconds <= 10);
  await until(() => onB.msgs.some((m) => m.type === 'chat' && m.text === 'message 0'));
  onB.ws.close();
});

test('an admin command sent to the other instance reaches the leader', async () => {
  const { token } = (await call(b, 'POST', '/api/auth/login', ADMIN)).body;
  const r = await call(b, 'POST', '/api/matches/demo/simulate', { action: 'pause' }, token);
  assert.equal(r.status, 202);
  await until(() => a.sims.get('demo').paused);
  await call(b, 'POST', '/api/matches/demo/simulate', { action: 'start' }, token);
  await until(() => !a.sims.get('demo').paused);
});

test('when the leader goes away the other instance carries on the same match, with no gap', async () => {
  const fan = listen(b);
  await until(() => fan.balls().length >= 2);
  await a.close();
  const before = b.store.maxSeq('demo');
  await until(() => b.sims.leader, 6000);
  await until(() => fan.balls().at(-1).seq >= before + 3);
  fan.ws.close();
  const seqs = fan.balls().map((x) => x.seq);
  seqs.forEach((s, i) => assert.equal(s, seqs[0] + i, 'contiguous across the failover'));
});

test('three instances starting at once on a new disk all come up', async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'krikbuzz-boot-'));
  const boot = () => new Promise((resolve) => {
    let out = '';
    const c = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'src/server.js'], {
      env: { ...process.env, PORT: '0', DATA_DIR: d, LLM_DISABLED: 'true', AUTO_START_DEMO: 'false', NODE_ENV: 'production', ADMIN_PASSWORD: '', JWT_SECRET: '', REDIS_URL: '' },
    });
    const timer = setTimeout(() => c.kill(), 15_000);
    const on = (x) => { out += x; if (/Krikbuzz Live on/.test(out)) c.kill(); };
    c.stdout.on('data', on);
    c.stderr.on('data', on);
    c.on('exit', () => { clearTimeout(timer); resolve(out); });
  });
  for (const out of await Promise.all([boot(), boot(), boot()])) assert.match(out, /Krikbuzz Live on/);
  fs.rmSync(d, { recursive: true, force: true });
});
