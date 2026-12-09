import { describe, expect, it } from 'vitest';
import { parseRoute } from './router';
import { buildSearchDirectory } from './appStore';

describe('parseRoute', () => {
  it('parses /map with query params', () => {
    const r = parseRoute('/map', '?spot=ocean-beach');
    expect(r.view).toBe('map');
    expect(r.favoritesSearchOpen).toBe(false);
    expect(r.search).toBe('?spot=ocean-beach');
  });

  it('parses /favorites', () => {
    const r = parseRoute('/favorites');
    expect(r.view).toBe('favorites');
    expect(r.favoritesSearchOpen).toBe(false);
  });

  it('parses /favorites/search with modal open', () => {
    const r = parseRoute('/favorites/search');
    expect(r.view).toBe('favorites');
    expect(r.favoritesSearchOpen).toBe(true);
  });
});

describe('buildSearchDirectory', () => {
  it('combines buoys and spots with normalized search keys', () => {
    const dir = buildSearchDirectory(
      [{ stationId: '46026', name: 'San Francisco Buoy', latitude: 37.75, longitude: -122.83 }],
      [{ id: 'ocean-beach', name: 'Ocean Beach', region: 'San Francisco, CA', lat: 37.76, lon: -122.51 }],
    );
    expect(dir).toHaveLength(2);
    expect(dir[0]).toMatchObject({ type: 'buoy', id: '46026', latitude: 37.75, longitude: -122.83 });
    expect(dir[1]).toMatchObject({ type: 'spot', id: 'ocean-beach', latitude: 37.76, longitude: -122.51 });
    expect(dir[1].key).toContain('ocean beach');
    expect(dir[1].key).toContain('san francisco');
  });

  it('folds accents out of search keys', () => {
    const dir = buildSearchDirectory([], [{ id: 'nazare', name: 'Praia do Norte (Nazaré)', region: 'Leiria, Portugal', lat: 39.6, lon: -9.08 }]);
    expect(dir[0].key).toContain('nazare');
  });
});
