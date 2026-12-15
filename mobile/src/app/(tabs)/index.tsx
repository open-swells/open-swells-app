import type { CameraRef, LngLat } from '@maplibre/maplibre-react-native';
import { useFocusEffect, useLocalSearchParams } from 'expo-router';
import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState, Pressable, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { Icon } from '@/components/Icon';
import { Legend, type Layers } from '@/components/Legend';
import { PlaceCard } from '@/components/PlaceCard';
import { SearchOverlay } from '@/components/SearchOverlay';
import { SwellMap, type FavoriteMarker, type Place } from '@/components/SwellMap';
import { Timeline } from '@/components/Timeline';
import { useDirectory } from '@/lib/directory';
import { useFavorites } from '@/lib/favorites';
import { heatmapFrameURL, nearestHourIndex, nwpsFrameURL, useForecastRun } from '@/lib/forecastRun';
import { frameCacheFor } from '@/lib/frameCache';
import { useNow } from '@/lib/format';
import { colors, floatShadow, radius } from '@/lib/theme';

// The map tab: the web map's swell heatmap with its 16-day timeline, surf
// spots, buoys and NWS beach forecasts. Tapping a place opens a card; its
// forecast opens in the forecast sheet.

// Playback steps at most this often, and never before the next frame is
// downloaded (PLAYBACK_STEP_MS on the web).
const PLAYBACK_STEP_MS = 500;
const PREFETCH_AHEAD = 4;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export default function MapScreen() {
  const { run, error: runError, reload: reloadRun } = useForecastRun();
  const directory = useDirectory();
  const favorites = useFavorites();
  const params = useLocalSearchParams<{ focusKind?: string; focusId?: string; t?: string }>();
  const camera = useRef<CameraRef>(null);

  const now = useNow();
  const [index, setIndex] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [heatmapUri, setHeatmapUri] = useState<string | null>(null);
  const [nwpsUris, setNwpsUris] = useState<Record<string, string>>({});
  const [selected, setSelected] = useState<Place | null>(null);
  const [flyTarget, setFlyTarget] = useState<Place | null>(null);
  const [beachOutline, setBeachOutline] = useState<GeoJSON.Geometry | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [legendOpen, setLegendOpen] = useState(false);
  const [layers, setLayers] = useState<Layers>({ spot: true, buoy: true, beach: true });
  useFocusEffect(
    useCallback(
      () => () => {
        setPlaying(false);
        setLegendOpen(false);
      },
      [],
    ),
  );
  // Where the bottom controls start, so the map attribution clears them.
  const [screenHeight, setScreenHeight] = useState(0);
  const [bottomTop, setBottomTop] = useState(0);
  const bottomInset = screenHeight && bottomTop ? screenHeight - bottomTop : 80;

  const cache = run ? frameCacheFor(run.run) : null;

  // A new run: timeline to the current hour, and drop the old run's frames
  // (their files are gone with its cache).
  const [runShown, setRunShown] = useState<string | null>(null);
  if (run && run.run !== runShown) {
    setRunShown(run.run);
    setIndex(nearestHourIndex(run, now));
    setHeatmapUri(null);
    setNwpsUris({});
  }
  const hour = run ? run.hours[Math.min(index, run.hours.length - 1)] : 0;
  const nwps: Record<string, { uri: string; shown: boolean }> = {};
  for (const layer of run?.nwps ?? []) {
    if (nwpsUris[layer.id]) nwps[layer.id] = { uri: nwpsUris[layer.id], shown: layer.hours.has(hour) };
  }

  // Show the frames for the current hour, then prefetch the next few.
  useEffect(() => {
    if (!run || !cache) return;
    let cancelled = false;
    if (run.heatmap) {
      cache.get(heatmapFrameURL(run, hour), `heatmap_${hour}.webp`).then((uri) => {
        if (!cancelled && uri) setHeatmapUri(uri);
      });
    }
    // Hours a domain doesn't cover keep its last frame, hidden (see nwps).
    for (const layer of run.nwps) {
      if (!layer.hours.has(hour)) continue;
      cache.get(nwpsFrameURL(run, layer, hour), `${layer.id}_${hour}.png`).then((uri) => {
        if (!cancelled && uri) setNwpsUris((prev) => ({ ...prev, [layer.id]: uri }));
      });
    }
    for (let k = 1; k <= PREFETCH_AHEAD; k++) {
      const next = run.hours[index + k];
      if (next === undefined) break;
      if (run.heatmap) cache.get(heatmapFrameURL(run, next), `heatmap_${next}.webp`);
    }
    return () => {
      cancelled = true;
    };
  }, [run, cache, index, hour]);

  // Pause playback when the app leaves the foreground so we don't keep
  // downloading frames in the background.
  useEffect(() => {
    if (!playing) return;
    const sub = AppState.addEventListener('change', (state) => {
      if (state !== 'active') setPlaying(false);
    });
    return () => sub.remove();
  }, [playing]);

  // Playback: step through the run, waiting for each next frame.
  const indexRef = useRef(index);
  useEffect(() => {
    indexRef.current = index;
  }, [index]);
  useEffect(() => {
    if (!playing || !run || !cache) return;
    let cancelled = false;
    (async () => {
      while (!cancelled) {
        const started = Date.now();
        const next = (indexRef.current + 1) % run.hours.length;
        const hour = run.hours[next];
        await Promise.all([
          run.heatmap ? cache.get(heatmapFrameURL(run, hour), `heatmap_${hour}.webp`) : null,
          ...run.nwps
            .filter((l) => l.hours.has(hour))
            .map((l) => cache.get(nwpsFrameURL(run, l, hour), `${l.id}_${hour}.png`)),
        ]);
        const wait = PLAYBACK_STEP_MS - (Date.now() - started);
        if (wait > 0) await sleep(wait);
        if (cancelled) break;
        setIndex(next);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [playing, run, cache]);

  function focus(place: Place, zoom = 10) {
    setPlaying(false);
    setSelected(place);
    camera.current?.flyTo({ center: place.lngLat, zoom, duration: 900 });
  }

  // "Show on map" from the favorites tab: select the place while
  // rendering, then move the camera (an external system) in an effect.
  const focusKey =
    params.focusKind && params.focusId ? `${params.focusKind}:${params.focusId}:${params.t ?? ''}` : null;
  const [focusHandled, setFocusHandled] = useState<string | null>(null);
  if (focusKey && focusKey !== focusHandled && directory.loaded) {
    setFocusHandled(focusKey);
    let place: Place | null = null;
    if (params.focusKind === 'spot') {
      const s = directory.spotById.get(params.focusId!);
      if (s) place = { kind: 'spot', id: s.id, name: s.name, detail: s.region, lngLat: [s.lon, s.lat] };
    } else if (params.focusKind === 'buoy') {
      const b = directory.buoyById.get(params.focusId!);
      if (b)
        place = {
          kind: 'buoy',
          id: b.stationId,
          name: b.name,
          detail: `Buoy ${b.stationId}`,
          lngLat: [b.longitude, b.latitude],
        };
    }
    if (place) {
      setPlaying(false);
      setSelected(place);
      setFlyTarget(place);
    }
  }
  useEffect(() => {
    if (flyTarget) camera.current?.flyTo({ center: flyTarget.lngLat, zoom: 10, duration: 900 });
  }, [flyTarget]);

  const favoriteMarkers: FavoriteMarker[] = [];
  for (const id of favorites.spots) {
    const s = directory.spotById.get(id);
    if (s) favoriteMarkers.push({ kind: 'spot', id, name: s.name, lngLat: [s.lon, s.lat] as LngLat });
  }
  for (const id of favorites.buoys) {
    const b = directory.buoyById.get(id);
    if (b) favoriteMarkers.push({ kind: 'buoy', id, name: b.name, lngLat: [b.longitude, b.latitude] as LngLat });
  }

  const status = runError
    ? `Forecast unavailable: ${runError}`
    : directory.error
      ? `Locations unavailable: ${directory.error}`
      : null;

  return (
    <View style={styles.screen} onLayout={(e) => setScreenHeight(e.nativeEvent.layout.height)}>
      <SwellMap
        run={run}
        heatmapUri={heatmapUri}
        nwps={nwps}
        spots={layers.spot ? directory.spots : []}
        buoys={layers.buoy ? directory.buoys : []}
        beaches={layers.beach ? directory.beaches : []}
        favorites={favoriteMarkers.filter((marker) => layers[marker.kind])}
        selected={selected}
        beachOutline={beachOutline}
        onSelect={(place) => {
          if (place) setPlaying(false);
          setSelected(place);
          setLegendOpen(false);
        }}
        cameraRef={camera}
        bottomInset={bottomInset}
      />

      <SafeAreaView style={StyleSheet.absoluteFill} edges={['top', 'bottom']} pointerEvents="box-none">
        <View style={styles.top} pointerEvents="box-none">
          <Pressable
            style={({ pressed }) => [styles.search, pressed && { backgroundColor: colors.surfaceHover }]}
            onPress={() => {
              setLegendOpen(false);
              setSearchOpen(true);
            }}
            accessibilityRole="search">
            <Icon name="search" size={15} color={colors.text2} />
            <Text style={styles.searchText} numberOfLines={1}>
              Search spots or buoys
            </Text>
          </Pressable>
          <Pressable
            style={({ pressed }) => [styles.iconButton, (pressed || legendOpen) && { backgroundColor: colors.surfaceHover }]}
            onPress={() => {
              setSelected(null);
              setLegendOpen((v) => !v);
            }}
            accessibilityRole="button"
            accessibilityState={{ expanded: legendOpen }}
            accessibilityLabel="Layers and swell height">
            <Icon name="layers" size={17} color={colors.text1} />
            <Text style={styles.layersText}>Layers</Text>
          </Pressable>
        </View>
        {legendOpen ? (
          <View style={styles.legend} pointerEvents="box-none">
            <Legend visible={layers} onChange={setLayers} updated={run?.updated} />
          </View>
        ) : null}
        {status ? (
          <Pressable
            style={styles.status}
            onPress={() => {
              reloadRun();
              directory.reload();
            }}>
            <Text style={styles.statusText} numberOfLines={2}>
              {status} · Tap to retry
            </Text>
          </Pressable>
        ) : null}

        <View style={styles.bottom} pointerEvents="box-none" onLayout={(e) => setBottomTop(e.nativeEvent.layout.y)}>
          {selected ? (
            <PlaceCard
              key={`${selected.kind}:${selected.id}`}
              place={selected}
              onClose={() => setSelected(null)}
              onBeachGeometry={setBeachOutline}
            />
          ) : (
            <Timeline
              run={run}
              index={index}
              onIndex={(i) => {
                setPlaying(false);
                setIndex(i);
              }}
              playing={playing}
              onTogglePlay={() => setPlaying((p) => !p)}
            />
          )}
        </View>
      </SafeAreaView>

      <SearchOverlay
        visible={searchOpen}
        onClose={() => setSearchOpen(false)}
        onPick={(r) => {
          setSearchOpen(false);
          focus({ kind: r.kind, id: r.id, name: r.name, detail: r.detail, lngLat: [r.lon, r.lat] });
        }}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg },
  top: { flexDirection: 'row', gap: 8, paddingHorizontal: 12, paddingTop: 8 },
  search: {
    flex: 1,
    height: 46,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 9,
    paddingHorizontal: 12,
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.edge,
    borderRadius: radius.float,
    ...floatShadow,
  },
  searchText: { flexShrink: 1, color: colors.text2, fontSize: 15 },
  layersText: { color: colors.text, fontSize: 14, fontWeight: '500' },
  iconButton: {
    flexDirection: 'row',
    gap: 6,
    paddingHorizontal: 12,
    height: 46,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.edge,
    borderRadius: radius.float,
    ...floatShadow,
  },
  legend: { alignItems: 'flex-end', paddingHorizontal: 12, marginTop: 8 },
  status: {
    marginTop: 8,
    marginHorizontal: 12,
    padding: 10,
    backgroundColor: '#3a2024',
    borderWidth: 1,
    borderColor: colors.negative,
    borderRadius: radius.float,
  },
  statusText: { color: '#fff', fontSize: 12 },
  // In flow (not absolute) so it sits inside the safe area, above the tabs.
  bottom: { marginTop: 'auto', paddingHorizontal: 12, paddingBottom: 12, gap: 8 },
});
