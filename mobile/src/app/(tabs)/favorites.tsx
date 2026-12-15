import { useFocusEffect } from 'expo-router';
import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { ActivityIndicator, FlatList, Pressable, RefreshControl, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { DeviceFavorite, FavoriteCard } from '@/components/FavoriteCard';
import { Icon } from '@/components/Icon';
import { SearchOverlay } from '@/components/SearchOverlay';
import { SignInButton } from '@/components/SignInButton';
import { signInConfigured, useAuth } from '@/lib/auth';
import { savedLocations, useDirectory } from '@/lib/directory';
import { useFavorites } from '@/lib/favorites';
import { orderFavoriteRows, type FavoriteFilter, type FavoritesSummaryPayload } from '@/lib/favoritesOrder';
import { viewerTimeZone } from '@/lib/format';
import { colors, radius } from '@/lib/theme';

// The favorites page: every saved beach and buoy with its current report
// and outlook (GET /api/favorites/summary, the JSON twin of the web's
// /forecast-summary).

type Filter = FavoriteFilter;
type Summary = FavoritesSummaryPayload;

// The chosen filter takes its kind's hue, as on the web.
const FILTER_COLORS: Record<Filter, string> = { all: '#fff', spot: '#ffc38f', buoy: colors.accentSoft };

// The summary is rate limited (SUMMARY_RATE_LIMIT_RPM): refetch on focus
// only when the set changed or the data is getting old.
const STALE_MS = 3 * 60 * 1000;

export default function FavoritesScreen() {
  const { user, ready, authFetch } = useAuth();
  const favorites = useFavorites();
  const directory = useDirectory();
  const local = !user && !signInConfigured;
  const [individualReports, setIndividualReports] = useState(false);
  const [summary, setSummary] = useState<Summary | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<Filter>('all');
  const [adding, setAdding] = useState(false);
  const loadedFor = useRef<{ uid: string; version: number; at: number } | null>(null);

  const summaryRef = useRef<Summary | null>(null);
  useLayoutEffect(() => {
    summaryRef.current = summary;
  });

  const hasMissingFavorite = (s: Summary | null) => {
    if (!s) return true;
    const loadedSpots = new Set(s.spots.map((x) => x.id));
    const loadedBuoys = new Set(s.buoys.map((x) => x.id));
    return favorites.spots.some((id) => !loadedSpots.has(id)) || favorites.buoys.some((id) => !loadedBuoys.has(id));
  };

  const load = async (force = false) => {
    if (!user) {
      setSummary(null);
      loadedFor.current = null;
      return;
    }
    const last = loadedFor.current;
    // Removals filter out immediately from the cached summary, so don't burn
    // the 6 RPM summary limit unless a new favorite was added or data is stale.
    const needsNewItems = hasMissingFavorite(summaryRef.current);
    if (!force && last && last.uid === user.uid && !needsNewItems && Date.now() - last.at < STALE_MS) {
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const response = await authFetch(`/api/favorites/summary?tz=${encodeURIComponent(viewerTimeZone())}`);
      // The website supports synced IDs even on servers without the mobile batch route.
      if (response.status === 404) {
        setIndividualReports(true);
        return;
      }
      setIndividualReports(false);
      if (response.status === 429) throw new Error('Refreshing too often — try again in a minute.');
      if (!response.ok) throw new Error(`Could not load your forecasts (HTTP ${response.status}).`);
      setSummary((await response.json()) as Summary);
      loadedFor.current = { uid: user.uid, version: favorites.version, at: Date.now() };
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  };

  useFocusEffect(
    useCallback(() => {
      load();
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [user?.uid, favorites.version]),
  );

  // Rows follow the live favorites set and custom server order.
  const rows = orderFavoriteRows(summary, favorites.spots, favorites.buoys, favorites.order, filter);
  const count = favorites.spots.length + favorites.buoys.length;

  if (!ready) return <View style={styles.screen} />;

  return (
    <SafeAreaView style={styles.screen} edges={['top']}>
      <View style={styles.header}>
        <View>
          <Text style={styles.title}>Favorites</Text>
          <Text style={styles.subtitle}>
            {user
              ? `${count} saved ${count === 1 ? 'location' : 'locations'}`
              : local
                ? 'Saved on this device'
                : 'Sync with openswells.com'}
          </Text>
        </View>
        {user || local ? (
          <Pressable
            onPress={() => setAdding(true)}
            style={({ pressed }) => [styles.add, pressed && { backgroundColor: colors.btnHover }]}
            accessibilityLabel="Add a location">
            <Icon name="add" size={16} color={colors.btnIcon} />
            <Text style={styles.addText}>Add</Text>
          </Pressable>
        ) : null}
      </View>

      {local || (user && individualReports) ? (
        <FlatList
          contentContainerStyle={styles.list}
          data={savedLocations(directory, favorites)}
          keyExtractor={(item) => `${item.kind}:${item.id}`}
          ListEmptyComponent={
            !directory.loaded || !favorites.loaded ? (
              <ActivityIndicator style={{ marginTop: 40 }} />
            ) : directory.error ? (
              <Pressable onPress={directory.reload}>
                <Text style={styles.error}>Locations unavailable. Tap to retry.</Text>
              </Pressable>
            ) : (
              <View style={styles.empty}>
                <Icon name="star" size={30} color={colors.kindBeach} />
                <Text style={styles.emptyTitle}>Save your first spot</Text>
                <Text style={styles.emptyText}>Star a spot or buoy on the map to find its forecast here.</Text>
                <Pressable style={({ pressed }) => [styles.find, pressed && { backgroundColor: colors.btnPrimaryHover }]} onPress={() => setAdding(true)}>
                  <Icon name="search" size={16} color="#fff" />
                  <Text style={[styles.addText, { color: '#fff' }]}>Find a location</Text>
                </Pressable>
              </View>
            )
          }
          initialNumToRender={4}
          maxToRenderPerBatch={4}
          windowSize={3}
          ItemSeparatorComponent={() => <View style={{ height: 8 }} />}
          renderItem={({ item }) => <DeviceFavorite place={item} />}
        />
      ) : !user ? (
        <View style={styles.signedOut}>
          <Icon name="star" size={28} color={colors.text3} />
          <Text style={styles.emptyTitle}>Save the spots you surf</Text>
          <Text style={styles.emptyText}>
            Sign in to keep a list of beaches and buoys with their current conditions and 16-day outlook — the same
            favorites as on openswells.com.
          </Text>
          <View style={{ alignSelf: 'stretch', marginTop: 18 }}>
            <SignInButton />
          </View>
        </View>
      ) : (
        <FlatList
          data={rows}
          keyExtractor={(r) => `${r.kind}:${r.id}`}
          renderItem={({ item }) => <FavoriteCard item={item} />}
          contentContainerStyle={styles.list}
          ItemSeparatorComponent={() => <View style={{ height: 8 }} />}
          refreshControl={
            <RefreshControl refreshing={loading && !!summary} onRefresh={() => load(true)} tintColor={colors.text2} />
          }
          ListHeaderComponent={
            <>
              {count > 0 ? (
                <View style={styles.filters}>
                  {(
                    [
                      ['all', `All ${count}`],
                      ['spot', `Spots ${favorites.spots.length}`],
                      ['buoy', `Buoys ${favorites.buoys.length}`],
                    ] as [Filter, string][]
                  ).map(([key, label]) => (
                    <Pressable
                      key={key}
                      onPress={() => setFilter(key)}
                      style={[styles.chip, filter === key && styles.chipOn]}
                      accessibilityState={{ selected: filter === key }}>
                      <Text style={[styles.chipText, filter === key && { color: FILTER_COLORS[key] }]}>{label}</Text>
                    </Pressable>
                  ))}
                </View>
              ) : null}
              {error ? <Text style={styles.error}>{error}</Text> : null}
            </>
          }
          ListEmptyComponent={
            loading || !favorites.loaded ? (
              <ActivityIndicator color={colors.text2} style={{ marginTop: 40 }} />
            ) : count === 0 ? (
              <View style={styles.empty}>
                <Text style={styles.emptyTitle}>No favorites yet</Text>
                <Text style={styles.emptyText}>Add a buoy or beach to build your forecast list.</Text>
              </View>
            ) : summary ? (
              <Text style={styles.emptyText}>Nothing matches this filter.</Text>
            ) : undefined
          }
        />
      )}

      <SearchOverlay
        visible={adding}
        placeholder="Add a spot or buoy"
        onClose={() => setAdding(false)}
        onPick={async (r) => {
          setAdding(false);
          setFilter('all');
          if (!favorites.isFavorite(r.kind, r.id)) await favorites.toggle(r.kind, r.id);
        }}
      />
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingTop: 12,
    paddingBottom: 12,
    borderBottomWidth: 1,
    borderBottomColor: colors.line,
  },
  title: { color: '#fff', fontSize: 22, fontWeight: '600' },
  subtitle: { color: colors.text2, fontSize: 12, marginTop: 2 },
  add: {
    height: 44,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 12,
    backgroundColor: colors.btn,
    borderRadius: radius.control,
  },
  addText: { color: colors.btnText, fontSize: 13, fontWeight: '500' },
  list: { padding: 12, paddingBottom: 32 },
  filters: {
    flexDirection: 'row',
    gap: 2,
    padding: 2,
    marginBottom: 12,
    backgroundColor: colors.track,
    borderRadius: radius.control,
  },
  chip: {
    flex: 1,
    minHeight: 40,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: radius.inner,
  },
  chipOn: { backgroundColor: colors.segActive },
  chipText: { color: colors.text2, fontSize: 12, fontWeight: '500' },
  error: {
    color: '#fff',
    backgroundColor: '#3a2024',
    borderWidth: 1,
    borderColor: colors.negative,
    borderRadius: radius.control,
    padding: 10,
    fontSize: 12,
    marginBottom: 12,
  },
  find: {
    marginTop: 20,
    flexDirection: 'row',
    gap: 8,
    alignItems: 'center',
    backgroundColor: colors.btnPrimary,
    paddingHorizontal: 16,
    minHeight: 44,
    borderRadius: radius.control,
  },
  signedOut: { alignItems: 'center', paddingHorizontal: 28, paddingTop: 72 },
  empty: {
    alignItems: 'center',
    paddingVertical: 56,
    paddingHorizontal: 20,
    backgroundColor: colors.panel,
    borderRadius: radius.float,
  },
  emptyTitle: { color: '#fff', fontSize: 18, fontWeight: '600', marginTop: 12 },
  emptyText: { color: colors.text2, fontSize: 14, lineHeight: 21, textAlign: 'center', marginTop: 6 },
});
