import { useFocusEffect } from 'expo-router';
import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { ActivityIndicator, FlatList, Platform, Pressable, RefreshControl, StyleSheet, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { DeviceFavorite, FavoriteCard } from '@/components/FavoriteCard';
import { Mark } from '@/components/Brand';
import { FavoritesFilter, type FavoriteSort } from '@/components/FavoritesFilter';
import { Icon } from '@/components/Icon';
import { ModelPicker } from '@/components/ModelPicker';
import { openForecast } from '@/components/PlaceCard';
import { ReorderSheet } from '@/components/ReorderSheet';
import { SearchOverlay } from '@/components/SearchOverlay';
import { SignInButton } from '@/components/SignInButton';
import { Text } from '@/components/Text';
import { signInConfigured, useAuth } from '@/lib/auth';
import { savedLocations, useDirectory } from '@/lib/directory';
import { useFavorites } from '@/lib/favorites';
import { orderFavoriteRows, type FavoriteFilter, type FavoritesSummaryPayload } from '@/lib/favoritesOrder';
import { viewerTimeZone } from '@/lib/format';
import { useModel } from '@/lib/model';
import { withModel } from '@/lib/models';
import { colors, column, radius } from '@/lib/theme';

// The favorites page: every saved beach and buoy with its current report
// and outlook (GET /api/favorites/summary, the JSON twin of the web's
// /forecast-summary).

type Filter = FavoriteFilter;
type Summary = FavoritesSummaryPayload;

// What the floating iOS tab bar covers at the foot of the list; Android's sits below it.
const TAB_BAR = Platform.OS === 'ios' ? 84 : 0;

// The summary is rate limited (SUMMARY_RATE_LIMIT_RPM): refetch on focus
// only when the set changed or the data is getting old.
const STALE_MS = 3 * 60 * 1000;

export default function FavoritesScreen() {
  const { user, ready, authFetch } = useAuth();
  const favorites = useFavorites();
  const directory = useDirectory();
  const { model } = useModel();
  const [ordering, setOrdering] = useState(false);
  // Bumped by pulling the signed-out list down.
  const [refresh, setRefresh] = useState(0);
  const [individualReports, setIndividualReports] = useState(false);
  const [summary, setSummary] = useState<Summary | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<Filter>('all');
  const [sort, setSort] = useState<FavoriteSort>('saved');
  const [searching, setSearching] = useState(false);
  const loadedFor = useRef<{ uid: string; model: string; at: number } | null>(null);
  const latestRequest = useRef(0);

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
      latestRequest.current++;
      setLoading(false);
      setSummary(null);
      loadedFor.current = null;
      return;
    }
    const last = loadedFor.current;
    // Removals filter out immediately from the cached summary, so don't burn
    // the 6 RPM summary limit unless a new favorite was added or data is stale.
    const needsNewItems = hasMissingFavorite(summaryRef.current);
    if (
      !force &&
      last &&
      last.uid === user.uid &&
      last.model === model.id &&
      !needsNewItems &&
      Date.now() - last.at < STALE_MS
    ) {
      return;
    }
    const request = ++latestRequest.current;
    // Another model's numbers shouldn't stand in while these load.
    if (last && last.model !== model.id) setSummary(null);
    setLoading(true);
    setError(null);
    try {
      const response = await authFetch(
        withModel(`/api/favorites/summary?tz=${encodeURIComponent(viewerTimeZone())}`, model.id),
      );
      // The website supports synced IDs even on servers without the mobile batch route.
      if (response.status === 404) {
        setIndividualReports(true);
        return;
      }
      setIndividualReports(false);
      if (response.status === 429) throw new Error('Refreshing too often — try again in a minute.');
      if (!response.ok) throw new Error(`Could not load your forecasts (HTTP ${response.status}).`);
      const next = (await response.json()) as Summary;
      if (request !== latestRequest.current) return; // another model or account since
      setSummary(next);
      loadedFor.current = { uid: user.uid, model: model.id, at: Date.now() };
    } catch (e) {
      if (request === latestRequest.current) setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (request === latestRequest.current) setLoading(false);
    }
  };

  useFocusEffect(
    useCallback(() => {
      load();
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [user?.uid, favorites.version, model.id]),
  );

  // Rows follow the live favorites set and custom server order.
  const sorted = <T extends { name: string }>(places: T[]) =>
    sort === 'name' ? [...places].sort((a, b) => a.name.localeCompare(b.name)) : places;
  const rows = sorted(orderFavoriteRows(summary, favorites.spots, favorites.buoys, favorites.order, filter));
  const saved = savedLocations(directory, favorites);
  const count = favorites.spots.length + favorites.buoys.length;

  if (!ready) return <View style={styles.screen} />;

  return (
    <SafeAreaView style={styles.screen} edges={['top']}>
      <View style={styles.header}>
        <View style={{ flexShrink: 1 }}>
          <Text style={styles.title} numberOfLines={1}>
            Favorites
          </Text>
          {count ? <Text style={styles.subtitle}>{count} saved</Text> : null}
        </View>
        <View style={styles.headerActions}>
          {count ? (
            <>
              <FavoritesFilter filter={filter} sort={sort} onFilter={setFilter} onSort={setSort} />
              <ModelPicker compact />
            </>
          ) : null}
          {saved.length > 1 ? (
            <Pressable
              onPress={() => setOrdering(true)}
              style={({ pressed }) => [styles.headerButton, pressed && { backgroundColor: colors.btnHover }]}
              accessibilityRole="button"
              accessibilityLabel="Reorder favorites">
              <Icon name="reorder" size={16} color={colors.btnIcon} />
            </Pressable>
          ) : null}
          <Pressable
            onPress={() => setSearching(true)}
            style={({ pressed }) => [styles.headerButton, pressed && { backgroundColor: colors.btnHover }]}
            accessibilityRole="button"
            accessibilityLabel="Search spots and buoys">
            <Icon name="search" size={17} color={colors.btnIcon} />
          </Pressable>
        </View>
      </View>

      {!user || individualReports ? (
        <FlatList
          contentContainerStyle={styles.list}
          data={sorted(saved.filter((place) => filter === 'all' || place.kind === filter))}
          keyExtractor={(item) => `${item.kind}:${item.id}`}
          refreshControl={
            <RefreshControl
              refreshing={false}
              onRefresh={() => {
                if (directory.error) directory.reload();
                setRefresh((n) => n + 1);
              }}
              tintColor={colors.text2}
            />
          }
          ListEmptyComponent={
            !directory.loaded || !favorites.loaded ? (
              <ActivityIndicator color={colors.text2} style={{ marginTop: 40 }} />
            ) : directory.error ? (
              <Pressable onPress={directory.reload}>
                <Text style={styles.error}>Locations unavailable. Tap to retry.</Text>
              </Pressable>
            ) : count ? (
              <Text style={styles.emptyText}>Nothing matches this filter.</Text>
            ) : (
              <EmptyFavorites onSearch={() => setSearching(true)} />
            )
          }
          ListFooterComponent={
            !user && signInConfigured && favorites.loaded ? (
              <View style={styles.sync}>
                <Text style={styles.syncText}>
                  {count
                    ? 'Saved on this device. Sign in to see them on openswells.com and your other devices.'
                    : 'Already have favorites on openswells.com? Sign in to see them here.'}
                </Text>
                <SignInButton />
              </View>
            ) : undefined
          }
          initialNumToRender={4}
          maxToRenderPerBatch={4}
          windowSize={3}
          ItemSeparatorComponent={() => <View style={{ height: 8 }} />}
          renderItem={({ item }) => <DeviceFavorite place={item} refresh={refresh} />}
        />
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
          ListHeaderComponent={error ? <Text style={styles.error}>{error}</Text> : undefined}
          ListEmptyComponent={
            loading || !favorites.loaded ? (
              <ActivityIndicator color={colors.text2} style={{ marginTop: 40 }} />
            ) : count === 0 ? (
              <EmptyFavorites onSearch={() => setSearching(true)} />
            ) : summary ? (
              <Text style={styles.emptyText}>Nothing matches this filter.</Text>
            ) : undefined
          }
        />
      )}

      {ordering ? <ReorderSheet places={saved} onClose={() => setOrdering(false)} onSave={favorites.reorder} /> : null}
      <SearchOverlay
        visible={searching}
        onClose={() => setSearching(false)}
        onPick={(place) => {
          setSearching(false);
          openForecast(place, { from: 'Favorites' });
        }}
      />
    </SafeAreaView>
  );
}

function EmptyFavorites({ onSearch }: { onSearch: () => void }) {
  return (
    <View style={styles.empty}>
      <Mark />
      <Text style={styles.emptyTitle}>Save your first spot</Text>
      <Text style={styles.emptyText}>
        Star a spot or buoy to keep its conditions and 16-day outlook here. No account needed.
      </Text>
      <Pressable
        accessibilityRole="button"
        style={({ pressed }) => [styles.find, pressed && { backgroundColor: colors.btnPrimaryHover }]}
        onPress={onSearch}>
        <Icon name="search" size={16} color="#fff" />
        <Text style={styles.findText}>Find a location</Text>
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
    paddingHorizontal: 16,
    paddingVertical: 8,
    borderBottomWidth: 1,
    borderBottomColor: colors.line,
  },
  title: { color: '#fff', fontSize: 22, fontWeight: '600' },
  subtitle: { color: colors.text2, fontSize: 12, marginTop: 2 },
  headerButton: {
    width: 40,
    height: 40,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.btn,
    borderRadius: radius.control,
  },
  headerActions: { flexDirection: 'row', gap: 6 },
  list: { padding: 12, paddingBottom: TAB_BAR + 24, ...column },
  sync: { marginTop: 8, padding: 14, gap: 12, backgroundColor: colors.panel, borderRadius: radius.float },
  syncText: { color: colors.text2, fontSize: 13, lineHeight: 19 },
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
  findText: { color: '#fff', fontSize: 13, fontWeight: '500' },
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
