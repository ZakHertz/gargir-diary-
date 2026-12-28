/* Service worker: cache the app shell so the journal opens offline.
 * Journal data itself lives in localStorage + Drive, never in this cache.
 * Bump CACHE_VERSION whenever shell files change. */
const CACHE_VERSION = 'zyj-shell-v1';
const SHELL = [
  '.',
  'index.html',
  'style.css',
  'logic.js',
  'app.js',
  'manifest.json',
  'icons/icon.svg',
  'icons/icon.svg',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_VERSION)
      .then((cache) => cache.addAll(SHELL))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        keys.filter((k) => k !== CACHE_VERSION).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  // Never intercept Google APIs / OAuth — data always goes to the network.
  if (url.origin !== self.location.origin) return;
  if (event.request.method !== 'GET') return;

  // Network-first for the shell (fresh code when online), cache fallback
  // offline. This avoids being stuck on a stale app version.
  event.respondWith(
    fetch(event.request)
      .then((res) => {
        const copy = res.clone();
        caches.open(CACHE_VERSION).then((cache) => cache.put(event.request, copy));
        return res;
      })
      .catch(() => caches.match(event.request, { ignoreSearch: true })
        .then((hit) => hit || caches.match('index.html')))
  );
});
