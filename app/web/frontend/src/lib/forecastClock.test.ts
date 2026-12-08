import { describe, expect, it } from 'vitest';
import { createForecastClock } from './forecastClock';
import { createSunHelper } from './sun';

describe('createForecastClock', () => {
  it('computes local date keys and day bounds in an IANA timezone', () => {
    const clock = createForecastClock('America/Los_Angeles');
    // 2026-06-15 19:00 UTC is 12:00 PDT on 2026-06-15
    const noon = new Date('2026-06-15T19:00:00Z');
    expect(clock.dateKey(noon)).toBe('2026-06-15');
    expect(clock.hour(noon)).toBe(12);

    const bounds = clock.dayBounds('2026-06-15');
    expect(bounds.end.getTime() - bounds.start.getTime()).toBe(24 * 3600 * 1000);
  });

  it('handles DST spring-forward 23-hour day', () => {
    const clock = createForecastClock('America/Los_Angeles');
    const bounds = clock.dayBounds('2026-03-08');
    expect(bounds.end.getTime() - bounds.start.getTime()).toBe(23 * 3600 * 1000);
  });
});

describe('createSunHelper', () => {
  it('finds one sunrise and one sunset for a mid-latitude day', () => {
    const clock = createForecastClock('America/Los_Angeles');
    const sun = createSunHelper(clock);
    const bounds = clock.dayBounds('2026-06-15');
    const res = sun.between({ lat: 37.76, lon: -122.51 }, bounds.start.getTime(), bounds.end.getTime());
    expect(res.rises).toHaveLength(1);
    expect(res.sets).toHaveLength(1);
    expect(res.rises[0]).toBeLessThan(res.sets[0]);
    expect(res.nights.length).toBeGreaterThanOrEqual(2);
  });
});
