import { buoySummary, spotSummary } from './publicReports';
import { API_URL } from './config';
import { viewerTimeZone } from './format';
import { NOAA, withModel } from './models';
import type { TideTable } from './tides';

// Shapes of the Go server's JSON (app/server/mobile_api.go and the
// existing /api routes). Heights in feet, speeds in mph, degrees true.

export type SpotListItem = { id: string; name: string; region?: string; lat: number; lon: number };
export type BuoyListItem = { stationId: string; name: string; latitude: number; longitude: number };
export type BeachListItem = {
  zoneId: string;
  zoneName: string;
  office: string;
  lat: number;
  lon: number;
  headlines?: string[];
  ripRisk?: string;
  surfHeight?: string;
  periodName?: string;
};

export type BeachPeriod = {
  name: string;
  ripRisk?: string;
  surfHeight?: string;
  waterTemp?: string;
  winds?: string;
  remarks?: string;
  tides?: string[];
};
export type BeachDetail = {
  zoneId: string;
  zoneName: string;
  office: string;
  headlines?: string[];
  periods: BeachPeriod[];
  geometry?: GeoJSON.Geometry;
};

export type Train = { heightFt: number; periodS?: number; degrees?: number };
export type Wind = { speedMph: number; gustMph?: number; degrees?: number };

export type Day = {
  date: string;
  label: string;
  surf: string;
  heightFt: number;
  condition?: string;
  score: number;
};

export type OutlookHour = { t: number; ft: number; surf: string; score: number; rating: string; light: boolean };

export type SpotSummary = {
  kind: 'spot';
  id: string;
  name: string;
  region?: string;
  lat: number;
  lon: number;
  now?: {
    validMs?: number;
    surf?: string;
    condition?: string;
    primary?: Train;
    primaryIsWindSea?: boolean;
    swellFt?: number;
    secondary?: Train;
    windSea?: Train;
    wind?: Wind;
  };
  days: Day[];
  today: { t: number; score: number; condition: string }[];
  outlook: OutlookHour[];
  tide?: TideTable;
  error?: string;
};

export type BuoySummary = {
  kind: 'buoy';
  id: string;
  name: string;
  lat: number;
  lon: number;
  offline?: boolean;
  offlineSince?: string;
  now?: {
    observedMs?: number;
    seasFt?: number;
    swell?: Train;
    windSea?: Train;
    steepness?: string;
    wind?: Wind;
    airTempC?: number;
    waterTempC?: number;
  };
  days: Day[];
  error?: string;
};

export type ForecastMetadata = {
  timestamp: string;
  forecast_start: string; // "20261124_18Z"
  hours: number[];
  heatmap_bounds?: { west: number; east: number; north: number; south: number };
  nwps_layers?: {
    grid: string;
    bounds: { west: number; east: number; north: number; south: number };
    hours: number[];
  }[];
};

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

export async function getJSON<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`${API_URL}${path}`, init);
  if (!response.ok) {
    let message = `${response.status} ${response.statusText}`;
    try {
      const body = await response.json();
      if (body?.error) message = body.error;
    } catch {}
    throw new ApiError(response.status, message);
  }
  return response.json() as Promise<T>;
}

async function report<T, U>(path: string, fallback: string, convert: (data: U) => T): Promise<T> {
  try {
    return await getJSON<T>(path);
  } catch (error) {
    if (!(error instanceof ApiError) || error.status !== 404) throw error;
    return convert(await getJSON<U>(fallback));
  }
}

export const api = {
  spots: () => getJSON<SpotListItem[]>('/api/spots'),
  buoys: () => getJSON<BuoyListItem[]>('/api/buoys'),
  beaches: () => getJSON<BeachListItem[]>('/api/beaches'),
  beach: (zoneId: string) => getJSON<BeachDetail>(`/api/beach/${encodeURIComponent(zoneId)}`),
  spotReport: (id: string, modelId?: string) =>
    report(
      withModel(`/api/spot-report/${encodeURIComponent(id)}?tz=${encodeURIComponent(viewerTimeZone())}`, modelId),
      withModel(`/api/v1/spots/${encodeURIComponent(id)}/report`, modelId),
      spotSummary,
    ),
  buoyReport: (id: string) =>
    report(`/api/buoy-report/${encodeURIComponent(id)}`, `/api/v1/buoys/${encodeURIComponent(id)}/report`, buoySummary),
  // The forecast route carries the whole tide table; one hour of the rest keeps it small.
  tides: (spotId: string) =>
    getJSON<{ tide?: TideTable }>(`/api/v1/spots/${encodeURIComponent(spotId)}/forecast?hours=1`).then(
      (forecast) => forecast.tide ?? null,
    ),
  metadata: (staticPrefix = NOAA.staticPrefix) =>
    getJSON<ForecastMetadata>(`${staticPrefix}/metadata.json`, { cache: 'no-store' } as RequestInit),
};

/**
 * Page URLs the forecast WebView opens: the same pages the web map embeds.
 * `day` (YYYY-MM-DD) opens on that day; only spot pages take a model.
 */
export function forecastPageURL(
  kind: 'spot' | 'buoy' | 'beach',
  id: string,
  { modelId, day }: { modelId?: string; day?: string } = {},
): string {
  const query = day ? `?day=${encodeURIComponent(day)}` : '';
  switch (kind) {
    case 'spot':
      return withModel(`${API_URL}/surf-spots/${encodeURIComponent(id)}${query}`, modelId);
    case 'buoy':
      return `${API_URL}/forecast/${encodeURIComponent(id)}${query}`;
    case 'beach':
      return `${API_URL}/beach/${encodeURIComponent(id)}`;
  }
}
