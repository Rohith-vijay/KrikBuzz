// Load test: N WebSocket fans on one match, measuring delivery of every ball.
//   node scripts/loadtest.js [baseUrl] [clients] [seconds]
//   node scripts/loadtest.js https://your-app.example 50 30
// Reports per-ball latency (server emit -> client receive, corrected for the clock
// difference between the two machines), the spread between the first and last client,
// gaps/duplicates per client, and a mid-run reconnect check for 10% of clients.
import WebSocket from 'ws';

const base = (process.argv[2] || 'http://localhost:3000').replace(/\/$/, '');
const N = Number(process.argv[3] || 50);
const SECONDS = Number(process.argv[4] || 20);
const wsUrl = base.replace(/^http/, 'ws');

const arrivals = new Map(); // seq -> { ts, rx: [] }
const clients = [];
let reconnects = 0;

function open(i, since) {
  const c = clients[i] || (clients[i] = { seqs: [], last: 0, dupes: 0 });
  const q = since != null ? `&since=${since}` : '';
  const ws = new WebSocket(`${wsUrl}/ws?matchId=demo${q}`);
  c.ws = ws;
  ws.on('message', (raw) => {
    const m = JSON.parse(raw);
    if (m.type !== 'ball') return;
    const rx = Date.now();
    if (m.seq <= c.last) { c.dupes++; return; }
    c.seqs.push(m.seq);
    c.last = m.seq;
    if (m.replay) return; // replayed balls are not live latency samples
    if (!arrivals.has(m.seq)) arrivals.set(m.seq, { ts: m.ts, rx: [] });
    arrivals.get(m.seq).rx.push(rx);
  });
  ws.on('error', (e) => console.error(`client ${i}: ${e.message}`));
  return new Promise((r) => ws.on('open', r));
}

const pct = (arr, p) => {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))];
};

// Server clock minus ours. Balls carry the server's timestamp, so without this a laptop
// clock that is a few seconds off gives negative (or falsely slow) latencies. Each HTTP
// Date header (whole seconds) bounds the offset; overlapping many samples narrows it.
async function clockOffset() {
  let lo = -Infinity;
  let hi = Infinity;
  const end = Date.now() + 4000;
  while (Date.now() < end) {
    const sent = Date.now();
    const res = await fetch(`${base}/api/health`, { cache: 'no-store' });
    const got = Date.now();
    await res.arrayBuffer();
    const sec = Date.parse(res.headers.get('date'));
    lo = Math.max(lo, sec - got);
    hi = Math.min(hi, sec + 1000 - sent);
    await new Promise((r) => setTimeout(r, 37));
  }
  return { ms: Math.round((lo + hi) / 2), error: Math.ceil(Math.abs(hi - lo) / 2) };
}
const clock = await clockOffset();
console.log(`Server clock is ${clock.ms} ms ahead of this computer (±${clock.error} ms); latencies are corrected for it`);

console.log(`Connecting ${N} clients to ${wsUrl}/ws?matchId=demo for ${SECONDS}s…`);
const t0 = Date.now();
await Promise.all(Array.from({ length: N }, (_, i) => open(i)));
console.log(`All connected in ${Date.now() - t0} ms`);

// halfway through, drop 10% of clients for 4 s and reconnect them with ?since=
setTimeout(() => {
  const k = Math.max(1, Math.floor(N / 10));
  for (let i = 0; i < k; i++) {
    const c = clients[i];
    c.ws.terminate();
    setTimeout(() => { reconnects++; open(i, c.last); }, 4000);
  }
  console.log(`Dropped ${k} clients; they reconnect with since=<last seq> in 4s`);
}, (SECONDS * 1000) / 2);

await new Promise((r) => setTimeout(r, SECONDS * 1000));
for (const c of clients) c.ws.close();

// ---------- report
const latencies = [];
const spreads = [];
let complete = 0;
for (const [, a] of arrivals) {
  for (const rx of a.rx) latencies.push(rx + clock.ms - a.ts);
  if (a.rx.length) spreads.push(Math.max(...a.rx) - Math.min(...a.rx));
}
let gapClients = 0;
for (const c of clients) {
  const ok = c.seqs.every((s, i) => i === 0 || s === c.seqs[i - 1] + 1);
  if (!ok) gapClients++;
  else complete++;
}
const seqs = [...arrivals.keys()];
console.log('\n=== Krikbuzz load test ===');
console.log(`balls observed live:        ${seqs.length} (seq ${Math.min(...seqs)}..${Math.max(...seqs)})`);
console.log(`clients with gap-free feed: ${complete}/${N} (dupes dropped: ${clients.reduce((s, c) => s + c.dupes, 0)})`);
console.log(`reconnected clients:        ${reconnects} (replayed missed balls via ?since=)`);
console.log(`latency server->client ms:  p50 ${pct(latencies, 50)}  p95 ${pct(latencies, 95)}  p99 ${pct(latencies, 99)}  max ${Math.max(...latencies)}`);
console.log(`spread first->last client:  p95 ${pct(spreads, 95)} ms  max ${Math.max(...spreads)} ms`);
const under1s = latencies.filter((l) => l < 1000).length;
console.log(`deliveries under 1s:        ${under1s}/${latencies.length} (${((under1s / latencies.length) * 100).toFixed(2)}%)`);
process.exit(gapClients === 0 && under1s === latencies.length ? 0 : 1);
