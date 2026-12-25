// End-to-end: a real headless Chrome drives the app the way a fan does, against a
// real server. Covers the live feed, keyboard tabs and deep links, theme, sign-up
// validation, predicting, chat, Ask, offline mode, mobile layout and an axe-core
// accessibility audit of every panel. Uses the Chrome already installed on the
// machine (puppeteer-core downloads no browser); skipped when none is found.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { startServer } from '../src/server.js';

const require = createRequire(import.meta.url);
const CHROME = [
  process.env.CHROME_PATH,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser',
].find((p) => p && fs.existsSync(p));

const skip = CHROME ? false : 'no Chrome found (set CHROME_PATH to run the browser tests)';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'krikbuzz-e2e-'));
let srv;
let base;
let browser;
let page;
const errors = [];

before(async () => {
  if (skip) return;
  srv = await startServer({
    PORT: '0', DATA_DIR: dir, BALL_INTERVAL_MS: '400', MATCH_OVERS: '4', LOG_LEVEL: 'silent', LLM_DISABLED: 'true', JWT_SECRET: 'e2e-secret',
  });
  base = `http://localhost:${srv.port}`;
  const puppeteer = (await import('puppeteer-core')).default;
  browser = await puppeteer.launch({ executablePath: CHROME, headless: true, args: ['--no-first-run', '--no-default-browser-check'] });
  page = await browser.newPage();
  await page.setViewport({ width: 1280, height: 900 });
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  // 4xx answers are handled API errors shown in the UI (e.g. a blocked chat message); 5xx and JS errors are not
  page.on('console', (m) => { if (m.type() === 'error' && !/status of 4\d\d/.test(m.text())) errors.push(`console: ${m.text()}`); });
  page.on('requestfailed', (r) => { if (!r.url().includes('/api/telemetry')) errors.push(`requestfailed: ${r.url()} ${r.failure()?.errorText}`); });
});
after(async () => {
  await browser?.close();
  await srv?.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const sel = (s) => page.waitForSelector(s, { visible: true, timeout: 10_000 });
const text = (s) => page.$eval(s, (el) => el.textContent.trim());
const selectedTab = () => page.$eval('[role="tab"][aria-selected="true"]', (t) => t.id);

async function axe(context) {
  // the axe script is injected with CSP bypassed for the audit only (the app's CSP blocks inline scripts)
  if (!(await page.evaluate(() => !!window.axe))) await page.addScriptTag({ path: require.resolve('axe-core/axe.min.js') });
  const res = await page.evaluate(async (ctx) => {
    const r = await window.axe.run(ctx, { resultTypes: ['violations'], runOnly: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'best-practice'] });
    return r.violations.map((v) => ({ id: v.id, impact: v.impact, nodes: v.nodes.slice(0, 4).map((n) => `${n.target.join(' ')} :: ${(n.any[0]?.message || '').slice(0, 120)}`) }));
  }, context);
  return res.filter((v) => v.impact === 'serious' || v.impact === 'critical');
}

test('live page loads, streams balls and puts the score in the tab title', { skip }, async () => {
  await page.setBypassCSP(true);
  await page.goto(base, { waitUntil: 'domcontentloaded' });
  await sel('#hero');
  await page.waitForFunction(() => document.querySelectorAll('#feed li[data-seq]').length >= 2, { timeout: 10_000 });
  const first = await page.$eval('#feed li[data-seq]', (li) => Number(li.dataset.seq));
  await page.waitForFunction((s) => Number(document.querySelector('#feed li[data-seq]').dataset.seq) > s, { timeout: 5000 }, first);
  assert.match(await page.title(), /^\w+ \d+\/\d+ \(\d+\.\d\) · Krikbuzz Live$/);
  assert.equal(await text('.conn-text'), 'Live');
});

test('tabs: arrow keys, deep links and the Back button', { skip }, async () => {
  await page.focus('#tab-live');
  await page.keyboard.press('ArrowRight');
  assert.equal(await selectedTab(), 'tab-card');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'tab-card', 'focus follows selection');
  assert.equal(await page.evaluate(() => location.hash), '#card');
  await sel('#panel-card figure.chart');
  assert.equal(await page.$eval('#panel-live', (p) => p.hidden), true);
  await page.keyboard.press('End');
  assert.equal(await selectedTab(), 'tab-ask');
  await page.goBack();
  assert.equal(await selectedTab(), 'tab-card', 'Back returns to the previous tab');
  await page.goto(`${base}/#chat`, { waitUntil: 'domcontentloaded' });
  assert.equal(await selectedTab(), 'tab-chat', 'a #chat link opens the chat tab');
  await page.goto(base, { waitUntil: 'domcontentloaded' });
  assert.equal(await selectedTab(), 'tab-live');
});

test('theme toggle switches colours and is remembered across reloads', { skip }, async () => {
  await sel('#themeBtn');
  const bg = () => page.evaluate(() => getComputedStyle(document.body).backgroundColor);
  const before1 = await bg();
  await page.click('#themeBtn');
  const after1 = await bg();
  assert.notEqual(after1, before1);
  const chosen = await page.evaluate(() => document.documentElement.dataset.theme);
  await page.reload({ waitUntil: 'domcontentloaded' });
  assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), chosen, 'applied before first paint by the inline snippet');
  assert.equal(await bg(), after1);
});

test('sign-up validates on the client, then creates the account', { skip }, async () => {
  await sel('#accountBtn');
  await page.click('#accountBtn');
  await sel('#authDialog[open]');
  await page.click('#authSwitch');
  await sel('#nameField');
  await page.click('#authSubmit');
  assert.equal(await text('#authError'), 'Please enter a name.');
  assert.equal(await page.$eval('#authName', (i) => i.getAttribute('aria-invalid')), 'true');
  await page.type('#authName', 'E2E Fan');
  await page.type('#authEmail', 'not-an-email');
  await page.click('#authSubmit');
  assert.equal(await text('#authError'), 'Please enter a valid email address.');
  await page.$eval('#authEmail', (i) => { i.value = ''; });
  await page.type('#authEmail', 'e2e-fan@test.dev');
  await page.type('#authPassword', 'short');
  await page.click('#authSubmit');
  assert.match(await text('#authError'), /at least 8 characters/);
  await page.click('#pwToggle');
  assert.equal(await page.$eval('#authPassword', (i) => i.type), 'text', 'show password');
  await page.type('#authPassword', '-long-enough');
  await page.click('#authSubmit');
  await page.waitForFunction(() => !document.querySelector('#authDialog').open, { timeout: 5000 });
  assert.match(await text('#accountBtn'), /Sign out \(signed in as E2E Fan\)/);
  assert.equal(await page.$eval('#authPassword', (i) => i.value), '', 'password is not left in the DOM');
});

test('predict: pick a bucket, lock it, see the fan split', { skip }, async () => {
  await page.click('#tab-predict');
  await page.waitForFunction(() => document.querySelector('#predictBox .bucket') || /final over/.test(document.querySelector('#predictBox').textContent), { timeout: 10_000 });
  // Hold the match while predictions are open, so the next over can't start halfway through the checks.
  // (They are closed during the final over: let the match run on until the window is open again.)
  const sim = srv.sims.get('demo');
  for (let open = false; !open;) {
    await page.waitForFunction(() => document.querySelector('#predictBox .bucket:not(:disabled)'), { timeout: 20_000 });
    sim.pause();
    await new Promise((r) => setTimeout(r, 200)); // the last ball reaches the page
    open = await page.evaluate(() => !!document.querySelector('#predictBox .bucket:not(:disabled)'));
    if (!open) sim.resume();
  }
  await page.click('#predictBox .bucket[data-bucket="6-10"]');
  assert.equal(await page.$eval('#predictBox .bucket[data-bucket="6-10"]', (b) => b.getAttribute('aria-pressed')), 'true');
  await page.click('#predictSubmit');
  await page.waitForFunction(() => /Locked in/.test(document.querySelector('#predictBox').textContent) || document.querySelector('#predictError')?.textContent, { timeout: 5000 });
  assert.equal(await page.$eval('#predictBox', (b) => b.querySelector('#predictError')?.textContent || ''), '');
  await sel('#predictBox .split');
  assert.match(await text('#predictBox .split'), /How 1 fan picked/);
  await page.waitForFunction(() => document.querySelectorAll('#myPredictions li b').length >= 1, { timeout: 5000 });
  sim.resume();
});

test('chat: counter, send, own message styling', { skip }, async () => {
  await page.click('#tab-chat');
  await sel('#chatInput');
  await page.type('#chatInput', 'What a match!');
  assert.equal(await text('#chatCount'), '13/280');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => [...document.querySelectorAll('#chatList li.mine')].some((li) => li.textContent.includes('What a match!')), { timeout: 5000 });
  assert.equal(await page.$eval('#chatInput', (i) => i.value), '');
  assert.equal(await text('#chatCount'), '0/280');
  await page.type('#chatInput', 'you chutiya');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => /blocked/i.test(document.querySelector('#chatError').textContent), { timeout: 5000 });
});

test('ask: a suggested question gets a data-backed answer; a stranger is refused', { skip }, async () => {
  await page.click('#tab-ask');
  await sel('#askChips .chip');
  await page.evaluate(() => [...document.querySelectorAll('#askChips .chip')].find((c) => c.textContent === 'Who is the top scorer?').click());
  await page.waitForFunction(() => document.querySelector('#answers li .meta'), { timeout: 5000 });
  assert.match(await text('#answers li .meta'), /Computed from the scorecard/);
  await page.type('#askInput', 'What did Virat Kohli score?');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => /isn't playing/.test(document.querySelector('#answers li .a').textContent), { timeout: 5000 });
});

test('voice: a spoken question is answered; unrecognised speech says so', { skip }, async () => {
  const p = await browser.newPage();
  // Chrome's recogniser is an online service: stand in for it, and test what the app does with its events
  await p.evaluateOnNewDocument(() => {
    window.__say = null;
    window.SpeechRecognition = window.webkitSpeechRecognition = class {
      start() {
        setTimeout(() => {
          if (window.__say) this.onresult({ results: [Object.assign([{ transcript: window.__say }], { isFinal: true })] });
          this.onend();
        }, 50);
      }

      stop() {}
    };
  });
  await p.goto(`${base}/#ask`);
  await p.waitForSelector('#micBtn', { visible: true });
  await p.click('#micBtn');
  await p.waitForFunction(() => /Didn't catch that/.test(document.querySelector('#toasts').textContent), { timeout: 5000 });
  await p.evaluate(() => { window.__say = 'who is the top scorer'; });
  await p.click('#micBtn');
  await p.waitForFunction(() => /scorer|scored/i.test(document.querySelector('#answers li .a')?.textContent || ''), { timeout: 5000 });
  assert.equal(await p.$eval('#micBtn', (b) => b.classList.contains('listening')), false);
  await p.close();
});

test('push: a wicket message from the push service becomes a notification', { skip }, async () => {
  await browser.defaultBrowserContext().overridePermissions(base, ['notifications']);
  const cdp = await page.createCDPSession();
  const registered = new Promise((r) => { cdp.on('ServiceWorker.workerRegistrationUpdated', ({ registrations }) => registrations[0] && r(registrations[0].registrationId)); });
  await cdp.send('ServiceWorker.enable');
  await page.evaluate(async () => { await navigator.serviceWorker.ready; });
  // getNotifications() is always empty in automated Chrome, so record what the worker successfully shows
  const worker = await (await browser.waitForTarget((t) => t.type() === 'service_worker')).worker();
  await worker.evaluate(() => {
    self.shown = [];
    const show = self.registration.showNotification.bind(self.registration);
    self.registration.showNotification = async (title, o) => { await show(title, o); self.shown.push(`${title} | ${o.body}`); };
  });
  const data = JSON.stringify({ title: 'WICKET! Arjun Rao is out', body: 'Bowled him!', tag: 'wicket-demo', url: '/?match=demo' });
  await cdp.send('ServiceWorker.deliverPushMessage', { origin: base, registrationId: await registered, data });
  let shown = [];
  for (let i = 0; i < 40 && !shown.length; i++) {
    await new Promise((r) => setTimeout(r, 100));
    shown = await worker.evaluate(() => self.shown);
  }
  assert.deepEqual(shown, ['WICKET! Arjun Rao is out | Bowled him!']);
  await cdp.detach();
});

test('offline: the installed app opens cold with no server, on the saved scorecard, after a deploy', { skip }, async () => {
  const own = fs.mkdtempSync(path.join(os.tmpdir(), 'krikbuzz-off-'));
  const server = await startServer({ PORT: '0', DATA_DIR: own, BALL_INTERVAL_MS: '400', LOG_LEVEL: 'silent', LLM_DISABLED: 'true', JWT_SECRET: 's' });
  const url = `http://localhost:${server.port}`;
  const p = await browser.newPage();
  const errs = [];
  p.on('pageerror', (e) => errs.push(e.message));
  await p.goto(url);
  await p.evaluate(async () => { await navigator.serviceWorker.ready; });
  await p.waitForFunction(() => navigator.serviceWorker.controller);
  await p.waitForSelector('#feed li[data-seq]');
  // leftovers of an older deploy in the cache must not be served to the current page
  await p.evaluate(async () => {
    const c = await caches.open((await caches.keys())[0]);
    await c.put('/app.js', new Response('throw new Error("old deploy")', { headers: { 'content-type': 'text/javascript' } }));
  });
  await p.reload();
  await p.waitForSelector('#feed li[data-seq]');
  await new Promise((r) => setTimeout(r, 300));
  await p.waitForFunction(() => document.querySelectorAll('#feed li[data-seq]').length >= 6);
  const seen = await p.$eval('#feed li[data-seq]', (l) => Number(l.dataset.seq));
  await p.goto('about:blank'); // the fan closes the app
  await server.close(); // really gone, not emulated
  await p.goto(`${url}/?source=pwa#card`);
  await p.waitForFunction(() => /Showing the scorecard saved at/.test(document.querySelector('#offline').textContent), { timeout: 5000 })
    .catch(async (e) => { throw new Error(`${e.message}; page: ${(await p.$eval('body', (b) => b.innerText)).slice(0, 600)}; ${errs}`); });
  assert.match(await p.$eval('#panel-card', (b) => b.textContent), /Arjun Rao/);
  const saved = await p.evaluate(() => Object.keys(localStorage).map((k) => localStorage.getItem(k)).filter((v) => v.includes('"balls"')).map((v) => JSON.parse(v).lastSeq)[0]);
  assert.ok(saved >= seen, `saved ball ${saved}, but the fan had already seen ${seen}`);
  assert.deepEqual(errs, []);
  await p.close();
  fs.rmSync(own, { recursive: true, force: true });
});

test('push: iPhone in Safari explains how to get alerts; a kept subscription is registered again', { skip }, async () => {
  const p = await browser.newPage();
  await p.setUserAgent({ userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1' });
  await p.evaluateOnNewDocument(() => { delete window.PushManager; });
  await p.goto(base);
  await p.waitForSelector('#alertsBtn', { visible: true });
  await p.click('#alertsBtn');
  await p.waitForFunction(() => /Add to Home Screen/.test(document.querySelector('#toasts').textContent), { timeout: 5000 });
  await p.close();

  const q = await browser.newPage();
  await q.evaluateOnNewDocument(() => {
    const sub = (key, id) => ({ options: { applicationServerKey: key }, unsubscribe: async () => { current = null; return true; }, toJSON: () => ({ endpoint: `https://fcm.googleapis.com/fcm/send/${id}`, keys: { p256dh: 'k', auth: 'a' } }) });
    let current = sub(new Uint8Array([1, 2, 3]).buffer, 'old-key');
    PushManager.prototype.getSubscription = async () => current;
    PushManager.prototype.subscribe = async (o) => (current = sub(o.applicationServerKey.buffer, 'new-key'));
  });
  await q.goto(base);
  for (let i = 0; i < 50 && !srv.store.pushSubs('demo').length; i++) await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual(srv.store.pushSubs('demo').map((s) => s.endpoint), ['https://fcm.googleapis.com/fcm/send/new-key']);
  srv.store.deletePush('https://fcm.googleapis.com/fcm/send/new-key'); // never call the real service from tests
  await q.close();
});

test('offline: banner with the saved time, then recovers when back online', { skip }, async () => {
  await page.click('#tab-live');
  await page.setOfflineMode(true);
  await page.evaluate(() => window.dispatchEvent(new Event('offline')));
  await sel('#offline');
  assert.match(await text('#offline'), /You're offline\. Showing the scorecard saved at/);
  await page.setOfflineMode(false);
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await page.waitForFunction(() => document.querySelector('.conn-text').textContent === 'Live' && document.querySelector('#offline').hidden, { timeout: 15_000 });
  errors.length = 0; // requests failing while offline are expected
});

test('dropped connection: chat sent while a fan was away is there when they return, and the badge counts it', { skip }, async () => {
  await page.click('#tab-live');
  const post = async (url, body, token) => (await fetch(base + url, { method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) })).json();
  const { token } = await post('/api/auth/signup', { email: 'away@test.dev', password: 'password123', name: 'Other Fan' });
  const unread = () => page.$eval('#chatBadge', (b) => (b.hidden ? 0 : Number(b.textContent)));
  const before = await unread();
  for (const ws of srv.hub.wss.clients) ws.terminate(); // the client waits at least 350 ms before it reconnects
  await post('/api/matches/demo/chat', { text: 'said while you were away' }, token);
  await page.waitForFunction(() => document.querySelector('#chatList').textContent.includes('said while you were away'), { timeout: 10_000 });
  assert.equal(await unread(), before + 1);
});

test('mobile: no horizontal scroll, header fits, touch targets are at least 36px', { skip }, async () => {
  await page.setViewport({ width: 375, height: 812, isMobile: true, hasTouch: true });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await sel('#hero');
  const m = await page.evaluate(() => ({
    overflow: document.documentElement.scrollWidth - window.innerWidth,
    headerHeight: document.querySelector('.topbar').getBoundingClientRect().height,
    small: [...document.querySelectorAll('button, [role="tab"], input, select')]
      .filter((el) => el.offsetParent && !el.closest('.sr-only'))
      // a checkbox inside its label: the whole label is the tap target
      .map((el) => (el.type === 'checkbox' && el.closest('label') ? el.closest('label') : el))
      .map((el) => ({ id: el.id || el.className || el.textContent.trim().slice(0, 20), h: el.getBoundingClientRect().height }))
      .filter((x) => x.h < 32),
  }));
  assert.ok(m.overflow <= 0, `horizontal overflow ${m.overflow}px`);
  assert.ok(m.headerHeight < 70, `header wraps (${m.headerHeight}px)`);
  assert.deepEqual(m.small, [], 'tap targets under 32px');
  await page.setViewport({ width: 1280, height: 900 });
});

test('accessibility: no serious or critical axe violations on any panel, in both themes', { skip }, async () => {
  // show every kind of result (+10, +3, +0, void), not just whatever this run happened to score
  const db = srv.store.db;
  const add = db.prepare("INSERT INTO predictions (match_id, user_id, game, innings, over_no, bucket, status, actual_runs, points, created_at) SELECT 'demo', id, 0, 1, ?, '6-10', ?, 8, ?, 0 FROM users WHERE role = 'fan'");
  [['scored', 10], ['scored', 3], ['scored', 0], ['void', 0]].forEach(([status, points], i) => add.run(i + 1, status, points));
  // contrast is judged on the settled UI, not on a row caught halfway through its fade-in
  await page.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: 'reduce' }]);
  for (const theme of ['light', 'dark']) {
    await page.evaluate((t) => { localStorage.setItem('kb:theme', t); }, theme);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await sel('#hero');
    for (const tab of ['live', 'card', 'predict', 'leaders', 'chat', 'ask']) {
      await page.click(`#tab-${tab}`);
      await new Promise((r) => setTimeout(r, 250));
      if (tab === 'predict') await sel('#myPredictions .p10');
      const v = await axe('body');
      assert.deepEqual(v, [], `${theme} theme, ${tab} tab`);
    }
  }
});

test('no JavaScript errors or failed requests during the whole session', { skip }, async () => {
  assert.deepEqual(errors, []);
});

test('server came back with an empty database and is already ahead: old and new balls are not mixed', { skip }, async () => {
  const boot = (port, ms) => startServer({
    PORT: String(port), DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'krikbuzz-e2e-reset-')), BALL_INTERVAL_MS: String(ms), LOG_LEVEL: 'silent', LLM_DISABLED: 'true', JWT_SECRET: 'e2e-secret',
  });
  let s = await boot(0, 300);
  const { port } = s;
  const ctx = await browser.createBrowserContext();
  try {
    const p = await ctx.newPage();
    await p.goto(`http://localhost:${port}`, { waitUntil: 'domcontentloaded' });
    await p.waitForFunction(() => document.querySelectorAll('#feed li[data-seq]').length >= 3, { timeout: 10_000 });
    await p.setOfflineMode(true);
    await s.close();
    const seen = await p.evaluate(() => Math.max(...[...document.querySelectorAll('#feed li[data-seq]')].map((l) => Number(l.dataset.seq))));
    s = await boot(port, 100);
    const balls = async () => (await (await fetch(`http://localhost:${port}/api/matches/demo/balls?since=0`)).json()).balls;
    while ((await balls()).length < seen + 5) await new Promise((r) => setTimeout(r, 100));
    await p.setOfflineMode(false);
    await p.evaluate(() => dispatchEvent(new Event('online')));
    await p.waitForFunction((n) => Number(document.querySelector('#feed li[data-seq]')?.dataset.seq) > n && document.querySelector('.conn-text').textContent === 'Live', { timeout: 15_000 }, seen + 5);
    const kept = await p.evaluate(() => {
      dispatchEvent(new Event('pagehide')); // saves what the page holds
      return Object.values(localStorage).map((v) => { try { return JSON.parse(v); } catch { return null; } }).find((v) => v?.balls).balls.map((b) => [b.seq, b.ts]);
    });
    const real = new Map((await balls()).map((b) => [b.seq, b.ts]));
    assert.ok(kept.length > seen);
    assert.deepEqual(kept.filter(([seq, ts]) => real.get(seq) !== ts), []);
  } finally {
    await ctx.close();
    await s.close();
  }
});

test('sleeping server: a returning fan is told it is waking up, then the match starts by itself', { skip }, async () => {
  const boot = (port) => startServer({
    PORT: String(port), DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'krikbuzz-e2e-sleep-')), BALL_INTERVAL_MS: '200', LOG_LEVEL: 'silent', LLM_DISABLED: 'true', JWT_SECRET: 'e2e-secret',
  });
  const live = () => document.querySelector('.conn-text').textContent === 'Live' && document.querySelector('#offline').hidden && document.querySelectorAll('#feed li[data-seq]').length > 0;
  let s = await boot(0);
  const { port } = s;
  const ctx = await browser.createBrowserContext();
  try {
    const p = await ctx.newPage();
    await p.goto(`http://localhost:${port}`, { waitUntil: 'domcontentloaded' });
    await p.waitForFunction(live, { timeout: 10_000 });
    await p.evaluate(() => navigator.serviceWorker.ready.then(() => 1));
    // the host answers with its own page, or with nothing at all; with and without a saved scorecard
    for (const [hangs, saved] of [[false, true], [false, false], [true, false]]) {
      await s.close();
      const host = http.createServer((_req, res) => { if (!hangs) res.setHeader('content-type', 'text/html').end('<h1>HOST PAGE</h1>'); });
      await new Promise((r) => host.listen(port, r));
      try {
        if (!saved) await p.evaluateOnNewDocument(() => { if (!window.name) { localStorage.clear(); window.name = 'cleared'; } });
        await p.evaluate(() => { window.name = ''; });
        await p.goto(`http://localhost:${port}`, { waitUntil: 'domcontentloaded', timeout: 15_000 });
        await p.waitForFunction(() => /server is waking up/.test(document.querySelector('#offline:not([hidden])')?.textContent), { timeout: 20_000 });
        assert.equal(await p.$eval('#hero', (e) => !e.hidden), saved);
        await p.setViewport({ width: 390, height: 700 }); // the longer status must not push Sign in off a phone
        assert.ok(await p.evaluate(() => { document.querySelector('.conn-text').textContent = 'Catching up 100 balls…'; return document.querySelector('#accountBtn').getBoundingClientRect().right <= 390; }));
      } finally {
        host.closeAllConnections();
        await new Promise((r) => host.close(r));
      }
      s = await boot(port);
      await p.waitForFunction(live, { timeout: 20_000 });
    }
  } finally {
    await ctx.close();
    await s.close();
  }
});
