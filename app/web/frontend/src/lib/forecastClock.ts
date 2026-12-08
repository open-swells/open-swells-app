export interface ForecastClock {
  timeZone: string;
  formatter(options: Intl.DateTimeFormatOptions): Intl.DateTimeFormat;
  parts(date: Date): Record<string, number>;
  dateKey(date: Date): string;
  atHour(key: string, hour: number): Date;
  dayBounds(key: string): { start: Date; end: Date };
  hour(date: Date): number;
  zoneName(date?: Date): string;
  note(date?: Date): string;
}

export function createForecastClock(timeZone?: string): ForecastClock {
  const tz = timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  const formatter = (options: Intl.DateTimeFormatOptions) =>
    new Intl.DateTimeFormat(undefined, { ...options, timeZone: tz });
  const calendar = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
  const parts = (date: Date): Record<string, number> =>
    Object.fromEntries(
      calendar
        .formatToParts(date)
        .filter((p) => p.type !== 'literal')
        .map((p) => [p.type, Number(p.value)]),
    );
  const dateKey = (date: Date) => {
    const p = parts(date);
    return `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
  };
  const offset = (date: Date) => {
    const p = parts(date);
    return (
      Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) -
      Math.floor(+date / 1000) * 1000
    );
  };
  const atHour = (key: string, hour: number) => {
    const [y, m, d] = key.split('-').map(Number);
    const wall = Date.UTC(y, m - 1, d, hour);
    const offsets = new Set([-36, 0, 36].map((h) => offset(new Date(wall + h * 3600e3))));
    const candidates = [...offsets].map((o) => {
      const instant = wall - o;
      return { instant, local: instant + offset(new Date(instant)) };
    });
    const exact = candidates.filter((c) => c.local === wall).sort((a, b) => a.instant - b.instant);
    const forward = candidates.filter((c) => c.local > wall).sort((a, b) => a.local - b.local);
    return new Date((exact[0] || forward[0]).instant);
  };
  const dayBounds = (key: string) => ({ start: atHour(key, 0), end: atHour(key, 24) });
  const hour = (date: Date) => {
    const p = parts(date);
    return p.hour + p.minute / 60;
  };
  const zoneName = (date = new Date()) =>
    formatter({ timeZoneName: 'short' })
      .formatToParts(date)
      .find((p) => p.type === 'timeZoneName')?.value || tz;
  const note = (date = new Date()) => {
    const minutes = Math.round((offset(date) + date.getTimezoneOffset() * 60000) / 60000);
    if (!minutes) return `Times in ${zoneName(date)} · same time as you`;
    const magnitude = Math.abs(minutes);
    const duration = [
      Math.floor(magnitude / 60) ? `${Math.floor(magnitude / 60)}h` : '',
      magnitude % 60 ? `${magnitude % 60}m` : '',
    ]
      .filter(Boolean)
      .join(' ');
    return `Times in ${zoneName(date)} · ${duration} ${minutes > 0 ? 'ahead of' : 'behind'} you`;
  };
  return { timeZone: tz, formatter, parts, dateKey, atHour, dayBounds, hour, zoneName, note };
}
