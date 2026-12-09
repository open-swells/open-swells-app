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
// Hashed Vite bundles under /assets/dist/assets/ are immutable by content hash.
// Keeping one shared asset cache across deploys (capped to recent bundles)
// prevents a cached pre-deploy /favorites shell from 404ing its JS/CSS when a
// new worker activates via skipWaiting().
const ASSET_CACHE = `${PREFIX}assets`;
// The app shell gets its own cache so outlook entries (one per list,
// model and time zone) can never evict the home-screen start page.
const SHELL_CACHE = `${PREFIX}shell-${VERSION}`;
const SUMMARY_CACHE = `${PREFIX}summary-${VERSION}`;
const SPOT_CACHE = `${PREFIX}spots-${VERSION}`;
const STAMP = 'x-openswells-cached-at';

const MAX_ASSET_ENTRIES = 12;
const MAX_SPOT_PAGES = 5;
const MAX_SHELL_ENTRIES = 4;
const MAX_SUMMARY_ENTRIES = 4;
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
      const keep = new Set([ASSET_CACHE, SHELL_CACHE, SUMMARY_CACHE, SPOT_CACHE]);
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
    return { kind: 'swr', cache: SHELL_CACHE, limit: MAX_SHELL_ENTRIES, maxAge: MAX_AGE.shell };
  }
  if (path === '/forecast-summary/guest') {
    return { kind: 'swr', cache: SUMMARY_CACHE, limit: MAX_SUMMARY_ENTRIES, maxAge: MAX_AGE.forecast };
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

// Cache Storage can fail (quota, restricted modes). A failure there must
// never turn a good network response into an error or a stale page, so
// reads fall back to the network and writes happen off the response path.
async function cachedMatch(cacheName, request) {
  try {
    return await (await caches.open(cacheName)).match(request);
  } catch (err) {
    return undefined;
  }
}

async function storeAsset(request, response) {
  const cache = await caches.open(ASSET_CACHE);
  await cache.delete(request);
  await cache.put(request, response);
  const keys = await cache.keys();
  await Promise.all(keys.slice(0, Math.max(0, keys.length - MAX_ASSET_ENTRIES)).map((k) => cache.delete(k)));
}

async function cacheFirst(event) {
  const hit = await cachedMatch(ASSET_CACHE, event.request);
  if (hit) return hit;
  const response = await fetch(event.request);
  if (cacheable(response)) {
    const copy = response.clone();
    event.waitUntil(storeAsset(event.request, copy).catch(() => {}));
  }
  return response;
}

async function staleWhileRevalidate(event, strategy) {
  const cached = await cachedMatch(strategy.cache, event.request);
  const network = fetch(event.request).then((response) => {
    if (cacheable(response)) {
      event.waitUntil(store(strategy.cache, event.request, response.clone(), strategy.limit).catch(() => {}));
    }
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
