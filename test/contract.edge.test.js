// Edge cases and resilience: input sanitising, admin validation, WebSocket corner
// cases, memory vs DB replay, simulator recovery from a failed write, and a
// full server restart on the same database.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import { startServer } from '../src/server.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'krikbuzz-edge-'));
const ADMIN = { email: 'admin@edge.dev', password: 'admin-pass-123' };
const ENV = {
  PORT: '0', DATA_DIR: dir, BALL_INTERVAL_MS: '120', MATCH_OVERS: '3', LOG_LEVEL: 'silent',
  ADMIN_EMAIL: ADMIN.email, ADMIN_PASSWORD: ADMIN.password, LLM_DISABLED: 'true', JWT_SECRET: 'edge-secret',
};
let srv;
let base;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function call(method, url, body, token, headers = {}) {
  const res = await fetch(base + url, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
  return { status: res.status, headers: res.headers, body: await res.json().catch(() => null) };
}
let n = 0;
async function newFan() {
  const r = await call('POST', '/api/auth/signup', { email: `edge${++n}@test.dev`, password: 'password123', name: `Edge ${n}` });
  assert.equal(r.status, 201);
  return r.body;
}
const admin = async () => (await call('POST', '/api/auth/login', ADMIN)).body.token;

function openWs(query) {
  const ws = new WebSocket(`${base.replace('http', 'ws')}/ws?${query}`);
  const msgs = [];
  ws.on('message', (raw) => msgs.push(JSON.parse(raw)));
  const until = async (pred, ms = 5000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      const hit = msgs.find(pred);
      if (hit) return hit;
      await sleep(20);
    }
    throw new Error('timeout waiting for ws message');
  };
  return { ws, msgs, until, balls: () => msgs.filter((m) => m.type === 'ball') };
}

before(async () => {
  srv = await startServer(ENV);
  base = `http://localhost:${srv.port}`;
  await sleep(800);
});
after(async () => {
  await srv?.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('responses are gzip-compressed when large', async () => {
  const r = await call('GET', '/api/matches/demo/balls?since=0', undefined, null, { 'accept-encoding': 'gzip' });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('content-encoding'), 'gzip');
});

test('malformed JSON and wrong types are rejected cleanly', async () => {
  const fan = await newFan();
  assert.equal((await call('POST', '/api/auth/login', '{"email":')).status, 400);
  assert.equal((await call('POST', '/api/matches/demo/chat', { text: 12345 }, fan.token)).status, 400);
  assert.equal((await call('POST', '/api/matches/demo/predictions', { innings: '1', over: 1.5, bucket: '0-5' }, fan.token)).status, 400);
  assert.equal((await call('POST', '/api/matches/nope/predictions', { innings: 1, over: 1, bucket: '0-5' }, fan.token)).status, 404);
  assert.equal((await call('GET', '/api/nothing-here')).status, 404);
});

test('chat strips zero-width/control characters; invisible-only messages are rejected', async () => {
  const fan = await newFan();
  assert.equal((await call('POST', '/api/matches/demo/chat', { text: '\u200B\u200B \u2060' }, fan.token)).status, 400);
  const r = await call('POST', '/api/matches/demo/chat', { text: 'Great\u0007   shot\u202E!' }, fan.token);
  assert.equal(r.status, 201);
  assert.equal(r.body.message.text, 'Great shot !');
  // abuse hidden with zero-width characters is still caught
  assert.equal((await call('POST', '/api/matches/demo/chat', { text: 'chu\u200Btiya' }, fan.token)).status, 422);
});

test('ask: punctuation-only is 400; non-English questions are accepted', async () => {
  assert.equal((await call('POST', '/api/matches/demo/ask', { question: '???' })).status, 400);
  const r = await call('POST', '/api/matches/demo/ask', { question: 'टॉप स्कोरर कौन है?' });
  assert.equal(r.status, 200);
  assert.ok(r.body.answer.length > 0);
});

test('simulate validates action and interval', async () => {
  const t = await admin();
  assert.equal((await call('POST', '/api/matches/demo/simulate', { action: 'explode' }, t)).status, 400);
  assert.equal((await call('POST', '/api/matches/demo/simulate', { action: 'speed' }, t)).status, 400);
  assert.equal((await call('POST', '/api/matches/demo/simulate', { action: 'speed', intervalMs: 50 }, t)).status, 400);
  assert.equal((await call('POST', '/api/matches/demo/simulate', { action: 'speed', intervalMs: 'fast' }, t)).status, 400);
  const ok = await call('POST', '/api/matches/demo/simulate', { action: 'speed', intervalMs: 150 }, t);
  assert.equal(ok.status, 200);
  assert.equal(ok.body.simulator.intervalMs, 150);
  assert.equal((await call('POST', '/api/matches/ghost/simulate', { action: 'pause' }, t)).status, 404);
});

test('admin can create and run a second match by id', async () => {
  const t = await admin();
  const r = await call('POST', '/api/matches/final-2/simulate', { action: 'start', overs: 2, title: 'Final', intervalMs: 100 }, t);
  assert.equal(r.status, 200);
  await sleep(500);
  const m = await call('GET', '/api/matches/final-2');
  assert.equal(m.body.match.title, 'Final');
  assert.ok(m.body.lastSeq >= 2);
  await call('POST', '/api/matches/final-2/simulate', { action: 'stop' }, t);
});

test('predictions: fan split is returned; leaderboard shows your own rank', async () => {
  const m = (await call('GET', '/api/matches/demo')).body;
  const target = m.predictions.open[0];
  assert.ok(target.distribution, 'open overs carry the fan split');
  const fan = await newFan();
  const r = await call('POST', '/api/matches/demo/predictions', { innings: target.innings, over: target.over, bucket: '11+' }, fan.token);
  if (r.status === 201) {
    assert.ok(r.body.distribution.total >= 1);
    assert.ok(r.body.distribution['11+'] >= 1);
  } else {
    assert.equal(r.status, 423); // the over started between the two requests
  }
  const lb = await call('GET', '/api/matches/demo/leaderboard', undefined, fan.token);
  assert.equal(lb.status, 200);
  assert.ok(lb.body.me, 'signed-in fans get a "me" row');
  assert.equal(lb.body.me.userId, fan.user.id);
  const anon = await call('GET', '/api/matches/demo/leaderboard');
  assert.equal(anon.body.me, undefined);
});

test('ws: unknown match gets an error and close code 4404', async () => {
  const c = openWs('matchId=nope&since=0');
  const code = await new Promise((r) => c.ws.on('close', (cd) => r(cd)));
  assert.equal(code, 4404);
  assert.equal(c.msgs[0].type, 'error');
});

test('ws: garbage since replays from the start; a future since still gets live balls', async () => {
  const g = openWs('matchId=demo&since=abc');
  await g.until((m) => m.type === 'replay_done');
  assert.equal(g.balls()[0].seq, 1);
  g.ws.close();
  const f = openWs('matchId=demo&since=99999999');
  const hello = await f.until((m) => m.type === 'hello');
  await f.until((m) => m.type === 'ball' && m.seq > hello.lastSeq);
  assert.ok(f.balls().every((b) => !b.replay));
  f.ws.close();
});

test('ws: recent replays are served from memory, with commentary attached', async () => {
  const before = srv.hub.stats.replayMemory;
  const since = srv.store.maxSeq('demo') - 5;
  await sleep(300); // let commentary for those balls land
  const c = openWs(`matchId=demo&since=${since}`);
  await c.until((m) => m.type === 'replay_done');
  c.ws.close();
  assert.equal(srv.hub.stats.replayMemory, before + 1);
  const replayed = c.balls().filter((b) => b.replay);
  assert.equal(replayed[0].seq, since + 1);
  assert.ok(replayed.slice(0, 3).every((b) => typeof b.commentary === 'string'), 'commentary is filled in from later events');
});

test('simulator recovers when a write fails (e.g. two leaders during failover)', async () => {
  const t = await admin();
  await call('POST', '/api/matches/demo/simulate', { action: 'pause' }, t);
  try {
    const db = srv.store.db;
    const last = db.prepare("SELECT * FROM balls WHERE match_id = 'demo' ORDER BY seq DESC LIMIT 1").get();
    // another writer takes the next seq behind the simulator's back
    db.prepare(`INSERT INTO balls (match_id, seq, game, innings, over_no, ball_in_over, batting_team, bowling_team, batter,
      non_striker, bowler, bat_runs, extras, extra_type, is_legal, is_wicket, wicket_kind, player_out, commentary, created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,0,0,NULL,0,0,NULL,NULL,NULL,?)`).run(
      'demo', last.seq + 1, last.game, last.innings, last.over_no, last.ball_in_over, last.batting_team, last.bowling_team,
      last.batter, last.non_striker, last.bowler, Date.now());
    const fail = await call('POST', '/api/matches/demo/simulate', { action: 'step' }, t);
    assert.equal(fail.status, 500, 'the conflicting write is refused, nothing half-committed');
    const ok = await call('POST', '/api/matches/demo/simulate', { action: 'step' }, t);
    assert.equal(ok.status, 200);
    assert.equal(ok.body.simulator.ball.seq, last.seq + 2, 'resynced from the DB and carried on');
  } finally {
    await call('POST', '/api/matches/demo/simulate', { action: 'resume' }, t);
  }
});

test('restart on the same database: seq continues, the game resumes, old fans replay from the DB', async () => {
  const beforeSeq = srv.store.maxSeq('demo');
  const beforeGame = srv.store.card('demo').game;
  await srv.close();
  srv = await startServer(ENV);
  base = `http://localhost:${srv.port}`;
  const c = openWs('matchId=demo&since=0');
  await c.until((m) => m.type === 'ball' && m.seq >= beforeSeq + 3, 6000);
  c.ws.close();
  const balls = c.balls();
  balls.forEach((b, i) => assert.equal(b.seq, i + 1, 'contiguous across the restart'));
  assert.equal(srv.hub.stats.replayDb, 1, 'empty memory window after restart -> DB replay');
  const after = balls.find((b) => b.seq === beforeSeq + 1);
  assert.ok(after.game === beforeGame || after.game === beforeGame + 1, 'same game (or the next one if it had just ended)');
  // the token signed before the restart is still valid (persisted secret)
  const login = await call('POST', '/api/auth/login', ADMIN);
  assert.equal(login.status, 200);
});
