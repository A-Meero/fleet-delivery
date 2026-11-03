'use strict';
// Caches the application shell only. API calls are never cached; offline data lives in IndexedDB.
const CACHE = 'fd-shell-v4';
const SHELL = ['/', '/style.css', '/lib.js', '/site.js', '/admin.js', '/main.js', '/vendor/jsQR.js', '/manifest.webmanifest', '/icon.svg'];
self.addEventListener('install', (e) => { e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting())); });
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', (e) => {
  const req = e.request, url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== location.origin || url.pathname.startsWith('/api/') || url.pathname === '/health') return;
  const key = req.mode === 'navigate' ? '/' : req;          // SPA: every navigation uses the cached shell when offline
  e.respondWith(fetch(req).then((r) => { if (r.ok) { const copy = r.clone(); caches.open(CACHE).then((c) => c.put(key, copy)); } return r; })
    .catch(() => caches.match(key).then((m) => m || Response.error())));
});
