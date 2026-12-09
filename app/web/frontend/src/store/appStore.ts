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
  forgetGuestFavorites,
  guestFavoriteCount,
  guestSummaryQuery,
  readGuestFavorites,
  withGuestFavorite,
  writeGuestFavorites,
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
const [favoritesLoaded, setFavoritesLoaded] = createSignal(false);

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
// Bumped whenever the saved list changes, so a summary request started for
// an older list is not reused for the new one.
let favoritesGen = 0;
let inFlightGen = -1;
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
  setUserBuoys(favs.buoys);
  setUserSpots(favs.spots);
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

async function mergeGuestFavorites(): Promise<void> {
  const local = readGuestFavorites();
  if (!guestFavoriteCount(local)) return;
  try {
    const res = await authFetch('/api/favorites', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(local),
    });
    if (!res.ok) throw new Error(`Merge failed: ${res.status}`);
    // Only clear the device copy once the account has it, and only what
    // was sent.
    forgetGuestFavorites(local);
    const data = (await res.json()) as { buoys?: string[]; spots?: string[] };
    setUserBuoys(data.buoys || []);
    setUserSpots(data.spots || []);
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
  // Signed out (or switched account) while this loaded: the newer state wins.
  const stale = () => isGuest() || user()?.uid !== uid;
  try {
    const res = await authFetch('/api/favorites');
    if (!res.ok) throw new Error('Failed to load user favorites');
    const data = (await res.json()) as { buoys?: string[]; spots?: string[] };
    if (stale()) return;
    setUserBuoys(data.buoys || []);
    setUserSpots(data.spots || []);
  } catch (err) {
    if (stale()) return;
    console.error('Error loading user favorites:', err);
    setUserBuoys([]);
    setUserSpots([]);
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
  inFlightGen = favoritesGen;
  const task = (async () => {
    try {
      const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || '';
      const params = `detailed=1&tz=${encodeURIComponent(tz)}&model=${encodeURIComponent(model)}`;
      let data: { buoys?: string[]; spots?: string[] };
      let html: string;
      if (guest) {
        data = { buoys: userBuoys(), spots: userSpots() };
        const sumRes = await fetch(`/forecast-summary/guest?${guestSummaryQuery({ buoys: data.buoys!, spots: data.spots! })}&${params}`);
        if (!sumRes.ok) throw new Error('Favorites request failed');
        html = await sumRes.text();
      } else {
        if (mergeInFlight) {
          await mergeInFlight;
          // The requests below read the merged list.
          inFlightGen = favoritesGen;
        }
        const [favRes, sumRes] = await Promise.all([
          authFetch('/api/favorites'),
          authFetch(`/forecast-summary?${params}`),
        ]);
        if (!favRes.ok || !sumRes.ok) throw new Error('Favorites request failed');
        data = (await favRes.json()) as { buoys?: string[]; spots?: string[] };
        html = await sumRes.text();
      }
      // A newer request (e.g. a model switch) owns the summary now.
      if (token !== summaryToken) return;
      const current = inFlightGen === favoritesGen;
      if (current) {
        setUserBuoys(data.buoys || []);
        setUserSpots(data.spots || []);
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
  setUserBuoys(next.buoys);
  setUserSpots(next.spots);
  return true;
}

async function addFavorite(type: FavoriteKind, id: string): Promise<boolean> {
  const guest = isGuest();
  if (guest) {
    if (!saveGuestFavorite(type, id, true)) return false;
  } else {
    const url =
      type === 'buoy'
        ? `/api/favorites/${encodeURIComponent(id)}`
        : `/api/spot-favorites/${encodeURIComponent(id)}`;
    const res = await authFetch(url, { method: 'POST' });
    if (!res.ok) return false;
    if (type === 'buoy') {
      if (!userBuoys().includes(id)) setUserBuoys([...userBuoys(), id]);
    } else {
      if (!userSpots().includes(id)) setUserSpots([...userSpots(), id]);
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
    const url =
      type === 'buoy'
        ? `/api/favorites/${encodeURIComponent(id)}`
        : `/api/spot-favorites/${encodeURIComponent(id)}`;
    const res = await authFetch(url, { method: 'DELETE' });
    if (!res.ok) return false;
    if (type === 'buoy') {
      setUserBuoys(userBuoys().filter((b) => b !== id));
    } else {
      setUserSpots(userSpots().filter((s) => s !== id));
    }
  }
  markFavoritesChanged();
  return true;
}

async function toggleFavorite(type: FavoriteKind, id: string): Promise<boolean> {
  const isFav = type === 'buoy' ? userBuoys().includes(id) : userSpots().includes(id);
  return isFav ? removeFavorite(type, id) : addFavorite(type, id);
}

// --- Modal Forecast ---
const [modalForecast, setModalForecast] = createSignal<ModalForecastState | null>(null);

function openForecast(stationId: string, stationName = '', initialDay?: string | null) {
  if (!stationId) return;
  setModalForecast({
    kind: 'buoy',
    id: stationId,
    url: `/forecast/${encodeURIComponent(stationId)}`,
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
  setModalForecast({
    kind: 'spot',
    id: spotId,
    url: `/surf-spots/${encodeURIComponent(spotId)}`,
    title: spotName || 'Spot forecast',
    favorite: { type: 'spot', id: spotId },
    initialDay: initialDay ?? null,
  });
}

function openBeach(zoneId: string, zoneName = '') {
  if (!zoneId) return;
  setModalForecast({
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
      if (nextUser && authEnabled()) {
        // Fold anything saved while signed out into the account first.
        const merge = mergeGuestFavorites();
        mergeInFlight = merge;
        void merge.finally(() => {
          if (mergeInFlight === merge) mergeInFlight = null;
        });
      }
      // One batch, with the device list in place before auth flips, so the
      // Favorites view never loads a summary for a half-updated state (e.g.
      // the old account's IDs sent to the public guest route).
      batch(() => {
        if (!nextUser) {
          summaryToken++; // drop any in-flight signed-in summary
          summaryInFlight = null;
          setSummaryLoading(false);
          setSummaryHtml('');
          loadGuestFavorites();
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
