import { createContext, use, useEffect, useState, type ReactNode } from 'react';

import { api, type BeachListItem, type BuoyListItem, type SpotListItem } from './api';

// Every place the map can show: ~6k surf spots, NDBC buoys, and NWS beach
// (surf zone) forecasts. Loaded once and shared by the map and search.
type Directory = {
  spots: SpotListItem[];
  buoys: BuoyListItem[];
  beaches: BeachListItem[];
  loaded: boolean;
  error: string | null;
  spotById: Map<string, SpotListItem>;
  buoyById: Map<string, BuoyListItem>;
  reload: () => void;
};

const DirectoryContext = createContext<Directory | null>(null);

export function DirectoryProvider({ children }: { children: ReactNode }) {
  const [spots, setSpots] = useState<SpotListItem[]>([]);
  const [buoys, setBuoys] = useState<BuoyListItem[]>([]);
  const [beaches, setBeaches] = useState<BeachListItem[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let cancelled = false;
    Promise.allSettled([api.spots(), api.buoys(), api.beaches()]).then(([s, b, z]) => {
      if (cancelled) return;
      if (s.status === 'fulfilled') {
        setSpots(s.value.filter((x) => Number.isFinite(x.lat) && Number.isFinite(x.lon)));
      }
      if (b.status === 'fulfilled') setBuoys(b.value);
      if (z.status === 'fulfilled') {
        setBeaches(z.value.filter((x) => Number.isFinite(x.lat) && Number.isFinite(x.lon)));
      }
      setError(s.status === 'rejected' && b.status === 'rejected' ? String(s.reason?.message ?? s.reason) : null);
      setLoaded(true);
    });
    return () => {
      cancelled = true;
    };
  }, [attempt]);

  const spotById = new Map(spots.map((s) => [s.id, s]));
  const buoyById = new Map(buoys.map((b) => [b.stationId, b]));

  return (
    <DirectoryContext
      value={{ spots, buoys, beaches, loaded, error, spotById, buoyById, reload: () => setAttempt((a) => a + 1) }}>
      {children}
    </DirectoryContext>
  );
}

export function useDirectory(): Directory {
  const value = use(DirectoryContext);
  if (!value) throw new Error('useDirectory outside DirectoryProvider');
  return value;
}

export type SearchResult =
  | { kind: 'spot'; id: string; name: string; detail: string; lat: number; lon: number }
  | { kind: 'buoy'; id: string; name: string; detail: string; lat: number; lon: number };

/** Search keys ignore case and accents: "pavones" finds "Pavónes". */
export function foldText(s: string | null | undefined): string {
  return String(s ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
}

// Folding ~6k names on every keystroke is slow on a phone, so each place's
// keys are kept with it.
const searchKeys = new WeakMap<object, { name: string; rest: string }>();
function keysFor(place: object, name: string, rest: string) {
  let keys = searchKeys.get(place);
  if (!keys) searchKeys.set(place, (keys = { name: foldText(name), rest: foldText(rest) }));
  return keys;
}

/**
 * Name / id / region search across spots and buoys (the web map's search).
 * `isFavorite` puts saved places first.
 */
export function searchDirectory(
  directory: Pick<Directory, 'spots' | 'buoys'>,
  query: string,
  limit = 40,
  isFavorite: (kind: 'spot' | 'buoy', id: string) => boolean = () => false,
): SearchResult[] {
  const q = foldText(query.trim());
  if (q.length < 2) return [];
  const results: (SearchResult & { rank: number })[] = [];
  const rank = (kind: 'spot' | 'buoy', id: string, name: string) =>
    isFavorite(kind, id) ? 0 : name.startsWith(q) ? 1 : 2;
  for (const s of directory.spots) {
    const keys = keysFor(s, s.name, `${s.region ?? ''} ${s.id}`);
    if (keys.name.includes(q) || keys.rest.includes(q)) {
      results.push({
        kind: 'spot',
        id: s.id,
        name: s.name,
        detail: s.region ?? 'Surf spot',
        lat: s.lat,
        lon: s.lon,
        rank: rank('spot', s.id, keys.name),
      });
    }
  }
  for (const b of directory.buoys) {
    const keys = keysFor(b, b.name, b.stationId);
    if (keys.name.includes(q) || keys.rest.includes(q)) {
      results.push({
        kind: 'buoy',
        id: b.stationId,
        name: b.name,
        detail: `Buoy ${b.stationId}`,
        lat: b.latitude,
        lon: b.longitude,
        rank: rank('buoy', b.stationId, keys.name),
      });
    }
  }
  results.sort((a, b) => a.rank - b.rank || a.name.localeCompare(b.name));
  return results.slice(0, limit);
}

/** Resolve saved IDs against the current directory, preserving custom order. */
export function savedLocations(
  directory: Pick<Directory, 'spotById' | 'buoyById'>,
  favorites: { spots: string[]; buoys: string[]; order: string[] },
) {
  const results = new Map<string, SearchResult>();
  for (const id of favorites.spots) {
    const spot = directory.spotById.get(id);
    if (spot) results.set(`spot:${id}`, { ...spot, kind: 'spot', detail: spot.region ?? 'Surf spot' });
  }
  for (const id of favorites.buoys) {
    const buoy = directory.buoyById.get(id);
    if (buoy)
      results.set(`buoy:${id}`, {
        kind: 'buoy',
        id,
        name: buoy.name,
        detail: `Buoy ${id}`,
        lat: buoy.latitude,
        lon: buoy.longitude,
      });
  }
  const keys = new Set([...favorites.order, ...results.keys()]);
  return Array.from(keys, (key) => results.get(key)).filter((item) => item !== undefined);
}
