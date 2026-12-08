import type { ForecastClock } from './forecastClock';

export interface SunSite {
  lat: number;
  lon: number;
}

export interface SunWindow {
  rises: number[];
  sets: number[];
  nights: Array<{ start: number; end: number }>;
}

const RAD = Math.PI / 180;
const HORIZON = -0.833;

export function sunElevation(lat: number, lon: number, ms: number): number {
  const d = new Date(ms);
  const y = d.getUTCFullYear();
  const day =
    Math.round((Date.UTC(y, d.getUTCMonth(), d.getUTCDate()) - Date.UTC(y, 0, 1)) / 864e5) + 1;
  const hour = (((ms % 864e5) + 864e5) % 864e5) / 36e5;
  const g = ((2 * Math.PI) / 365) * (day - 1 + (hour - 12) / 24);
  const decl =
    0.006918 -
    0.399912 * Math.cos(g) +
    0.070257 * Math.sin(g) -
    0.006758 * Math.cos(2 * g) +
    0.000907 * Math.sin(2 * g) -
    0.002697 * Math.cos(3 * g) +
    0.00148 * Math.sin(3 * g);
  const eqTime =
    229.18 *
    (0.000075 +
      0.001868 * Math.cos(g) -
      0.032077 * Math.sin(g) -
      0.014615 * Math.cos(2 * g) -
      0.040849 * Math.sin(2 * g));
  const hourAngle = ((hour * 60 + eqTime + 4 * lon) / 4 - 180) * RAD;
  const sinElev =
    Math.sin(lat * RAD) * Math.sin(decl) +
    Math.cos(lat * RAD) * Math.cos(decl) * Math.cos(hourAngle);
  return Math.asin(sinElev) / RAD;
}

export function createSunHelper(clock: ForecastClock) {
  function between(site: SunSite | null, startMs: number, endMs: number): SunWindow {
    const res: SunWindow = { rises: [], sets: [], nights: [] };
    if (!site || !(endMs > startMs)) return res;
    const up = (t: number) => sunElevation(site.lat, site.lon, t) > HORIZON;
    const crossing = (a: number, b: number) => {
      const ua = up(a);
      for (let i = 0; i < 14; i++) {
        const m = (a + b) / 2;
        if (up(m) === ua) a = m;
        else b = m;
      }
      return Math.round((a + b) / 2);
    };
    let prev = startMs;
    let prevUp = up(startMs);
    let nightStart: number | null = prevUp ? null : startMs;
    while (prev < endMs) {
      const t = Math.min(prev + 600e3, endMs);
      const u = up(t);
      if (u !== prevUp) {
        const c = crossing(prev, t);
        if (u) {
          res.rises.push(c);
          if (nightStart !== null) res.nights.push({ start: nightStart, end: c });
          nightStart = null;
        } else {
          res.sets.push(c);
          nightStart = c;
        }
      }
      prev = t;
      prevUp = u;
    }
    if (nightStart !== null) res.nights.push({ start: nightStart, end: endMs });
    return res;
  }

  const timeFmt = clock.formatter({ hour: 'numeric', minute: '2-digit' });
  const shortTime = (ms: number) =>
    timeFmt.format(new Date(ms)).toLowerCase().replace(/\s/g, '');

  return { elevation: sunElevation, between, shortTime };
}
