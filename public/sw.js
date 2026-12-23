// Krikbuzz Live service worker: offline app shell, and wicket push notifications.
const VERSION = 'kb-v4';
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
  // app shell: network first (fresh after every deploy), cached copy when offline. Every page is
  // the same document, so it has one entry; assets match their exact ?v= first, so an offline
  // page never runs a script from an older deploy.
  const page = e.request.mode === 'navigate';
  const key = page ? '/' : e.request;
  e.respondWith(fetch(e.request).then((res) => {
    if (res.ok) { const copy = res.clone(); caches.open(VERSION).then((c) => c.put(key, copy)); }
    return res;
  }).catch(async () => (await caches.match(key)) || (await caches.match(key, { ignoreSearch: true })) || Response.error()));
});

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
