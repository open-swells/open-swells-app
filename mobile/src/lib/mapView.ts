import AsyncStorage from '@react-native-async-storage/async-storage';

import { viewerTimeZone } from './format';
import { TZ_LOCATIONS } from './tzLocations';

// Where the map opens, and its view as a link. The web map does the same
// (app/web/frontend/src/lib/mapState.ts): the last view on this device,
// else a guess from the time zone, else Southern California.
export type MapView = { lat: number; lng: number; zoom: number };

const STORAGE_KEY = 'openswells.mapView';
const DEFAULT_VIEW: MapView = { lat: 33.800832, lng: -121.157227, zoom: 5 };
const GUESSED_ZOOM = 5;

const wrapLng = (lng: number) => (lng >= -180 && lng <= 180 ? lng : ((((lng + 180) % 360) + 360) % 360) - 180);

export function normalizeView(v: Partial<MapView> | null | undefined): MapView | null {
  if (!v || ![v.lat, v.lng, v.zoom].every((n) => typeof n === 'number' && Number.isFinite(n))) return null;
  const { lat, lng, zoom } = v as MapView;
  if (Math.abs(lat) > 85 || zoom < 0 || zoom > 22) return null;
  return { lat, lng: wrapLng(lng), zoom };
}

/** The time zone's principal city: near enough to show the right coast. */
export function guessView(timeZone: string): MapView | null {
  // Los Angeles centers a phone's narrow map on desert; the default is the
  // same coast, moved out to sea.
  if (timeZone === 'America/Los_Angeles') return DEFAULT_VIEW;
  const at = Object.hasOwn(TZ_LOCATIONS, timeZone) ? TZ_LOCATIONS[timeZone] : undefined;
  return at ? { lat: at[0], lng: at[1], zoom: GUESSED_ZOOM } : null;
}

export async function initialView(): Promise<MapView> {
  let stored: MapView | null = null;
  try {
    stored = normalizeView(JSON.parse((await AsyncStorage.getItem(STORAGE_KEY)) ?? 'null'));
  } catch {}
  return stored ?? guessView(viewerTimeZone()) ?? DEFAULT_VIEW;
}

export function storeView(view: MapView): void {
  AsyncStorage.setItem(STORAGE_KEY, JSON.stringify(view)).catch(() => {});
}

/** The website's link to this view. `time` null means "now", and is left out. */
export function mapLink(site: string, view: MapView, time: Date | null, modelId: string): string {
  const digits = view.zoom >= 12 ? 5 : view.zoom >= 9 ? 4 : view.zoom >= 5 ? 3 : 2; // about a pixel
  const params = [
    `lat=${view.lat.toFixed(digits)}`,
    `lng=${wrapLng(view.lng).toFixed(digits)}`,
    `z=${Math.round(view.zoom * 100) / 100}`,
  ];
  if (time) params.push(`t=${time.toISOString().slice(0, 13)}Z`);
  if (modelId !== 'noaa') params.push(`model=${encodeURIComponent(modelId)}`);
  return `${site}/map?${params.join('&')}`;
}
