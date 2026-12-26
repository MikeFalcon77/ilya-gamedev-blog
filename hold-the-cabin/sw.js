// Service worker for the installable build (registered from src/pwa.ts, production only).
// Bump VERSION to drop everything cached by earlier releases.
const VERSION = 'v6';
const PREFIX = 'avariynaya-smena-';
const CACHE = PREFIX + VERSION;

const INDEX = './';
const SHELL = [
  './index.html',
  './manifest.webmanifest',
  './icons/icon.svg',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-maskable-512.png',
  './icons/apple-touch-icon.png',
];

const cacheable = (response) => response.ok && response.type === 'basic';

// A redirected response may not answer a navigation, so store a clean copy.
async function putPage(cache, key, response) {
  const { status, statusText, headers } = response;
  await cache.put(key, new Response(await response.blob(), { status, statusText, headers }));
}

async function precache() {
  const cache = await caches.open(CACHE);
  const page = await fetch(INDEX, { cache: 'reload' });
  if (!cacheable(page)) throw new Error('App shell unavailable: ' + page.status);
  const html = await page.clone().text();
  await putPage(cache, INDEX, page);

  // The first visit loads the hashed bundles before this worker is in control,
  // so pick them out of index.html to make the game work offline right away.
  const base = new URL(INDEX, self.location);
  const urls = new Set(SHELL.map((path) => new URL(path, base).href));
  for (const [, ref] of html.matchAll(/<(?:script|link)\b[^>]*?\s(?:src|href)="([^"]+)"/g)) {
    const url = new URL(ref, base);
    if (url.origin === base.origin && !url.pathname.includes('/api/')) urls.add(url.href);
  }

  // One missing optional file must not block installation.
  await Promise.allSettled(
    [...urls].map(async (url) => {
      const response = await fetch(url, { cache: 'no-cache' });
      if (!cacheable(response)) return;
      if (url.endsWith('.html')) await putPage(cache, url, response);
      else await cache.put(url, response);
    }),
  );
}

async function cleanUp() {
  const names = await caches.keys();
  await Promise.all(
    names.filter((name) => name.startsWith(PREFIX) && name !== CACHE).map((name) => caches.delete(name)),
  );
  await self.clients.claim();
}

async function fromNetworkFirst(event) {
  const cache = await caches.open(CACHE);
  try {
    const response = await fetch(event.request);
    if (cacheable(response)) event.waitUntil(putPage(cache, event.request, response.clone()));
    return response;
  } catch (error) {
    const cached = (await cache.match(event.request, { ignoreSearch: true })) ?? (await cache.match(INDEX));
    if (cached) return cached;
    throw error;
  }
}

async function fetchAndStore(cache, request) {
  const response = await fetch(request);
  if (cacheable(response) && response.status === 200) await cache.put(request, response.clone());
  return response;
}

async function fromCacheFirst(event) {
  const cache = await caches.open(CACHE);
  const cached = await cache.match(event.request, { ignoreVary: true });
  if (!cached) return fetchAndStore(cache, event.request);
  // Hashed bundles never change; everything else is refreshed in the background.
  if (!new URL(event.request.url).pathname.includes('/assets/')) {
    event.waitUntil(fetchAndStore(cache, event.request).catch(() => undefined));
  }
  return cached;
}

self.addEventListener('install', (event) => {
  event.waitUntil(precache().then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(cleanUp());
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET' || request.headers.has('range')) return;
  const { origin, pathname } = new URL(request.url);
  if (origin !== self.location.origin) return;
  // The score table must always come from the server.
  if (pathname.includes('/api/')) return;
  event.respondWith(request.mode === 'navigate' ? fromNetworkFirst(event) : fromCacheFirst(event));
});
