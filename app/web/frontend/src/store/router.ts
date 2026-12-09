import { createSignal } from 'solid-js';
import type { AppView } from '../types';
import { track } from '../lib/track';

export interface RouteState {
  view: AppView;
  favoritesSearchOpen: boolean;
  pathname: string;
  search: string;
}

export function parseRoute(pathname: string, search = ''): RouteState {
  if (pathname === '/favorites/search') {
    return { view: 'favorites', favoritesSearchOpen: true, pathname, search };
  }
  if (pathname === '/favorites' || pathname.startsWith('/favorites/')) {
    return { view: 'favorites', favoritesSearchOpen: false, pathname, search };
  }
  return { view: 'map', favoritesSearchOpen: false, pathname: '/map', search };
}

const initialPath = typeof window !== 'undefined' ? window.location.pathname : '/map';
const initialSearch = typeof window !== 'undefined' ? window.location.search : '';

const [route, setRoute] = createSignal<RouteState>(parseRoute(initialPath, initialSearch));

function syncTitle(state: RouteState) {
  if (typeof document === 'undefined') return;
  document.title =
    state.view === 'favorites'
      ? 'Favorites · OpenSwells'
      : 'Interactive Surf Forecast Map | OpenSwells';
}

export function navigate(to: string, opts: { replace?: boolean } = {}) {
  if (typeof window === 'undefined') return;
  const url = new URL(to, window.location.origin);
  const current = window.location.pathname + window.location.search;
  const next = url.pathname + url.search;
  if (current !== next) {
    if (opts.replace) {
      window.history.replaceState({}, '', next);
    } else {
      window.history.pushState({}, '', next);
    }
    // In-app view changes (map <-> favorites) are page views too; events.js
    // only sees the first load. Query-only changes (?spot=…) are not.
    if (current.split('?')[0] !== url.pathname) track('page_view', { via: 'app' });
  }
  const parsed = parseRoute(url.pathname, url.search);
  setRoute(parsed);
  syncTitle(parsed);
}

let routerBound = false;
export function initRouter() {
  if (routerBound || typeof window === 'undefined') return;
  routerBound = true;
  window.addEventListener('popstate', () => {
    const parsed = parseRoute(window.location.pathname, window.location.search);
    setRoute(parsed);
    syncTitle(parsed);
  });
}

export { route };
