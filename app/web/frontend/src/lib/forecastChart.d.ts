import type { SunSite } from './sun';

export interface ForecastChartOptions {
  stationId: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  forecast: any[];
  forecastDate: string;
  timeZone?: string;
  site?: SunSite | null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  tides?: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  conditions?: any[];
  runStartUnixMs?: number;
  initialDay?: string | null;
}

export interface ForecastChartHandle {
  getSelectedDay(): string | null;
  destroy(): void;
}

export function mountForecastChart(
  root: HTMLElement,
  opts: ForecastChartOptions,
): ForecastChartHandle;
