import { batch, createSignal } from 'solid-js';
import type {
  BuoyItem,
  ForecastModelInfo,
  FirebaseUser,
  MapFocusTarget,
  ModalForecastState,
  SearchMatch,
  SpotItem,
  UnitSystem,
} from '../types';
import { navigate } from './router';
import { track } from '../lib/track';
import { foldText } from '../lib/search';
import {
  GUEST_FAVORITES_KEY,
  favoriteKey,
  forgetGuestFavorites,
  guestFavoriteCount,
  guestSummaryQuery,
  normalizeFavoriteOrder,
  readGuestFavorites,
  withGuestFavorite,
  withGuestFavoriteOrder,
  writeGuestFavorites,
  type FavoriteKey,
  type FavoriteKind,
} from '../lib/guestFavorites';

// --- Auth ---
const [user, setUser] = createSignal<FirebaseUser | null>(null);
const [authReady, setAuthReady] = createSignal(false);
const [signInModalOpen, setSignInModalOpen] = createSignal(false);

const authEnabled = () => window.__OPENSWELLS_CONFIG__?.authEnabled ?? true;

// --- Units ---
const initialUnit = (): UnitSystem =>
  typeof window !== 'undefined' && window.Units ? window.Units.system : 'imperial';
const [unitSystem, setUnitSystemSignal] = createSignal<UnitSystem>(initialUnit());

function setUnits(next: UnitSystem) {
  if (window.Units) {
    window.Units.set(next);
  }
  setUnitSystemSignal(next);
}

// --- Shared Catalog (Buoys + Spots) ---
const [buoys, setBuoys] = createSignal<BuoyItem[]>([]);
const [spots, setSpots] = createSignal<SpotItem[]>([]);
const [catalogLoaded, setCatalogLoaded] = createSignal(false);
const [catalogError, setCatalogError] = createSignal(false);

let catalogPromise: Promise<void> | null = null;

function loadCatalog(): Promise<void> {
  if (catalogLoaded()) return Promise.resolve();
  if (catalogPromise) return catalogPromise;
  setCatalogError(false);
  catalogPromise = Promise.all([fetch('/api/buoys'), fetch('/api/spots')])
    .then(async ([buoyRes, spotRes]) => {
      if (!buoyRes.ok || !spotRes.ok) throw new Error('Directory request failed');
      const [buoyJson, spotJson] = await Promise.all([
        buoyRes.json() as Promise<BuoyItem[]>,
        spotRes.json() as Promise<SpotItem[]>,
      ]);
      setBuoys(buoyJson || []);
      setSpots(spotJson || []);
      setCatalogLoaded(true);
    })
    .catch((err) => {
      console.error('Failed to load catalog:', err);
      setCatalogError(true);
      catalogPromise = null;
    });
  return catalogPromise;
}

export function buildSearchDirectory(buoyList: BuoyItem[], spotList: SpotItem[]): SearchMatch[] {
  return [
    ...buoyList.map((b) => ({
      type: 'buoy' as const,
      id: b.stationId,
      name: b.name,
      meta: b.stationId,
      longitude: b.longitude,
      latitude: b.latitude,
      key: foldText(`${b.name} ${b.stationId} ${b.location || ''}`),
    })),
    ...spotList.map((s) => {
      const meta = s.region || 'SURF SPOT';
      return {
        type: 'spot' as const,
        id: s.id,
        name: s.name,
        meta,
        longitude: s.lon,
        latitude: s.lat,
        key: foldText(`${s.name} ${meta} ${s.id}`),
      };
    }),
  ];
}

// --- Shared Favorites ---
const [userBuoys, setUserBuoys] = createSignal<string[]>([]);
const [userSpots, setUserSpots] = createSignal<string[]>([]);
const [userFavoriteOrder, setUserFavoriteOrder] = createSignal<FavoriteKey[]>([]);
const [favoritesLoaded, setFavoritesLoaded] = createSignal(false);

function setFavoritesState(buoys: string[], spots: string[], order?: readonly string[]) {
  batch(() => {
    setUserBuoys(buoys);
    setUserSpots(spots);
    setUserFavoriteOrder(normalizeFavoriteOrder(order, buoys, spots));
  });
}

// Cached server-rendered detailed favorites HTML so Map <-> Favorites is instant
// --- Forecast model (drives spot outlooks on Favorites) ---
const FALLBACK_MODELS: ForecastModelInfo[] = [
  { id: 'noaa', name: 'NOAA GFS-Wave', default: true, available: true },
  { id: 'sfno', name: 'OpenSwells SFNO', default: false },
];
const forecastModels = (): ForecastModelInfo[] =>
  window.__OPENSWELLS_CONFIG__?.models?.length ? window.__OPENSWELLS_CONFIG__.models : FALLBACK_MODELS;
const initialModel = () => {
  if (typeof window === 'undefined') return 'noaa';
  const requested = new URLSearchParams(window.location.search).get('model') || window.__OPENSWELLS_CONFIG__?.selectedModel || 'noaa';
  return forecastModels().some((m) => m.id === requested) ? requested : 'noaa';
};
const [forecastModel, setForecastModelSignal] = createSignal<string>(initialModel());

function setForecastModel(id: string) {
  if (id === forecastModel() || !forecastModels().some((m) => m.id === id)) return;
  setForecastModelSignal(id);
  track('model_switch', { to: id, via: 'app' });
  const url = new URL(window.location.href);
  if (id !== 'noaa') url.searchParams.set('model', id);
  else url.searchParams.delete('model');
  window.history.replaceState(window.history.state, '', url.pathname + url.search + url.hash);
  // Batched so the Favorites view's dirty-tracking effect runs after this
  // forced load has started, and joins it instead of racing it.
  batch(() => {
    setSummaryDirty(true);
    void loadFavoritesSummary(true);
  });
}

const [summaryHtml, setSummaryHtml] = createSignal<string>('');
const [summaryLoading, setSummaryLoading] = createSignal(false);
const [summaryError, setSummaryError] = createSignal(false);
const [summaryDirty, setSummaryDirty] = createSignal(true);
const [summaryVersion, setSummaryVersion] = createSignal(0);

let summaryInFlight: Promise<void> | null = null;
let summaryToken = 0;
// Bumped whenever the saved list changes, so a summary or favorites request
// started for an older list is not reused for the new one.
let favoritesGen = 0;
let inFlightGen = -1;
// Bumped on every auth transition so in-flight requests from a previous
// session/account never overwrite the current account or guest state.
let sessionGen = 0;
function markFavoritesChanged() {
  favoritesGen++;
  setSummaryDirty(true);
}

async function authFetch(url: string, options: RequestInit = {}): Promise<Response> {
  if (!window.openSwellsAuth) throw new Error('Auth not initialized');
  return window.openSwellsAuth.authFetch(url, options);
}

// Signed out (or on a server without sign-in), favorites live in this
// browser's localStorage; see lib/guestFavorites.ts.
const isGuest = () => !user() || !authEnabled();

function loadGuestFavorites() {
  const favs = readGuestFavorites();
  setFavoritesState(favs.buoys, favs.spots, favs.order);
  setFavoritesLoaded(true);
  markFavoritesChanged();
}

function noteFavoriteSaved() {
  // Lets the install prompt (static/pwa.js) know the visitor saved something.
  try {
    window.dispatchEvent(new CustomEvent('openswells:favorite-saved'));
  } catch {
    /* ignore */
  }
}

// Set while guest favorites are being copied into a newly signed-in account,
// so account reads wait for the merged list.
let mergeInFlight: Promise<void> | null = null;

async function mergeGuestFavorites(expectedUid: string, expectedSession: number): Promise<void> {
  const local = readGuestFavorites();
  if (!guestFavoriteCount(local)) return;
  try {
    const res = await authFetch('/api/favorites', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(local),
    });
    if (!res.ok) throw new Error(`Merge failed: ${res.status}`);
    const data = (await res.json()) as { buoys?: string[]; spots?: string[]; order?: string[]; overflow?: string[] };
    // Only clear the device copy once the account has it, keeping any items
    // saved meanwhile or skipped at the 50-favorite limit.
    forgetGuestFavorites(local, data.overflow);
    if (sessionGen !== expectedSession || user()?.uid !== expectedUid) return;
    setFavoritesState(data.buoys || [], data.spots || [], data.order);
    markFavoritesChanged();
  } catch (err) {
    // Keep the local copy; the next sign-in retries.
    console.error('Error merging saved favorites into account:', err);
  }
}

async function loadUserFavorites(): Promise<void> {
  if (isGuest()) {
    loadGuestFavorites();
    return;
  }
  if (mergeInFlight) await mergeInFlight;
  const uid = user()?.uid;
  const sess = sessionGen;
  const gen = favoritesGen;
  // Signed out, switched account, or mutated favorites while this loaded: the newer state wins.
  const stale = () => isGuest() || user()?.uid !== uid || sessionGen !== sess || favoritesGen !== gen;
  try {
    const res = await authFetch('/api/favorites');
    if (!res.ok) throw new Error('Failed to load user favorites');
    const data = (await res.json()) as { buoys?: string[]; spots?: string[]; order?: string[] };
    if (stale()) return;
    setFavoritesState(data.buoys || [], data.spots || [], data.order);
  } catch (err) {
    if (stale()) return;
    console.error('Error loading user favorites:', err);
    setFavoritesState([], [], []);
  } finally {
    if (!stale()) setFavoritesLoaded(true);
  }
}

async function loadFavoritesSummary(force = false): Promise<void> {
  const guest = isGuest();
  if (guest && !userBuoys().length && !userSpots().length) {
    // Nothing saved on this device: the view shows its own empty state.
    summaryToken++;
    summaryInFlight = null;
    setSummaryHtml('');
    setSummaryLoading(false);
    setSummaryError(false);
    setSummaryDirty(false);
    return;
  }
  if (!force && !summaryDirty() && summaryHtml()) return;
  if (summaryInFlight && !force && inFlightGen === favoritesGen) return summaryInFlight;

  setSummaryLoading(true);
  setSummaryError(false);

  const model = forecastModel();
  const token = ++summaryToken;
  const sess = sessionGen;
  inFlightGen = favoritesGen;
  const task = (async () => {
    try {
      const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || '';
      const params = `detailed=1&tz=${encodeURIComponent(tz)}&model=${encodeURIComponent(model)}`;
      let data: { buoys?: string[]; spots?: string[]; order?: string[] };
      let html: string;
      if (guest) {
        const guestFavs = readGuestFavorites();
        data = { buoys: guestFavs.buoys, spots: guestFavs.spots, order: guestFavs.order };
        const sumRes = await fetch(`/forecast-summary/guest?${guestSummaryQuery(guestFavs)}&${params}`);
        if (!sumRes.ok) throw new Error('Favorites request failed');
        html = await sumRes.text();
      } else {
        if (mergeInFlight) {
          await mergeInFlight;
          // The requests below read the merged list.
          inFlightGen = favoritesGen;
        }
        if (sess !== sessionGen || token !== summaryToken) return;
        const [favRes, sumRes] = await Promise.all([
          authFetch('/api/favorites'),
          authFetch(`/forecast-summary?${params}`),
        ]);
        if (!favRes.ok || !sumRes.ok) throw new Error('Favorites request failed');
        data = (await favRes.json()) as { buoys?: string[]; spots?: string[]; order?: string[] };
        html = await sumRes.text();
      }
      // A newer request (e.g. a model switch or auth change) owns the summary now.
      if (token !== summaryToken || sess !== sessionGen) return;
      const current = inFlightGen === favoritesGen;
      if (current) {
        setFavoritesState(data.buoys || [], data.spots || [], data.order);
        setFavoritesLoaded(true);
      }
      setSummaryHtml(html);
      setSummaryVersion((v) => v + 1);
      if (current) setSummaryDirty(false);
      // The list changed while this loaded: fetch again once it settles.
      else queueMicrotask(() => void loadFavoritesSummary(false));
    } catch (err) {
      if (token !== summaryToken) return;
      console.error('Error loading favorites summary:', err);
      setSummaryError(true);
    } finally {
      if (token === summaryToken) {
        setSummaryLoading(false);
        summaryInFlight = null;
      }
    }
  })();

  summaryInFlight = task;
  return task;
}

function saveGuestFavorite(type: FavoriteKind, id: string, saved: boolean): boolean {
  const next = withGuestFavorite(readGuestFavorites(), type, id, saved);
  if (!next) {
    window.alert('Favorites are limited to 50 locations.');
    return false;
  }
  if (!writeGuestFavorites(next)) {
    // Storage is blocked (e.g. some private modes): an account still works.
    if (authEnabled()) setSignInModalOpen(true);
    return false;
  }
  setFavoritesState(next.buoys, next.spots, next.order);
  return true;
}

async function addFavorite(type: FavoriteKind, id: string): Promise<boolean> {
  const guest = isGuest();
  if (guest) {
    if (!saveGuestFavorite(type, id, true)) return false;
  } else {
    const sess = sessionGen;
    const uid = user()?.uid;
    const url =
      type === 'buoy'
        ? `/api/favorites/${encodeURIComponent(id)}`
        : `/api/spot-favorites/${encodeURIComponent(id)}`;
    const res = await authFetch(url, { method: 'POST' });
    if (!res.ok) return false;
    if (sess !== sessionGen || user()?.uid !== uid) return false;
    let appliedFromServer = false;
    try {
      const data = (await res.json()) as { buoys?: string[]; spots?: string[]; order?: string[] };
      if (Array.isArray(data.buoys) && Array.isArray(data.spots)) {
        setFavoritesState(data.buoys, data.spots, data.order);
        appliedFromServer = true;
      }
    } catch {
      /* fall back to optimistic update below */
    }
    if (!appliedFromServer) {
      const key = favoriteKey(type, id);
      const nextBuoys = type === 'buoy' && !userBuoys().includes(id) ? [...userBuoys(), id] : userBuoys();
      const nextSpots = type === 'spot' && !userSpots().includes(id) ? [...userSpots(), id] : userSpots();
      const nextOrder = userFavoriteOrder().includes(key) ? userFavoriteOrder() : [...userFavoriteOrder(), key];
      setFavoritesState(nextBuoys, nextSpots, nextOrder);
    }
  }
  markFavoritesChanged();
  noteFavoriteSaved();
  track('favorite_saved', { kind: type, id, guest });
  return true;
}

async function removeFavorite(type: FavoriteKind, id: string): Promise<boolean> {
  if (isGuest()) {
    if (!saveGuestFavorite(type, id, false)) return false;
  } else {
    const sess = sessionGen;
    const uid = user()?.uid;
    const url =
      type === 'buoy'
        ? `/api/favorites/${encodeURIComponent(id)}`
        : `/api/spot-favorites/${encodeURIComponent(id)}`;
    const res = await authFetch(url, { method: 'DELETE' });
    if (!res.ok) return false;
    if (sess !== sessionGen || user()?.uid !== uid) return false;
    const key = favoriteKey(type, id);
    const nextBuoys = type === 'buoy' ? userBuoys().filter((b) => b !== id) : userBuoys();
    const nextSpots = type === 'spot' ? userSpots().filter((s) => s !== id) : userSpots();
    const nextOrder = userFavoriteOrder().filter((k) => k !== key);
    setFavoritesState(nextBuoys, nextSpots, nextOrder);
  }
  markFavoritesChanged();
  return true;
}

async function reorderFavorites(nextOrder: FavoriteKey[]): Promise<boolean> {
  const guest = isGuest();
  if (guest) {
    const next = withGuestFavoriteOrder(readGuestFavorites(), nextOrder);
    if (!writeGuestFavorites(next)) {
      if (authEnabled()) setSignInModalOpen(true);
      return false;
    }
    favoritesGen++;
    setFavoritesState(next.buoys, next.spots, next.order);
    track('favorites_reordered', { count: next.order?.length || 0, guest: true });
    return true;
  }
  const sess = sessionGen;
  const uid = user()?.uid;
  try {
    const res = await authFetch('/api/favorites/order', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ order: nextOrder }),
    });
    if (!res.ok) return false;
    const data = (await res.json()) as { buoys?: string[]; spots?: string[]; order?: string[] };
    if (sess !== sessionGen || user()?.uid !== uid) return false;
    favoritesGen++;
    setFavoritesState(data.buoys || [], data.spots || [], data.order);
    track('favorites_reordered', { count: data.order?.length || nextOrder.length, guest: false });
    return true;
  } catch (err) {
    console.error('Error reordering favorites:', err);
    return false;
  }
}

async function toggleFavorite(type: FavoriteKind, id: string): Promise<boolean> {
  const isFav = type === 'buoy' ? userBuoys().includes(id) : userSpots().includes(id);
  return isFav ? removeFavorite(type, id) : addFavorite(type, id);
}

// --- Modal Forecast ---
const [modalForecast, setModalForecast] = createSignal<ModalForecastState | null>(null);

// On a phone the dialog covers the whole screen and hides the map behind it,
// so forecasts open as their own page instead (back returns to the map).
// The mobile app's WebView keeps its own handling.
function opensAsPage(): boolean {
  if (typeof window === 'undefined' || window.OpenSwellsApp) return false;
  return window.matchMedia?.('(max-width: 767px)').matches ?? false;
}

function forecastUrl(path: string, initialDay?: string | null, withModel = false): string {
  const params = new URLSearchParams();
  const model = withModel ? new URLSearchParams(window.location.search).get('model') : null;
  if (model && model !== 'noaa') params.set('model', model);
  if (initialDay) params.set('day', initialDay);
  const query = params.toString();
  return query ? `${path}?${query}` : path;
}

function showForecast(state: ModalForecastState) {
  if (opensAsPage()) {
    window.location.assign(state.url);
    return;
  }
  setModalForecast(state);
}

function openForecast(stationId: string, stationName = '', initialDay?: string | null) {
  if (!stationId) return;
  showForecast({
    kind: 'buoy',
    id: stationId,
    url: forecastUrl(`/forecast/${encodeURIComponent(stationId)}`, initialDay),
    title: stationName || `Buoy ${stationId}`,
    favorite: { type: 'buoy', id: stationId },
    initialDay: initialDay ?? null,
  });
}

function openSpot(spotId: string, spotName = '', initialDay?: string | null) {
  if (!spotId) return;
  try {
    // Counts toward showing the install prompt (static/pwa.js).
    window.dispatchEvent(new CustomEvent('openswells:spot-viewed', { detail: { id: spotId } }));
  } catch {
    /* ignore */
  }
  showForecast({
    kind: 'spot',
    id: spotId,
    url: forecastUrl(`/surf-spots/${encodeURIComponent(spotId)}`, initialDay, true),
    title: spotName || 'Spot forecast',
    favorite: { type: 'spot', id: spotId },
    initialDay: initialDay ?? null,
  });
}

function openBeach(zoneId: string, zoneName = '') {
  if (!zoneId) return;
  showForecast({
    kind: 'beach',
    id: zoneId,
    url: `/beach/${encodeURIComponent(zoneId)}`,
    title: zoneName || 'Beach forecast',
    favorite: null,
  });
}

function closeForecast() {
  setModalForecast(null);
}

// --- Cross-view Map Focus ---
const [pendingMapFocus, setPendingMapFocus] = createSignal<MapFocusTarget | null>(null);

function showOnMap(target: MapFocusTarget) {
  setPendingMapFocus(target);
  navigate('/map');
}

function clearPendingMapFocus() {
  setPendingMapFocus(null);
}

// --- Auth Actions ---
async function signIn() {
  if (!window.openSwellsAuth) return;
  try {
    await window.openSwellsAuth.signIn();
    setSignInModalOpen(false);
  } catch (err) {
    console.error('Sign-in error:', err);
  }
}

async function signOut() {
  if (!window.openSwellsAuth) return;
  // The auth listener switches to the (empty) device list; account
  // favorites stay with the account.
  await window.openSwellsAuth.signOut();
}

// --- Initialization ---
let storeInitialized = false;
function initAppStore() {
  if (storeInitialized || typeof window === 'undefined') return;
  storeInitialized = true;

  // Listen for units changes from window.Units (including storage events from iframes/other tabs)
  window.addEventListener('units:change', (e: Event) => {
    const detail = (e as CustomEvent<{ system: UnitSystem }>).detail;
    if (detail?.system) {
      setUnitSystemSignal(detail.system);
    } else if (window.Units) {
      setUnitSystemSignal(window.Units.system);
    }
  });

  // Expose bridge globals for server-rendered fragments (e.g. forecastsummary.html onclick handlers
  // and maplibre popup HTML)
  window.openForecast = openForecast;
  window.openSpot = openSpot;
  window.openBeach = openBeach;
  window.closeForecast = closeForecast;
  window.showFavoriteOnMap = (type, id, lng, lat) => showOnMap({ type, id, lng, lat });

  // Bind Firebase auth listener
  if (window.openSwellsAuth?.auth) {
    window.openSwellsAuth.auth.onAuthStateChanged(async (nextUser) => {
      const prevUid = user()?.uid ?? null;
      const nextUid = nextUser?.uid ?? null;
      const sess = ++sessionGen;
      if (nextUser && authEnabled()) {
        // Fold anything saved while signed out into the account first.
        const merge = mergeGuestFavorites(nextUser.uid, sess);
        mergeInFlight = merge;
        void merge.finally(() => {
          if (mergeInFlight === merge) mergeInFlight = null;
        });
      }
      // One batch, with the device list in place before auth flips, so the
      // Favorites view never loads a summary for a half-updated state (e.g.
      // the old account's IDs sent to the public guest route, or account A's
      // summary lingering when switching directly to account B).
      batch(() => {
        if (!nextUser || prevUid !== nextUid) {
          summaryToken++; // drop any in-flight summary from the prior session
          summaryInFlight = null;
          setSummaryLoading(false);
          setSummaryHtml('');
          if (!nextUser) {
            loadGuestFavorites();
          } else {
            setFavoritesState([], [], []);
            setFavoritesLoaded(false);
          }
        }
        setUser(nextUser);
        setAuthReady(true);
        setSignInModalOpen(false);
        markFavoritesChanged();
      });
      if (nextUser) await loadUserFavorites();
    });
  } else {
    batch(() => {
      loadGuestFavorites();
      setAuthReady(true);
    });
  }

  // Another tab (or a spot page) changed the device's favorites.
  window.addEventListener('storage', (e: StorageEvent) => {
    if (e.key !== GUEST_FAVORITES_KEY || !isGuest() || !authReady()) return;
    loadGuestFavorites();
  });
}

export const appStore = {
  user,
  authReady,
  authEnabled,
  signInModalOpen,
  setSignInModalOpen,
  signIn,
  signOut,
  authFetch,

  unitSystem,
  setUnits,

  forecastModels,
  forecastModel,
  setForecastModel,

  buoys,
  spots,
  catalogLoaded,
  catalogError,
  loadCatalog,

  isGuest,
  userBuoys,
  userSpots,
  userFavoriteOrder,
  favoritesLoaded,
  summaryHtml,
  summaryLoading,
  summaryError,
  summaryDirty,
  summaryVersion,
  loadUserFavorites,
  loadFavoritesSummary,
  addFavorite,
  removeFavorite,
  reorderFavorites,
  toggleFavorite,

  modalForecast,
  openForecast,
  openSpot,
  openBeach,
  closeForecast,

  pendingMapFocus,
  showOnMap,
  clearPendingMapFocus,

  initAppStore,
};
