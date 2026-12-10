import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  GUEST_FAVORITES_KEY,
  GUEST_FAVORITES_LIMIT,
  clearGuestFavorites,
  forgetGuestFavorites,
  guestSummaryQuery,
  normalizeFavoriteOrder,
  parseGuestFavorites,
  readGuestFavorites,
  withGuestFavorite,
  withGuestFavoriteOrder,
  writeGuestFavorites,
} from './guestFavorites';
import { moveOrderItem } from '../components/ReorderFavoritesModal';

class MemoryStorage {
  data = new Map<string, string>();
  getItem(key: string) {
    return this.data.has(key) ? this.data.get(key)! : null;
  }
  setItem(key: string, value: string) {
    this.data.set(key, String(value));
  }
  removeItem(key: string) {
    this.data.delete(key);
  }
}

const g = globalThis as unknown as { window?: unknown };

describe('guest favorites storage', () => {
  let store: MemoryStorage;
  beforeEach(() => {
    store = new MemoryStorage();
    g.window = { localStorage: store };
  });
  afterEach(() => {
    delete g.window;
  });

  it('round-trips lists through localStorage', () => {
    expect(writeGuestFavorites({ buoys: ['46026'], spots: ['ocean-beach'] })).toBe(true);
    expect(JSON.parse(store.getItem(GUEST_FAVORITES_KEY)!)).toEqual({ buoys: ['46026'], spots: ['ocean-beach'] });
    expect(readGuestFavorites()).toEqual({ buoys: ['46026'], spots: ['ocean-beach'] });
    clearGuestFavorites();
    expect(store.getItem(GUEST_FAVORITES_KEY)).toBeNull();
  });

  it('removes the key when both lists are empty', () => {
    writeGuestFavorites({ buoys: ['46026'], spots: [] });
    writeGuestFavorites({ buoys: [], spots: [] });
    expect(store.getItem(GUEST_FAVORITES_KEY)).toBeNull();
  });

  it('forgets only merged entries, keeping ones saved during the merge', () => {
    writeGuestFavorites({ buoys: ['46026'], spots: ['ocean-beach', 'steamer-lane'] });
    forgetGuestFavorites({ buoys: ['46026'], spots: ['ocean-beach'] });
    expect(readGuestFavorites()).toEqual({ buoys: [], spots: ['steamer-lane'] });
    forgetGuestFavorites({ buoys: [], spots: ['steamer-lane'] });
    expect(store.getItem(GUEST_FAVORITES_KEY)).toBeNull();
  });

  it('survives storage that throws', () => {
    g.window = {
      get localStorage(): Storage {
        throw new Error('SecurityError');
      },
    };
    expect(readGuestFavorites()).toEqual({ buoys: [], spots: [] });
    expect(writeGuestFavorites({ buoys: ['x'], spots: [] })).toBe(false);
    expect(() => clearGuestFavorites()).not.toThrow();
  });
});

describe('parseGuestFavorites', () => {
  it('ignores malformed and duplicate entries', () => {
    expect(parseGuestFavorites('not json')).toEqual({ buoys: [], spots: [] });
    expect(parseGuestFavorites('null')).toEqual({ buoys: [], spots: [] });
    expect(parseGuestFavorites('{"buoys":["a","a",3,""],"spots":"x"}')).toEqual({ buoys: ['a'], spots: [] });
  });
});

describe('withGuestFavorite', () => {
  it('adds, removes and keeps order', () => {
    let favs = { buoys: [], spots: [] } as { buoys: string[]; spots: string[] };
    favs = withGuestFavorite(favs, 'spot', 'a', true)!;
    favs = withGuestFavorite(favs, 'spot', 'b', true)!;
    favs = withGuestFavorite(favs, 'spot', 'a', true)!;
    expect(favs.spots).toEqual(['a', 'b']);
    favs = withGuestFavorite(favs, 'spot', 'a', false)!;
    expect(favs.spots).toEqual(['b']);
  });

  it('refuses to grow past the limit', () => {
    const full = { buoys: Array.from({ length: GUEST_FAVORITES_LIMIT }, (_, i) => `b${i}`), spots: [] };
    expect(withGuestFavorite(full, 'spot', 'extra', true)).toBeNull();
    expect(withGuestFavorite(full, 'buoy', 'b0', false)?.buoys.length).toBe(GUEST_FAVORITES_LIMIT - 1);
  });
});

describe('guestSummaryQuery', () => {
  it('encodes the lists as comma-separated params', () => {
    expect(guestSummaryQuery({ buoys: ['46026', '46221'], spots: ['ocean-beach'] })).toBe(
      'buoys=46026%2C46221&spots=ocean-beach',
    );
    expect(guestSummaryQuery({ buoys: [], spots: [] })).toBe('');
  });

  it('includes order param only when customOrder is set', () => {
    expect(
      guestSummaryQuery({
        buoys: ['46026'],
        spots: ['ocean-beach'],
        order: ['spot:ocean-beach', 'buoy:46026'],
        customOrder: true,
      }),
    ).toBe('buoys=46026&spots=ocean-beach&order=spot%3Aocean-beach%2Cbuoy%3A46026');
  });
});

describe('guest favorites custom ordering', () => {
  let store: MemoryStorage;
  beforeEach(() => {
    store = new MemoryStorage();
    g.window = { localStorage: store };
  });
  afterEach(() => {
    delete g.window;
  });

  it('round-trips custom order through localStorage and normalizes stale/missing entries', () => {
    const ordered = withGuestFavoriteOrder(
      { buoys: ['46026', '46221'], spots: ['ocean-beach', 'steamer-lane'] },
      ['spot:steamer-lane', 'buoy:46221', 'spot:ghost', 'spot:steamer-lane', 'spot:ocean-beach'],
    );
    expect(ordered).toEqual({
      buoys: ['46221', '46026'],
      spots: ['steamer-lane', 'ocean-beach'],
      order: ['spot:steamer-lane', 'buoy:46221', 'spot:ocean-beach', 'buoy:46026'],
      customOrder: true,
    });
    expect(writeGuestFavorites(ordered)).toBe(true);
    expect(readGuestFavorites()).toEqual(ordered);
  });

  it('keeps custom order intact when adding or removing favorites', () => {
    let favs = withGuestFavoriteOrder(
      { buoys: ['46026'], spots: ['ocean-beach'] },
      ['spot:ocean-beach', 'buoy:46026'],
    );
    favs = withGuestFavorite(favs, 'spot', 'steamer-lane', true)!;
    expect(favs.order).toEqual(['spot:ocean-beach', 'buoy:46026', 'spot:steamer-lane']);
    expect(favs.customOrder).toBe(true);

    favs = withGuestFavorite(favs, 'buoy', '46026', false)!;
    expect(favs.order).toEqual(['spot:ocean-beach', 'spot:steamer-lane']);
    expect(favs.customOrder).toBe(true);
  });

  it('cleans merged items from custom order while preserving items saved during merge', () => {
    writeGuestFavorites({
      buoys: ['46026'],
      spots: ['ocean-beach', 'steamer-lane'],
      order: ['spot:steamer-lane', 'buoy:46026', 'spot:ocean-beach'],
      customOrder: true,
    });
    forgetGuestFavorites({
      buoys: ['46026'],
      spots: ['ocean-beach'],
      order: ['buoy:46026', 'spot:ocean-beach'],
      customOrder: true,
    });
    expect(readGuestFavorites()).toEqual({
      buoys: [],
      spots: ['steamer-lane'],
      order: ['spot:steamer-lane'],
      customOrder: true,
    });
  });

  it('keeps overflow items in localStorage when a merge hits the 50-item limit', () => {
    writeGuestFavorites({
      buoys: ['46026', '46221'],
      spots: ['steamer-lane'],
      order: ['spot:steamer-lane', 'buoy:46221', 'buoy:46026'],
      customOrder: true,
    });
    forgetGuestFavorites(
      {
        buoys: ['46026', '46221'],
        spots: ['steamer-lane'],
        order: ['spot:steamer-lane', 'buoy:46221', 'buoy:46026'],
        customOrder: true,
      },
      ['buoy:46026'],
    );
    expect(readGuestFavorites()).toEqual({
      buoys: ['46026'],
      spots: [],
      order: ['buoy:46026'],
      customOrder: true,
    });
  });

  it('normalizes malformed order arrays safely', () => {
    expect(
      normalizeFavoriteOrder(['invalid', 'buoy:46026', 'spot:missing', 'buoy:46026'], ['46026', '46221'], ['ocean-beach']),
    ).toEqual(['buoy:46026', 'buoy:46221', 'spot:ocean-beach']);
  });

  it('moves items cleanly with moveOrderItem', () => {
    expect(moveOrderItem(['a', 'b', 'c'], 0, 2)).toEqual(['b', 'c', 'a']);
    expect(moveOrderItem(['a', 'b', 'c'], 2, 1)).toEqual(['a', 'c', 'b']);
    expect(moveOrderItem(['a', 'b', 'c'], 0, -1)).toEqual(['a', 'b', 'c']);
    expect(moveOrderItem(['a', 'b', 'c'], 0, 5)).toEqual(['a', 'b', 'c']);
  });
});
