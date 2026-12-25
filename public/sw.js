// Krikbuzz Live service worker: offline app shell, and wicket push notifications.
const VERSION = 'kb-v5';
const SHELL = ['/', '/index.html', '/styles.css', '/app.js', '/shared/scoreboard.js', '/manifest.webmanifest', '/icons/icon.svg', '/icons/icon-192.png'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(VERSION).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== VERSION).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin || url.pathname.startsWith('/ws')) return;
  // never answer for the API: the page keeps its own scorecard with the time it was saved, and must
  // know that it is offline to say so
  if (url.pathname.startsWith('/api/')) return;
  // Every page is the same document, so it has one entry.
  e.respondWith(shell(e.request, e.request.mode === 'navigate' ? '/' : e.request, url.searchParams.has('v')));
});

// App shell: network first (fresh after every deploy), our copy when offline or when the server takes
// over 4 s. On a free host that is a server waking up: the page then opens at once and says so. The host
// may also answer for a sleeping server with a page of its own, which must not be kept as ours.
let slowUntil = 0; // once one file has timed out, the others need not wait as well
async function shell(request, key, versioned) {
  const exact = await caches.match(key);
  if (exact && versioned) return exact; // ?v= is a hash of the content, so this copy cannot be stale
  const copy = exact || await caches.match(key, { ignoreSearch: true });
  const network = fetch(request).then((res) => {
    const ours = res.headers.has('x-krikbuzz');
    if (ours) slowUntil = 0;
    if (res.ok && ours) { const c = res.clone(); caches.open(VERSION).then((cache) => cache.put(key, c)); }
    return ours || !copy ? res : copy;
  });
  if (!copy) return network.catch(() => Response.error());
  const giveUp = new Promise((r) => {
    const t = setTimeout(() => { slowUntil = Date.now() + 30_000; r(copy); }, Date.now() < slowUntil ? 0 : 4000);
    network.then(() => clearTimeout(t), () => clearTimeout(t));
  });
  return Promise.race([network.catch(() => copy), giveUp]);
}

self.addEventListener('push', (e) => {
  let data = {};
  try { data = e.data.json(); } catch { data = { title: 'Krikbuzz Live', body: e.data?.text() }; }
  e.waitUntil(self.registration.showNotification(data.title || 'Krikbuzz Live', {
    body: data.body, tag: data.tag, renotify: !!data.tag, icon: '/icons/icon-192.png', badge: '/icons/icon-192.png', data: { url: data.url || '/' },
  }));
});
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  e.waitUntil(self.clients.matchAll({ type: 'window' }).then((list) => {
    const open = list.find((c) => 'focus' in c);
    return open ? open.focus() : self.clients.openWindow(e.notification.data.url);
  }));
});
