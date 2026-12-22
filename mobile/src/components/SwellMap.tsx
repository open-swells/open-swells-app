import {
  Camera,
  GeoJSONSource,
  ImageSource,
  Layer,
  Map,
  Marker,
  type CameraRef,
  type GeoJSONSourceRef,
  type LngLat,
  type PressEventWithFeatures,
  type ViewStateChangeEvent,
  UserLocation,
} from '@maplibre/maplibre-react-native';
import { useEffect, useRef, useState, type Ref } from 'react';
import { StyleSheet, View, type NativeSyntheticEvent } from 'react-native';

import type { BeachListItem, BuoyListItem, SpotListItem } from '@/lib/api';
import type { ForecastRun } from '@/lib/forecastRun';
import type { MapView } from '@/lib/mapView';
import { LAND_MASK_ID, loadMapStyle, type PreparedStyle } from '@/lib/mapStyle';
import { colors, mapColors } from '@/lib/theme';

import { Icon } from './Icon';

export type Place =
  | { kind: 'spot'; id: string; name: string; detail?: string; lngLat: LngLat }
  | { kind: 'buoy'; id: string; name: string; detail?: string; lngLat: LngLat }
  | { kind: 'beach'; id: string; name: string; detail?: string; lngLat: LngLat };

export type FavoriteMarker = { kind: 'spot' | 'buoy'; id: string; name: string; lngLat: LngLat };

type Props = {
  run: ForecastRun | null;
  heatmapUri: string | null;
  nwps: Record<string, { uri: string; shown: boolean }>;
  spots: SpotListItem[];
  buoys: BuoyListItem[];
  beaches: BeachListItem[];
  favorites: FavoriteMarker[];
  selected: Place | null;
  beachOutline: GeoJSON.Geometry | null;
  onSelect: (place: Place | null) => void;
  cameraRef: Ref<CameraRef>;
  /** Where the map opens; read once. */
  initialView: MapView;
  onView: (view: MapView) => void;
  /** Draw the device's position (location permission granted). */
  showUser: boolean;
  /** Space the bottom controls cover, so attribution stays visible. */
  bottomInset: number;
};

const HEATMAP_OPACITY = 0.85;
const EMPTY: GeoJSON.FeatureCollection = { type: 'FeatureCollection', features: [] };

type PressEvent = NativeSyntheticEvent<PressEventWithFeatures>;

function pointFC<T>(items: T[], toFeature: (item: T) => GeoJSON.Feature | null): GeoJSON.FeatureCollection {
  const features: GeoJSON.Feature[] = [];
  for (const item of items) {
    const f = toFeature(item);
    if (f) features.push(f);
  }
  return { type: 'FeatureCollection', features };
}

export function SwellMap(props: Props) {
  const { run, heatmapUri, nwps, selected, onSelect, cameraRef, bottomInset, initialView, onView } = props;
  const [style, setStyle] = useState<PreparedStyle | null>(null);
  const spotSource = useRef<GeoJSONSourceRef>(null);
  const localCamera = useRef<CameraRef>(null);
  const favoritePressedAt = useRef(0);

  useEffect(() => {
    loadMapStyle().then(setStyle);
  }, []);

  // Feature collections, rebuilt only when their lists change (the React
  // Compiler memoizes these by their inputs).
  const spotsFC = pointFC(props.spots, (s) => ({
    type: 'Feature',
    geometry: { type: 'Point', coordinates: [s.lon, s.lat] },
    properties: { id: s.id, name: s.name, region: s.region ?? '' },
  }));
  const buoysFC = pointFC(props.buoys, (b) => ({
    type: 'Feature',
    geometry: { type: 'Point', coordinates: [b.longitude, b.latitude] },
    properties: { id: b.stationId, name: b.name },
  }));
  const beachesFC = pointFC(props.beaches, (z) => ({
    type: 'Feature',
    geometry: { type: 'Point', coordinates: [z.lon, z.lat] },
    properties: { id: z.zoneId, name: z.zoneName, office: z.office },
  }));
  const selectedFC: GeoJSON.FeatureCollection = selected
    ? {
        type: 'FeatureCollection',
        features: [{ type: 'Feature', geometry: { type: 'Point', coordinates: selected.lngLat }, properties: {} }],
      }
    : EMPTY;
  const outlineFC: GeoJSON.FeatureCollection = props.beachOutline
    ? { type: 'FeatureCollection', features: [{ type: 'Feature', geometry: props.beachOutline, properties: {} }] }
    : EMPTY;

  // The swell rasters slot in between the basemap water and the land mask
  // when the style was prepared (mapStyle.ts): heatmap first, NWPS above it.
  // On the unmodified fallback style they go on top of the basemap instead.
  const heatmapAfterId = style?.waterLayerId ?? undefined;
  const nwpsBeforeId = style?.waterLayerId ? LAND_MASK_ID : undefined;

  const camera = () => (cameraRef as { current: CameraRef | null })?.current ?? localCamera.current;

  async function onSpotPress(event: PressEvent) {
    event.stopPropagation?.();
    const feature = event.nativeEvent.features?.[0];
    if (!feature || feature.geometry.type !== 'Point') return;
    const coordinates = feature.geometry.coordinates as LngLat;
    const p = feature.properties ?? {};
    if (p.cluster) {
      // Expand the cluster, as the web map does on click.
      let zoom = 9;
      try {
        zoom = (await spotSource.current?.getClusterExpansionZoom(Number(p.cluster_id))) ?? zoom;
      } catch {}
      camera()?.easeTo({ center: coordinates, zoom, duration: 500 });
      return;
    }
    onSelect({
      kind: 'spot',
      id: String(p.id),
      name: String(p.name),
      detail: String(p.region || 'Surf spot'),
      lngLat: coordinates,
    });
  }

  function onPointPress(kind: 'buoy' | 'beach') {
    return (event: PressEvent) => {
      event.stopPropagation?.();
      const feature = event.nativeEvent.features?.[0];
      if (!feature || feature.geometry.type !== 'Point') return;
      const p = feature.properties ?? {};
      onSelect({
        kind,
        id: String(p.id),
        name: String(p.name),
        detail: kind === 'buoy' ? `Buoy ${p.id}` : `${p.id} · NWS ${p.office}`,
        lngLat: feature.geometry.coordinates as LngLat,
      });
    };
  }

  if (!style) return <View style={[StyleSheet.absoluteFill, { backgroundColor: colors.bg }]} />;

  return (
    <Map
      style={StyleSheet.absoluteFill}
      mapStyle={style.style}
      logo={false}
      compass={false}
      attribution
      attributionPosition={{ bottom: bottomInset + 4, right: 8 }}
      touchPitch={false}
      onRegionDidChange={({ nativeEvent }: NativeSyntheticEvent<ViewStateChangeEvent>) =>
        onView({ lat: nativeEvent.center[1], lng: nativeEvent.center[0], zoom: nativeEvent.zoom })
      }
      onPress={() => {
        // A press on a favorite's star can reach the map as well, which would close the card it just opened.
        if (Date.now() - favoritePressedAt.current > 400) onSelect(null);
      }}>
      <Camera
        ref={cameraRef ?? localCamera}
        initialViewState={{ center: [initialView.lng, initialView.lat], zoom: initialView.zoom }}
      />

      {run?.heatmap && heatmapUri ? (
        // Keyed by model: each has its own grid, so its own corners.
        <ImageSource key={run.model} id="heatmap" url={heatmapUri} coordinates={run.heatmap}>
          <Layer
            id="heatmap-layer"
            type="raster"
            afterId={heatmapAfterId}
            paint={{ 'raster-opacity': HEATMAP_OPACITY, 'raster-fade-duration': 0, 'raster-resampling': 'linear' }}
          />
        </ImageSource>
      ) : null}

      {/* Regional high-res NWPS frames over the global heatmap; hours a
          domain doesn't cover hide it and the global field shows through. */}
      {run?.nwps.map((layer) => {
        const frame = nwps[layer.id];
        if (!frame) return null;
        return (
          <ImageSource key={layer.id} id={layer.id} url={frame.uri} coordinates={layer.coordinates}>
            <Layer
              id={`${layer.id}-layer`}
              type="raster"
              beforeId={nwpsBeforeId}
              paint={{
                'raster-opacity': frame.shown ? HEATMAP_OPACITY : 0,
                'raster-fade-duration': 0,
                'raster-resampling': 'linear',
              }}
            />
          </ImageSource>
        );
      })}

      <GeoJSONSource id="beach-outline" data={outlineFC}>
        <Layer
          id="beach-outline-line"
          type="line"
          paint={{ 'line-color': mapColors.beach, 'line-width': 2, 'line-opacity': 0.9 }}
        />
      </GeoJSONSource>

      {/* ~6k named breaks, clustered as on the web map. */}
      <GeoJSONSource
        id="surf-spots"
        ref={spotSource}
        data={spotsFC}
        cluster
        clusterMaxZoom={8}
        clusterRadius={42}
        onPress={onSpotPress}>
        <Layer
          id="spot-clusters"
          type="circle"
          filter={['has', 'point_count']}
          paint={{
            'circle-color': mapColors.spot,
            'circle-opacity': 0.8,
            'circle-radius': ['step', ['get', 'point_count'], 9, 25, 13, 100, 17],
            'circle-stroke-width': 1.5,
            'circle-stroke-color': 'rgba(255, 255, 255, 0.9)',
          }}
        />
        <Layer
          id="spot-points"
          type="circle"
          filter={['!', ['has', 'point_count']]}
          paint={{
            'circle-color': mapColors.spot,
            'circle-radius': 5.5,
            'circle-stroke-width': 1.5,
            'circle-stroke-color': 'rgba(255, 255, 255, 0.95)',
          }}
        />
        {style.labelFont ? (
          <Layer
            id="spot-cluster-count"
            type="symbol"
            filter={['has', 'point_count']}
            layout={{
              'text-field': ['get', 'point_count_abbreviated'],
              'text-font': style.labelFont,
              'text-size': 10,
              'text-allow-overlap': true,
            }}
            paint={{ 'text-color': '#1b1c1f', 'text-halo-color': mapColors.spot, 'text-halo-width': 1 }}
          />
        ) : null}
        {style.labelFont ? (
          <Layer
            id="spot-labels"
            type="symbol"
            minzoom={10}
            filter={['!', ['has', 'point_count']]}
            layout={{
              'text-field': ['get', 'name'],
              'text-font': style.labelFont,
              'text-size': 11,
              'text-offset': [0, 1.1],
              'text-anchor': 'top',
              'text-optional': true,
            }}
            paint={{ 'text-color': '#ffffff', 'text-halo-color': 'rgba(0,0,0,0.75)', 'text-halo-width': 1.2 }}
          />
        ) : null}
      </GeoJSONSource>

      {/* NWS surf zones (beach forecasts) */}
      <GeoJSONSource id="beaches" data={beachesFC} onPress={onPointPress('beach')}>
        <Layer
          id="beach-points"
          type="circle"
          paint={{
            'circle-color': mapColors.beach,
            'circle-radius': ['interpolate', ['linear'], ['zoom'], 3, 2, 5, 3.5, 9, 6],
            'circle-stroke-width': ['interpolate', ['linear'], ['zoom'], 4, 1, 9, 2],
            'circle-stroke-color': 'rgba(255, 255, 255, 0.95)',
          }}
        />
      </GeoJSONSource>

      {/* NDBC buoys */}
      <GeoJSONSource id="buoys" data={buoysFC} onPress={onPointPress('buoy')}>
        <Layer
          id="buoy-points"
          type="circle"
          paint={{
            'circle-color': mapColors.buoy,
            'circle-radius': ['interpolate', ['linear'], ['zoom'], 3, 2, 5, 3.5, 9, 6],
            'circle-stroke-width': ['interpolate', ['linear'], ['zoom'], 4, 1, 9, 2],
            'circle-stroke-color': 'rgba(255, 255, 255, 0.95)',
          }}
        />
      </GeoJSONSource>

      <GeoJSONSource id="selection" data={selectedFC}>
        <Layer
          id="selection-ring"
          type="circle"
          paint={{
            'circle-radius': 13,
            'circle-color': 'rgba(59, 130, 246, 0.18)',
            'circle-stroke-width': 2,
            'circle-stroke-color': colors.accentBright,
          }}
        />
      </GeoJSONSource>

      {props.showUser ? <UserLocation /> : null}

      {/* Favorites: a final pass of star markers above everything. */}
      {props.favorites.map((f) => (
        <Marker
          key={`${f.kind}:${f.id}`}
          id={`fav-${f.kind}-${f.id}`}
          lngLat={f.lngLat}
          anchor="center"
          onPress={() => {
            favoritePressedAt.current = Date.now();
            onSelect({ kind: f.kind, id: f.id, name: f.name, lngLat: f.lngLat });
          }}>
          <View
            accessible
            accessibilityRole="button"
            accessibilityLabel={`Favorite: ${f.name}`}
            style={styles.favorite}>
            <Icon name="starFill" size={22} color={f.kind === 'buoy' ? colors.kindBuoy : colors.kindBeach} />
          </View>
        </Marker>
      ))}
    </Map>
  );
}

const styles = StyleSheet.create({
  favorite: {
    width: 30,
    height: 30,
    alignItems: 'center',
    justifyContent: 'center',
    shadowColor: '#000',
    shadowOpacity: 0.65,
    shadowRadius: 3,
    shadowOffset: { width: 0, height: 2 },
  },
});
