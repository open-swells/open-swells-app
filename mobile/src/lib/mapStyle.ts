import type { LayerSpecification, StyleSpecification } from '@maplibre/maplibre-react-native';

import { BASEMAP_STYLE_URL } from './config';
import { mapColors } from './theme';

// The web map (app/web/templates/pages/map.html) restyles CARTO Voyager at
// runtime: dark land, no landcover, and a land mask from the basemap's own
// polygons drawn *over* the swell rasters so the coarse model grid gets a
// crisp coastline. Native MapLibre can't reorder style layers from JS as
// cheaply, so the same changes are made to the style JSON before the map
// loads. The swell rasters are then inserted with beforeId = LAND_MASK_ID.
//
// Resulting order (as on the web):
//   water -> [heatmap, NWPS] -> land mask -> lake mask -> rivers,
//   boundaries, roads -> labels -> [spots, buoys]

export const BASEMAP_SOURCE = 'protomaps';
export const LAND_MASK_ID = 'land-mask';

export type PreparedStyle = {
  style: StyleSpecification | string;
  labelFont: string[] | null;
  /**
   * The last basemap water fill. The global heatmap goes right above it
   * (afterId) and the NWPS overlays right below the land mask (beforeId),
   * so they stack correctly whichever mounts first.
   */
  waterLayerId: string | null;
};

let cached: Promise<PreparedStyle> | null = null;

export function loadMapStyle(): Promise<PreparedStyle> {
  if (!cached) {
    cached = fetch(BASEMAP_STYLE_URL)
      .then((r) => {
        if (!r.ok) throw new Error(`basemap style: HTTP ${r.status}`);
        return r.json() as Promise<StyleSpecification>;
      })
      .then(prepareStyle)
      .catch((error) => {
        console.warn('Using the unmodified basemap style:', error);
        cached = null; // retry next time
        // The plain URL still renders; only the land mask is missing.
        return { style: BASEMAP_STYLE_URL, labelFont: null, waterLayerId: null };
      });
  }
  return cached;
}

export function prepareStyle(base: StyleSpecification): PreparedStyle {
  const layers: LayerSpecification[] = base.layers.map((layer) => {
    if (layer.type === 'background') {
      return { ...layer, paint: { ...layer.paint, 'background-color': mapColors.land } };
    }
    // Voyager's dark, white-outlined place names are designed for light land.
    if (layer.type === 'symbol' && layer.id.startsWith('place_')) {
      return {
        ...layer,
        paint: {
          ...layer.paint,
          'text-color': '#edeef1',
          'text-halo-color': 'rgba(14,15,18,0.88)',
          'text-halo-width': 1.25,
        },
      };
    }
    if (layer.type === 'fill' && /landcover|landuse|park|aeroway|wood|grass/.test(layer.id)) {
      return { ...layer, layout: { ...layer.layout, visibility: 'none' } };
    }
    return layer;
  });

  let lastWaterIdx = -1;
  layers.forEach((layer, i) => {
    if (layer.type === 'fill' && 'source-layer' in layer && layer['source-layer'] === 'water') lastWaterIdx = i;
  });

  const fontOf = (l: LayerSpecification) =>
    l.type === 'symbol' ? (l.layout as Record<string, unknown> | undefined)?.['text-font'] : undefined;
  // Only fonts the basemap already loads have glyphs. Prefer an upright
  // face (the first symbol layers are italic water labels).
  const fonts = layers.map(fontOf).filter(Array.isArray) as string[][];
  const labelFont = fonts.find((f) => !f.some((name) => /italic/i.test(name))) ?? fonts[0] ?? null;

  if (lastWaterIdx < 0 || !base.sources[BASEMAP_SOURCE]) {
    return { style: { ...base, layers }, labelFont, waterLayerId: null };
  }

  const landMask: LayerSpecification = {
    id: LAND_MASK_ID,
    type: 'fill',
    source: BASEMAP_SOURCE,
    'source-layer': 'earth',
    paint: { 'fill-color': mapColors.land, 'fill-antialias': true },
  };
  // Lakes sit inside "earth", so punch them back out in the water color.
  const lakeMask: LayerSpecification = {
    id: 'lake-mask',
    type: 'fill',
    source: BASEMAP_SOURCE,
    'source-layer': 'water',
    filter: ['all', ['==', ['geometry-type'], 'Polygon'], ['!=', ['get', 'kind'], 'ocean']],
    paint: { 'fill-color': mapColors.lake },
  };

  // Lines styled beneath the water fills (rivers, boundaries) would vanish
  // under the land mask, so they move above it.
  const below = layers.slice(0, lastWaterIdx + 1);
  const movedLines = below.filter((l) => l.type === 'line');
  const ordered = [
    ...below.filter((l) => l.type !== 'line'),
    landMask,
    lakeMask,
    ...movedLines,
    ...layers.slice(lastWaterIdx + 1),
  ];
  return { style: { ...base, layers: ordered }, labelFont, waterLayerId: layers[lastWaterIdx].id };
}
