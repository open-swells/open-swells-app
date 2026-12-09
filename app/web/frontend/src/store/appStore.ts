import { createSignal } from 'solid-js';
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
      key: `${b.name} ${b.stationId} ${b.location || ''}`.toLowerCase(),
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
        key: `${s.name} ${meta} ${s.id}`.toLowerCase(),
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
  { id: 'sfno', name: 'SFNO', default: false },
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
  setSummaryDirty(true);
  void loadFavoritesSummary(true);
}

const [summaryHtml, setSummaryHtml] = createSignal<string>('');
const [summaryLoading, setSummaryLoading] = createSignal(false);
const [summaryError, setSummaryError] = createSignal(false);
const [summaryDirty, setSummaryDirty] = createSignal(true);
const [summaryVersion, setSummaryVersion] = createSignal(0);

let summaryInFlight: Promise<void> | null = null;
let summaryToken = 0;

async function authFetch(url: string, options: RequestInit = {}): Promise<Response> {
  if (!window.openSwellsAuth) throw new Error('Auth not initialized');
  return window.openSwellsAuth.authFetch(url, options);
}

async function loadUserFavorites(): Promise<void> {
  if (!user() || !authEnabled()) {
    setUserBuoys([]);
    setUserSpots([]);
    setFavoritesLoaded(true);
    return;
  }
  try {
    const res = await authFetch('/api/favorites');
    if (!res.ok) throw new Error('Failed to load user favorites');
    const data = (await res.json()) as { buoys?: string[]; spots?: string[] };
    setUserBuoys(data.buoys || []);
    setUserSpots(data.spots || []);
  } catch (err) {
    console.error('Error loading user favorites:', err);
    setUserBuoys([]);
    setUserSpots([]);
  } finally {
    setFavoritesLoaded(true);
  }
}

async function loadFavoritesSummary(force = false): Promise<void> {
  if (!user() || !authEnabled()) {
    setSummaryHtml('');
    setSummaryLoading(false);
    setSummaryError(false);
    setSummaryDirty(false);
    return;
  }
  if (!force && !summaryDirty() && summaryHtml()) return;
  if (summaryInFlight && !force) return summaryInFlight;

  setSummaryLoading(true);
  setSummaryError(false);

  const model = forecastModel();
  const token = ++summaryToken;
  const task = (async () => {
    try {
      const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || '';
      const [favRes, sumRes] = await Promise.all([
        authFetch('/api/favorites'),
        authFetch(
          `/forecast-summary?detailed=1&tz=${encodeURIComponent(tz)}&model=${encodeURIComponent(model)}`,
        ),
      ]);
      if (!favRes.ok || !sumRes.ok) throw new Error('Favorites request failed');
      const data = (await favRes.json()) as { buoys?: string[]; spots?: string[] };
      const html = await sumRes.text();
      // A newer request (e.g. a model switch) owns the summary now.
      if (token !== summaryToken) return;
      setUserBuoys(data.buoys || []);
      setUserSpots(data.spots || []);
      setFavoritesLoaded(true);
      setSummaryHtml(html);
      setSummaryDirty(false);
      setSummaryVersion((v) => v + 1);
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

async function addFavorite(type: 'buoy' | 'spot', id: string): Promise<boolean> {
  if (!user()) {
    setSignInModalOpen(true);
    return false;
  }
  const url =
    type === 'buoy'
      ? `/api/favorites/${encodeURIComponent(id)}`
      : `/api/spot-favorites/${encodeURIComponent(id)}`;
  const res = await authFetch(url, { method: 'POST' });
  if (!res.ok) return false;
  track('favorite_saved', { kind: type, id });
  if (type === 'buoy') {
    if (!userBuoys().includes(id)) setUserBuoys([...userBuoys(), id]);
  } else {
    if (!userSpots().includes(id)) setUserSpots([...userSpots(), id]);
  }
  setSummaryDirty(true);
  return true;
}

async function removeFavorite(type: 'buoy' | 'spot', id: string): Promise<boolean> {
  if (!user()) {
    setSignInModalOpen(true);
    return false;
  }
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
  setSummaryDirty(true);
  return true;
}

async function toggleFavorite(type: 'buoy' | 'spot', id: string): Promise<boolean> {
  if (!user()) {
    setSignInModalOpen(true);
    return false;
  }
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
  await window.openSwellsAuth.signOut();
  setUserBuoys([]);
  setUserSpots([]);
  setSummaryHtml('');
  setSummaryDirty(true);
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
      setUser(nextUser);
      setAuthReady(true);
      setSignInModalOpen(false);
      setSummaryDirty(true);
      if (nextUser) {
        await loadUserFavorites();
      } else {
        setUserBuoys([]);
        setUserSpots([]);
        setSummaryHtml('');
        setFavoritesLoaded(true);
      }
    });
  } else {
    setAuthReady(true);
    setFavoritesLoaded(true);
  }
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
