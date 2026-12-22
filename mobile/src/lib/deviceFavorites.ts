// The favorites list and what can be done to it without a server. Signed
// out, the list lives on this device; signing in folds it into the account
// (the web's guestFavorites.ts, and mergeFavoritesHandler on the server).

export type FavoriteKind = 'spot' | 'buoy';
export type FavoritesState = {
  spots: string[];
  buoys: string[];
  /** Both kinds in display order, as `spot:<id>` / `buoy:<id>`. */
  order: string[];
  /** The person arranged the list, so its order is worth keeping on merge. */
  customOrder?: boolean;
};

export const NO_FAVORITES: FavoritesState = { spots: [], buoys: [], order: [] };
export const FAVORITES_LIMIT = 50; // maxFavoritesPerUser on the server

export const favoriteKey = (kind: FavoriteKind, id: string) => `${kind}:${id}`;

const strings = (value: unknown): string[] =>
  Array.isArray(value) ? [...new Set(value.filter((v): v is string => typeof v === 'string' && v !== ''))] : [];

/** A well-formed list from stored or server JSON: every place is in `order` once. */
export function parseFavorites(body: Partial<FavoritesState> | null | undefined): FavoritesState {
  const spots = strings(body?.spots);
  const buoys = strings(body?.buoys);
  const all = [...buoys.map((id) => favoriteKey('buoy', id)), ...spots.map((id) => favoriteKey('spot', id))];
  const known = new Set(all);
  const order = [...new Set([...strings(body?.order).filter((key) => known.has(key)), ...all])];
  return { spots, buoys, order, ...(body?.customOrder ? { customOrder: true } : {}) };
}

export function withFavorite(list: FavoritesState, kind: FavoriteKind, id: string, saved: boolean): FavoritesState {
  const field = kind === 'spot' ? 'spots' : 'buoys';
  const key = favoriteKey(kind, id);
  const without = {
    ...list,
    [field]: list[field].filter((x) => x !== id),
    order: list.order.filter((x) => x !== key),
  };
  if (!saved) return without;
  if (list[field].includes(id)) return list;
  return { ...without, [field]: [...list[field], id], order: [...list.order, key] };
}

/**
 * What stays on the device once the account has `merged`: anything saved
 * meanwhile, and whatever didn't fit under the account's limit.
 */
export function afterMerge(now: FavoritesState, merged: FavoritesState, overflow: string[] = []): FavoritesState {
  const gone = new Set(merged.order.filter((key) => !overflow.includes(key)));
  return parseFavorites({
    spots: now.spots.filter((id) => !gone.has(favoriteKey('spot', id))),
    buoys: now.buoys.filter((id) => !gone.has(favoriteKey('buoy', id))),
    order: now.order,
    customOrder: now.customOrder,
  });
}
