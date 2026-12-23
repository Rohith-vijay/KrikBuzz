// Unit tests for the platform pieces: LLM failover and circuit breakers, the
// "player not in this match" guard, chase-pace answers and fingerprinted assets.
import { test, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LLM } from '../src/ai/llm.js';
import { askMatch, unknownPlayer, ruleAnswer } from '../src/ai/ask.js';
import { createAssets } from '../src/assets.js';
import { buildScorecard } from '../src/cricket/scoreboard.js';
import { advance, nextDelivery, startInnings, mulberry32 } from '../src/cricket/engine.js';

const META = { title: 'Test', teamA: 'Deccan Dynamos', teamB: 'Northern Strikers', overs: 2 };
const silent = { warn() {}, info() {} };
const realFetch = globalThis.fetch;
// AbortSignal.timeout does not keep Node alive, and the fetches here are fake: without a real
// timer Node 22 ends the file early and reports the remaining tests as cancelled.
const keepAlive = setInterval(() => {}, 1000);
after(() => clearInterval(keepAlive));
afterEach(() => { globalThis.fetch = realFetch; });

/** Routes fetch by host: each provider gets a handler returning {status, json} or throwing. */
function fakeFetch(handlers, calls = []) {
  globalThis.fetch = async (url) => {
    const host = new URL(url).host;
    calls.push(host);
    const h = handlers[host];
    if (!h) throw new Error(`unexpected ${host}`);
    const r = await h();
    return { ok: r.status === 200, status: r.status, json: async () => r.json };
  };
  return calls;
}
const GROQ = 'api.groq.com';
const GEMINI = 'generativelanguage.googleapis.com';
const groqOk = (text) => () => ({ status: 200, json: { choices: [{ message: { content: text } }] } });
const geminiOk = (text) => () => ({ status: 200, json: { candidates: [{ content: { parts: [{ text }] } }] } });
const fail = (status) => () => ({ status, json: {} });

test('LLM: no keys means unavailable, every feature falls back', async () => {
  const llm = new LLM({ timeoutMs: 500 }, silent);
  assert.equal(llm.available, false);
  await assert.rejects(llm.complete({ system: 's', user: 'u' }), /unavailable/);
  assert.equal(llm.info.provider, 'none');
});

test('LLM: provider order and per-provider model defaults', () => {
  const llm = new LLM({ groqKey: 'g', geminiKey: 'm', model: 'custom-model', timeoutMs: 500 }, silent);
  assert.deepEqual(llm.providers.map((p) => [p.name, p.model]), [['groq', 'custom-model'], ['gemini', 'gemini-flash-lite-latest']]);
  const forced = new LLM({ groqKey: 'g', geminiKey: 'm', provider: 'gemini', timeoutMs: 500 }, silent);
  assert.equal(forced.providers[0].name, 'gemini');
});

test('LLM: fails over to the next provider inside one call', async () => {
  const calls = fakeFetch({ [GROQ]: fail(503), [GEMINI]: geminiOk('  from gemini ') });
  const llm = new LLM({ groqKey: 'g', geminiKey: 'm', timeoutMs: 1000 }, silent);
  assert.equal(await llm.complete({ system: 's', user: 'u' }), 'from gemini');
  assert.deepEqual(calls, [GROQ, GEMINI]);
  assert.equal(llm.stats.failovers, 1);
  assert.match(llm.stats.lastError, /groq: groq HTTP 503/);
});

test('LLM: an empty answer counts as a failure', async () => {
  fakeFetch({ [GROQ]: groqOk('   '), [GEMINI]: geminiOk('ok') });
  const llm = new LLM({ groqKey: 'g', geminiKey: 'm', timeoutMs: 1000 }, silent);
  assert.equal(await llm.complete({ system: 's', user: 'u' }), 'ok');
});

test('LLM: circuit opens per provider after 3 failures and skips it', async () => {
  const calls = fakeFetch({ [GROQ]: fail(500), [GEMINI]: geminiOk('ok') });
  const llm = new LLM({ groqKey: 'g', geminiKey: 'm', timeoutMs: 1000 }, silent);
  for (let i = 0; i < 3; i++) await llm.complete({ system: 's', user: 'u' });
  calls.length = 0;
  await llm.complete({ system: 's', user: 'u' });
  assert.deepEqual(calls, [GEMINI], 'groq is skipped while its circuit is open');
  assert.equal(llm.info.chain.find((c) => c.name === 'groq').open, true);
  assert.equal(llm.available, true, 'still available through gemini');
});

test('LLM: all providers down rejects, and the timeout bounds the whole call', async () => {
  fakeFetch({ [GROQ]: () => new Promise(() => {}), [GEMINI]: fail(500) });
  const llm = new LLM({ groqKey: 'g', geminiKey: 'm', timeoutMs: 150 }, silent);
  // fetch is faked, so emulate abort: the never-resolving groq call must not hang the test
  globalThis.fetch = async (url, { signal }) => new Promise((_, rej) => signal.addEventListener('abort', () => rej(signal.reason)));
  const t0 = Date.now();
  await assert.rejects(llm.complete({ system: 's', user: 'u' }));
  assert.ok(Date.now() - t0 < 1000, 'one time budget for the call, fallbacks included');
  assert.equal(llm.stats.failed, 1);
});

test('LLM: concurrency cap fails fast instead of queueing', async () => {
  let release;
  fakeFetch({ [GROQ]: () => new Promise((r) => { release = () => r({ status: 200, json: { choices: [{ message: { content: 'x' } }] } }); }) });
  const llm = new LLM({ groqKey: 'g', timeoutMs: 2000 }, silent);
  llm.maxInFlight = 1;
  const first = llm.complete({ system: 's', user: 'u' });
  await assert.rejects(llm.complete({ system: 's', user: 'u' }), /busy/);
  await new Promise((r) => setTimeout(r, 10));
  release();
  assert.equal(await first, 'x');
});

// ------------------------------------------------------------- ask guards
function card(game = 1, ballsInnings2 = 0) {
  const rng = mulberry32(9);
  let state = startInnings(game, 1, 2);
  const balls = [];
  let seq = 0;
  for (let ended = false; !ended;) {
    const d = nextDelivery(state, rng);
    balls.push({ ...d, seq: ++seq });
    const r = advance(state, d);
    state = r.state;
    ended = r.inningsEnded;
  }
  if (ballsInnings2) {
    const first = buildScorecard(balls, META).innings[0];
    let s2 = startInnings(game, 2, 2, undefined, first.runs + 1);
    for (let i = 0; i < ballsInnings2; i++) {
      const d = nextDelivery(s2, rng);
      balls.push({ ...d, seq: ++seq });
      const r = advance(s2, d);
      s2 = r.state;
      if (r.inningsEnded) break;
    }
  }
  return buildScorecard(balls, META);
}

test('ask: a player who is not in this match is refused, not answered with the team score', async () => {
  const c = card();
  for (const q of ['What did Virat Kohli score?', 'what did kohli score', 'How many wickets has Jasprit Bumrah taken?', 'What did Rahul Dravid score?']) {
    const r = await askMatch({ question: q, card: c, meta: META, llm: null });
    assert.equal(r.source, 'guard', q);
    assert.match(r.answer, /isn't playing in this match/, q);
    assert.doesNotMatch(r.answer, /\d/, `no numbers in a refusal: ${q}`);
  }
});

test('ask: real squad members (even yet to bat) and team names are not treated as strangers', () => {
  const c = card();
  for (const q of ['What did Rahul Sehgal score?', 'How many runs has Yuvan Reddy made?', 'Is Deccan Dynamos ahead?', 'Who is the top scorer?', 'How are Northern Strikers doing?']) {
    assert.equal(unknownPlayer(q, c, META), null, q);
  }
});

test('ask: chase pace compares the current and required rates from data', () => {
  const c = card(1, 4);
  const r = ruleAnswer('Are they ahead of the rate?', c, null);
  assert.equal(r.intent, 'chase_pace');
  const cur = c.innings[1];
  assert.ok(r.answer.includes(String(cur.runRate)) && r.answer.includes(String(c.requiredRunRate)));
  assert.match(r.answer, cur.runRate >= c.requiredRunRate ? /^Yes/ : /^No/);
});

// ------------------------------------------------------------- fingerprinted assets
test('assets: hashed URLs, import rewrite, CSP hash and change detection', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-assets-'));
  fs.writeFileSync(path.join(dir, 'app.js'), "import { x } from '/shared/scoreboard.js';\n");
  fs.writeFileSync(path.join(dir, 'styles.css'), 'body{}');
  fs.writeFileSync(path.join(dir, 'index.html'), '<head><script>var a=1</script><link rel="stylesheet" href="/styles.css"><!--modulepreload--><script type="module" src="/app.js"></script></head>');
  const sb = path.join(dir, 'sb.js');
  fs.writeFileSync(sb, 'export const x = 1;');
  const a = createAssets({ publicDir: dir, sharedScoreboard: sb });
  const v1 = a.current();
  const html = v1.html.body.toString();
  assert.match(html, /href="\/styles\.css\?v=[\w-]{10}"/);
  assert.match(html, /src="\/app\.js\?v=[\w-]{10}"/);
  assert.match(html, /<link rel="modulepreload" href="\/shared\/scoreboard\.js\?v=[\w-]{10}">/);
  assert.match(v1['/app.js'].body.toString(), new RegExp(`/shared/scoreboard\\.js\\?v=${v1['/shared/scoreboard.js'].v}`));
  assert.equal(v1.scriptHashes.length, 1, 'only the inline script, not the module with src');
  assert.match(v1.scriptHashes[0], /^'sha256-[A-Za-z0-9+/=]+'$/);
  // changing the shared module changes its hash AND app.js's hash (it imports it)
  await new Promise((r) => setTimeout(r, 20));
  fs.writeFileSync(sb, 'export const x = 2;');
  fs.utimesSync(sb, new Date(), new Date(Date.now() + 5000));
  const v2 = a.current();
  assert.notEqual(v2['/shared/scoreboard.js'].v, v1['/shared/scoreboard.js'].v);
  assert.notEqual(v2['/app.js'].v, v1['/app.js'].v);
  assert.equal(v2['/styles.css'].v, v1['/styles.css'].v, 'untouched files keep their hash (and their cache)');
});
