import { describe, expect, it } from 'vitest';
import type { SearchMatch } from '../types';
import { foldText, searchLocations } from './search';

const item = (type: 'buoy' | 'spot', id: string, name: string, meta = ''): SearchMatch => ({
  type,
  id,
  name,
  meta,
  longitude: 0,
  latitude: 0,
  key: foldText(`${name} ${meta} ${id}`),
});

const directory = [
  item('buoy', '46053', 'Santa Barbara'),
  item('buoy', '46218', 'Harvest'),
  item('spot', 'steamer-lane', 'Steamer Lane', 'Santa Cruz'),
  item('spot', 'santa-clara', 'Santa Clara Rivermouth', 'Ventura'),
  item('spot', 'pavones', 'Pavónes', 'Costa Rica'),
];
const ids = (query: string, limit = 40) => searchLocations(directory, query, limit).map((m) => m.id);

describe('searchLocations', () => {
  it('ranks name prefixes first, then beaches before buoys', () => {
    expect(ids('santa')).toEqual(['santa-clara', '46053', 'steamer-lane']);
  });
  it('matches every word, ignoring case and accents', () => {
    expect(ids('LANE cruz')).toEqual(['steamer-lane']);
    expect(ids('pavones')).toEqual(['pavones']);
    expect(ids('lane ventura')).toEqual([]);
  });
  it('finds buoys by station ID and respects the limit', () => {
    expect(ids('46218')).toEqual(['46218']);
    expect(ids('', 2)).toEqual(['pavones', 'santa-clara']);
  });
});
