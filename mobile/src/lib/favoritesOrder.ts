import type { BuoySummary, SpotSummary } from './api';

export type FavoriteFilter = 'all' | 'spot' | 'buoy';
export type FavoritesSummaryPayload = { spots: SpotSummary[]; buoys: BuoySummary[]; order?: string[] };

/**
 * Orders loaded favorite summaries according to the user's unified custom order
 * (`spot:<id>` / `buoy:<id>`), filtering to currently active favorites and the
 * chosen tab filter. Any unordered items fall back to spots then buoys.
 */
export function orderFavoriteRows(
  summary: FavoritesSummaryPayload | null,
  activeSpots: string[],
  activeBuoys: string[],
  order: string[],
  filter: FavoriteFilter,
): (SpotSummary | BuoySummary)[] {
  if (!summary) return [];
  const spotSet = new Set(activeSpots);
  const buoySet = new Set(activeBuoys);
  const spotById = new Map(summary.spots.filter((s) => spotSet.has(s.id)).map((s) => [s.id, s]));
  const buoyById = new Map(summary.buoys.filter((b) => buoySet.has(b.id)).map((b) => [b.id, b]));

  const orderedKeys = order.length ? order : (summary.order ?? []);
  const rows: (SpotSummary | BuoySummary)[] = [];
  const seen = new Set<string>();

  for (const key of orderedKeys) {
    if (seen.has(key)) continue;
    const sep = key.indexOf(':');
    if (sep === -1) continue;
    const kind = key.slice(0, sep);
    const id = key.slice(sep + 1);
    if (kind === 'spot' && filter !== 'buoy') {
      const spot = spotById.get(id);
      if (spot) {
        seen.add(key);
        rows.push(spot);
      }
    } else if (kind === 'buoy' && filter !== 'spot') {
      const buoy = buoyById.get(id);
      if (buoy) {
        seen.add(key);
        rows.push(buoy);
      }
    }
  }
  if (filter !== 'buoy') {
    for (const spot of spotById.values()) {
      const key = `spot:${spot.id}`;
      if (!seen.has(key)) {
        seen.add(key);
        rows.push(spot);
      }
    }
  }
  if (filter !== 'spot') {
    for (const buoy of buoyById.values()) {
      const key = `buoy:${buoy.id}`;
      if (!seen.has(key)) {
        seen.add(key);
        rows.push(buoy);
      }
    }
  }
  return rows;
}
