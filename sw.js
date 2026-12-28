/* Service worker: cache the app shell so the journal opens offline.
 * Journal data itself lives in localStorage + Drive, never in this cache.
 *
 * Update policy (Zak must actually receive fixes on refresh):
 * network-first with HTTP-cache revalidation for the shell, so a plain
 * refresh always runs the newest code when online; the cache is only an
 * offline fallback. skipWaiting + clients.claim make a new worker take
 * over immediately, and app.js reloads once when that happens.
 * Bump CACHE_VERSION whenever shell files change. */
const CACHE_VERSION = 'zyj-shell-v14';
const SHELL = [
  '.',
  'index.html',
  'style.css',
  'logic.js',
  'app.js',
  'manifest.json',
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

  event.respondWith(
    // 'no-cache' revalidates with the server instead of trusting the
    // HTTP cache (GitHub Pages serves max-age=600) — stale code was a
    // real suspect when fixes "didn't show up" on the phone.
    fetch(event.request, { cache: 'no-cache' })
      .then((res) => {
        const copy = res.clone();
        caches.open(CACHE_VERSION).then((cache) => cache.put(event.request, copy));
        return res;
      })
      .catch(() => caches.match(event.request, { ignoreSearch: true })
        .then((hit) => hit || caches.match('index.html')))
  );
});
