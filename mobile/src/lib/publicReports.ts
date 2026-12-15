import type { BuoySummary, SpotSummary } from './api';

// Public v1 reports have no daily outlook. Keep it empty until the server
// supports the richer mobile summary routes.
type Location = { id: string; name: string; lat: number; lon: number };
type SpotReport = Location & {
  region?: string;
  report?: {
    surf?: string;
    rating?: string;
    swell_ft?: string;
    swell_period_s?: string;
    swell_dir_deg?: string;
    wind_mph?: string;
    wind_dir_deg?: string;
  };
};
type Partition = { height_ft?: number; period_s?: number; dir_deg?: number };
type BuoyReport = Location & {
  waves?: { observed_at?: string; wave_height_ft?: number; swell?: Partition; wind_sea?: Partition };
  wind?: { observed_at?: string; speed_mph?: number; dir_deg?: number; water_temp_c?: number };
};

function numeric(value?: string) {
  return value?.trim() && Number.isFinite(Number(value)) ? Number(value) : undefined;
}

export function spotSummary({ report, ...place }: SpotReport): SpotSummary {
  const heightFt = numeric(report?.swell_ft);
  const speedMph = numeric(report?.wind_mph);
  return {
    ...place,
    kind: 'spot',
    days: [],
    outlook: [],
    today: [],
    now: report && {
      surf: report.surf,
      condition: report.rating,
      primary:
        heightFt == null
          ? undefined
          : {
              heightFt,
              periodS: numeric(report.swell_period_s),
              degrees: numeric(report.swell_dir_deg),
            },
      wind: speedMph == null ? undefined : { speedMph, degrees: numeric(report.wind_dir_deg) },
    },
  };
}

function train(part?: Partition) {
  if (part?.height_ft == null) return undefined;
  return { heightFt: part.height_ft, periodS: part.period_s, degrees: part.dir_deg };
}

export function buoySummary({ waves, wind, ...place }: BuoyReport): BuoySummary {
  const time = waves?.observed_at ?? wind?.observed_at;
  return {
    ...place,
    kind: 'buoy',
    days: [],
    now: (waves || wind) && {
      observedMs: time ? Date.parse(time) : undefined,
      seasFt: waves?.wave_height_ft,
      swell: train(waves?.swell),
      windSea: train(waves?.wind_sea),
      wind: wind?.speed_mph == null ? undefined : { speedMph: wind.speed_mph, degrees: wind.dir_deg },
      waterTempC: wind?.water_temp_c,
    },
  };
}
