/* Aura - service worker
   The shell is cached so the player opens instantly and works offline. Media
   files are never cached here: they live in IndexedDB (picked files) or on the
   device (APK), so caching them again would double the storage. */
var VERSION = 'aura-3.4.3';
var SHELL = ['./', './index.html', './manifest.webmanifest', './aura-1.js', './aura-2.js', './feed.json', './aura-player.html', './icon.svg', './icon-192.png', './icon-512.png'];

self.addEventListener('install', function (e) {
  e.waitUntil(caches.open(VERSION).then(function (c) {
    return Promise.all(SHELL.map(function (u) { return c.add(new Request(u, { cache: 'reload' })).catch(function () {}); }));
  }).then(function () { return self.skipWaiting(); }));
});

self.addEventListener('activate', function (e) {
  e.waitUntil(caches.keys().then(function (keys) {
    return Promise.all(keys.filter(function (k) { return k !== VERSION; }).map(function (k) { return caches.delete(k); }));
  }).then(function () { return self.clients.claim(); }));
});

self.addEventListener('fetch', function (e) {
  var req = e.request;
  if (req.method !== 'GET') return;
  var url;
  try { url = new URL(req.url); } catch (x) { return; }
  if (url.origin !== location.origin) return;

  /* the owner feed must be fresh: network first, cached copy only when offline */
  if (/\/feed\.json$/.test(url.pathname)) {
    e.respondWith(fetch(req).catch(function () { return caches.match(req, { ignoreSearch: true }); }));
    return;
  }
  /* Media is intentionally not cached here. Local files already live in
     IndexedDB, while published videos can be large and change independently. */
  if (/\/(?:media|audio|video)\//i.test(url.pathname)) return;
  /* network first for everything, bypassing the browser's HTTP cache, so a phone
     never keeps an old build. The cached copy is only used when offline. */
  e.respondWith(fetch(req, { cache: 'no-cache' }).then(function (res) {
    if (res && res.ok) { var copy = res.clone(); caches.open(VERSION).then(function (c) { c.put(req, copy); }); }
    return res;
  }).catch(function () {
    return caches.match(req, { ignoreSearch: true }).then(function (hit) { return hit || (req.mode === 'navigate' ? caches.match('./index.html') : undefined); });
  }));
});
