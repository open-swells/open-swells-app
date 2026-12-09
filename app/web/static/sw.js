/* OpenSwells service worker.
 *
 * Deliberately conservative: forecasts change every few hours, so nothing
 * here may leave someone looking at an old forecast. It handles only:
 *   - hashed bundles under /assets/dist/assets/: cache-first (immutable);
 *   - the Favorites page, the signed-out Favorites outlook and the last few
 *     spot pages: stale-while-revalidate, but a cached copy is served first
 *     only while it is fresh (see MAX_AGE); past that the network wins and
 *     the cache is just an offline fallback.
 * Every other request, including /api/* (analytics at /api/e, favorites,
 * auth), /__/auth, and anything carrying an Authorization header, goes
 * straight to the network untouched.
 *
 * The server stamps VERSION per deploy, so a deploy installs a new worker
 * and activation deletes every older cache.
 */
const VERSION = '__OPENSWELLS_SW_VERSION__';
const PREFIX = 'openswells-';
const ASSET_CACHE = `${PREFIX}assets-${VERSION}`;
const PAGE_CACHE = `${PREFIX}pages-${VERSION}`;
const SPOT_CACHE = `${PREFIX}spots-${VERSION}`;
const STAMP = 'x-openswells-cached-at';

const MAX_SPOT_PAGES = 5;
const MAX_PAGE_ENTRIES = 6;
const MAX_AGE = {
  shell: 24 * 60 * 60 * 1000, // the Favorites app shell (no forecast data in it)
  forecast: 60 * 60 * 1000, // spot pages and the Favorites outlook
};

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keep = new Set([ASSET_CACHE, PAGE_CACHE, SPOT_CACHE]);
      const names = await caches.keys();
      await Promise.all(names.filter((n) => n.startsWith(PREFIX) && !keep.has(n)).map((n) => caches.delete(n)));
      await self.clients.claim();
    })(),
  );
});

function strategyFor(request) {
  if (request.method !== 'GET') return null;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return null;
  if (request.headers.has('Authorization')) return null;
  const path = url.pathname;
  if (path.startsWith('/api/') || path.startsWith('/__/')) return null;
  if (path.startsWith('/assets/dist/assets/')) return { kind: 'immutable' };
  if (path === '/favorites' || path === '/favorites/search') {
    return { kind: 'swr', cache: PAGE_CACHE, limit: MAX_PAGE_ENTRIES, maxAge: MAX_AGE.shell };
  }
  if (path === '/forecast-summary/guest') {
    return { kind: 'swr', cache: PAGE_CACHE, limit: MAX_PAGE_ENTRIES, maxAge: MAX_AGE.forecast };
  }
  if (request.mode === 'navigate' && /^\/surf-spots\/[^/]+$/.test(path)) {
    return { kind: 'swr', cache: SPOT_CACHE, limit: MAX_SPOT_PAGES, maxAge: MAX_AGE.forecast };
  }
  return null;
}

function cacheable(response) {
  if (!response || !response.ok || response.type !== 'basic' || response.redirected) return false;
  const cc = response.headers.get('Cache-Control') || '';
  return !/no-store/i.test(cc);
}

async function stamped(response) {
  const headers = new Headers(response.headers);
  headers.set(STAMP, String(Date.now()));
  const body = await response.blob();
  return new Response(body, { status: response.status, statusText: response.statusText, headers });
}

async function store(cacheName, request, response, limit) {
  const cache = await caches.open(cacheName);
  // Re-insert so keys() stays in least-recently-stored order.
  await cache.delete(request);
  await cache.put(request, await stamped(response));
  if (limit) {
    const keys = await cache.keys();
    await Promise.all(keys.slice(0, Math.max(0, keys.length - limit)).map((k) => cache.delete(k)));
  }
}

async function cacheFirst(event) {
  const cache = await caches.open(ASSET_CACHE);
  const hit = await cache.match(event.request);
  if (hit) return hit;
  const response = await fetch(event.request);
  if (cacheable(response)) event.waitUntil(cache.put(event.request, response.clone()));
  return response;
}

async function staleWhileRevalidate(event, strategy) {
  const cache = await caches.open(strategy.cache);
  const cached = await cache.match(event.request);
  const network = fetch(event.request).then(async (response) => {
    if (cacheable(response)) await store(strategy.cache, event.request, response.clone(), strategy.limit);
    return response;
  });

  if (cached) {
    const age = Date.now() - Number(cached.headers.get(STAMP) || 0);
    if (age >= 0 && age < strategy.maxAge) {
      // Fresh enough: answer now, refresh for next time.
      event.waitUntil(network.catch(() => {}));
      return cached;
    }
    // Too old to show first: the network wins, the cache covers offline.
    try {
      return await network;
    } catch (err) {
      return cached;
    }
  }
  return network;
}

self.addEventListener('fetch', (event) => {
  const strategy = strategyFor(event.request);
  if (!strategy) return;
  if (strategy.kind === 'immutable') event.respondWith(cacheFirst(event));
  else event.respondWith(staleWhileRevalidate(event, strategy));
});
