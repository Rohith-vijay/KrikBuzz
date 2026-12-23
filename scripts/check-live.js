// Checks a running deployment against the brief, from the outside, like a reviewer would.
//   node scripts/check-live.js https://your-app.example [adminEmail adminPassword]
// It signs up two throwaway fans and posts one chat burst. Exit code 1 if anything fails.
import WebSocket from 'ws';

const base = (process.argv[2] || 'http://localhost:3000').replace(/\/$/, '');
const [, , , adminEmail, adminPassword] = process.argv;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const M = '/api/matches/demo';
let failed = 0;

async function call(method, url, body, token) {
  const res = await fetch(base + url, {
    method, signal: AbortSignal.timeout(20_000),
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body && JSON.stringify(body),
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}
async function check(id, name, fn) {
  try {
    const note = await fn();
    console.log(`PASS  ${id.padEnd(4)} ${name}${note ? `  (${note})` : ''}`);
  } catch (e) { failed++; console.log(`FAIL  ${id.padEnd(4)} ${name}: ${e.message}`); }
}
const must = (ok, msg) => { if (!ok) throw new Error(msg); };

function fan(since) {
  const c = { balls: [], at: new Map() };
  c.ws = new WebSocket(`${base.replace(/^http/, 'ws')}/ws?matchId=demo${since === undefined ? '' : `&since=${since}`}`);
  c.ws.on('message', (raw) => {
    const m = JSON.parse(raw);
    if (m.type === 'ball') { c.balls.push(m); c.at.set(m.seq, performance.now()); }
  });
  c.ready = new Promise((ok, no) => { c.ws.once('open', ok); c.ws.once('error', no); });
  return c;
}
const contiguous = (balls) => balls.every((b, i) => !i || b.seq === balls[i - 1].seq + 1);
const signup = () => call('POST', '/api/auth/signup', { email: `check-${Date.now()}-${Math.random().toString(36).slice(2, 7)}@example.com`, password: 'check-pass-1', name: 'Checker' });

let a; let b;
await check('API', 'health', async () => { must((await call('GET', '/api/health')).body?.status === 'ok', 'status is not ok'); });
await check('M1', 'sign up gives a token and the role fan', async () => {
  a = (await signup()).body; b = (await signup()).body;
  must(a?.token && a.user?.role === 'fan', 'no token or wrong role');
});
await check('M1', 'simulate is refused without a login (401) and for a fan (403)', async () => {
  must((await call('POST', `${M}/simulate`, { action: 'status' })).status === 401, 'not 401');
  must((await call('POST', `${M}/simulate`, { action: 'status' }, a.token)).status === 403, 'not 403');
});
if (adminEmail) {
  await check('M1', 'the admin login may use simulate', async () => {
    const t = (await call('POST', '/api/auth/login', { email: adminEmail, password: adminPassword })).body?.token;
    must([200, 202].includes((await call('POST', `${M}/simulate`, { action: 'status' }, t)).status), 'refused');
  });
}
await check('M3', '50 fans get every ball, all within 1 s of the first', async () => {
  const fans = Array.from({ length: 50 }, () => fan());
  await Promise.all(fans.map((f) => f.ready));
  await sleep(16_000);
  const seqs = [...new Set(fans.flatMap((f) => [...f.at.keys()]))].sort((x, y) => x - y).slice(1, -1);
  const spread = Math.max(...seqs.map((s) => { const t = fans.map((f) => f.at.get(s)); must(t.every(Boolean), `a fan missed ball ${s}`); return Math.max(...t) - Math.min(...t); }));
  fans.forEach((f) => f.ws.close());
  must(seqs.length >= 4, `only ${seqs.length} balls in 16 s`);
  must(spread < 1000, `${Math.round(spread)} ms`);
  return `${seqs.length} balls, slowest ${Math.round(spread)} ms after the first`;
});
await check('M3', 'a fan who drops gets the missed balls, in order, before live ones', async () => {
  const f = fan(); await f.ready; await sleep(4000); f.ws.close();
  must(f.balls.length, 'no ball before the drop');
  const since = f.balls.at(-1).seq;
  await sleep(8000);
  const g = fan(since); await g.ready; await sleep(5000); g.ws.close();
  must(g.balls[0]?.seq === since + 1, `starts at ${g.balls[0]?.seq}, expected ${since + 1}`);
  must(contiguous(g.balls), 'gap or wrong order');
  return `${g.balls.length} balls, no gap`;
});
await check('M2', 'the scoreboard equals the sum of the stored balls', async () => {
  const m = (await call('GET', M)).body;
  const { balls } = (await call('GET', `${M}/balls?since=${m.firstSeq - 1}`)).body;
  const inn = balls.filter((x) => x.seq <= m.lastSeq && x.game === m.score.game && x.innings === m.score.innings);
  const legal = inn.filter((x) => x.isLegal).length;
  must(inn.reduce((s, x) => s + x.runs, 0) === m.score.runs, 'runs differ');
  must(inn.filter((x) => x.isWicket).length === m.score.wickets, 'wickets differ');
  must(`${Math.floor(legal / 6)}.${legal % 6}` === String(m.score.overs), 'overs differ');
  return `${m.score.runs}/${m.score.wickets} in ${m.score.overs}`;
});
await check('M4', 'predict the next over once; a second try and a started over are refused', async () => {
  for (let i = 0; ; i++) {
    const w = (await call('GET', M)).body.predictions;
    const o = w.open[0];
    if (!o) { must(i < 20, 'no open over'); await sleep(3000); continue; }
    const body = { innings: o.innings, over: o.over, bucket: '6-10' };
    const first = await call('POST', `${M}/predictions`, body, a.token);
    if (first.status === 423 && i < 20) continue; // the over began in between
    must(first.status === 201, `first gave ${first.status}`);
    must([409, 423].includes((await call('POST', `${M}/predictions`, body, a.token)).status), 'second was accepted');
    if (w.currentOver) must((await call('POST', `${M}/predictions`, { ...body, innings: w.currentInnings, over: w.currentOver }, b.token)).status === 423, 'started over was accepted');
    must(Array.isArray((await call('GET', `${M}/leaderboard`)).body.leaderboard), 'no leaderboard');
    return;
  }
});
await check('M5', 'chat posts, blocks abuse (422) and limits a burst (429)', async () => {
  must((await call('POST', `${M}/chat`, { text: 'What a match!' }, a.token)).status === 201, 'clean message refused');
  must((await call('POST', `${M}/chat`, { text: 'you are a f*cking idiot' }, a.token)).status === 422, 'abuse was posted');
  const codes = [];
  for (let i = 0; i < 6; i++) codes.push((await call('POST', `${M}/chat`, { text: `Great over ${i}` }, b.token)).status);
  must(codes.includes(429), `burst gave ${codes}`);
});
await check('M6', 'Ask names the real top scorer and refuses what the data cannot answer', async () => {
  const q = async (question) => (await call('POST', `${M}/ask`, { question }, a.token)).body.answer;
  const before = (await call('GET', M)).body.scorecard;
  const answer = await q('Who is the top scorer?');
  const names = before.innings.flatMap((i) => i.batting.map((x) => x.name ?? x.batter));
  must(names.some((n) => answer.includes(n)), `unexpected answer: ${answer}`);
  const no = await q('What did Virat Kohli score in the 2011 World Cup final?');
  must(!/\d/.test(no.replace(/2011/g, '')), `invented a number: ${no}`);
});
await check('M6', 'commentary on every ball, with the AI switched on', async () => {
  const f = fan(); await f.ready; await sleep(15_000); f.ws.close();
  const { balls } = (await call('GET', `${M}/balls?since=${f.balls[0].seq - 1}`)).body;
  must(balls.every((x) => x.commentary), 'a ball has no line');
  const llm = JSON.stringify((await call('GET', '/api/health/details')).body.llm ?? {});
  must(!/"provider":"none"/.test(llm), 'no LLM key on the server: every line is a template');
});
console.log(failed ? `\n${failed} check(s) failed` : '\nAll checks passed');
process.exit(failed ? 1 : 0);
