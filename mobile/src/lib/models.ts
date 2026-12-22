import type { ForecastRun } from './forecastRun';

// The wave forecast models the server offers (app/server/models.go).
export type ForecastModel = {
  id: string;
  name: string;
  staticPrefix: string;
  default?: boolean;
  available?: boolean;
};

export const NOAA: ForecastModel = { id: 'noaa', name: 'NOAA GFS-Wave', staticPrefix: '/static', default: true };

// Until /api/models answers, and for servers that predate it.
export const FALLBACK_MODELS: ForecastModel[] = [
  NOAA,
  { id: 'sfno', name: 'OpenSwells SFNO', staticPrefix: '/static/models/sfno' },
];

/** `path` with ?model= for any model but the server's default. */
export function withModel(path: string, modelId?: string): string {
  if (!modelId || modelId === NOAA.id) return path;
  return `${path}${path.includes('?') ? '&' : '?'}model=${encodeURIComponent(modelId)}`;
}

/** What tells one set of frames from another: the model and its run. */
export const runKey = (run: Pick<ForecastRun, 'model' | 'run'>) => `${run.model}-${run.run}`;
