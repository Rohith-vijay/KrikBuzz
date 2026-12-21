// Contract tests: boot the real server (real SQLite file, real WebSockets) on a
// random port with a fast simulator, and exercise the public API contract.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import { startServer } from '../src/server.js';
import { scorePrediction } from '../src/cricket/scoreboard.js';

let srv;
let base;
let wsBase;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'krikbuzz-test-'));
const ADMIN = { email: 'admin@test.dev', password: 'admin-pass-123' };

async function call(method, url, body, token) {
  const res = await fetch(base + url, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}
let n = 0;
async function newFan() {
  const r = await call('POST', '/api/auth/signup', { email: `fan${++n}-${Date.now()}@test.dev`, password: 'password123', name: `Fan ${n}` });
  assert.equal(r.status, 201);
  return r.body;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Open a socket and collect messages. */
function openWs(query) {
  const ws = new WebSocket(`${wsBase}/ws?${query}`);
  const msgs = [];
  const waiters = [];
  ws.on('message', (raw) => {
    const m = JSON.parse(raw);
    m._rx = Date.now();
    msgs.push(m);
    for (const w of [...waiters]) if (w.pred(m)) { waiters.splice(waiters.indexOf(w), 1); w.resolve(m); }
  });
  const until = (pred, ms = 5000) => {
    const hit = msgs.find(pred);
    if (hit) return Promise.resolve(hit);
    return new Promise((resolve, reject) => {
      const w = { pred, resolve };
      waiters.push(w);
      setTimeout(() => reject(new Error('timeout waiting for ws message')), ms);
    });
  };
  const opened = new Promise((r, j) => { ws.on('open', r); ws.on('error', j); });
  return { ws, msgs, until, opened, balls: () => msgs.filter((m) => m.type === 'ball') };
}

function assertContiguous(balls, from) {
  balls.forEach((b, i) => assert.equal(b.seq, from + i, `expected seq ${from + i} got ${b.seq}`));
}

before(async () => {
  srv = await startServer({
    PORT: '0', DATA_DIR: dir, BALL_INTERVAL_MS: '150', MATCH_OVERS: '2', LOG_LEVEL: 'silent',
    ADMIN_EMAIL: ADMIN.email, ADMIN_PASSWORD: ADMIN.password, LLM_DISABLED: 'true', JWT_SECRET: 'test-secret',
  });
  base = `http://localhost:${srv.port}`;
  wsBase = `ws://localhost:${srv.port}`;
  await sleep(1200); // let the simulator bowl a few balls
});
after(async () => {
  await srv.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

// ------------------------------------------------------------------ health & auth
test('GET /api/health', async () => {
  const r = await call('GET', '/api/health');
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { status: 'ok' });
});

test('signup and login return {token, user}; role is always fan; bad input rejected', async () => {
  const email = `x${Date.now()}@test.dev`;
  const s = await call('POST', '/api/auth/signup', { email, password: 'password123', name: 'X', role: 'admin' });
  assert.equal(s.status, 201);
  assert.ok(s.body.token);
  assert.equal(s.body.user.role, 'fan', 'role in the signup body must be ignored');
  assert.equal(s.body.user.password_hash, undefined);

  const l = await call('POST', '/api/auth/login', { email, password: 'password123' });
  assert.equal(l.status, 200);
  assert.ok(l.body.token);
  assert.equal(l.body.user.email, email);

  assert.equal((await call('POST', '/api/auth/signup', { email, password: 'password123', name: 'X' })).status, 409);
  assert.equal((await call('POST', '/api/auth/login', { email, password: 'wrong-password' })).status, 401);
  assert.equal((await call('POST', '/api/auth/signup', { email: 'nope', password: 'password123', name: 'X' })).status, 400);
  assert.equal((await call('POST', '/api/auth/signup', { email: 'a@b.dev', password: 'short', name: 'X' })).status, 400);
  assert.equal((await call('GET', '/api/auth/me', null, 'garbage')).status, 401);
  assert.equal((await call('GET', '/api/auth/me', null, l.body.token)).body.user.email, email);
});

test('simulate is admin only (401 without token, 403 for fans, 200 for admin)', async () => {
  const fan = await newFan();
  assert.equal((await call('POST', '/api/matches/demo/simulate', { action: 'status' })).status, 401);
  assert.equal((await call('POST', '/api/matches/demo/simulate', { action: 'status' }, fan.token)).status, 403);
  const admin = await call('POST', '/api/auth/login', ADMIN);
  assert.equal(admin.body.user.role, 'admin');
  const r = await call('POST', '/api/matches/demo/simulate', { action: 'status' }, admin.body.token);
  assert.equal(r.status, 200);
  assert.equal(r.body.simulator.running, true);
});

// ------------------------------------------------------------------ matches & balls
test('GET /api/matches lists the always-live demo match', async () => {
  const r = await call('GET', '/api/matches');
  assert.equal(r.status, 200);
  const demo = r.body.matches.find((m) => m.id === 'demo');
  assert.ok(demo);
  assert.ok(demo.lastSeq > 0, 'demo is live');
});

test('GET balls?since=<seq> returns every ball after seq, in order', async () => {
  const all = await call('GET', '/api/matches/demo/balls?since=0');
  assert.ok(all.body.balls.length >= 3);
  assertContiguous(all.body.balls, 1);
  const since = all.body.balls[1].seq;
  const r = await call('GET', `/api/matches/demo/balls?since=${since}`);
  assert.ok(r.body.balls.every((b) => b.seq > since));
  assertContiguous(r.body.balls, since + 1);
  const b = r.body.balls[0];
  for (const k of ['seq', 'innings', 'over', 'ballInOver', 'batter', 'bowler', 'runs', 'isLegal', 'isWicket']) assert.ok(k in b, k);
  assert.equal((await call('GET', '/api/matches/nope/balls')).status, 404);
});

test('scoreboard is consistent with the stored balls', async () => {
  const m = await call('GET', '/api/matches/demo');
  const card = m.body.scorecard;
  const { balls } = (await call('GET', `/api/matches/demo/balls?since=${m.body.firstSeq - 1}`)).body;
  for (const inn of card.innings) {
    const ib = balls.filter((b) => b.innings === inn.innings && b.seq <= m.body.lastSeq);
    assert.equal(inn.runs, ib.reduce((s, b) => s + b.runs, 0));
    assert.equal(inn.wickets, ib.filter((b) => b.isWicket).length);
    const legal = ib.filter((b) => b.isLegal).length;
    assert.equal(inn.overs, `${Math.floor(legal / 6)}.${legal % 6}`);
  }
});

// ------------------------------------------------------------------ realtime
test('WebSocket: replay from since=0 then live, no gaps, no duplicates', async () => {
  const c = openWs('matchId=demo&since=0');
  await c.opened;
  const hello = await c.until((m) => m.type === 'hello');
  await c.until((m) => m.type === 'replay_done');
  await c.until((m) => m.type === 'ball' && m.seq >= hello.lastSeq + 4, 5000); // live balls after the replay
  c.ws.close();
  const balls = c.balls();
  assertContiguous(balls, 1);
  assert.ok(balls.every((b) => b.type === 'ball' && Number.isInteger(b.seq)));
});

test('WebSocket: a reconnecting client gets every missed ball, in order, before live ones', async () => {
  const a = openWs('matchId=demo');
  await a.opened;
  await a.until((m) => m.type === 'ball');
  await a.until((m) => m.type === 'ball' && m.seq >= a.balls()[0].seq + 2);
  a.ws.close();
  const lastSeen = a.balls().at(-1).seq;

  await sleep(1000); // ~6 balls bowled while "offline"

  const b = openWs(`matchId=demo&since=${lastSeen}`);
  await b.opened;
  const hello = await b.until((m) => m.type === 'hello');
  assert.ok(hello.lastSeq - lastSeen >= 3, 'balls were missed');
  const done = await b.until((m) => m.type === 'replay_done');
  await b.until((m) => m.type === 'ball' && m.seq >= hello.lastSeq + 3);
  b.ws.close();
  const balls = b.balls();
  assertContiguous(balls, lastSeen + 1);
  const replayed = balls.filter((x) => x.replay);
  const live = balls.filter((x) => !x.replay);
  assert.ok(replayed.length >= 3);
  assert.ok(replayed.at(-1).seq < live[0].seq, 'missed balls come before live ones');
  assert.ok(b.msgs.indexOf(done) > b.msgs.indexOf(replayed.at(-1)));
});

test('WebSocket fan-out: 50 clients each get every ball within 1 second', async () => {
  const clients = Array.from({ length: 50 }, () => openWs('matchId=demo'));
  await Promise.all(clients.map((c) => c.opened));
  await Promise.all(clients.map((c) => c.until((m) => m.type === 'replay_done')));
  const start = srv.store.maxSeq('demo');
  await Promise.all(clients.map((c) => c.until((m) => m.type === 'ball' && m.seq >= start + 5, 8000)));
  let worst = 0;
  for (const c of clients) {
    const balls = c.balls().filter((b) => b.seq > start && b.seq <= start + 5);
    assertContiguous(balls, start + 1);
    for (const b of balls) worst = Math.max(worst, b._rx - b.ts);
    c.ws.close();
  }
  assert.ok(worst < 1000, `worst latency ${worst}ms`);
});

test('commentary arrives for each ball without blocking the feed', async () => {
  const c = openWs('matchId=demo');
  await c.opened;
  const ball = await c.until((m) => m.type === 'ball');
  assert.equal(ball.commentary, null, 'ball is sent before commentary exists');
  const com = await c.until((m) => m.type === 'commentary' && m.seq === ball.seq);
  assert.ok(com.text.length > 5);
  c.ws.close();
});

// ------------------------------------------------------------------ predictions
test('predictions: validation, locking, one per fan per over, scoring and leaderboard', async () => {
  const admin = (await call('POST', '/api/auth/login', ADMIN)).body.token;
  const ctl = (action) => call('POST', '/api/matches/demo/simulate', { action }, admin);
  await ctl('pause');
  try {
    // step to the middle of an over so "current" and "next" overs are well defined
    let m = (await call('GET', '/api/matches/demo')).body;
    while (m.predictions.currentOver === null || m.scorecard.innings.at(-1).legalBalls % 6 !== 2 || m.predictions.open[0]?.innings !== m.predictions.currentInnings
      || (m.predictions.currentInnings === 2 && m.predictions.currentOver + 1 === m.match.overs)) {
      await ctl('step');
      m = (await call('GET', '/api/matches/demo')).body;
    }
    const { currentInnings: innings, currentOver } = m.predictions;
    const next = currentOver + 1;
    const fan = await newFan();
    const fan2 = await newFan();
    const url = '/api/matches/demo/predictions';

    assert.equal((await call('POST', url, { innings, over: next, bucket: '6-10' })).status, 401);
    assert.equal((await call('POST', url, { innings, over: next, bucket: '7-9' }, fan.token)).status, 400);
    assert.equal((await call('POST', url, { innings, over: 99, bucket: '0-5' }, fan.token)).status, 400);
    // overs further ahead than the next one are not open yet
    if (next + 1 <= m.match.overs) assert.equal((await call('POST', url, { innings, over: next + 1, bucket: '0-5' }, fan.token)).body.code, 'not_open');
    // the over in progress is locked
    const locked = await call('POST', url, { innings, over: currentOver, bucket: '0-5' }, fan.token);
    assert.equal(locked.status, 423, JSON.stringify({ locked: locked.body, m: m.predictions }));

    const ok = await call('POST', url, { innings, over: next, bucket: '6-10' }, fan.token);
    assert.equal(ok.status, 201, JSON.stringify(ok.body));
    assert.equal(ok.body.prediction.bucket, '6-10');
    const dup = await call('POST', url, { innings, over: next, bucket: '0-5' }, fan.token);
    assert.equal(dup.status, 409, 'one prediction per fan per over');
    assert.equal((await call('POST', url, { innings, over: next, bucket: '0-5' }, fan2.token)).status, 201);

    // bowl until the predicted over is complete (or the innings ends)
    for (let i = 0; i < 40; i++) {
      const s = (await ctl('step')).body.simulator.ball;
      if (s.over > next || s.innings !== innings || (s.over === next && s.overCompleted)) break;
    }
    // the over has started now: late predictions are locked
    const late = await call('POST', url, { innings, over: next, bucket: '11+' }, (await newFan()).token);
    assert.equal(late.status, 423, JSON.stringify({ late: late.body, innings, next }));

    const mine = (await call('GET', '/api/matches/demo/predictions/me', null, fan.token)).body.predictions;
    const p = mine.find((x) => x.over === next && x.innings === innings);
    const balls = (await call('GET', '/api/matches/demo/balls?since=0')).body.balls
      .filter((b) => b.game === p.game && b.innings === innings && b.over === next);
    if (balls.length) {
      const runs = balls.reduce((s, b) => s + b.runs, 0);
      assert.equal(p.status, 'scored');
      assert.equal(p.actualRuns, runs);
      assert.equal(p.points, scorePrediction('6-10', runs));
      const lb = (await call('GET', '/api/matches/demo/leaderboard')).body.leaderboard;
      const row = lb.find((r) => r.userId === fan.user.id);
      if (p.points > 0) assert.equal(row.points, p.points);
      // sorted by points
      for (let i = 1; i < lb.length; i++) assert.ok(lb[i - 1].points >= lb[i].points);
    } else {
      assert.equal(p.status, 'void', 'over never bowled (innings ended) -> void');
    }
  } finally {
    await ctl('resume');
  }
});

test('predictions: concurrent double-submit only stores one', async () => {
  const m = (await call('GET', '/api/matches/demo')).body;
  const target = m.predictions.open.at(-1);
  const fan = await newFan();
  const results = await Promise.all(Array.from({ length: 8 }, () =>
    call('POST', '/api/matches/demo/predictions', { innings: target.innings, over: target.over, bucket: '0-5' }, fan.token)));
  const created = results.filter((r) => r.status === 201).length;
  assert.ok(created <= 1, `created ${created}`);
  assert.ok(results.every((r) => [201, 409, 423].includes(r.status)));
});

// ------------------------------------------------------------------ chat
test('chat: realtime broadcast, moderation 422, rate limit 5 per 10s -> 429', async () => {
  const fan = await newFan();
  const c = openWs('matchId=demo');
  await c.opened;
  const r = await call('POST', '/api/matches/demo/chat', { text: 'What a match!' }, fan.token);
  assert.equal(r.status, 201);
  const got = await c.until((m) => m.type === 'chat' && m.id === r.body.message.id);
  assert.equal(got.text, 'What a match!');
  c.ws.close();

  assert.equal((await call('POST', '/api/matches/demo/chat', { text: 'hello' })).status, 401);
  assert.equal((await call('POST', '/api/matches/demo/chat', { text: '' }, fan.token)).status, 400);

  const abuser = await newFan();
  const blocked = await call('POST', '/api/matches/demo/chat', { text: 'you are a chutiya' }, abuser.token);
  assert.equal(blocked.status, 422);
  assert.ok(blocked.body.reason);

  const spammer = await newFan();
  const codes = [];
  for (let i = 0; i < 7; i++) codes.push((await call('POST', '/api/matches/demo/chat', { text: `msg ${i}` }, spammer.token)).status);
  assert.deepEqual(codes, [201, 201, 201, 201, 201, 429, 429]);
  const hist = (await call('GET', '/api/matches/demo/chat')).body.messages;
  assert.ok(hist.some((x) => x.text === 'What a match!'));
  assert.ok(!hist.some((x) => x.text.includes('chutiya')), 'blocked messages are never stored');
});

// ------------------------------------------------------------------ ask
test('ask: answers from stored data and refuses what the data cannot answer', async () => {
  const r = await call('POST', '/api/matches/demo/ask', { question: 'Who is the top scorer?' });
  assert.equal(r.status, 200);
  assert.ok(typeof r.body.answer === 'string' && r.body.answer.length > 0);
  const m = (await call('GET', '/api/matches/demo')).body;
  const bats = m.scorecard.innings.flatMap((i) => i.batting);
  const max = Math.max(0, ...bats.map((b) => b.runs));
  if (max > 0) {
    const tops = bats.filter((b) => b.runs === max).map((b) => b.name);
    assert.ok(tops.some((nme) => r.body.answer.includes(nme)), r.body.answer);
  }
  const w = await call('POST', '/api/matches/demo/ask', { question: 'Who will win the match?' });
  assert.match(w.body.answer, /can only answer/i);
  const c = await call('POST', '/api/matches/demo/ask', { question: "What is Arjun Rao's career strike rate?" });
  assert.match(c.body.answer, /can only answer/i);
  assert.equal((await call('POST', '/api/matches/demo/ask', {})).status, 400);
});
