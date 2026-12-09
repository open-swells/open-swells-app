import type { BuoyItem, SpotItem } from '../types';

export interface MapEngineMatch {
  type: 'buoy' | 'spot';
  id: string;
  name?: string;
  region?: string;
  lat: number;
  lon: number;
}

export interface MapEngineHandle {
  setActive(active: boolean): void;
  setPausedForModal(paused: boolean): void;
  syncFavorites(buoys: string[], spots: string[]): void;
  setCatalog(buoys: BuoyItem[], spots: SpotItem[]): void;
  focusMatch(match: MapEngineMatch): void;
  /** Marks the viewer's position (from "Near me") on the map. */
  showUserLocation(lat: number, lon: number): void;
  flyTo(lat: number, lon: number, zoom: number): void;
  /** A link to the current view: position, zoom, hour (when off "now") and model. */
  shareUrl(): string;
  destroy(): void;
}

export function createMapEngine(opts: {
  container: HTMLElement | string;
  getUserBuoys?: () => string[];
  getUserSpots?: () => string[];
}): MapEngineHandle;
