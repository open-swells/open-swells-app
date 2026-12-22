import { useEffect, useRef, useState } from 'react';
import { AppState } from 'react-native';

import type { LngLat } from '@maplibre/maplibre-react-native';

import { api, type ForecastMetadata } from './api';
import { API_URL } from './config';
import { NOAA, runKey, type ForecastModel } from './models';

// The current forecast run, from /static/metadata.json (written by the
// pipeline). Mirrors fetchMetadata() on the web map.

type Bounds = { west: number; east: number; north: number; south: number };
type Corners = [LngLat, LngLat, LngLat, LngLat];

export type NwpsLayer = { id: string; grid: string; coordinates: Corners; hours: Set<number> };

export type ForecastRun = {
  model: string; // model id
  staticPrefix: string; // where its frames are
  start: number; // run start, ms
  run: string; // "20261124_18Z"
  updated: number; // publish time, ms
  hours: number[];
  heatmap: Corners | null;
  nwps: NwpsLayer[];
};

// Hourly to f120, then 3-hourly to f384: the timeline before metadata says
// which hours this run actually published.
const DEFAULT_HOURS = [
  ...Array.from({ length: 121 }, (_, i) => i),
  ...Array.from({ length: 88 }, (_, i) => 123 + i * 3),
];

const corners = (b: Bounds): Corners => [
  [b.west, b.north],
  [b.east, b.north],
  [b.east, b.south],
  [b.west, b.south],
];

// A global frame covers 360 degrees, drawn one column wider than its
// first-to-last column bounds so it meets itself (displayHeatmapBounds on
// the web). The pipeline publishes it rolled to start at -180. Older runs
// published 0..360, which the web rolls in a canvas; native image sources
// can't, so those are placed as-is (best effort, legacy only).
function heatmapCorners(b: Bounds): Corners {
  const global = b.east - b.west > 300;
  if (!global) return corners(b);
  return corners({ west: b.west, east: b.west + 360, north: b.north, south: b.south });
}

// NWPS bounds are regional 0..360: shift to -180..180.
function nwpsCorners(b: Bounds): Corners {
  const wrap = (lon: number) => (lon > 180 ? lon - 360 : lon);
  return corners({ west: wrap(b.west), east: wrap(b.east), north: b.north, south: b.south });
}

function parseRunStart(forecastStart: string): number {
  const match = /^(\d{4})(\d{2})(\d{2})_(\d{2})Z$/i.exec(forecastStart?.trim() ?? '');
  if (!match) {
    throw new Error(`Invalid forecast run start: ${forecastStart || 'missing'}`);
  }
  return Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]), Number(match[4]));
}

export function toForecastRun(meta: ForecastMetadata, model: ForecastModel = NOAA): ForecastRun {
  return {
    model: model.id,
    staticPrefix: model.staticPrefix,
    start: parseRunStart(meta.forecast_start),
    run: meta.forecast_start,
    updated: Date.parse(meta.timestamp),
    hours: Array.isArray(meta.hours) && meta.hours.length ? meta.hours : DEFAULT_HOURS,
    heatmap: meta.heatmap_bounds ? heatmapCorners(meta.heatmap_bounds) : null,
    nwps: (meta.nwps_layers ?? []).map((l) => ({
      id: `nwps-${l.grid}`,
      grid: l.grid,
      coordinates: nwpsCorners(l.bounds),
      hours: new Set(l.hours),
    })),
  };
}

const pad3 = (hour: number) => String(hour).padStart(3, '0');

// Per-run query strings: every run reuses the filenames, and the server
// caches by ?run= (TestStaticHandlerCachesByRun), so frames cache for the
// whole run and never mix runs.
export function heatmapFrameURL(run: ForecastRun, hour: number): string {
  return `${API_URL}${run.staticPrefix}/heatmap_${pad3(hour)}.webp?run=${encodeURIComponent(run.run)}`;
}

export function nwpsFrameURL(run: ForecastRun, layer: NwpsLayer, hour: number): string {
  return `${API_URL}${run.staticPrefix}/nwps_${layer.grid}_${pad3(hour)}.png?run=${encodeURIComponent(run.run)}`;
}

/** Index of the forecast hour closest to a time (ms). */
export function nearestHourIndex(run: ForecastRun, now: number): number {
  let best = 0;
  let bestDiff = Infinity;
  run.hours.forEach((h, i) => {
    const diff = Math.abs(run.start + h * 3600e3 - now);
    if (diff < bestDiff) {
      best = i;
      bestDiff = diff;
    }
  });
  return best;
}

const REFRESH_AFTER_MS = 15 * 60 * 1000;

/** A model's current run; null while it loads, including after a switch. */
export function useForecastRun(model: ForecastModel) {
  const [run, setRun] = useState<ForecastRun | null>(null);
  const [error, setError] = useState<{ model: string; message: string } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const lastFetch = useRef(0);

  useEffect(() => {
    let cancelled = false;
    const load = () => {
      lastFetch.current = Date.now();
      api
        .metadata(model.staticPrefix)
        .then((meta) => {
          if (cancelled) return;
          const next = toForecastRun(meta, model);
          // Keep the same object while the run is unchanged, so the map
          // doesn't reset its timeline on every foreground.
          setRun((prev) => (prev && runKey(prev) === runKey(next) && prev.updated === next.updated ? prev : next));
          setError(null);
        })
        .catch((e) => !cancelled && setError({ model: model.id, message: e instanceof Error ? e.message : String(e) }));
    };
    load();
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'active' && Date.now() - lastFetch.current > REFRESH_AFTER_MS) load();
    });
    return () => {
      cancelled = true;
      sub.remove();
    };
  }, [attempt, model]);

  return {
    run: run?.model === model.id ? run : null,
    error: error?.model === model.id ? error.message : null,
    reload: () => setAttempt((a) => a + 1),
  };
}
