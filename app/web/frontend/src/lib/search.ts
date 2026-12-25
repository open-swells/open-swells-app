import type { SearchMatch } from '../types';

// Search keys ignore case and accents, so "pavones" finds "Pavónes" and
// "Nazaré" is found by "nazare". The server pages (landing, station nav)
// fold the same way inline.
export function foldText(s: string | null | undefined): string {
  return String(s ?? '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase();
}

/**
 * Matches every word of the query against each item's folded key. Names that
 * start with the query come first, then beaches before buoys, then by name.
 */
export function searchLocations(directory: readonly SearchMatch[], query: string, limit: number): SearchMatch[] {
  const q = foldText(query.trim());
  const terms = q.split(/\s+/).filter(Boolean);
  return directory
    .filter((item) => terms.every((term) => item.key.includes(term)))
    .map((item) => ({ item, rank: (foldText(item.name).startsWith(q) ? 0 : 2) + (item.type === 'spot' ? 0 : 1) }))
    .sort((a, b) => a.rank - b.rank || a.item.name.localeCompare(b.item.name))
    .slice(0, limit)
    .map(({ item }) => item);
}
