// Favorites for signed-out visitors live in localStorage until they sign in,
// when they are merged into the account and cleared. The server-rendered
// spot and buoy pages (templates/components/favoritecontrol.html) read and
// write the same key and shape, so keep the two in step.

export const GUEST_FAVORITES_KEY = 'openswells:guest-favorites';
// Mirrors maxFavoritesPerUser on the server.
export const GUEST_FAVORITES_LIMIT = 50;

export type FavoriteKind = 'buoy' | 'spot';
export type FavoriteKey = `${FavoriteKind}:${string}`;
export type GuestFavorites = {
  buoys: string[];
  spots: string[];
  order?: FavoriteKey[];
  customOrder?: boolean;
};

export function favoriteKey(kind: FavoriteKind, id: string): FavoriteKey {
  return `${kind}:${id}`;
}

export function parseFavoriteKey(raw: string): { type: FavoriteKind; id: string } | null {
  if (typeof raw !== 'string') return null;
  const idx = raw.indexOf(':');
  if (idx === -1) return null;
  const type = raw.slice(0, idx);
  const id = raw.slice(idx + 1);
  if ((type !== 'buoy' && type !== 'spot') || !id || id.length > 128) return null;
  return { type, id };
}

export function normalizeFavoriteOrder(
  order: readonly string[] | undefined,
  buoys: readonly string[],
  spots: readonly string[],
): FavoriteKey[] {
  const buoySet = new Set(buoys);
  const spotSet = new Set(spots);
  const out: FavoriteKey[] = [];
  const seen = new Set<FavoriteKey>();
  const add = (key: FavoriteKey) => {
    if (!seen.has(key)) {
      seen.add(key);
      out.push(key);
    }
  };
  if (Array.isArray(order)) {
    for (const raw of order) {
      const parsed = parseFavoriteKey(raw);
      if (!parsed) continue;
      if (parsed.type === 'buoy' && buoySet.has(parsed.id)) {
        add(favoriteKey('buoy', parsed.id));
      } else if (parsed.type === 'spot' && spotSet.has(parsed.id)) {
        add(favoriteKey('spot', parsed.id));
      }
    }
  }
  for (const id of buoys) add(favoriteKey('buoy', id));
  for (const id of spots) add(favoriteKey('spot', id));
  return out;
}

function storage(): Storage | null {
  try {
    return typeof window !== 'undefined' ? window.localStorage : null;
  } catch {
    return null;
  }
}

function cleanList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const id of value) {
    if (typeof id === 'string' && id && id.length <= 128 && !out.includes(id)) out.push(id);
  }
  return out;
}

export function parseGuestFavorites(raw: string | null): GuestFavorites {
  if (!raw) return { buoys: [], spots: [] };
  try {
    const data = JSON.parse(raw) as Partial<GuestFavorites> | null;
    const buoys = cleanList(data?.buoys);
    const spots = cleanList(data?.spots);
    if (data?.customOrder && Array.isArray(data.order) && (buoys.length > 0 || spots.length > 0)) {
      return {
        buoys,
        spots,
        order: normalizeFavoriteOrder(data.order, buoys, spots),
        customOrder: true,
      };
    }
    return { buoys, spots };
  } catch {
    return { buoys: [], spots: [] };
  }
}

export function readGuestFavorites(): GuestFavorites {
  try {
    return parseGuestFavorites(storage()?.getItem(GUEST_FAVORITES_KEY) ?? null);
  } catch {
    return { buoys: [], spots: [] };
  }
}

/** Saves the lists, returning false when the browser refuses (private mode, quota). */
export function writeGuestFavorites(favs: GuestFavorites): boolean {
  try {
    const s = storage();
    if (!s) return false;
    if (!favs.buoys.length && !favs.spots.length) {
      s.removeItem(GUEST_FAVORITES_KEY);
    } else if (favs.customOrder) {
      const order = normalizeFavoriteOrder(favs.order, favs.buoys, favs.spots);
      s.setItem(
        GUEST_FAVORITES_KEY,
        JSON.stringify({ buoys: favs.buoys, spots: favs.spots, order, customOrder: true }),
      );
    } else {
      s.setItem(GUEST_FAVORITES_KEY, JSON.stringify({ buoys: favs.buoys, spots: favs.spots }));
    }
    return true;
  } catch {
    return false;
  }
}

export function clearGuestFavorites(): void {
  try {
    storage()?.removeItem(GUEST_FAVORITES_KEY);
  } catch {
    /* storage unavailable: nothing to clear */
  }
}

/**
 * Removes the given (already merged) lists from the device copy, keeping
 * anything saved meanwhile (e.g. in another tab during the merge request)
 * and any overflow keys that could not fit in the account's 50-item limit.
 */
export function forgetGuestFavorites(merged: GuestFavorites, overflow?: readonly string[]): void {
  const now = readGuestFavorites();
  const overflowSet = new Set(overflow || []);
  const mergedBuoys = new Set(merged.buoys.filter((id) => !overflowSet.has(favoriteKey('buoy', id))));
  const mergedSpots = new Set(merged.spots.filter((id) => !overflowSet.has(favoriteKey('spot', id))));
  const remainingBuoys = now.buoys.filter((id) => !mergedBuoys.has(id));
  const remainingSpots = now.spots.filter((id) => !mergedSpots.has(id));
  if (now.customOrder && (remainingBuoys.length > 0 || remainingSpots.length > 0)) {
    const mergedKeys = new Set<FavoriteKey>([
      ...[...mergedBuoys].map((id) => favoriteKey('buoy', id)),
      ...[...mergedSpots].map((id) => favoriteKey('spot', id)),
    ]);
    const remainingOrder = (now.order || []).filter((key) => !mergedKeys.has(key));
    writeGuestFavorites({
      buoys: remainingBuoys,
      spots: remainingSpots,
      order: normalizeFavoriteOrder(remainingOrder, remainingBuoys, remainingSpots),
      customOrder: true,
    });
    return;
  }
  writeGuestFavorites({
    buoys: remainingBuoys,
    spots: remainingSpots,
  });
}

export function guestFavoriteCount(favs: GuestFavorites): number {
  return favs.buoys.length + favs.spots.length;
}

/** Returns the lists with the location added or removed, or null at the limit. */
export function withGuestFavorite(favs: GuestFavorites, kind: FavoriteKind, id: string, saved: boolean): GuestFavorites | null {
  const key = kind === 'buoy' ? 'buoys' : 'spots';
  const list = favs[key];
  const itemKey = favoriteKey(kind, id);
  if (saved) {
    if (list.includes(id)) return favs;
    if (guestFavoriteCount(favs) >= GUEST_FAVORITES_LIMIT) return null;
    const nextBuoys = kind === 'buoy' ? [...favs.buoys, id] : favs.buoys;
    const nextSpots = kind === 'spot' ? [...favs.spots, id] : favs.spots;
    if (favs.customOrder) {
      const nextOrder = [...normalizeFavoriteOrder(favs.order, favs.buoys, favs.spots), itemKey];
      return { buoys: nextBuoys, spots: nextSpots, order: nextOrder, customOrder: true };
    }
    return { buoys: nextBuoys, spots: nextSpots };
  }
  const nextBuoys = kind === 'buoy' ? favs.buoys.filter((x) => x !== id) : favs.buoys;
  const nextSpots = kind === 'spot' ? favs.spots.filter((x) => x !== id) : favs.spots;
  if (favs.customOrder && (nextBuoys.length > 0 || nextSpots.length > 0)) {
    const nextOrder = normalizeFavoriteOrder(favs.order, favs.buoys, favs.spots).filter((k) => k !== itemKey);
    return { buoys: nextBuoys, spots: nextSpots, order: nextOrder, customOrder: true };
  }
  return { buoys: nextBuoys, spots: nextSpots };
}

/** Returns the favorites updated with a custom unified order. */
export function withGuestFavoriteOrder(favs: GuestFavorites, nextOrder: readonly string[]): GuestFavorites {
  const order = normalizeFavoriteOrder(nextOrder, favs.buoys, favs.spots);
  const buoys: string[] = [];
  const spots: string[] = [];
  for (const key of order) {
    const parsed = parseFavoriteKey(key);
    if (!parsed) continue;
    if (parsed.type === 'buoy') buoys.push(parsed.id);
    else spots.push(parsed.id);
  }
  return { buoys, spots, order, customOrder: order.length > 0 };
}

/** Query string for /forecast-summary/guest. */
export function guestSummaryQuery(favs: GuestFavorites): string {
  const params = new URLSearchParams();
  if (favs.buoys.length) params.set('buoys', favs.buoys.join(','));
  if (favs.spots.length) params.set('spots', favs.spots.join(','));
  if (favs.customOrder && favs.order?.length) params.set('order', favs.order.join(','));
  return params.toString();
}
