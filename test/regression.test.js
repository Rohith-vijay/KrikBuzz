// One test per bug found in the pre-submission audit (see docs/engineering-log.md).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import { startServer } from '../src/server.js';
import { loadConfig, persisted } from '../src/config.js';
import { MemoryLimiter } from '../src/auth.js';
import { LLM } from '../src/ai/llm.js';
import { Commentator } from '../src/ai/commentary.js';
import { localCheck, moderate } from '../src/ai/moderation.js';
import { askMatch, REFUSAL, ruleAnswer, unknownPlayer } from '../src/ai/ask.js';
import { advance, mulberry32, nextDelivery, startInnings } from '../src/cricket/engine.js';
import { buildScorecard } from '../src/cricket/scoreboard.js';

const META = { title: 'A vs B', teamA: 'Deccan Dynamos', teamB: 'Northern Strikers', overs: 10 };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'krikbuzz-reg-'));

/** `n` balls from a seeded engine, plus the engine state after each. */
function play(n, seed = 11) {
  let state = startInnings(1, 1, META.overs);
  const rng = mulberry32(seed);
  const balls = [];
  const states = [];
  for (let i = 1; i <= n; i++) {
    const d = nextDelivery(state, rng);
    balls.push({ ...d, seq: i });
    state = advance(state, d).state;
    states.push(state);
  }
  return { balls, states };
}

// ------------------------------------------------------------- cricket rules
test('free hit: after a no-ball only a run out can dismiss, and a wide does not use it up', () => {
  const free = advance(startInnings(1, 1, 10), { batRuns: 1, extras: 1, extraType: 'noball', isLegal: false }).state;
  assert.equal(free.freeHit, true);
  const kinds = new Set();
  for (let i = 0; i < 1000; i++) kinds.add(nextDelivery(free, () => i / 1000).wicketKind);
  assert.deepEqual([...kinds].filter(Boolean), ['run out']);
  const wide = advance(free, { batRuns: 0, extras: 1, extraType: 'wide', isLegal: false }).state;
  assert.equal(wide.freeHit, true);
  assert.equal(advance(wide, { batRuns: 0, extras: 0, extraType: null, isLegal: true }).state.freeHit, false);
});

test('the scorecard names the batter who faces the NEXT ball, after every ball of a game', () => {
  const { balls, states } = play(500);
  let checked = 0;
  let waiting = 0;
  balls.forEach((b, i) => {
    if (states[i].game !== b.game || states[i].innings !== b.innings) return; // innings over
    const inn = buildScorecard(balls.slice(0, i + 1).filter((x) => x.game === b.game), META).innings.at(-1);
    for (const end of ['striker', 'nonStriker']) {
      if (inn[end] === null) { waiting++; assert.ok(b.isWicket); } else { checked++; assert.equal(inn[end], states[i][end], `ball ${i + 1}`); }
    }
  });
  assert.ok(checked > 500 && waiting > 5);
});

// ------------------------------------------------------------- ask the match
test('ask: Title Case and generic words are not mistaken for people', () => {
  const card = buildScorecard(play(90).balls, META);
  for (const q of ['Who is the Top Scorer?', 'What is the Current Run Rate?', 'Has any bowler taken a wicket?', 'How many sixes did the opener hit?', 'What is the Required Run Rate?']) {
    assert.equal(unknownPlayer(q, card, META), null, q);
  }
  assert.equal(unknownPlayer('What Did Virat Kohli Score?', card, META), 'Virat Kohli');
});

test('ask: questions about overs get that over, not the team total', () => {
  const { balls } = play(95);
  const card = buildScorecard(balls, META);
  const inn = card.innings.at(-1);
  const runs = (from, to) => balls.filter((b) => b.innings === inn.innings && b.over >= from && b.over <= to).reduce((s, b) => s + b.batRuns + b.extras, 0);
  const outs = (from, to) => balls.filter((b) => b.innings === inn.innings && b.over >= from && b.over <= to && b.isWicket).length;
  const done = Math.floor(inn.legalBalls / 6);
  const has = (q, text) => assert.ok(ruleAnswer(q, card, null).answer.includes(text), `${q} -> ${ruleAnswer(q, card, null).answer}`);
  has('How many runs in over 3?', `: ${runs(3, 3)} runs`);
  has('How many runs were scored in the last over?', `: ${runs(done, done)} runs`);
  has('How many runs in the last 2 overs?', `: ${runs(done - 1, done)} runs`);
  has('What was the score after 4 overs?', `${runs(1, 4)}/${outs(1, 4)}`);
  has('What was the score in the first innings?', `${card.innings[0].runs}/${card.innings[0].wickets}`);
  assert.match(ruleAnswer('How many runs in over 9 of this innings?', card, null).answer, /not been bowled/);
  assert.equal(ruleAnswer('Who bowled the last over?', card, null), null, 'not derivable from the card: no guess');
  assert.equal(ruleAnswer('Who hit the fastest fifty of them all, the longest six?', { ...card, innings: card.innings }, null).intent, 'milestone');
  assert.equal(ruleAnswer('Who has the slowest score?', card, null), null);
});

test('ask: an LLM answer that names someone outside the match is refused', async () => {
  const card = buildScorecard(play(40).balls, META);
  const llm = { available: true, complete: async () => 'The best of them is Virat Kohli.' };
  assert.equal((await askMatch({ question: 'describe the batting', card, meta: META, llm })).answer, REFUSAL);
});

// ------------------------------------------------------------- moderation + LLM
test('moderation: words are not joined into abuse; Hindi script and spelled-out abuse are caught', () => {
  for (const t of ['This pitch has holes', 'choti yaar kya shot', 'he is on a roll']) assert.equal(localCheck(t).allowed, true, t);
  for (const t of ['तू चुतिया है', 'f u c k off', 'fu ck you', 'f*ck this', 'what an ass hole']) assert.equal(localCheck(t).allowed, false, t);
});

const realFetch = globalThis.fetch;
const gemini = (reply) => { globalThis.fetch = async (_u, o) => { const r = reply(JSON.parse(o.body)); return { ok: (r.status || 200) === 200, status: r.status || 200, json: async () => r }; }; };
const quiet = { warn() {} };

test('moderation: the Gemini request leaves room for an answer, and a safety refusal means BLOCK', async () => {
  try {
    const llm = new LLM({ geminiKey: 'k', timeoutMs: 1000 }, quiet);
    // what the real API does: too small a limit ends with MAX_TOKENS and no text at all
    gemini((b) => ({ candidates: [b.generationConfig.maxOutputTokens < 10 ? { finishReason: 'MAX_TOKENS', content: {} } : { finishReason: 'STOP', content: { parts: [{ text: 'BLOCK' }] } }] }));
    assert.deepEqual([(await moderate(llm, 'a veiled threat')).allowed, (await moderate(llm, 'a veiled threat')).source], [false, 'ai']);
    gemini(() => ({ promptFeedback: { blockReason: 'PROHIBITED_CONTENT' } }));
    for (let i = 0; i < 4; i++) assert.equal((await moderate(llm, 'something vile')).allowed, false);
    assert.equal(llm.available, true, 'refusing content is not an outage');
  } finally { globalThis.fetch = realFetch; }
});

test('LLM lanes: commentary over quota backs off without switching off moderation and Ask', async () => {
  try {
    const llm = new LLM({ geminiKey: 'k', timeoutMs: 1000 }, quiet);
    gemini(() => ({ status: 429 }));
    await assert.rejects(llm.complete({ system: 's', user: 'u', lane: 'background' }));
    assert.equal(llm.availableFor('background'), false);
    assert.equal(llm.availableFor('interactive'), true);
  } finally { globalThis.fetch = realFetch; }
});

test('LLM failover: a provider that hangs leaves time for the next one', async () => {
  globalThis.fetch = (url, o) => (url.includes('groq')
    ? new Promise((_r, reject) => { o.signal.addEventListener('abort', () => reject(o.signal.reason)); })
    : Promise.resolve({ ok: true, status: 200, json: async () => ({ candidates: [{ content: { parts: [{ text: 'from gemini' }] } }] }) }));
  try {
    const llm = new LLM({ groqKey: 'g', geminiKey: 'k', timeoutMs: 300 }, quiet);
    assert.equal(await llm.complete({ system: 's', user: 'u' }), 'from gemini');
  } finally { globalThis.fetch = realFetch; }
});

test('LLM: commentary never spends the Groq quota when there is another provider; Ask and moderation use Groq first', async () => {
  const used = [];
  globalThis.fetch = async (url, o) => {
    const groq = url.includes('groq');
    used.push(groq ? 'groq' : 'gemini');
    if (groq) assert.equal(JSON.parse(o.body).reasoning_effort, 'none');
    return { ok: true, status: 200, json: async () => (groq ? { choices: [{ message: { content: 'hi' } }] } : { candidates: [{ content: { parts: [{ text: 'hi' }] } }] }) };
  };
  try {
    const both = new LLM({ groqKey: 'g', geminiKey: 'k', timeoutMs: 500 }, quiet);
    await both.complete({ system: 's', user: 'u', lane: 'background' });
    await both.complete({ system: 's', user: 'u' });
    await new LLM({ groqKey: 'g', timeoutMs: 500 }, quiet).complete({ system: 's', user: 'u', lane: 'background' });
    assert.deepEqual(used, ['gemini', 'groq', 'groq']);
  } finally { globalThis.fetch = realFetch; }
});

test('LLM: a retired model (404) is skipped after one try, and the backup answers', async () => {
  let groqCalls = 0;
  globalThis.fetch = async (url) => (url.includes('groq')
    ? (groqCalls++, { ok: false, status: 404 })
    : { ok: true, status: 200, json: async () => ({ candidates: [{ content: { parts: [{ text: 'from gemini' }] } }] }) });
  try {
    const llm = new LLM({ groqKey: 'g', geminiKey: 'k', timeoutMs: 500 }, quiet);
    for (let i = 0; i < 3; i++) assert.equal(await llm.complete({ system: 's', user: 'u' }), 'from gemini');
    assert.equal(groqCalls, 1);
  } finally { globalThis.fetch = realFetch; }
});

test('commentary: balls close together share one call; each line is checked against its own ball', async () => {
  const calls = [];
  const llm = { available: true, complete: async ({ user }) => { const l = JSON.parse(user); calls.push(l.length); return l.map((f) => (f.id === 2 ? '2|His 9999th run!' : f.id === 3 ? '' : `${f.id}|Lovely from ${f.batter}`)).join('\n'); } };
  const c = new Commentator(llm, { gapMs: 60 });
  const { balls } = play(5);
  const first = await c.line(balls[0], 'T0');
  assert.equal(first.source, 'llm');
  const rest = await Promise.all(balls.slice(1).map((b, i) => c.line(b, `T${i + 1}`)));
  assert.deepEqual(calls, [1, 4]);
  assert.deepEqual(rest.map((r) => r.source), ['llm', 'template-guarded', 'template', 'llm']);
  assert.equal(rest[1].text, 'T2');
  const nobody = new Commentator(llm, { hasAudience: () => false });
  assert.equal((await nobody.line(balls[0], 'T')).source, 'template');
  assert.equal(calls.length, 2, 'no fans watching: no call');
});

test('commentary: a ball the AI missed gets its AI line with a later call, at no extra call', async () => {
  const { balls } = play(4);
  const calls = [];
  let down = true;
  let watching = true;
  const llm = { available: true, complete: async ({ user }) => { const l = JSON.parse(user); calls.push(l.length); if (down) throw new Error('timeout'); return l.map((f) => `${f.id}|Lovely from ${f.batter}`).join('\n'); } };
  const c = new Commentator(llm, { gapMs: 10, hasAudience: () => watching });
  const late = [];
  const line = (i) => c.line(balls[i], `T${i}`, (r) => late.push([balls[i].seq, r.source]));
  assert.deepEqual(await line(0), { text: 'T0', source: 'template' }, 'shown at once, not held back');
  watching = false;
  assert.equal((await line(1)).source, 'template');
  assert.deepEqual(calls, [1], 'nobody watching: no call');
  watching = true;
  down = false;
  assert.equal((await line(2)).source, 'llm');
  assert.deepEqual(late, [[1, 'llm'], [2, 'llm']]);
  assert.deepEqual(calls, [1, 3]);
  await line(3);
  assert.deepEqual(calls, [1, 3, 1], 'nothing is sent twice');
  assert.equal(late.length, 2);
});

test('commentary: a free daily quota lasts the whole day, even with someone always watching', async () => {
  const { balls } = play(1);
  const realNow = Date.now;
  let now = realNow();
  Date.now = () => now;
  try {
    const at = [];
    const sizes = [];
    const llm = { available: true, complete: async ({ user }) => { const l = JSON.parse(user); at.push(now); sizes.push(l.length); return l.map((f) => `${f.id}|Lovely from ${f.batter}`).join('\n'); } };
    const c = new Commentator(llm, { gapMs: 0, dailyCalls: 430 });
    const start = now;
    const day = 86_400_000;
    let upgraded = 0;
    for (let i = 0; now < start + day; i++, now += 2500) await c.line({ ...balls[0], seq: i + 1 }, 'T', () => { upgraded++; });
    assert.ok(at.length > 450 && at.length <= 500, `${at.length} calls in a day`);
    assert.ok(at.at(-1) > start + day - 600_000, 'still going at the end of the day');
    assert.equal(sizes.at(-1), 8, 'a rare call carries a full batch');
    assert.ok(upgraded > 2000, `${upgraded} template lines replaced later`);
  } finally { Date.now = realNow; }
});

test('rate limiter: waiting for Retry-After works even after hammering the button', async () => {
  const l = new MemoryLimiter();
  await l.hit('k', 1, 120);
  await sleep(60);
  const refused = await l.hit('k', 1, 120);
  assert.equal(refused.allowed, false);
  await sleep(refused.retryAfterMs + 15);
  assert.equal((await l.hit('k', 1, 120)).allowed, true);
});

// ------------------------------------------------------------- server
const dir = tmp();
const ENV = { PORT: '0', DATA_DIR: dir, AUTO_START_DEMO: 'false', LOG_LEVEL: 'silent', LLM_DISABLED: 'true', JWT_SECRET: 's', ADMIN_EMAIL: 'a@reg.dev', ADMIN_PASSWORD: 'first-password', REPLAY_MAX_BALLS: '9000' };
let srv;
const post = async (url, body, token) => {
  const r = await fetch(`http://localhost:${srv.port}${url}`, { method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });
  return { status: r.status, body: await r.json() };
};
const login = (password) => post('/api/auth/login', { email: ENV.ADMIN_EMAIL, password });
before(async () => { srv = await startServer(ENV); });
after(async () => { await srv?.close(); fs.rmSync(dir, { recursive: true, force: true }); });

test('a malformed upgrade request is dropped and the server lives on', async () => {
  await new Promise((resolve) => {
    const c = net.connect(srv.port, 'localhost', () => c.write('GET // HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n'));
    c.on('close', resolve); c.on('error', () => {});
  });
  assert.equal((await fetch(`http://localhost:${srv.port}/api/health`)).status, 200);
});

test('malformed URLs are 400, not 500; overs must be a whole number', async () => {
  assert.equal((await fetch(`http://localhost:${srv.port}/api/matches/%E0%A4%A`)).status, 400);
  const { token } = (await login('first-password')).body;
  for (const overs of [2.5, 0, 21, 'x']) assert.equal((await post('/api/matches/odd/simulate', { action: 'start', overs }, token)).status, 400, String(overs));
});

test('push: only real push services can be registered', async () => {
  const sub = (endpoint) => post('/api/push/subscribe', { subscription: { endpoint, keys: { p256dh: 'x', auth: 'y' } } });
  for (const u of ['https://internal.example/hook', 'https://evil-googleapis.com/x', 'http://fcm.googleapis.com/x', 'https://']) assert.equal((await sub(u)).status, 400, u);
  assert.equal((await sub('https://fcm.googleapis.com/fcm/send/abc')).status, 201);
  srv.store.deletePush('https://fcm.googleapis.com/fcm/send/abc');
});

test('simulator: start un-pauses; every stored ball already has a commentary line', async () => {
  const { token } = (await login('first-password')).body;
  const act = async (action) => (await post('/api/matches/sim-a/simulate', { action }, token)).body.simulator;
  await act('start');
  assert.equal((await act('pause')).paused, true);
  assert.equal((await act('start')).paused, false);
  await act('stop');
  const { ball } = await act('step');
  assert.ok(srv.store.ballsSince('sim-a', ball.seq - 1)[0].commentary);
});

test('replay: a slow client gets everything instead of being cut off; a huge gap is capped and flagged', async () => {
  // 12,000 balls is over 4 MB: far more than the 2 MB at which a lagging LIVE client is dropped
  const q = srv.store.q.insertBall;
  srv.store.db.exec('BEGIN');
  for (let i = 1; i <= 12_000; i++) q.run('demo', i, 1, 1, 1, 1, 'Deccan Dynamos', 'Northern Strikers', 'A', 'B', 'C', 0, 0, null, 1, 0, null, null, 'x'.repeat(100), i);
  srv.store.db.exec('COMMIT');
  const run = (since, stallMs) => new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://localhost:${srv.port}/ws?matchId=demo&since=${since}`);
    const seqs = [];
    let hello;
    ws.on('open', () => { if (stallMs) { ws.pause(); setTimeout(() => ws.resume(), stallMs); } });
    ws.on('message', (raw) => {
      const m = JSON.parse(raw);
      if (m.type === 'hello') hello = m;
      if (m.type === 'ball') seqs.push(m.seq);
      if (m.type === 'replay_done') { ws.close(); resolve({ hello, seqs, done: m }); }
    });
    ws.on('close', (code) => reject(new Error(`closed early (${code}) after ${seqs.length} balls`)));
  });
  const slow = await run(3500, 800);
  assert.equal(slow.hello.truncated, undefined);
  assert.equal(slow.seqs.length, 8500);
  slow.seqs.forEach((s, i) => assert.equal(s, 3501 + i));
  const far = await run(0);
  assert.equal(far.hello.truncated, true);
  assert.equal(far.hello.since, 3000);
  assert.deepEqual([far.seqs[0], far.seqs.at(-1), far.seqs.length], [3001, 12_000, 9000]);
  const upToDate = await run(12_000);
  assert.equal(upToDate.done.lastSeq, 12_000);
});

test('admin password: a changed ADMIN_PASSWORD takes effect; production never uses the README default', async () => {
  await srv.close();
  srv = await startServer({ ...ENV, ADMIN_PASSWORD: 'second-password' });
  assert.equal((await login('second-password')).status, 200);
  assert.equal((await login('first-password')).status, 401);
  const d = tmp();
  const warn = console.warn;
  console.warn = () => {};
  try {
    const cfg = loadConfig({ NODE_ENV: 'production', DATA_DIR: d, ADMIN_PASSWORD: '' });
    assert.notEqual(cfg.adminPassword, 'admin12345');
    assert.ok(cfg.adminPassword.length >= 20);
    assert.equal(loadConfig({ NODE_ENV: 'production', DATA_DIR: d, ADMIN_PASSWORD: '' }).adminPassword, cfg.adminPassword, 'stable across restarts');
  } finally { console.warn = warn; fs.rmSync(d, { recursive: true, force: true }); }
});

test('Ask: many signed-out fans behind one IP are not cut off at one fan\'s limit', async () => {
  const codes = await Promise.all(Array.from({ length: 45 }, () => post('/api/matches/demo/ask', { question: 'who is the top scorer?' }).then((r) => r.status)));
  assert.deepEqual([...new Set(codes)], [200]);
});

test('two instances starting together on one disk end up with the same generated secret', () => {
  const d = tmp();
  const f = path.join(d, 'vapid.json');
  // the other instance creates the file while this one is still generating its own
  const mine = persisted(f, () => { assert.equal(persisted(f, () => 'theirs'), 'theirs'); return 'mine'; });
  assert.equal(mine, 'theirs');
  assert.deepEqual(fs.readdirSync(d), ['vapid.json'], 'no temp files left');
  fs.rmSync(d, { recursive: true, force: true });
});

test('a token from before the database was lost does not open the account that now has its id', async () => {
  const run = async (name) => { // a server on an empty disk, and its first fan
    const s = await startServer({ ...ENV, DATA_DIR: tmp(), JWT_SECRET: 'same-secret-after-the-reset' });
    const url = `http://localhost:${s.port}/api/auth`;
    const me = (token) => fetch(`${url}/me`, { headers: { authorization: `Bearer ${token}` } });
    const r = await fetch(`${url}/signup`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: `${name}@test.dev`, password: 'secret123', name }) });
    return { s, me, ...(await r.json()) };
  };
  const a = await run('before');
  assert.equal((await a.me(a.token)).status, 200);
  await a.s.close();
  const b = await run('after');
  try {
    assert.equal(b.user.id, a.user.id, 'ids start again, which is what makes this dangerous');
    assert.equal((await b.me(b.token)).status, 200);
    assert.equal((await b.me(a.token)).status, 401);
  } finally { await b.s.close(); }
});
