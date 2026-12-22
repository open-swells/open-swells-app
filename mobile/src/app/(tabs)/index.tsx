import {
  LocationManager,
  type CameraRef,
  type GeolocationPosition,
  type LngLat,
} from '@maplibre/maplibre-react-native';
import { useFocusEffect, useLocalSearchParams } from 'expo-router';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, AppState, Linking, Platform, Pressable, Share, StyleSheet, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { Mark } from '@/components/Brand';
import { Icon } from '@/components/Icon';
import { Legend, type Layers } from '@/components/Legend';
import { ModelPicker } from '@/components/ModelPicker';
import { PlaceCard } from '@/components/PlaceCard';
import { SearchOverlay } from '@/components/SearchOverlay';
import { SwellMap, type FavoriteMarker, type Place } from '@/components/SwellMap';
import { Timeline } from '@/components/Timeline';
import { Text } from '@/components/Text';
import { SITE_URL } from '@/lib/config';
import { useDirectory } from '@/lib/directory';
import { useFavorites } from '@/lib/favorites';
import { heatmapFrameURL, nearestHourIndex, nwpsFrameURL, useForecastRun, type ForecastRun } from '@/lib/forecastRun';
import { frameCacheFor } from '@/lib/frameCache';
import { useNow } from '@/lib/format';
import { initialView, mapLink, storeView, type MapView } from '@/lib/mapView';
import { useModel } from '@/lib/model';
import { runKey } from '@/lib/models';
import { colors, column, floatShadow, radius } from '@/lib/theme';

// The map tab: the web map's swell heatmap with its 16-day timeline, surf
// spots, buoys and NWS beach forecasts. Tapping a place opens a card; its
// forecast opens in the forecast sheet.

// Playback steps at most this often, and never before the next frame is
// downloaded (PLAYBACK_STEP_MS on the web).
const PLAYBACK_STEP_MS = 500;
const PREFETCH_AHEAD = 4;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// About how much of the screen a place's card and the tab bar cover.
const CARD_ROOM = 400;

export default function MapScreen() {
  const { model } = useModel();
  const { run, error: runError, reload: reloadRun } = useForecastRun(model);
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
  // The map waits for its opening view, so it never jumps.
  const [opening, setOpening] = useState<MapView | null>(null);
  const view = useRef<MapView | null>(null);
  useEffect(() => {
    initialView().then((v) => {
      view.current = v;
      setOpening(v);
    });
  }, []);
  const [showUser, setShowUser] = useState(false);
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

  const cache = run ? frameCacheFor(runKey(run)) : null;

  // A new run: timeline to the current hour, and drop the old run's frames
  // (their files are gone with its cache). Another model keeps the time in
  // view, so the two can be compared.
  const [runShown, setRunShown] = useState<ForecastRun | null>(null);
  if (run && (!runShown || runKey(run) !== runKey(runShown))) {
    const compare = runShown && runShown.model !== run.model;
    setRunShown(run);
    setIndex(nearestHourIndex(run, compare ? runShown.start + runShown.hours[index] * 3600e3 : now));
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

  function share() {
    if (!view.current) return;
    const time = run && index !== nearestHourIndex(run, Date.now()) ? new Date(run.start + hour * 3600e3) : null;
    const url = mapLink(SITE_URL, view.current, time, model.id);
    // iOS takes a link as `url`; Android only shares text.
    Share.share(Platform.OS === 'ios' ? { url } : { message: url }).catch(() => {});
  }

  async function locate() {
    if (!(await LocationManager.requestPermissions())) {
      Alert.alert('Location is off', 'Allow location for OpenSwells in Settings to see where you are on the map.', [
        { text: 'Not now', style: 'cancel' },
        { text: 'Open Settings', onPress: () => Linking.openSettings() },
      ]);
      return;
    }
    setShowUser(true);
    const go = ({ coords }: GeolocationPosition) => {
      LocationManager.removeListener(go);
      camera.current?.flyTo({ center: [coords.longitude, coords.latitude], zoom: 9, duration: 900 });
    };
    LocationManager.addListener(go);
  }

  function focus(place: Place, zoom = 10) {
    setPlaying(false);
    setSelected(place);
    // Centered in what the place's card leaves uncovered.
    camera.current?.flyTo({ center: place.lngLat, zoom, duration: 900, padding: { bottom: CARD_ROOM } });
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
    if (flyTarget) {
      camera.current?.flyTo({ center: flyTarget.lngLat, zoom: 10, duration: 900, padding: { bottom: CARD_ROOM } });
    }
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
      {opening ? (
        <SwellMap
          initialView={opening}
          onView={(v) => {
            view.current = v;
            storeView(v);
          }}
          showUser={showUser}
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
      ) : null}

      <SafeAreaView style={StyleSheet.absoluteFill} edges={['top', 'bottom']} pointerEvents="box-none">
        <View style={styles.top} pointerEvents="box-none">
          <Pressable
            style={({ pressed }) => [styles.search, pressed && { backgroundColor: colors.surfaceHover }]}
            onPress={() => {
              setLegendOpen(false);
              setSearchOpen(true);
            }}
            accessibilityRole="search">
            <Mark size={32} />
            <Text style={styles.searchText} numberOfLines={1}>
              Search spots or buoys
            </Text>
            <Icon name="search" size={16} color={colors.text2} style={{ marginLeft: 'auto' }} />
          </Pressable>
          <Pressable
            style={({ pressed }) => [
              styles.iconButton,
              (pressed || legendOpen) && { backgroundColor: colors.surfaceHover },
            ]}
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
            <Legend visible={layers} onChange={setLayers} updated={run?.updated} onShare={share} />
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
              key={`${selected.kind}:${selected.id}:${model.id}`}
              place={selected}
              onClose={() => setSelected(null)}
              onBeachGeometry={setBeachOutline}
            />
          ) : (
            <>
              <View style={styles.tools} pointerEvents="box-none">
                <ModelPicker style={styles.float} />
                <Pressable
                  style={({ pressed }) => [
                    styles.locate,
                    styles.float,
                    pressed && { backgroundColor: colors.surfaceHover },
                  ]}
                  onPress={locate}
                  accessibilityRole="button"
                  accessibilityLabel="Show my location">
                  <Icon name="locate" size={17} color={showUser ? colors.accentBright : colors.text1} />
                </Pressable>
              </View>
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
            </>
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
  top: { flexDirection: 'row', gap: 8, paddingHorizontal: 12, paddingTop: 8, ...column },
  search: {
    flex: 1,
    height: 46,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 9,
    paddingLeft: 6,
    paddingRight: 14,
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
  tools: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
  float: {
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.edge,
    borderRadius: radius.float,
    ...floatShadow,
  },
  locate: { width: 44, height: 40, alignItems: 'center', justifyContent: 'center' },
  legend: { alignItems: 'flex-end', paddingHorizontal: 12, marginTop: 8, ...column },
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
  bottom: { marginTop: 'auto', paddingHorizontal: 12, paddingBottom: 12, gap: 8, ...column },
});
