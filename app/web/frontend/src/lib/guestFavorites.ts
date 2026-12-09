// Favorites for signed-out visitors live in localStorage until they sign in,
// when they are merged into the account and cleared. The server-rendered
// spot and buoy pages (templates/components/favoritecontrol.html) read and
// write the same key and shape, so keep the two in step.

export const GUEST_FAVORITES_KEY = 'openswells:guest-favorites';
// Mirrors maxFavoritesPerUser on the server.
export const GUEST_FAVORITES_LIMIT = 50;

export type FavoriteKind = 'buoy' | 'spot';
export type GuestFavorites = { buoys: string[]; spots: string[] };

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
    return { buoys: cleanList(data?.buoys), spots: cleanList(data?.spots) };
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
    if (!favs.buoys.length && !favs.spots.length) s.removeItem(GUEST_FAVORITES_KEY);
    else s.setItem(GUEST_FAVORITES_KEY, JSON.stringify({ buoys: favs.buoys, spots: favs.spots }));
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
 * anything saved meanwhile, e.g. in another tab during the merge request.
 */
export function forgetGuestFavorites(merged: GuestFavorites): void {
  const now = readGuestFavorites();
  writeGuestFavorites({
    buoys: now.buoys.filter((id) => !merged.buoys.includes(id)),
    spots: now.spots.filter((id) => !merged.spots.includes(id)),
  });
}

export function guestFavoriteCount(favs: GuestFavorites): number {
  return favs.buoys.length + favs.spots.length;
}

/** Returns the lists with the location added or removed, or null at the limit. */
export function withGuestFavorite(favs: GuestFavorites, kind: FavoriteKind, id: string, saved: boolean): GuestFavorites | null {
  const key = kind === 'buoy' ? 'buoys' : 'spots';
  const list = favs[key];
  if (saved) {
    if (list.includes(id)) return favs;
    if (guestFavoriteCount(favs) >= GUEST_FAVORITES_LIMIT) return null;
    return { ...favs, [key]: [...list, id] };
  }
  return { ...favs, [key]: list.filter((x) => x !== id) };
}

/** Query string for /forecast-summary/guest. */
export function guestSummaryQuery(favs: GuestFavorites): string {
  const params = new URLSearchParams();
  if (favs.buoys.length) params.set('buoys', favs.buoys.join(','));
  if (favs.spots.length) params.set('spots', favs.spots.join(','));
  return params.toString();
}
