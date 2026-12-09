import { describe, expect, it } from 'vitest';
import {
  DEFAULT_MAP_VIEW,
  GUESSED_VIEW_ZOOM,
  guessViewFromTimeZone,
  MAP_VIEW_STORAGE_KEY,
  formatTimeParam,
  initialMapView,
  mapSearch,
  parseMapUrl,
  parseTimeParam,
  readStoredView,
  storeView,
} from './mapState';
import { foldText } from './search';

function memoryStorage(initial: Record<string, string> = {}) {
  const data = { ...initial };
  return {
    data,
    getItem: (k: string) => (k in data ? data[k] : null),
    setItem: (k: string, v: string) => {
      data[k] = v;
    },
  };
}

const throwingStorage = {
  getItem: () => {
    throw new Error('SecurityError');
  },
  setItem: () => {
    throw new Error('QuotaExceededError');
  },
};

describe('map URL state', () => {
  it('round-trips a view, hour and model', () => {
    const t = new Date(Date.UTC(2026, 11, 9, 15));
    const search = mapSearch('?spot=pipeline', { lat: 21.66512, lng: -158.05321, zoom: 10.456 }, t, 'sfno');
    expect(search).toBe('?spot=pipeline&lat=21.6651&lng=-158.0532&z=10.46&t=2026-12-09T15Z&model=sfno');
    const parsed = parseMapUrl(search);
    expect(parsed.view).toEqual({ lat: 21.6651, lng: -158.0532, zoom: 10.46 });
    expect(parsed.time?.getTime()).toBe(t.getTime());
    expect(parsed.model).toBe('sfno');
  });

  it('drops t at "now" and model for the default', () => {
    const search = mapSearch('?t=2026-12-09T15Z&model=sfno', { lat: 33.1, lng: -119.07, zoom: 3 }, null, 'noaa');
    expect(search).toBe('?lat=33.10&lng=-119.07&z=3');
  });

  it('wraps longitudes and rejects nonsense', () => {
    expect(parseMapUrl('?lat=10&lng=190&z=4').view).toEqual({ lat: 10, lng: -170, zoom: 4 });
    expect(parseMapUrl('?lat=95&lng=0').view).toBeNull();
    expect(parseMapUrl('?lat=abc&lng=0').view).toBeNull();
    expect(parseMapUrl('?lat=10').view).toBeNull();
    expect(parseMapUrl('?lat=10&lng=20').view).toEqual({ lat: 10, lng: 20, zoom: 9 });
    expect(parseMapUrl('?lat=&lng=').view).toBeNull();
    expect(parseMapUrl('?lat=10&lng=20&z=').view).toEqual({ lat: 10, lng: 20, zoom: 9 });
  });

  it('parses only well-formed hours', () => {
    expect(formatTimeParam(new Date(Date.UTC(2026, 0, 2, 3, 45)))).toBe('2026-01-02T03Z');
    expect(parseTimeParam('2026-01-02T03Z')?.toISOString()).toBe('2026-01-02T03:00:00.000Z');
    expect(parseTimeParam('2026-01-02T25Z')).toBeNull();
    expect(parseTimeParam('2026-02-31T12Z')).toBeNull();
    expect(parseTimeParam('2026-13-01T00Z')).toBeNull();
    expect(parseTimeParam('yesterday')).toBeNull();
    expect(parseTimeParam(null)).toBeNull();
  });
});

describe('remembered map view', () => {
  it('stores and reads the last view', () => {
    const storage = memoryStorage();
    storeView({ lat: 38.5, lng: -9.3, zoom: 8 }, storage);
    expect(JSON.parse(storage.data[MAP_VIEW_STORAGE_KEY])).toEqual({ lat: 38.5, lng: -9.3, zoom: 8 });
    expect(readStoredView(storage)).toEqual({ lat: 38.5, lng: -9.3, zoom: 8 });
  });

  it('survives blocked or corrupt storage', () => {
    expect(() => storeView({ lat: 1, lng: 2, zoom: 3 }, throwingStorage)).not.toThrow();
    expect(readStoredView(throwingStorage)).toBeNull();
    expect(readStoredView(memoryStorage({ [MAP_VIEW_STORAGE_KEY]: '{not json' }))).toBeNull();
    expect(readStoredView(memoryStorage({ [MAP_VIEW_STORAGE_KEY]: '{"lat":null,"lng":null,"zoom":null}' }))).toBeNull();
    expect(readStoredView(null)).toBeNull();
  });

  it('opens on a linked view, else the remembered one, else a time zone guess, else the default', () => {
    const storage = memoryStorage({ [MAP_VIEW_STORAGE_KEY]: JSON.stringify({ lat: 43.6, lng: -1.4, zoom: 9 }) });
    expect(initialMapView('?lat=21.6&lng=-158&z=10', storage, 'Europe/Lisbon')).toEqual({ lat: 21.6, lng: -158, zoom: 10 });
    expect(initialMapView('', storage, 'Europe/Lisbon')).toEqual({ lat: 43.6, lng: -1.4, zoom: 9 });
    expect(initialMapView('', memoryStorage(), 'Europe/Lisbon')).toEqual({ lat: 38.7, lng: -9.1, zoom: GUESSED_VIEW_ZOOM });
    expect(initialMapView('', memoryStorage(), null)).toEqual(DEFAULT_MAP_VIEW);
    expect(initialMapView('', throwingStorage, 'UTC')).toEqual(DEFAULT_MAP_VIEW);
  });

  it('guesses a region from the time zone, including old aliases', () => {
    expect(guessViewFromTimeZone('America/Los_Angeles')).toEqual({ lat: 34.1, lng: -118.2, zoom: GUESSED_VIEW_ZOOM });
    expect(guessViewFromTimeZone('US/Pacific')).toEqual(guessViewFromTimeZone('America/Los_Angeles'));
    expect(guessViewFromTimeZone('Asia/Calcutta')).toEqual(guessViewFromTimeZone('Asia/Kolkata'));
    expect(guessViewFromTimeZone('Etc/UTC')).toBeNull();
    expect(guessViewFromTimeZone('Not/AZone')).toBeNull();
    expect(guessViewFromTimeZone('constructor')).toBeNull();
    expect(guessViewFromTimeZone(null)).toBeNull();
  });
});

describe('foldText', () => {
  it('ignores case and accents', () => {
    expect(foldText('Nazaré')).toBe('nazare');
    expect(foldText('PAVÓNES')).toBe('pavones');
    expect(foldText('São Tomé')).toContain(foldText('sao tome'));
    expect(foldText(undefined)).toBe('');
  });
});
