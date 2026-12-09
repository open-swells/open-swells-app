// The map's view as a URL (?lat=&lng=&z=, plus &t= for a forecast hour off
// "now" and &model=) and as the last view remembered in localStorage, so a
// return visit opens where the viewer left off and a link opens what its
// sender saw.

export interface MapView {
  lat: number;
  lng: number;
  zoom: number;
}

export interface MapUrlState {
  view: MapView | null;
  time: Date | null;
  model: string | null;
}

export const MAP_VIEW_STORAGE_KEY = 'openswells:map-view';

import { TZ_LOCATIONS } from './tzLocations';

// Southern California, the map's first view when nothing better is known.
export const DEFAULT_MAP_VIEW: MapView = { lat: 33.101608, lng: -119.069824, zoom: 3 };

const MAX_LAT = 85;
const MAX_ZOOM = 22;

function wrapLng(lng: number): number {
  if (lng >= -180 && lng <= 180) return lng; // no float noise for the usual case
  return ((((lng + 180) % 360) + 360) % 360) - 180;
}

export function normalizeView(v: Partial<MapView> | null | undefined): MapView | null {
  if (!v || typeof v !== 'object') return null;
  if (typeof v.lat !== 'number' || typeof v.lng !== 'number' || typeof v.zoom !== 'number') return null;
  const { lat, lng, zoom } = v;
  if (![lat, lng, zoom].every(Number.isFinite)) return null;
  if (Math.abs(lat) > MAX_LAT || zoom < 0 || zoom > MAX_ZOOM) return null;
  return { lat, lng: wrapLng(lng), zoom };
}

// Coordinates to the precision the zoom can show (about a pixel), so URLs
// stay short and don't claim more than the view does.
function coordDigits(zoom: number): number {
  if (zoom >= 12) return 5;
  if (zoom >= 9) return 4;
  if (zoom >= 5) return 3;
  return 2;
}

// t is a UTC hour: 2026-12-09T15Z.
export function formatTimeParam(d: Date): string {
  return `${d.toISOString().slice(0, 13)}Z`;
}

export function parseTimeParam(s: string | null | undefined): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2})Z$/.exec(s || '');
  if (!m) return null;
  const year = +m[1];
  const month = +m[2] - 1;
  const day = +m[3];
  const hour = +m[4];
  const d = new Date(Date.UTC(year, month, day, hour));
  if (
    Number.isNaN(d.getTime()) ||
    d.getUTCFullYear() !== year ||
    d.getUTCMonth() !== month ||
    d.getUTCDate() !== day ||
    d.getUTCHours() !== hour
  ) {
    return null;
  }
  return d;
}

function parseFiniteParam(raw: string | null): number {
  if (raw === null || raw.trim() === '') return Number.NaN;
  return Number(raw);
}

export function parseMapUrl(search: string): MapUrlState {
  const params = new URLSearchParams(search);
  const latRaw = params.get('lat');
  const lngRaw = params.get('lng');
  const zRaw = params.get('z');
  const has = latRaw !== null && latRaw.trim() !== '' && lngRaw !== null && lngRaw.trim() !== '';
  const view = has
    ? normalizeView({
        lat: parseFiniteParam(latRaw),
        lng: parseFiniteParam(lngRaw),
        zoom: zRaw !== null && zRaw.trim() !== '' ? parseFiniteParam(zRaw) : 9,
      })
    : null;
  return { view, time: parseTimeParam(params.get('t')), model: params.get('model') };
}

// The search string for a view, keeping parameters it doesn't own (spot,
// buoy, ...). time null drops t (the map is on "now"); model "noaa" (the
// default) drops model.
export function mapSearch(current: string, view: MapView, time: Date | null, model: string): string {
  const params = new URLSearchParams(current);
  const digits = coordDigits(view.zoom);
  params.set('lat', view.lat.toFixed(digits));
  params.set('lng', wrapLng(view.lng).toFixed(digits));
  params.set('z', String(Math.round(view.zoom * 100) / 100));
  if (time) params.set('t', formatTimeParam(time));
  else params.delete('t');
  if (model && model !== 'noaa') params.set('model', model);
  else params.delete('model');
  const s = params.toString();
  return s ? `?${s}` : '';
}

type StorageLike = Pick<Storage, 'getItem' | 'setItem'>;

function defaultStorage(): StorageLike | null {
  try {
    return typeof window !== 'undefined' ? window.localStorage : null;
  } catch {
    return null; // blocked storage throws on access
  }
}

export function readStoredView(storage: StorageLike | null = defaultStorage()): MapView | null {
  try {
    const raw = storage?.getItem(MAP_VIEW_STORAGE_KEY);
    return raw ? normalizeView(JSON.parse(raw)) : null;
  } catch {
    return null;
  }
}

export function storeView(view: MapView, storage: StorageLike | null = defaultStorage()): void {
  try {
    storage?.setItem(MAP_VIEW_STORAGE_KEY, JSON.stringify({ lat: view.lat, lng: view.lng, zoom: view.zoom }));
  } catch {
    /* storage full or unavailable */
  }
}

// Zoom for a guessed region: wide enough to reach the coast from an inland
// zone city (Chicago shows the Gulf), close enough to read as "near you".
export const GUESSED_VIEW_ZOOM = 5;

function browserTimeZone(): string | null {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || null;
  } catch {
    return null;
  }
}

// A loose guess at where the viewer is, from the browser's time zone, with
// no location prompt and nothing sent anywhere: the zone's principal city
// (America/Los_Angeles -> Los Angeles). Null for UTC and unknown zones.
export function guessViewFromTimeZone(timeZone: string | null = browserTimeZone()): MapView | null {
  const loc = timeZone && Object.prototype.hasOwnProperty.call(TZ_LOCATIONS, timeZone) ? TZ_LOCATIONS[timeZone] : undefined;
  return loc ? { lat: loc[0], lng: loc[1], zoom: GUESSED_VIEW_ZOOM } : null;
}

// The view the map opens on: a linked view, else the last one here, else a
// guess from the time zone, else the default.
export function initialMapView(
  search: string,
  storage: StorageLike | null = defaultStorage(),
  timeZone: string | null = browserTimeZone(),
): MapView {
  return parseMapUrl(search).view || readStoredView(storage) || guessViewFromTimeZone(timeZone) || DEFAULT_MAP_VIEW;
}
