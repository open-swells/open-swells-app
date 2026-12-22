import { useEffect, useState } from 'react';

const CARDINALS = ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE', 'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW'];

/** Compass point for a bearing in degrees true. */
export function cardinal(degrees: number | null | undefined): string {
  if (degrees == null || !Number.isFinite(degrees)) return '';
  return CARDINALS[Math.round((((degrees % 360) + 360) % 360) / 22.5) % 16];
}

/** "WNW 291°": a bearing as the forecast pages write it. */
export function bearing(degrees: number | null | undefined): string {
  const point = cardinal(degrees);
  return point && `${point} ${Math.round(degrees as number)}°`;
}

/** The viewer's IANA time zone, for server-side day bucketing. */
export function viewerTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || '';
  } catch {
    return '';
  }
}

/** YYYY-MM-DD for a timestamp in the device's zone (the server's day keys). */
export function localDayKey(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export const dayFormatter = new Intl.DateTimeFormat(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
export const clockFormatter = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
export const tickFormatter = new Intl.DateTimeFormat(undefined, { weekday: 'short', day: 'numeric' });
export const hourFormatter = new Intl.DateTimeFormat(undefined, { hour: 'numeric' });

/** "12 min ago", "3 h ago" for an observation time. */
export function ago(ms: number | undefined | null, now: number): string {
  if (!ms) return '';
  const minutes = Math.max(0, Math.round((now - ms) / 60000));
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours} h ago`;
  return `${Math.round(hours / 24)} d ago`;
}

/** The current time, re-read every `intervalMs` (render stays pure). */
export function useNow(intervalMs = 60_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(id);
  }, [intervalMs]);
  return now;
}
