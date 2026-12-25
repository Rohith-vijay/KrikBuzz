// Krikbuzz Live web client. No framework, no build step.
// The scorecard is computed with the SAME module the server uses (/shared/scoreboard.js),
// from the balls this client holds, so it is correct to the ball without refetching.
import { buildScorecard, ballLabel } from '/shared/scoreboard.js';

const MATCH = new URLSearchParams(location.search).get('match') || 'demo';
const CACHE_KEY = `kb:cache:${MATCH}`;
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const last = (n) => (n ? n.split(' ').slice(-1)[0] : '');
const short = (team) => team.split(' ').map((w) => w[0]).join('').toUpperCase();

const S = {
  meta: null,
  game: null,
  balls: [],          // balls of the current game, seq order
  lastSeq: 0,
  card: null,
  summaries: [],
  token: localStorage.getItem('kb:token'),
  user: JSON.parse(localStorage.getItem('kb:user') || 'null'),
  ws: null,
  retry: 0,
  lastMsgAt: 0,
  catchingUp: false,
  myPreds: [],
  leaderboard: [],
  chatUnread: 0,
  tab: 'live',
  disconnectedAt: 0,
  lbMe: null,
  split: {},          // `${game}:${innings}:${over}` -> bucket counts (fan split)
  cardDirty: true,
};

// ---------------------------------------------------------------- api
async function api(path, { method = 'GET', body } = {}) {
  const headers = { 'content-type': 'application/json' };
  if (S.token) headers.authorization = `Bearer ${S.token}`;
  let res;
  try {
    res = await fetch(path, { method, headers, body: body ? JSON.stringify(body) : undefined });
  } catch {
    throw Object.assign(new Error('Network error, check your connection.'), { status: 0 });
  }
  const json = (res.headers.get('content-type') || '').includes('json');
  // not our server talking: the host answers for it while it starts
  if (!json && path.startsWith('/api/matches')) throw Object.assign(new Error('The server is starting, try again in a minute.'), { status: 503 });
  const data = json ? await res.json().catch(() => ({})) : {};
  if (res.status === 401 && S.token && !path.startsWith('/api/auth/')) {
    setAuth(null, null);
    toast('Your session expired. Please sign in again.');
  }
  if (!res.ok) throw Object.assign(new Error(data.error || `Request failed (${res.status})`), { status: res.status, data });
  return data;
}

// ---------------------------------------------------------------- toasts / a11y
function toast(text, kind = '') {
  const box = $('toasts');
  while (box.children.length >= 3) box.firstElementChild.remove(); // never bury the screen in toasts
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.textContent = text;
  el.title = 'Dismiss';
  el.addEventListener('click', () => el.remove());
  box.append(el);
  setTimeout(() => el.remove(), kind === 'wicket' ? 6000 : 4000);
}
function announce(text) {
  const el = $('srAnnounce');
  el.textContent = '';
  setTimeout(() => { el.textContent = text; }, 30);
}

// ---------------------------------------------------------------- tabs (WAI-ARIA tabs pattern)
const tabs = [...document.querySelectorAll('[role="tab"]')];
const TAB_IDS = tabs.map((t) => t.id.replace('tab-', ''));
function selectTab(tab, focus = false, { push = true } = {}) {
  for (const t of tabs) {
    const on = t === tab;
    t.setAttribute('aria-selected', String(on));
    t.tabIndex = on ? 0 : -1;
    $(t.getAttribute('aria-controls')).hidden = !on;
  }
  S.tab = tab.id.replace('tab-', '');
  if (focus) tab.focus();
  // every tab has its own URL (#chat, #predict…): shareable, and Back returns to the previous tab
  const hash = S.tab === 'live' ? '' : `#${S.tab}`;
  if (push && location.hash !== hash) history.pushState(null, '', hash || location.pathname + location.search);
  tab.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  if (S.tab === 'chat') { S.chatUnread = 0; renderBadge(); scrollChat(); }
  if (S.tab === 'leaders') loadLeaderboard();
  if (S.tab === 'card' && S.cardDirty) renderScorecard();
  if (S.tab === 'predict') loadMyPredictions();
}
function tabFromHash() {
  const id = location.hash.slice(1);
  return TAB_IDS.includes(id) ? $(`tab-${id}`) : tabs[0];
}
window.addEventListener('popstate', () => selectTab(tabFromHash(), false, { push: false }));
tabs.forEach((t, i) => {
  t.addEventListener('click', () => selectTab(t));
  t.addEventListener('keydown', (e) => {
    const k = { ArrowRight: 1, ArrowLeft: -1 }[e.key];
    if (k) { e.preventDefault(); selectTab(tabs[(i + k + tabs.length) % tabs.length], true); }
    if (e.key === 'Home') { e.preventDefault(); selectTab(tabs[0], true); }
    if (e.key === 'End') { e.preventDefault(); selectTab(tabs[tabs.length - 1], true); }
  });
});

// ---------------------------------------------------------------- auth
function setAuth(token, user) {
  S.token = token; S.user = user;
  if (token) { localStorage.setItem('kb:token', token); localStorage.setItem('kb:user', JSON.stringify(user)); }
  else { localStorage.removeItem('kb:token'); localStorage.removeItem('kb:user'); }
  renderAccount();
  renderPredict();
  renderAdmin();
}
function renderAccount() {
  const b = $('accountBtn');
  // the accessible name starts with the visible text, so voice control ("click Sign out") works
  b.innerHTML = S.user
    ? `<span class="acct-name">${esc(S.user.name.split(' ')[0])} · </span>Sign out<span class="sr-only"> (signed in as ${esc(S.user.name)})</span>`
    : 'Sign in';
}
let authMode = 'login';
function openAuth(hint) {
  authMode = 'login';
  syncAuthMode();
  $('authHint').textContent = hint || 'Sign in to predict and chat.';
  $('authError').textContent = '';
  $('authDialog').showModal();
  $('authEmail').focus();
}
$('authDialog').addEventListener('click', (e) => { if (e.target === $('authDialog')) $('authDialog').close(); });
$('pwToggle').addEventListener('click', () => {
  const pw = $('authPassword');
  const show = pw.type === 'password';
  pw.type = show ? 'text' : 'password';
  $('pwToggle').textContent = show ? 'Hide' : 'Show';
  $('pwToggle').setAttribute('aria-pressed', String(show));
  pw.focus();
});
function validateAuth(body) {
  for (const id of ['authName', 'authEmail', 'authPassword']) $(id).removeAttribute('aria-invalid');
  const fail = (id, msg) => { $(id).setAttribute('aria-invalid', 'true'); $(id).focus(); return msg; };
  if (authMode === 'signup' && !body.name) return fail('authName', 'Please enter a name.');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(body.email)) return fail('authEmail', 'Please enter a valid email address.');
  if (body.password.length < 8) return fail('authPassword', 'Password must be at least 8 characters.');
  return '';
}
function syncAuthMode() {
  const signup = authMode === 'signup';
  $('authTitle').textContent = signup ? 'Create account' : 'Sign in';
  $('authSubmit').textContent = signup ? 'Create account' : 'Sign in';
  $('nameField').hidden = !signup;
  $('authPassword').autocomplete = signup ? 'new-password' : 'current-password';
  $('authPwHint').hidden = !signup;
  $('authSwitch').textContent = signup ? 'Have an account? Sign in' : 'New here? Create an account';
}
$('accountBtn').addEventListener('click', () => {
  if (S.user) { setAuth(null, null); toast('Signed out'); } else openAuth();
});
$('authSwitch').addEventListener('click', () => { authMode = authMode === 'login' ? 'signup' : 'login'; syncAuthMode(); $('authError').textContent = ''; });
$('authCancel').addEventListener('click', () => $('authDialog').close());
$('authForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const body = { email: $('authEmail').value.trim(), password: $('authPassword').value };
  if (authMode === 'signup') body.name = $('authName').value.trim();
  const invalid = validateAuth(body);
  if (invalid) { $('authError').textContent = invalid; return; }
  const btn = $('authSubmit');
  btn.disabled = true;
  $('authError').textContent = '';
  try {
    const r = await api(`/api/auth/${authMode === 'signup' ? 'signup' : 'login'}`, { method: 'POST', body });
    setAuth(r.token, r.user);
    $('authPassword').value = '';
    $('authDialog').close();
    toast(`Welcome, ${r.user.name}!`);
    loadMyPredictions();
  } catch (err) {
    $('authError').textContent = err.message;
  } finally {
    btn.disabled = false;
  }
});
const requireAuth = (hint) => { if (S.user) return true; openAuth(hint); return false; };

// ---------------------------------------------------------------- data in
function saveCache() {
  try {
    localStorage.setItem(CACHE_KEY, JSON.stringify({ meta: S.meta, game: S.game, balls: S.balls, lastSeq: S.lastSeq, summaries: S.summaries, at: Date.now() }));
  } catch { /* storage full: offline cache is best-effort */ }
}
function restoreCache() {
  const c = JSON.parse(localStorage.getItem(CACHE_KEY) || 'null');
  if (!c) return false;
  Object.assign(S, { meta: c.meta, game: c.game, balls: c.balls, lastSeq: c.lastSeq, summaries: c.summaries || [] });
  return true;
}

// On a free host the server sleeps when nobody is watching and needs about a minute to start.
const isWaking = (err) => navigator.onLine && [0, 502, 503, 504].includes(err.status);

async function loadInitial() {
  const slow = setTimeout(() => { if (navigator.onLine) showOffline(true); }, 5000);
  try {
    const m = await api(`/api/matches/${encodeURIComponent(MATCH)}`);
    S.meta = m.match;
    S.summaries = m.summaries || [];
    const first = m.firstSeq ? m.firstSeq - 1 : m.lastSeq;
    const { balls } = await api(`/api/matches/${encodeURIComponent(MATCH)}/balls?since=${first}`);
    S.balls = balls;
    feedState.game = null; // force a full feed rebuild
    S.game = balls.length ? balls[balls.length - 1].game : m.scorecard.game;
    for (const o of m.predictions?.open || []) S.split[`${o.game}:${o.innings}:${o.over}`] = o.distribution;
    S.lastSeq = balls.length ? balls[balls.length - 1].seq : m.lastSeq;
    S.prevResult = m.previousResult;
    saveCache();
    $('offline').hidden = true;
  } catch (err) {
    const waking = isWaking(err);
    if (!restoreCache()) {
      if (waking) { showOffline(true); throw err; } // boot tries again; the loading shapes stay up
      $('heroLoading').hidden = true;
      $('feedLoading').hidden = true;
      $('feed').innerHTML = `<li class="over-break" role="alert">Couldn't load the match: ${esc(err.message)} <button class="link" id="retryLoad">Retry</button></li>`;
      $('retryLoad').onclick = () => location.reload();
      throw err;
    }
    showOffline(waking);
  } finally {
    clearTimeout(slow);
  }
  renderAll();
}
function showOffline(waking = false) {
  const c = JSON.parse(localStorage.getItem(CACHE_KEY) || 'null');
  const at = c?.at ? new Date(c.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : null;
  const saved = `Showing the scorecard saved${at ? ` at ${at}` : ''}`;
  $('offline').textContent = waking
    ? `Our server is waking up. The match will be live in about a minute, stay tuned!${S.balls.length ? ` ${saved}.` : ''}`
    : `You're offline. ${saved}; it updates when you reconnect.`;
  $('offline').hidden = false;
}

function onBall(b, { live }) {
  if (b.seq <= S.lastSeq) return; // duplicate (e.g. replay overlap)
  if (S.game !== b.game) {
    // a new game started in the loop
    const ended = S.meta && S.balls.length ? buildScorecard(S.balls, S.meta) : null;
    if (ended?.result && b.game === S.game + 1) S.prevResult = ended.result; // "Last game: ..." follows the loop
    S.game = b.game;
    S.balls = [];
    S.summaries = S.summaries.filter((s) => s.game >= b.game - 1);
    if (live) toast(`New game started: ${b.battingTeam} bat first`);
  }
  S.balls.push(b);
  S.lastSeq = b.seq;
  if (live && !S.catchingUp) {
    renderAll(b);
    if (b.isWicket) { toast(`WICKET! ${b.playerOut} (${b.wicketKind})`, 'wicket'); if (!document.hidden && navigator.userActivation?.hasBeenActive) navigator.vibrate?.([90, 50, 90]); announce(`Wicket! ${b.playerOut} is out, ${b.wicketKind}. ${scoreSpeech()}`); }
    else if ($('announceAll').checked || b.batRuns >= 4) announce(`${b.batRuns === 6 ? 'Six!' : b.batRuns === 4 ? 'Four!' : ballLabel(b)} ${scoreSpeech()}`);
  }
}

function scoreSpeech() {
  const inn = S.card?.innings.at(-1);
  return inn ? `${inn.battingTeam} ${inn.runs} for ${inn.wickets} after ${inn.overs} overs.` : '';
}

// ---------------------------------------------------------------- websocket (with replay on reconnect)
function connect() {
  clearTimeout(connect.timer);
  if (S.ws && S.ws.readyState <= 1) return;
  setConn('connecting', S.retry ? 'Reconnecting…' : 'Connecting…');
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  const ws = new WebSocket(`${proto}://${location.host}/ws?matchId=${encodeURIComponent(MATCH)}&since=${S.lastSeq}`);
  S.ws = ws;
  ws.onmessage = (ev) => {
    S.lastMsgAt = Date.now();
    if (!$('offline').hidden && navigator.onLine) $('offline').hidden = true; // data is flowing again
    let m;
    try { m = JSON.parse(ev.data); } catch { return; }
    switch (m.type) {
      case 'hello':
        if (m.lastSeq < S.lastSeq || m.truncated || (S.meta && m.history !== S.meta.createdAt)) {
          // the server's history is not the one we have (its database was reset), or we were away so long that the
          // replay starts mid-game: load the current game over REST, then connect from there
          S.ws = null;
          ws.close();
          S.lastSeq = 0; S.balls = []; S.game = null;
          loadInitial().catch(() => {}).finally(() => { connect.timer = setTimeout(connect, 500); });
          return;
        }
        // chat isn't replayed over the socket: after a drop, fetch what was said meanwhile
        if (S.connectedOnce) loadChat();
        S.connectedOnce = true;
        S.retry = 0;
        S.disconnectedAt = 0;
        S.catchingUp = m.replaying;
        setConn(m.replaying ? 'connecting' : 'live', m.replaying ? `Catching up ${m.lastSeq - m.since} balls…` : 'Live');
        $('offline').hidden = true;
        break;
      case 'ball': onBall(m, { live: true }); break;
      case 'replay_done':
        if (S.catchingUp) { S.catchingUp = false; renderAll(); }
        setConn('live', 'Live');
        saveCache();
        break;
      case 'commentary': onCommentary(m); break;
      case 'over_scored': onOverScored(m); break;
      case 'summary': onSummary(m); break;
      case 'chat': onChat(m); break;
      default: break;
    }
  };
  ws.onclose = () => {
    if (S.ws !== ws) return;
    if (!S.disconnectedAt) S.disconnectedAt = Date.now();
    setConn('down', navigator.onLine ? 'Reconnecting…' : 'Offline');
    const delay = Math.min(10_000, 500 * 2 ** S.retry) * (0.7 + Math.random() * 0.6);
    S.retry++;
    connect.timer = setTimeout(reconnect, delay);
  };
}

// Away for a long time (phone in a pocket)? Re-fetch just the current game over REST
// instead of replaying hundreds of balls one message at a time, then resume with ?since.
async function reconnect() {
  if (S.ws && S.ws.readyState <= 1) return;
  if (S.disconnectedAt && Date.now() - S.disconnectedAt > 60_000 && navigator.onLine) {
    try { await loadInitial(); S.disconnectedAt = 0; } catch { /* fall back to a plain replay */ }
  }
  connect();
}
// the server sends a heartbeat every 10 s even when no ball is bowled; 25 s of silence = dead socket
setInterval(() => {
  if (S.ws?.readyState === 1 && S.lastMsgAt && Date.now() - S.lastMsgAt > 25_000) S.ws.close();
}, 4000);
window.addEventListener('online', () => {
  S.retry = 0;
  // a short blip may not have dropped the socket: if it is still open, we are live again
  if (S.ws?.readyState === 1) { $('offline').hidden = true; setConn('live', 'Live'); }
  reconnect();
});
// closing the app must leave the latest score behind, not the one from when it was opened
// (while disconnected, the saved copy and its time are already right)
const saveOnLeave = () => { if (S.balls.length && S.ws?.readyState === WebSocket.OPEN) saveCache(); };
window.addEventListener('pagehide', saveOnLeave);
document.addEventListener('visibilitychange', () => { if (document.hidden) saveOnLeave(); });
window.addEventListener('offline', () => { setConn('down', 'Offline'); saveCache(); showOffline(); });
document.addEventListener('visibilitychange', () => { if (!document.hidden) reconnect(); });

function setConn(kind, text) {
  const el = $('conn');
  el.className = `conn ${kind}`;
  el.querySelector('.conn-text').textContent = text;
}

// ---------------------------------------------------------------- render: hero + feed
let rafPending = false;
let pendingNew = [];
function renderAll(newBall) {
  if (newBall) pendingNew.push(newBall.seq);
  if (rafPending) return;
  rafPending = true;
  requestAnimationFrame(() => {
    rafPending = false;
    S.card = S.meta ? buildScorecard(S.balls, S.meta) : null;
    renderHero();
    renderFeed(new Set(pendingNew));
    pendingNew = [];
    if (S.tab === 'card') renderScorecard(); else S.cardDirty = true;
    renderPredict();
    renderSummaries();
  });
}

function renderHero() {
  if (!S.meta) return;
  $('heroLoading').hidden = true;
  $('hero').hidden = false;
  $('matchTitle').textContent = `${S.meta.title} · Game ${S.game ?? 1} · T${S.meta.overs}`;
  const c = S.card;
  const inn = c.innings.at(-1);
  if (!inn) {
    $('batTeam').textContent = 'Starting soon';
    $('scoreNum').textContent = '0/0';
    $('overs').textContent = '0.0';
    return;
  }
  const prev = $('scoreNum').textContent;
  const now = `${inn.runs}/${inn.wickets}`;
  $('batTeam').textContent = inn.battingTeam;
  $('scoreNum').textContent = now;
  // Web Animations API: restarts the bump without the forced reflow of the remove/offsetWidth/add trick
  if (prev && prev !== now && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
    $('scoreNum').animate([{ transform: 'scale(1)' }, { transform: 'scale(1.08)', offset: 0.4 }, { transform: 'scale(1)' }], { duration: 450, easing: 'ease-out' });
  }
  $('scoreHeading').setAttribute('aria-label', `${inn.battingTeam} ${inn.runs} for ${inn.wickets}, ${inn.overs} overs`);
  // the live score in the tab title, so a background tab still shows it
  document.title = `${short(inn.battingTeam)} ${now} (${inn.overs}) · Krikbuzz Live`;
  $('overs').textContent = inn.overs;
  $('crr').textContent = inn.runRate.toFixed(2);
  $('targetWrap').hidden = !c.target;
  $('target').textContent = c.target ?? '';
  const chasing = c.innings.length === 2 && !c.complete;
  $('rrrWrap').hidden = !chasing || c.requiredRunRate == null;
  $('rrr').textContent = c.requiredRunRate?.toFixed?.(2) ?? '';
  let eq = '';
  if (c.result) eq = c.result;
  else if (chasing) eq = `${inn.battingTeam} need ${c.runsNeeded} from ${c.ballsLeft} balls`;
  else if (inn.complete) eq = `Innings break · target ${c.target}`;
  else if (S.prevResult) eq = `Last game: ${S.prevResult}`;
  $('equation').textContent = eq;

  $('thisOver').innerHTML = inn.currentOver.map((x) => {
    const cls = x.label === 'W' ? 'bW' : x.label === '4' ? 'b4' : x.label === '6' ? 'b6' : /[a-z]/.test(x.label) ? 'bx' : '';
    return `<li class="${cls}">${esc(x.label)}</li>`;
  }).join('');
  $('thisOver').setAttribute('aria-label', `This over: ${inn.currentOver.map((x) => x.label).join(', ') || 'no balls yet'}`);

  if (!inn.complete && (inn.striker || inn.nonStriker)) {
    const bat = (n) => inn.batting.find((b) => b.name === n);
    const s = bat(inn.striker); const ns = bat(inn.nonStriker);
    const incoming = '<span class="muted">New batter coming in</span>';
    $('batters').innerHTML = [!s ? incoming : `<span class="striker">${esc(s.name)} <b>${s.runs}</b> (${s.balls})<span class="sr-only"> on strike</span></span>`, !ns ? incoming : `<span>${esc(ns.name)} <b>${ns.runs}</b> (${ns.balls})</span>`].join('');
    const bw = inn.bowling.find((b) => b.name === inn.bowler);
    $('bowlerLine').textContent = bw ? `${bw.name} ${bw.wickets}-${bw.runs} (${bw.overs})` : '';
  } else {
    $('batters').textContent = '';
    $('bowlerLine').textContent = '';
  }
}

const commentaryBySeq = new Map();
function feedItem(b, isNew) {
  const label = ballLabel(b);
  const cls = b.isWicket ? 'rW' : b.batRuns === 6 && !b.extraType ? 'r6' : b.batRuns === 4 && !b.extraType ? 'r4' : b.extraType ? 'rx' : '';
  const text = b.commentary || commentaryBySeq.get(b.seq);
  return `<li data-seq="${b.seq}" class="${isNew ? 'new' : ''}">
    <span class="ov">${b.over - 1}.${b.ballInOver}</span>
    <span class="res ${cls}" aria-hidden="true">${esc(label)}</span>
    <div><div class="who">${esc(b.bowler)} to ${esc(b.batter)}<span class="sr-only">: ${esc(label === 'W' ? 'wicket' : label)}</span></div>
    <p class="txt ${text ? '' : 'pending'}">${text ? esc(text) : 'Commentary loading…'}</p></div></li>`;
}

const feedState = { game: null, topSeq: 0 };
const FEED_MAX = 150;
function overBreak(b) {
  const runs = S.card?.innings[b.innings - 1]?.overRuns[b.over];
  return `<li class="over-break">End of over ${b.over}${runs != null ? ` · ${runs} run${runs === 1 ? '' : 's'}` : ''}</li>`;
}
// Newest first. A live ball only prepends its own row: the other ~150 rows are
// never rebuilt, so a ball costs one small DOM insert instead of a full re-render.
function renderFeed(newSeqs) {
  $('feedLoading').hidden = true;
  const feed = $('feed');
  $('feedEmpty').hidden = S.balls.length > 0;
  const idx = feedState.game === S.game ? S.balls.findLastIndex((b) => b.seq === feedState.topSeq) : -1;
  if (idx >= 0 && S.balls.length - idx - 1 <= 24) {
    const parts = [];
    for (let i = S.balls.length - 1; i > idx; i--) {
      const b = S.balls[i];
      const prev = S.balls[i - 1];
      parts.push(feedItem(b, newSeqs.has(b.seq)));
      if (prev && (prev.over !== b.over || prev.innings !== b.innings)) parts.push(overBreak(prev));
    }
    if (parts.length) feed.insertAdjacentHTML('afterbegin', parts.join(''));
    while (feed.children.length > FEED_MAX + 20) feed.lastElementChild.remove();
  } else {
    const balls = S.balls.slice(-FEED_MAX);
    const html = [];
    for (let i = balls.length - 1; i >= 0; i--) {
      const b = balls[i];
      const next = balls[i + 1];
      if (next && (next.over !== b.over || next.innings !== b.innings)) html.push(overBreak(b));
      html.push(feedItem(b, newSeqs.has(b.seq)));
    }
    feed.innerHTML = html.join('');
  }
  feedState.game = S.game;
  feedState.topSeq = S.balls.at(-1)?.seq || 0;
}

function onCommentary(m) {
  commentaryBySeq.set(m.seq, m.text);
  const b = S.balls.find((x) => x.seq === m.seq);
  if (b) b.commentary = m.text;
  const p = document.querySelector(`#feed li[data-seq="${m.seq}"] .txt`);
  if (p) { p.textContent = m.text; p.classList.remove('pending'); }
  if (commentaryBySeq.size > 400) commentaryBySeq.delete(commentaryBySeq.keys().next().value);
}

// ---------------------------------------------------------------- summaries
function onSummary(m) {
  S.summaries = S.summaries.filter((s) => !(s.game === m.game && s.innings === m.innings)).concat(m);
  renderSummaries();
  toast(`Innings ${m.innings} summary is in`);
}
function renderSummaries() {
  const list = S.summaries.filter((s) => s.game === S.game || (s.game === S.game - 1 && s.innings === 2 && S.balls.length < 30));
  $('summaries').innerHTML = list.slice().reverse().map((s) => `
    <article class="card summary-card" aria-label="Innings ${s.innings} summary">
      <h2 class="h3">${s.game !== S.game ? 'Last game · ' : ''}Innings ${s.innings} summary</h2>
      <p>${esc(s.summary)}</p>
      <ul>${s.highlights.map((h) => `<li>${esc(h)}</li>`).join('')}</ul>
    </article>`).join('');
}

// ---------------------------------------------------------------- scorecard
function overChart(inn) {
  const overs = S.meta.overs;
  const wk = new Map();
  for (const b of S.balls) if (b.innings === inn.innings && b.isWicket) wk.set(b.over, (wk.get(b.over) || 0) + 1);
  const max = Math.max(12, ...Object.values(inn.overRuns));
  const bars = Array.from({ length: overs }, (_, i) => {
    const o = i + 1;
    const r = inn.overRuns[o];
    const h = r == null ? 0 : Math.max(4, Math.round((r / max) * 100));
    const w = wk.get(o) || 0;
    return `<div class="bar-col" title="Over ${o}: ${r ?? '-'} runs${w ? `, ${w} wkt` : ''}">
      <span class="bar-w">${'●'.repeat(w)}</span>
      <span class="bar ${r == null ? 'empty' : r >= 12 ? 'hot' : ''}" style="height:${h}%"></span>
      <span class="bar-x">${o}</span></div>`;
  }).join('');
  const summary = Object.entries(inn.overRuns).map(([o, r]) => `over ${o}: ${r}`).join(', ');
  return `<figure class="chart" role="img" aria-label="Runs per over, ${esc(inn.battingTeam)}. ${summary}">
    <figcaption>Runs per over <span class="muted">(● = wicket)</span></figcaption><div class="bars">${bars}</div></figure>`;
}

function renderScorecard() {
  S.cardDirty = false;
  const c = S.card;
  if (!c || !c.innings.length) { $('scorecard').innerHTML = '<p class="empty">The scorecard appears after the first ball.</p>'; return; }
  $('scorecard').innerHTML = c.innings.map((inn) => `
    <section class="inn" aria-label="Innings ${inn.innings}: ${esc(inn.battingTeam)}">
      <h3 class="inn-head"><span>${esc(inn.battingTeam)}</span><span>${inn.runs}/${inn.wickets} (${inn.overs})</span></h3>
      ${overChart(inn)}
      <div class="table-wrap"><table>
        <caption class="sr-only">Batting, ${esc(inn.battingTeam)}</caption>
        <thead><tr><th scope="col">Batter</th><th scope="col">R</th><th scope="col">B</th><th scope="col">4s</th><th scope="col">6s</th><th scope="col">SR</th></tr></thead>
        <tbody>${inn.batting.map((b) => `<tr><th scope="row">${esc(b.name)}<small>${esc(b.out ? b.howOut : 'not out')}</small></th><td><b>${b.runs}</b></td><td>${b.balls}</td><td>${b.fours}</td><td>${b.sixes}</td><td>${b.strikeRate.toFixed(1)}</td></tr>`).join('')}</tbody>
      </table></div>
      <p class="extras-line">Extras ${inn.extras.total} (wd ${inn.extras.wide}, nb ${inn.extras.noball}, b ${inn.extras.bye}, lb ${inn.extras.legbye}) · Run rate ${inn.runRate.toFixed(2)}</p>
      <div class="table-wrap"><table>
        <caption class="sr-only">Bowling, ${esc(inn.bowlingTeam)}</caption>
        <thead><tr><th scope="col">Bowler</th><th scope="col">O</th><th scope="col">R</th><th scope="col">W</th><th scope="col">Econ</th><th scope="col">Dots</th></tr></thead>
        <tbody>${inn.bowling.map((b) => `<tr><th scope="row">${esc(b.name)}</th><td>${b.overs}</td><td>${b.runs}</td><td><b>${b.wickets}</b></td><td>${b.economy.toFixed(2)}</td><td>${b.dots}</td></tr>`).join('')}</tbody>
      </table></div>
      ${inn.fallOfWickets.length ? `<p class="extras-line">Fall of wickets: ${inn.fallOfWickets.map((f) => `${f.runs}/${f.wicket} (${esc(f.player)}, ${f.overs})`).join(', ')}</p>` : ''}
    </section>`).join('');
}

// ---------------------------------------------------------------- predictions
function nextOpenOver() {
  const c = S.card;
  const overs = S.meta?.overs ?? 10;
  if (!c || !c.innings.length) return { game: S.game ?? 1, innings: 1, over: 1, ballsToLock: null };
  if (c.complete) return { game: S.game + 1, innings: 1, over: 1, ballsToLock: null };
  const inn = c.innings.at(-1);
  if (inn.complete) return { game: S.game, innings: inn.innings + 1, over: 1, ballsToLock: 0 };
  const lastBall = S.balls.at(-1);
  const startedOver = lastBall.over;
  const overJustEnded = inn.legalBalls % 6 === 0 && lastBall.isLegal;
  const left = overJustEnded ? 0 : 6 - (inn.legalBalls % 6);
  if (startedOver >= overs) {
    if (inn.innings === 1) return { game: S.game, innings: 2, over: 1, ballsToLock: left };
    return null; // final over of the game is in progress
  }
  return { game: S.game, innings: inn.innings, over: startedOver + 1, ballsToLock: left };
}

let selectedBucket = null;
let lastTarget = '';
let lastRenderKey = '';
let lastSplitFetch = '';
function splitHtml(d, mineBucket) {
  if (!d || !d.total) return '';
  return `<div class="split" aria-label="How fans picked"><p class="muted">How ${d.total} fan${d.total === 1 ? '' : 's'} picked</p>${['0-5', '6-10', '11+'].map((b) => {
    const pct = Math.round((d[b] / d.total) * 100);
    return `<div class="split-row ${b === mineBucket ? 'mine' : ''}"><span>${b}</span><span class="split-bar"><span style="width:${pct}%"></span></span><span>${pct}%</span></div>`;
  }).join('')}</div>`;
}
// Re-rendered only when something the fan can act on changes, so keyboard focus
// is never yanked away by an incoming ball; the lock countdown is patched in place.
function renderPredict(force = false) {
  const box = $('predictBox');
  if (!S.meta) { box.innerHTML = '<p class="empty">Loading…</p>'; lastRenderKey = ''; return; }
  const t = nextOpenOver();
  if (!t) {
    if (lastRenderKey !== 'final') box.innerHTML = '<p class="empty">The final over is being bowled. Predictions reopen for the next game.</p>';
    lastRenderKey = 'final';
    return;
  }
  const key = `${t.game}:${t.innings}:${t.over}`;
  if (key !== lastTarget) { selectedBucket = null; lastTarget = key; }
  const mine = S.myPreds.find((p) => p.game === t.game && p.innings === t.innings && p.over === t.over);
  const lockText = t.ballsToLock == null ? 'Open now' : t.ballsToLock === 0 ? 'Locks with the next ball!' : `Locks in about ${t.ballsToLock} ball${t.ballsToLock === 1 ? '' : 's'}`;
  const renderKey = `${key}|${mine?.bucket || ''}|${selectedBucket || ''}|${S.user?.id || ''}|${S.split[key]?.total || 0}`;
  if (key !== lastSplitFetch && S.user && S.tab === 'predict') { lastSplitFetch = key; loadMyPredictions(); }
  if (!force && renderKey === lastRenderKey) {
    const lt = $('lockText');
    if (lt && lt.textContent !== lockText) lt.textContent = lockText;
    return;
  }
  lastRenderKey = renderKey;
  const hadFocus = box.contains(document.activeElement) ? document.activeElement.dataset.bucket || document.activeElement.id : null;
  box.innerHTML = `
    <div class="predict-head"><strong>Innings ${t.innings} · Over ${t.over}</strong><span class="muted" id="lockText">${lockText}</span></div>
    <div class="buckets" role="group" aria-label="Runs in over ${t.over}">
      ${['0-5', '6-10', '11+'].map((b) => `<button type="button" class="bucket" data-bucket="${b}" aria-pressed="${(mine?.bucket || selectedBucket) === b}" ${mine ? 'disabled' : ''}>${b}<small>runs</small></button>`).join('')}
    </div>
    <p class="form-error" id="predictError" role="alert"></p>
    ${mine ? `<p>Locked in: <b>${mine.bucket}</b>. Good luck!</p>${splitHtml(S.split[key], mine.bucket)}` : `<button class="btn" id="predictSubmit" type="button" ${selectedBucket ? '' : 'disabled'}>${S.user ? 'Lock prediction' : 'Sign in to predict'}</button>`}`;
  box.querySelectorAll('.bucket').forEach((btn) => btn.addEventListener('click', () => {
    selectedBucket = btn.dataset.bucket;
    renderPredict();
  }));
  $('predictSubmit')?.addEventListener('click', () => submitPrediction(t));
  if (hadFocus) (box.querySelector(`[data-bucket="${hadFocus}"]`) || $(hadFocus) || $('predictSubmit'))?.focus();
}

async function submitPrediction(t) {
  if (!requireAuth('Sign in to make predictions.')) return;
  const btn = $('predictSubmit');
  btn.disabled = true;
  try {
    const { prediction, distribution } = await api(`/api/matches/${MATCH}/predictions`, { method: 'POST', body: { innings: t.innings, over: t.over, bucket: selectedBucket } });
    S.myPreds.unshift(prediction);
    if (distribution) S.split[`${prediction.game}:${prediction.innings}:${prediction.over}`] = distribution;
    toast(`Prediction locked: ${prediction.bucket} in over ${prediction.over}`);
    renderPredict();
    renderMyPredictions();
  } catch (err) {
    const e = $('predictError');
    if (e) e.textContent = err.message;
    if (err.status === 409 || err.status === 423 || err.data?.code === 'not_open') loadMyPredictions();
    if (btn.isConnected) btn.disabled = false;
  }
}

async function loadMyPredictions() {
  if (!S.user) { $('myPredictions').innerHTML = '<li>Sign in to see your predictions.</li>'; return; }
  try {
    const r = await api(`/api/matches/${MATCH}/predictions/me`);
    S.myPreds = r.predictions;
    for (const o of r.window?.open || []) S.split[`${o.game}:${o.innings}:${o.over}`] = o.distribution;
    renderMyPredictions();
    renderPredict();
  } catch { /* keep what we have */ }
}
function renderMyPredictions() {
  const el = $('myPredictions');
  if (!S.user) { el.innerHTML = '<li>Sign in to see your predictions.</li>'; return; }
  if (!S.myPreds.length) { el.innerHTML = '<li>No predictions yet. Pick a bucket above!</li>'; return; }
  el.innerHTML = S.myPreds.slice(0, 20).map((p) => {
    const res = p.status === 'scored' ? `<span class="pts p${p.points}">${p.actualRuns} runs · +${p.points}</span>` : p.status === 'void' ? '<span class="muted">void</span>' : '<span class="muted">pending</span>';
    return `<li><span>G${p.game} · Inn ${p.innings} · Over ${p.over}: <b>${p.bucket}</b></span>${res}</li>`;
  }).join('');
}

function onOverScored(m) {
  S.leaderboard = m.leaderboard;
  if (S.tab === 'leaders') { if (S.user) loadLeaderboard(); else renderLeaderboard(); }
  const mine = S.myPreds.find((p) => p.game === m.game && p.innings === m.innings && p.over === m.over && p.status === 'open');
  if (mine) {
    loadMyPredictions().then(() => {
      const p = S.myPreds.find((x) => x.id === mine.id);
      if (p?.status === 'scored') toast(`Over ${p.over} went for ${p.actualRuns}: +${p.points} points`);
    });
  }
}

// ---------------------------------------------------------------- leaderboard
async function loadLeaderboard() {
  try {
    const r = await api(`/api/matches/${MATCH}/leaderboard`);
    S.leaderboard = r.leaderboard;
    S.lbMe = r.me || null;
    renderLeaderboard();
  } catch (err) {
    $('leaderboard').innerHTML = `<p class="form-error" role="alert">${esc(err.message)}</p>`;
  }
}
function renderLeaderboard() {
  const lb = S.leaderboard;
  const me = S.user && S.lbMe;
  const meLine = !me ? '' : me.rank == null
    ? '<p class="card lb-me-card">You\'re not on the board yet. Predict the next over to score.</p>'
    : lb.some((r) => r.userId === me.userId) ? '' : `<p class="card lb-me-card">Your rank: <b>#${me.rank}</b> · ${me.points} pts · ${me.exact} exact of ${me.predictions}</p>`;
  if (!lb.length) { $('leaderboard').innerHTML = `<p class="empty">No scored predictions yet. Predict the next over to get on the board.</p>${meLine}`; return; }
  $('leaderboard').innerHTML = `<div class="table-wrap"><table>
    <caption class="sr-only">Prediction leaderboard</caption>
    <thead><tr><th scope="col">#</th><th scope="col" style="text-align:left">Fan</th><th scope="col">Exact</th><th scope="col">Played</th><th scope="col">Points</th></tr></thead>
    <tbody>${lb.map((r) => `<tr class="${S.user?.id === r.userId ? 'lb-me' : ''}"${S.user?.id === r.userId ? ' aria-current="true"' : ''}><td style="text-align:left">${r.rank}</td><td style="text-align:left">${esc(r.name)}${S.user?.id === r.userId ? ' (you)' : ''}</td><td>${r.exact}</td><td>${r.predictions}</td><td><b>${r.points}</b></td></tr>`).join('')}</tbody>
  </table></div>${meLine}`;
}

// ---------------------------------------------------------------- chat
const chatIds = new Set();
function chatItem(m) {
  const t = new Date(m.ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  return `<li class="${S.user?.id === m.user.id ? 'mine' : ''}"><div class="name">${esc(m.user.name)}<span class="time">${t}</span></div>${esc(m.text)}</li>`;
}
function onChat(m) {
  if (chatIds.has(m.id)) return;
  chatIds.add(m.id);
  const list = $('chatList');
  const atBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 60;
  list.insertAdjacentHTML('beforeend', chatItem(m));
  while (list.children.length > 200) list.firstElementChild.remove();
  $('chatEmpty').hidden = true;
  if (atBottom || S.user?.id === m.user.id) scrollChat();
  else if (S.tab === 'chat') $('chatJump').hidden = false; // don't yank a fan who scrolled up to read
  if (S.tab !== 'chat') { S.chatUnread++; renderBadge(); }
}
function scrollChat() { const l = $('chatList'); l.scrollTop = l.scrollHeight; $('chatJump').hidden = true; }
$('chatJump').addEventListener('click', scrollChat);
$('chatList').addEventListener('scroll', () => {
  const l = $('chatList');
  if (l.scrollHeight - l.scrollTop - l.clientHeight < 60) $('chatJump').hidden = true;
}, { passive: true });
function updateCount() {
  const n = $('chatInput').value.length;
  const el = $('chatCount');
  el.textContent = `${n}/280`;
  el.classList.toggle('near', n > 250);
}
$('chatInput').addEventListener('input', updateCount);
function renderBadge() { const b = $('chatBadge'); b.hidden = !S.chatUnread; b.textContent = S.chatUnread > 99 ? '99+' : S.chatUnread; }
async function loadChat() {
  try {
    const { messages } = await api(`/api/matches/${MATCH}/chat`);
    if (chatIds.size && S.tab !== 'chat') {
      S.chatUnread += messages.filter((m) => !chatIds.has(m.id)).length;
      renderBadge();
    }
    const l = $('chatList');
    const atBottom = l.scrollHeight - l.scrollTop - l.clientHeight < 60;
    l.innerHTML = '';
    chatIds.clear();
    for (const m of messages) { chatIds.add(m.id); $('chatList').insertAdjacentHTML('beforeend', chatItem(m)); }
    $('chatEmpty').hidden = messages.length > 0;
    if (S.tab === 'chat' && atBottom) scrollChat();
  } catch {
    if (chatIds.size) return; // a failed refresh: keep the messages we have
    $('chatEmpty').hidden = false;
    $('chatEmpty').textContent = "Couldn't load chat history.";
  }
}
$('chatForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const input = $('chatInput');
  const text = input.value.trim();
  if (!text) return;
  if (!requireAuth('Sign in to join the fan chat.')) return;
  $('chatError').textContent = '';
  const btn = e.submitter || $('chatForm').querySelector('button');
  btn.disabled = true;
  try {
    const { message } = await api(`/api/matches/${MATCH}/chat`, { method: 'POST', body: { text } });
    input.value = '';
    updateCount();
    onChat(message);
  } catch (err) {
    $('chatError').textContent = err.status === 422
      ? `Message blocked: ${err.data?.reason || 'it breaks the chat guidelines'}.`
      : err.status === 429 ? `${err.message} Try again in ${err.data?.retryAfterSeconds ?? 10}s.` : err.message;
  } finally {
    btn.disabled = false;
    input.focus();
  }
});

// ---------------------------------------------------------------- ask the match (+ voice)
let asking = false;
async function ask(question) {
  if (asking) return;
  asking = true;
  $('askForm').querySelector('button[type="submit"]').disabled = true;
  const list = $('answers');
  const li = document.createElement('li');
  li.innerHTML = `<p class="q">${esc(question)}</p><p class="a muted">Checking the scorecard…</p>`;
  list.prepend(li);
  try {
    const r = await api(`/api/matches/${MATCH}/ask`, { method: 'POST', body: { question } });
    li.querySelector('.a').classList.remove('muted');
    li.querySelector('.a').textContent = r.answer;
    li.insertAdjacentHTML('beforeend', `<p class="meta">${r.source === 'data' ? 'Computed from the scorecard' : r.source === 'llm' ? 'AI answer, checked against match data' : 'Outside what the match data can answer'} · as of ball #${r.asOfSeq}</p>`);
    if (ask.spoken && 'speechSynthesis' in window) {
      speechSynthesis.cancel();
      const u = new SpeechSynthesisUtterance(r.answer);
      u.lang = 'en-IN';
      speechSynthesis.speak(u);
    }
  } catch (err) {
    li.querySelector('.a').textContent = err.message;
    li.querySelector('.a').classList.add('form-error');
  } finally {
    ask.spoken = false;
    asking = false;
    $('askForm').querySelector('button[type="submit"]').disabled = false;
  }
}
$('askForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const q = $('askInput').value.trim();
  if (!q) return;
  $('askInput').value = '';
  ask(q);
});
$('askChips').addEventListener('click', (e) => { if (e.target.matches('.chip')) ask(e.target.textContent); });

const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
if (SR) {
  const mic = $('micBtn');
  mic.hidden = false;
  let rec = null;
  mic.addEventListener('click', () => {
    if (rec) { rec.stop(); return; }
    rec = new SR();
    let outcome = false; // got a question, or already told the fan why not
    rec.lang = 'en-IN';
    rec.interimResults = true;
    rec.maxAlternatives = 1;
    mic.classList.add('listening');
    mic.setAttribute('aria-label', 'Listening, click to stop');
    rec.onresult = (ev) => {
      const r = ev.results[ev.results.length - 1];
      $('askInput').value = r[0].transcript;
      if (r.isFinal) { outcome = true; ask.spoken = true; $('askForm').requestSubmit(); }
    };
    rec.onerror = (ev) => {
      outcome = true;
      if (ev.error !== 'aborted') toast({ 'not-allowed': 'Microphone permission denied', 'no-speech': "Didn't hear anything, tap the mic to try again" }[ev.error] || 'Voice input failed, try typing');
    };
    rec.onend = () => {
      if (!outcome) toast("Didn't catch that, tap the mic to try again");
      rec = null;
      mic.classList.remove('listening');
      mic.setAttribute('aria-label', 'Ask by voice');
    };
    rec.start();
  });
}

// ---------------------------------------------------------------- PWA + wicket push
async function setupPwa() {
  if (!('serviceWorker' in navigator)) return;
  const reg = await navigator.serviceWorker.register('/sw.js').catch(() => null);
  const btn = $('alertsBtn');
  if (!reg || !('PushManager' in window) || !('Notification' in window)) {
    // iPhone and iPad allow web push only for an app on the home screen: say so instead of hiding it
    const ios = /iP(hone|ad|od)/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
    if (!ios || navigator.standalone) return;
    btn.hidden = false;
    btn.addEventListener('click', () => toast('For wicket alerts on iPhone or iPad: tap Share, then "Add to Home Screen", and open Krikbuzz from there'));
    return;
  }
  const subscribe = async () => {
    const { publicKey } = await api('/api/push/key');
    const key = Uint8Array.from(atob(publicKey.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (publicKey.length % 4)) % 4)), (c) => c.charCodeAt(0));
    let s = await reg.pushManager.getSubscription();
    const old = s?.options?.applicationServerKey;
    if (old && String(new Uint8Array(old)) !== String(key)) { await s.unsubscribe(); s = null; } // the server has new keys
    s ||= await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
    await api('/api/push/subscribe', { method: 'POST', body: { matchId: MATCH, subscription: s.toJSON() } });
  };
  btn.hidden = false;
  const existing = await reg.pushManager.getSubscription();
  btn.setAttribute('aria-pressed', String(!!existing));
  // the server may have lost this subscription (new database or keys): register it again on every visit
  if (existing) subscribe().catch(async () => { if (navigator.onLine && !(await reg.pushManager.getSubscription())) btn.setAttribute('aria-pressed', 'false'); });
  btn.addEventListener('click', async () => {
    const sub = await reg.pushManager.getSubscription();
    if (sub) {
      await api('/api/push/unsubscribe', { method: 'POST', body: { endpoint: sub.endpoint } }).catch(() => {});
      await sub.unsubscribe();
      btn.setAttribute('aria-pressed', 'false');
      toast('Wicket alerts off');
      return;
    }
    if ((await Notification.requestPermission()) !== 'granted') { toast('Notifications are blocked in your browser settings'); return; }
    // the browser's push service can take many seconds the first time: show that something is happening
    btn.disabled = true;
    toast('Turning on wicket alerts…');
    try {
      await subscribe();
      btn.setAttribute('aria-pressed', 'true');
      toast("Wicket alerts on: we'll ping you when a wicket falls");
    } catch (err) {
      toast(`Couldn't turn on alerts: ${err.message}`);
    } finally {
      btn.disabled = false;
    }
  });
}

// ---------------------------------------------------------------- admin controls (role checked on the server too)
function renderAdmin() {
  const bar = $('adminBar');
  bar.hidden = S.user?.role !== 'admin';
}
$('adminBar').addEventListener('click', async (e) => {
  const btn = e.target.closest('button[data-action]');
  if (!btn) return;
  const body = { action: btn.dataset.action };
  if (body.action === 'speed') body.intervalMs = Number($('adminSpeed').value);
  btn.disabled = true;
  try {
    const r = await api(`/api/matches/${MATCH}/simulate`, { method: 'POST', body });
    const st = r.simulator;
    $('adminStatus').textContent = st ? `${st.paused ? 'Paused' : st.running ? 'Running' : 'Stopped'} · ball every ${st.intervalMs} ms · seq ${st.seq}` : 'Sent to the simulator leader';
  } catch (err) {
    $('adminStatus').textContent = err.message;
  } finally {
    btn.disabled = false;
  }
});

// ---------------------------------------------------------------- theme (system by default, remembered when chosen)
const darkQuery = matchMedia('(prefers-color-scheme: dark)');
const isDark = () => (document.documentElement.dataset.theme || (darkQuery.matches ? 'dark' : 'light')) === 'dark';
function syncTheme() {
  const dark = isDark();
  $('themeLabel').textContent = `Switch to ${dark ? 'light' : 'dark'} theme`;
  $('themeBtn').title = $('themeLabel').textContent;
  $('themeBtn').setAttribute('aria-pressed', String(dark));
}
$('themeBtn').addEventListener('click', () => {
  const next = isDark() ? 'light' : 'dark';
  document.documentElement.dataset.theme = next;
  try { localStorage.setItem('kb:theme', next); } catch { /* private mode */ }
  syncTheme();
});
darkQuery.addEventListener('change', syncTheme);

// ---------------------------------------------------------------- share
$('shareBtn').addEventListener('click', async () => {
  const inn = S.card?.innings.at(-1);
  const text = inn ? `${inn.battingTeam} ${inn.runs}/${inn.wickets} (${inn.overs} ov)${S.card.target ? `, target ${S.card.target}` : ''}. Follow ball by ball on Krikbuzz Live` : 'Follow the match live on Krikbuzz Live';
  const url = location.origin + location.pathname + location.search;
  try {
    if (navigator.share) await navigator.share({ title: 'Krikbuzz Live', text, url });
    else { await navigator.clipboard.writeText(`${text}: ${url}`); toast('Score and link copied'); }
  } catch (err) {
    if (err?.name !== 'AbortError') toast("Couldn't share, copy the address bar link instead");
  }
});

// ---------------------------------------------------------------- install prompt (Chromium; iOS uses Share > Add to Home Screen)
let installEvt = null;
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  installEvt = e;
  if (localStorage.getItem('kb:installDismissed')) return;
  $('installCard').hidden = false;
});
$('installBtn').addEventListener('click', async () => {
  $('installCard').hidden = true;
  if (!installEvt) return;
  installEvt.prompt();
  const { outcome } = await installEvt.userChoice;
  installEvt = null;
  if (outcome === 'accepted') toast('Installed. Find Krikbuzz on your home screen');
});
$('installDismiss').addEventListener('click', () => { $('installCard').hidden = true; localStorage.setItem('kb:installDismissed', '1'); });
window.addEventListener('appinstalled', () => { $('installCard').hidden = true; });

// ---------------------------------------------------------------- real-user monitoring: web vitals + JS errors
const telemetry = [];
function queueEvent(e) { if (telemetry.length < 20) telemetry.push(e); }
function flushTelemetry() {
  if (!telemetry.length) return;
  const body = JSON.stringify({ events: telemetry.splice(0) });
  if (!navigator.sendBeacon?.('/api/telemetry', new Blob([body], { type: 'application/json' }))) {
    fetch('/api/telemetry', { method: 'POST', body, headers: { 'content-type': 'application/json' }, keepalive: true }).catch(() => {});
  }
}
function observeVitals() {
  const vit = {};
  const po = (type, fn, opts = {}) => { try { new PerformanceObserver((l) => l.getEntries().forEach(fn)).observe({ type, buffered: true, ...opts }); } catch { /* unsupported */ } };
  po('largest-contentful-paint', (e) => { vit.LCP = e.startTime; });
  po('paint', (e) => { if (e.name === 'first-contentful-paint') vit.FCP = e.startTime; });
  let cls = 0;
  po('layout-shift', (e) => { if (!e.hadRecentInput) { cls += e.value; vit.CLS = cls; } });
  po('event', (e) => { if (e.interactionId) vit.INP = Math.max(vit.INP || 0, e.duration); }, { durationThreshold: 40 });
  const nav = performance.getEntriesByType('navigation')[0];
  if (nav) vit.TTFB = nav.responseStart;
  let sent = false;
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'hidden') return;
    if (!sent) { sent = true; for (const [name, value] of Object.entries(vit)) queueEvent({ kind: 'vital', name, value }); }
    flushTelemetry();
  });
}
window.addEventListener('error', (e) => { queueEvent({ kind: 'error', message: e.message, source: `${e.filename}:${e.lineno}` }); setTimeout(flushTelemetry, 2000); });
window.addEventListener('unhandledrejection', (e) => { queueEvent({ kind: 'error', message: String(e.reason?.message || e.reason), source: 'promise' }); setTimeout(flushTelemetry, 2000); });

// ---------------------------------------------------------------- boot
syncTheme();
observeVitals();
if (location.hash) selectTab(tabFromHash(), false, { push: false });
renderAccount();
renderAdmin();
renderMyPredictions();
const boot = () => loadInitial().then(() => connect(), (err) => setTimeout(isWaking(err) ? boot : connect, 2000));
boot();
// not needed for the first paint: chat history and the service worker wait for an idle moment
const idle = window.requestIdleCallback || ((fn) => setTimeout(fn, 300));
idle(() => loadChat(), { timeout: 2000 });
idle(() => setupPwa(), { timeout: 4000 });
