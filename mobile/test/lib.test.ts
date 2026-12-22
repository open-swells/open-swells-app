/// <reference types="bun" />
// Unit tests for the app's pure logic, run with `bun test`. React Native
// and Expo modules are stubbed: these cover the data handling, not the UI.
import { describe, expect, mock, test } from 'bun:test';

// React Native's dev flag, as Metro defines it in development builds.
(globalThis as { __DEV__?: boolean }).__DEV__ = true;

mock.module('react-native', () => ({
  Platform: {
    OS: 'ios',
    select: <T>(spec: { ios?: T; android?: T; default?: T }) => spec.ios ?? spec.default,
  },
  AppState: { addEventListener: () => ({ remove() {} }) },
}));
mock.module('expo-constants', () => ({ default: { expoConfig: { hostUri: '192.168.1.20:8082' } } }));

const { API_URL, GOOGLE_IOS_CLIENT_ID, GOOGLE_WEB_CLIENT_ID } = await import('../src/lib/config');
const { prepareStyle, LAND_MASK_ID } = await import('../src/lib/mapStyle');
const { toForecastRun, heatmapFrameURL, nwpsFrameURL, nearestHourIndex } = await import('../src/lib/forecastRun');
const { mapLink, guessView, normalizeView } = await import('../src/lib/mapView');
const { withModel, runKey, FALLBACK_MODELS } = await import('../src/lib/models');
const { parseFavorites, withFavorite, afterMerge } = await import('../src/lib/deviceFavorites');
const { forecastPageURL } = await import('../src/lib/api');
const { fontFace } = await import('../src/lib/theme');
const { makeUnits } = await import('../src/lib/units');
const { savedLocations, searchDirectory } = await import('../src/lib/directory');
const { bearing, cardinal, localDayKey } = await import('../src/lib/format');
const { tideAt } = await import('../src/lib/tides');
const { orderFavoriteRows } = await import('../src/lib/favoritesOrder');

describe('config', () => {
  test('iOS has public Google IDs even when Expo omits manifest extras', async () => {
    const { default: defaults } = await import('../google-ios.json');
    expect(GOOGLE_IOS_CLIENT_ID).toBe(process.env.EXPO_PUBLIC_GOOGLE_IOS_CLIENT_ID?.trim() || defaults.iosClientId);
    expect(GOOGLE_WEB_CLIENT_ID).toBe(process.env.EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID?.trim() || defaults.webClientId);
  });

  test('development uses the Metro host for the Go server', () => {
    expect(API_URL).toBe('http://192.168.1.20:8081');
  });
});

describe('prepareStyle', () => {
  const base = {
    version: 8,
    sources: { protomaps: { type: 'vector', url: 'x' } },
    layers: [
      { id: 'background', type: 'background', paint: { 'background-color': '#fff' } },
      { id: 'landcover', type: 'fill', source: 'protomaps', 'source-layer': 'landuse' },
      { id: 'waterway', type: 'line', source: 'protomaps', 'source-layer': 'water' },
      { id: 'water', type: 'fill', source: 'protomaps', 'source-layer': 'water' },
      { id: 'water_shadow', type: 'fill', source: 'protomaps', 'source-layer': 'water' },
      { id: 'road', type: 'line', source: 'protomaps', 'source-layer': 'roads' },
      {
        id: 'label',
        type: 'symbol',
        source: 'protomaps',
        'source-layer': 'places',
        layout: { 'text-font': ['Montserrat Medium'] },
      },
    ],
  } as never;

  test('orders water, land mask, moved lines, roads, labels (as the web map)', () => {
    const { style, labelFont } = prepareStyle(base);
    if (typeof style === 'string') throw new Error('expected a style object');
    expect(style.layers.map((l) => l.id)).toEqual([
      'background',
      'landcover',
      'water',
      'water_shadow',
      LAND_MASK_ID,
      'lake-mask',
      'waterway',
      'road',
      'label',
    ]);
    expect(labelFont).toEqual(['Montserrat Medium']);
    expect(prepareStyle(base).waterLayerId).toBe('water_shadow');
  });

  test('darkens land and hides landcover', () => {
    const { style } = prepareStyle(base);
    if (typeof style === 'string') throw new Error('expected a style object');
    const bg = style.layers.find((l) => l.id === 'background') as unknown as { paint: Record<string, string> };
    expect(bg.paint['background-color']).toBe('#26282e');
    const cover = style.layers.find((l) => l.id === 'landcover') as unknown as { layout: Record<string, string> };
    expect(cover.layout.visibility).toBe('none');
  });
});

describe('forecast run', () => {
  const run = toForecastRun({
    timestamp: '2026-11-25T03:40:16Z',
    forecast_start: '20261124_18Z',
    hours: [0, 1, 2, 120, 123],
    heatmap_bounds: { west: -180, east: 179.83, north: 85, south: -85 },
    nwps_layers: [{ grid: 'cg1', bounds: { west: 236.64, east: 243.5, north: 36.1, south: 32.08 }, hours: [0, 1] }],
  });

  test('parses the run start', () => {
    expect(run.start).toBe(Date.UTC(2026, 10, 24, 18));
  });

  test('a global heatmap spans 360 degrees from its west edge', () => {
    expect(run.heatmap).toEqual([
      [-180, 85],
      [180, 85],
      [180, -85],
      [-180, -85],
    ]);
  });

  test('NWPS bounds shift from 0..360', () => {
    expect(run.nwps[0].coordinates[0][0]).toBeCloseTo(-123.36);
    expect(run.nwps[0].hours.has(1)).toBe(true);
  });

  test('frame URLs carry the run', () => {
    expect(heatmapFrameURL(run, 2)).toBe(`${API_URL}/static/heatmap_002.webp?run=20261124_18Z`);
    expect(nwpsFrameURL(run, run.nwps[0], 123)).toBe(`${API_URL}/static/nwps_cg1_123.png?run=20261124_18Z`);
  });

  test('the timeline opens on the hour nearest now', () => {
    expect(nearestHourIndex(run, run.start + 1.4 * 3600e3)).toBe(1);
    expect(nearestHourIndex(run, run.start + 122 * 3600e3)).toBe(4);
  });

  test('rejects missing or malformed forecast_start', () => {
    expect(() =>
      toForecastRun({
        timestamp: '2026-11-25T03:40:16Z',
        forecast_start: '',
        hours: [],
      }),
    ).toThrow('Invalid forecast run start');
  });
});

describe('favorites ordering', () => {
  const summary = {
    spots: [
      {
        kind: 'spot' as const,
        id: 'rincon',
        name: 'Rincon',
        lat: 34.37,
        lon: -119.47,
        days: [],
        today: [],
        outlook: [],
      },
      {
        kind: 'spot' as const,
        id: 'malibu',
        name: 'Malibu',
        lat: 34.03,
        lon: -118.68,
        days: [],
        today: [],
        outlook: [],
      },
    ],
    buoys: [{ kind: 'buoy' as const, id: '46221', name: 'Santa Monica Bay', lat: 33.86, lon: -118.64, days: [] }],
    order: ['buoy:46221', 'spot:malibu', 'spot:rincon'],
  };

  test('respects unified custom order and filters cleanly', () => {
    const all = orderFavoriteRows(summary, ['rincon', 'malibu'], ['46221'], [], 'all');
    expect(all.map((r) => `${r.kind}:${r.id}`)).toEqual(['buoy:46221', 'spot:malibu', 'spot:rincon']);

    const spotsOnly = orderFavoriteRows(summary, ['rincon', 'malibu'], ['46221'], [], 'spot');
    expect(spotsOnly.map((r) => r.id)).toEqual(['malibu', 'rincon']);

    const afterRemoval = orderFavoriteRows(summary, ['rincon'], ['46221'], ['spot:rincon', 'buoy:46221'], 'all');
    expect(afterRemoval.map((r) => `${r.kind}:${r.id}`)).toEqual(['spot:rincon', 'buoy:46221']);
  });
});

describe('units', () => {
  test('surf labels convert like units.js', () => {
    const metric = makeUnits('metric');
    expect(metric.surf('3–4ft')).toBe('0.9–1.2m');
    expect(metric.surf('<1ft')).toBe('<0.3m');
    expect(makeUnits('imperial').surf('3–4ft')).toBe('3–4ft');
  });

  test('heights and speeds', () => {
    expect(makeUnits('imperial').height(4.25)).toBe('4.3 ft');
    expect(makeUnits('metric').height(3.28084)).toBe('1.0 m');
    expect(makeUnits('metric').speed(10)).toBe('16 km/h');
    expect(makeUnits('imperial').tempC(20)).toBe('68°F');
  });
});

describe('search', () => {
  const directory = {
    spots: [
      {
        id: 'malibu-first-point',
        name: 'Malibu (First Point)',
        region: 'USA, California, LA County',
        lat: 34,
        lon: -118.7,
      },
      { id: 'little-malibu', name: 'Little Malibu', region: 'USA, California', lat: 34, lon: -118 },
      { id: 'rincon', name: 'Rincon', region: 'USA, California, Santa Barbara', lat: 34.4, lon: -119.5 },
    ],
    buoys: [{ stationId: '46221', name: 'Santa Monica Bay, CA', latitude: 33.86, longitude: -118.64 }],
  } as never;

  test('prefix matches rank first', () => {
    expect(searchDirectory(directory, 'malibu').map((r) => r.id)).toEqual(['malibu-first-point', 'little-malibu']);
  });

  test('finds buoys by station id and regions by name', () => {
    expect(searchDirectory(directory, '4622')[0]).toMatchObject({ kind: 'buoy', id: '46221' });
    expect(searchDirectory(directory, 'santa barbara')[0].id).toBe('rincon');
  });

  test('ignores one-letter queries', () => {
    expect(searchDirectory(directory, 'm')).toEqual([]);
  });
});

describe('format', () => {
  test('tide between turns, and toward the next one', () => {
    const events = [
      { t: 0, v: 0, high: false },
      { t: 6 * 3600e3, v: 2, high: true },
    ];
    const mid = tideAt({ events }, 3 * 3600e3);
    expect(mid?.ft).toBeCloseTo(3.28, 2);
    expect(mid?.next.high).toBe(true);
    // Hourly predictions win over the curve between turns.
    expect(tideAt({ events, hourly: { start: 0, v: [0, 1, 2] } }, 1.5 * 3600e3)?.ft).toBeCloseTo(4.92, 2);
    expect(tideAt({ events }, 7 * 3600e3)).toBeNull();
    expect(tideAt({}, 0)).toBeNull();
  });
  test('bearings read as on the forecast pages', () => {
    expect(bearing(291)).toBe('WNW 291°');
    expect(bearing(0)).toBe('N 0°');
    expect(bearing(undefined)).toBe('');
  });
  test('cardinal points', () => {
    expect(cardinal(0)).toBe('N');
    expect(cardinal(248)).toBe('WSW');
    expect(cardinal(359)).toBe('N');
    expect(cardinal(undefined)).toBe('');
  });

  test('day keys are local dates', () => {
    expect(localDayKey(new Date(2026, 0, 5, 23, 30).getTime())).toBe('2026-01-05');
  });
});

const { spotSummary, buoySummary } = await import('../src/lib/publicReports');
const location = { id: 'test', name: 'Test', lat: 35, lon: -120 };

describe('public report fallback', () => {
  test('retains zero values and ignores missing wave fields', () => {
    const result = spotSummary({
      ...location,
      report: { surf: '2ft', wind_mph: '0', swell_ft: '2', swell_dir_deg: '0', swell_period_s: '--' },
    });
    expect(result.now?.wind?.speedMph).toBe(0);
    expect(result.now?.primary).toEqual({ heightFt: 2, degrees: 0, periodS: undefined });
    expect(spotSummary(location).now).toBeUndefined();
  });
  test('converts buoy measurements and observation time', () => {
    const observed = '2026-12-14T12:00:00Z';
    const result = buoySummary({
      ...location,
      waves: {
        observed_at: observed,
        wave_height_ft: 4,
        swell: { height_ft: 3, period_s: 12, dir_deg: 270 },
      },
    });
    expect(result.now?.observedMs).toBe(Date.parse(observed));
    expect(result.now?.swell).toEqual({ heightFt: 3, periodS: 12, degrees: 270 });
    expect(result.days).toEqual([]);
  });
});

test('saved search shortcuts follow custom order and skip missing locations', () => {
  const directory = {
    spotById: new Map([['test', location]]),
    buoyById: new Map([['123', { stationId: '123', name: 'Buoy', latitude: 34, longitude: -120 }]]),
  };
  const items = savedLocations(directory, {
    spots: ['test', 'gone'],
    buoys: ['123'],
    order: ['buoy:123', 'spot:gone', 'buoy:123'],
  });
  expect(items.map((item) => item.id)).toEqual(['123', 'test']);
});

describe('forecast models', () => {
  const sfno = FALLBACK_MODELS[1];
  test('only a non-default model is named in URLs', () => {
    expect(withModel('/a?tz=x', 'noaa')).toBe('/a?tz=x');
    expect(withModel('/a?tz=x', 'sfno')).toBe('/a?tz=x&model=sfno');
    expect(withModel('/a', 'sfno')).toBe('/a?model=sfno');
    expect(forecastPageURL('spot', 'rincon', { modelId: 'sfno', day: '2026-12-24' })).toEndWith(
      '/surf-spots/rincon?day=2026-12-24&model=sfno',
    );
    expect(forecastPageURL('buoy', '46025', { modelId: 'sfno' })).toEndWith('/forecast/46025');
  });

  test('each model has its own frames, even for the same run', () => {
    const meta = { timestamp: '2026-12-22T04:04:35Z', forecast_start: '20261221_18Z', hours: [0, 6, 12] };
    const noaa = toForecastRun(meta);
    const ours = toForecastRun(meta, sfno);
    expect(heatmapFrameURL(noaa, 6)).toContain('/static/heatmap_006.webp');
    expect(heatmapFrameURL(ours, 6)).toContain('/static/models/sfno/heatmap_006.webp');
    expect(runKey(noaa)).not.toBe(runKey(ours));
  });
});

describe('map view', () => {
  test('links as the website does', () => {
    const view = { lat: 33.8008321, lng: -121.1572271, zoom: 5.456 };
    expect(mapLink('https://openswells.com', view, null, 'noaa')).toBe(
      'https://openswells.com/map?lat=33.801&lng=-121.157&z=5.46',
    );
    expect(mapLink('https://openswells.com', view, new Date('2026-12-24T15:00:00Z'), 'sfno')).toEndWith(
      '&t=2026-12-24T15Z&model=sfno',
    );
  });

  test('rejects bad stored views and guesses from the time zone', () => {
    expect(normalizeView({ lat: 95, lng: 0, zoom: 3 })).toBeNull();
    expect(normalizeView({ lat: 10, lng: 190, zoom: 3 })).toEqual({ lat: 10, lng: -170, zoom: 3 });
    expect(guessView('Australia/Sydney')?.lat).toBeLessThan(-30);
    expect(guessView('UTC')).toBeNull();
    expect(guessView('constructor')).toBeNull();
  });
});

describe('device favorites', () => {
  const list = parseFavorites({ spots: ['a', 'b'], buoys: ['1'], order: ['spot:b', 'spot:gone', 'buoy:1'] });

  test('order holds every saved place once', () => {
    expect(list.order).toEqual(['spot:b', 'buoy:1', 'spot:a']);
    expect(parseFavorites(null)).toEqual({ spots: [], buoys: [], order: [] });
  });

  test('adds and removes', () => {
    const added = withFavorite(list, 'buoy', '2', true);
    expect(added.order).toEqual(['spot:b', 'buoy:1', 'spot:a', 'buoy:2']);
    expect(withFavorite(added, 'buoy', '2', true)).toBe(added);
    expect(withFavorite(added, 'spot', 'b', false)).toMatchObject({
      spots: ['a'],
      order: ['buoy:1', 'spot:a', 'buoy:2'],
    });
  });

  test('a merge leaves only new and overflowing places on the device', () => {
    const now = withFavorite(list, 'spot', 'new', true);
    expect(afterMerge(now, list, ['spot:a']).order).toEqual(['spot:a', 'spot:new']);
    expect(afterMerge(list, list).order).toEqual([]);
  });
});

test('search ignores accents and puts favorites first', () => {
  const directory = {
    spots: [
      { id: 'pav', name: 'Pavónes', region: 'Costa Rica', lat: 8, lon: -83 },
      { id: 'pa', name: 'Pavones North', region: 'Costa Rica', lat: 8, lon: -83 },
    ],
    buoys: [],
  };
  expect(
    searchDirectory(directory, 'pavones')
      .map((r) => r.id)
      .sort(),
  ).toEqual(['pa', 'pav']);
  expect(searchDirectory(directory, 'pavones', 1, (_kind, id) => id === 'pa')[0].id).toBe('pa');
  expect(searchDirectory(directory, 'pavones', 1, (_kind, id) => id === 'pav')[0].id).toBe('pav');
});

test('each weight has its own font file', () => {
  expect(fontFace(false, '600')).toBe('Inter-SemiBold');
  expect(fontFace(false, 'bold')).toBe('Inter-SemiBold');
  expect(fontFace(false)).toBe('Inter-Regular');
  expect(fontFace(true, '700')).toBe('JetBrainsMono-Medium');
});
