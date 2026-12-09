import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  GUEST_FAVORITES_KEY,
  GUEST_FAVORITES_LIMIT,
  clearGuestFavorites,
  forgetGuestFavorites,
  guestSummaryQuery,
  parseGuestFavorites,
  readGuestFavorites,
  withGuestFavorite,
  writeGuestFavorites,
} from './guestFavorites';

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
});
