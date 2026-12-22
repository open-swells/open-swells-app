import { useCallback, useState } from 'react';
import { router, useFocusEffect } from 'expo-router';
import { Pressable, StyleSheet, View } from 'react-native';

import type { SearchResult } from '@/lib/directory';
import { api, type BuoySummary, type SpotSummary } from '@/lib/api';
import { useFavorites } from '@/lib/favorites';
import { ago, useNow } from '@/lib/format';
import { useModel } from '@/lib/model';
import { colors, fonts, radius } from '@/lib/theme';
import { useUnits } from '@/lib/units';

import { Icon } from './Icon';
import { openForecast } from './PlaceCard';
import { BuoyNow, DayOutlook, DayStrip, KindBadge, SpotNow } from './report';
import { Text } from './Text';

// Signed-out lists have no batch endpoint. Fetch only
// mounted rows and keep navigation available even when a report fails.
export function DeviceFavorite({ place, refresh }: { place: SearchResult; refresh: number }) {
  const { model } = useModel();
  const [report, setReport] = useState<SpotSummary | BuoySummary | null>(null);
  const [failed, setFailed] = useState(false);
  const { kind, id } = place;
  useFocusEffect(
    useCallback(() => {
      let cancelled = false;
      const request = kind === 'spot' ? api.spotReport(id, model.id) : api.buoyReport(id);
      request
        .then((data) => {
          if (cancelled) return;
          setReport(data);
          setFailed(false);
        })
        .catch(() => {
          if (!cancelled) setFailed(true);
        });
      return () => {
        cancelled = true;
      };
      // `refresh` changes when the list is pulled down.
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [kind, id, model.id, refresh]),
  );

  const placeholder: SpotSummary | BuoySummary =
    place.kind === 'spot'
      ? { ...place, region: place.detail, days: [], today: [], outlook: [] }
      : { ...place, days: [] };
  return (
    <FavoriteCard
      item={report ?? placeholder}
      status={!report ? (failed ? 'Report unavailable' : 'Loading conditions…') : undefined}
    />
  );
}

// One favorite as the favorites page shows it: the "now" report, which opens
// the full forecast, over the 16-day outlook, where a tap picks a day.

export function FavoriteCard({ item, status }: { item: SpotSummary | BuoySummary; status?: string }) {
  const { units } = useUnits();
  const favorites = useFavorites();

  const open = () => openForecast(item, { from: 'Favorites' });
  const showOnMap = () =>
    router.navigate({ pathname: '/', params: { focusKind: item.kind, focusId: item.id, t: String(Date.now()) } });

  return (
    <View style={styles.card}>
      <Pressable
        accessible={false}
        onPress={open}
        style={({ pressed }) => [styles.top, pressed && { backgroundColor: colors.raised }]}>
        <View style={styles.head}>
          <Pressable
            style={{ flex: 1, minWidth: 0 }}
            onPress={open}
            accessibilityRole="button"
            accessibilityLabel={`View forecast for ${item.name}`}>
            <View style={styles.title}>
              <Text style={styles.name} numberOfLines={2}>
                {item.name}
              </Text>
              <Icon name="chevronRight" size={12} color={colors.text3} />
            </View>
            <View style={styles.meta}>
              {item.kind === 'buoy' ? <KindBadge kind="buoy" /> : null}
              <Text style={styles.metaText} numberOfLines={1}>
                {item.kind === 'spot' ? item.region : item.id}
              </Text>
              {item.kind === 'buoy' && item.offline ? (
                <Text style={styles.offline}>Offline since {item.offlineSince}</Text>
              ) : null}
            </View>
          </Pressable>
          <Pressable
            onPress={showOnMap}
            hitSlop={{ top: 6, bottom: 6, left: 6, right: 3 }}
            style={({ pressed }) => [styles.action, pressed && styles.actionPressed]}
            accessibilityRole="button"
            accessibilityLabel={`Show ${item.name} on map`}>
            <Icon name="map" size={15} color={colors.btnIcon} />
          </Pressable>
          <Pressable
            onPress={() => favorites.toggle(item.kind, item.id, { confirmRemove: item.name })}
            hitSlop={{ top: 6, bottom: 6, left: 3, right: 6 }}
            style={({ pressed }) => [styles.action, pressed && styles.actionPressed]}
            accessibilityRole="button"
            accessibilityLabel={`Remove ${item.name} from favorites`}>
            <Icon name="starFill" size={15} color={colors.positive} />
          </Pressable>
        </View>
        {status ? (
          <Text style={styles.muted}>{status}</Text>
        ) : item.kind === 'spot' ? (
          item.now && !item.error ? (
            <SpotNow spot={item} now={item.now} units={units} />
          ) : (
            <Text style={styles.muted}>{item.error ?? 'Forecast not available'}</Text>
          )
        ) : (
          <BuoyReport item={item} />
        )}
      </Pressable>
      {item.days?.length ? (
        <View style={styles.outlook}>
          {item.kind === 'spot' ? (
            <DayOutlook days={item.days} hours={item.outlook} units={units} />
          ) : (
            <DayStrip days={item.days} units={units} />
          )}
        </View>
      ) : null}
    </View>
  );
}

function BuoyReport({ item }: { item: BuoySummary }) {
  const { units } = useUnits();
  const clock = useNow();
  return (
    <>
      {item.now ? (
        <BuoyNow now={item.now} units={units} caption={ago(item.now.observedMs, clock)} />
      ) : (
        <Text style={styles.muted}>No recent observations.</Text>
      )}
      {item.error ? <Text style={styles.muted}>{item.error}</Text> : null}
    </>
  );
}

const styles = StyleSheet.create({
  card: { backgroundColor: colors.panel, borderRadius: radius.float, overflow: 'hidden' },
  top: { padding: 12, gap: 10 },
  head: { flexDirection: 'row', gap: 6 },
  title: { flexDirection: 'row', alignItems: 'center', gap: 5 },
  name: { flexShrink: 1, color: '#fff', fontSize: 16, fontWeight: '600', lineHeight: 20 },
  meta: { flexDirection: 'row', alignItems: 'center', gap: 6, marginTop: 2, flexWrap: 'wrap' },
  metaText: { flexShrink: 1, color: colors.text3, fontSize: 10, fontFamily: fonts.mono, textTransform: 'uppercase' },
  offline: { color: colors.warn, fontSize: 9, fontFamily: fonts.mono, textTransform: 'uppercase' },
  action: {
    width: 34,
    height: 34,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.btn,
    borderRadius: radius.control,
  },
  actionPressed: { backgroundColor: colors.btnHover },
  outlook: { paddingHorizontal: 12, paddingBottom: 12 },
  muted: { color: colors.text2, fontSize: 12 },
});
