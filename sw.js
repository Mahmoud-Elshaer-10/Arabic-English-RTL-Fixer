'use strict';

// Network first, cache as a fallback: the app always gets the newest files when
// online and still opens offline. Bump CACHE when the precache file list changes.
const CACHE = 'rtl-markdown-v3';
const FILES = [
  './',
  'index.html',
  'app.css',
  'app.js',
  'manifest.webmanifest',
  'vendor/marked.umd.js',
  'vendor/purify.min.js',
  'engine/detect.js',
  'engine/policy.js',
  'engine/dom.js',
  'engine/apply.js',
  'icons/icon-192.png',
  'icons/icon-512.png',
  'icons/icon-maskable-512.png',
  'icons/apple-touch-icon.png',
];

self.addEventListener('install', (event) => {
  // no-cache revalidates against GitHub Pages (which sends max-age=600) instead
  // of storing a stale copy from the browser's HTTP cache.
  const requests = FILES.map((file) => new Request(file, { cache: 'no-cache' }));
  event.waitUntil(
    caches.open(CACHE).then((cache) => cache.addAll(requests)).then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key))),
    ).then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET' || new URL(request.url).origin !== location.origin) return;
  event.respondWith(
    // Revalidate with the server rather than serving a stale 10-minute HTTP cache
    // entry; still falls back to Cache Storage when offline.
    fetch(request, { cache: 'no-cache' })
      .then((response) => {
        if (response.ok) {
          const copy = response.clone();
          caches.open(CACHE).then((cache) => cache.put(request, copy));
        }
        return response;
      })
      .catch(async () => {
        const cached = await caches.match(request, { ignoreSearch: true });
        if (cached) return cached;
        // Navigation fallback: open the cached app shell when offline.
        if (request.mode === 'navigate') {
          return caches.match('./', { ignoreSearch: true }) || caches.match('index.html', { ignoreSearch: true });
        }
      }),
  );
});
