// scripts/build.mjs fills in these two values, so every deploy gets a new cache.
const VERSION = '__VERSION__';
const FILES = { '__FILE__': '__FINGERPRINT__' };
const LIST = '/fingerprints'; // Kept beside the files, so the next version knows which ones changed.

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(VERSION);
    const kept = await unchanged();
    const wanted = [];
    for (const file of Object.keys(FILES)) {
      const copy = await kept(file);
      if (copy) await cache.put(file, copy); else wanted.push(new Request(file, { cache: 'reload' }));
    }
    await cache.addAll(wanted);
    await cache.put(LIST, new Response(JSON.stringify(FILES)));
  })());
});

/** Finds files the version before this one already downloaded, so an update only fetches what changed. */
async function unchanged() {
  const older = [];
  for (const key of await caches.keys()) {
    if (key === VERSION) continue;
    const cache = await caches.open(key);
    const list = await (await cache.match(LIST))?.json();
    if (list) older.push({ cache, list });
  }
  return async file => {
    for (const { cache, list } of older) if (list[file] === FILES[file]) return cache.match(file);
    return null;
  };
}

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    for (const key of await caches.keys()) if (key !== VERSION) await caches.delete(key);
    await self.clients.claim();
  })());
});

// The page asks for this when the reader taps "Update".
self.addEventListener('message', event => {
  if (event.data === 'activate') self.skipWaiting();
});

self.addEventListener('fetch', event => {
  const { request } = event;
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== location.origin || url.pathname.startsWith('/api/')) return;
  event.respondWith((async () => {
    const cache = await caches.open(VERSION);
    return (await cache.match(request, { ignoreSearch: true })) || fetch(request);
  })());
});
