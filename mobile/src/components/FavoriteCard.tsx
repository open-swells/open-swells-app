import { router } from 'expo-router';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import type { BuoySummary, SpotSummary } from '@/lib/api';
import { useFavorites } from '@/lib/favorites';
import { ago, useNow } from '@/lib/format';
import { colors, fonts, radius } from '@/lib/theme';
import { useUnits } from '@/lib/units';

import { Icon } from './Icon';
import { openForecast } from './PlaceCard';
import { DayStrip, KindBadge, OutlookBars, RatingHeadline, Stat, trainText, windText } from './report';

// One favorite as the favorites page shows it: the "now" report, the
// 16-day outlook, and the day cards. Tapping opens the full forecast.

export function FavoriteCard({ item }: { item: SpotSummary | BuoySummary }) {
  const { units } = useUnits();
  const favorites = useFavorites();

  const showOnMap = () =>
    router.navigate({ pathname: '/', params: { focusKind: item.kind, focusId: item.id, t: String(Date.now()) } });

  return (
    <Pressable
      onPress={() => openForecast({ kind: item.kind, id: item.id, name: item.name })}
      style={({ pressed }) => [styles.card, pressed && { borderColor: colors.lineStrong }]}>
      <View style={styles.head}>
        <View style={{ flex: 1, minWidth: 0 }}>
          <Text style={styles.name} numberOfLines={2}>
            {item.name}
          </Text>
          <View style={styles.meta}>
            <KindBadge kind={item.kind} />
            <Text style={styles.metaText} numberOfLines={1}>
              {item.kind === 'spot' ? item.region : item.id}
            </Text>
            {item.kind === 'buoy' && item.offline ? (
              <Text style={styles.offline}>Offline since {item.offlineSince}</Text>
            ) : null}
          </View>
        </View>
        <View style={styles.actions}>
          <Pressable onPress={showOnMap} hitSlop={6} style={styles.action} accessibilityLabel={`Show ${item.name} on map`}>
            <Icon name="map" size={16} color={colors.text1} />
          </Pressable>
          <Pressable
            onPress={() => favorites.toggle(item.kind, item.id, { confirmRemove: item.name })}
            hitSlop={6}
            style={[styles.action, styles.actionOn]}
            accessibilityLabel={`Remove ${item.name} from favorites`}>
            <Icon name="starFill" size={16} color={colors.positive} />
          </Pressable>
        </View>
      </View>

      {item.kind === 'spot' ? <SpotReport item={item} /> : <BuoyReport item={item} />}
      <View style={{ marginTop: 12 }}>
        <DayStrip days={item.days} units={units} />
      </View>
    </Pressable>
  );
}

function SpotReport({ item }: { item: SpotSummary }) {
  const { units } = useUnits();
  const now = item.now;
  if (item.error || !now) return <Text style={styles.muted}>{item.error ?? 'Forecast not available'}</Text>;
  return (
    <>
      <View style={styles.report}>
        <RatingHeadline condition={now.condition} height={units.surf(now.surf) || units.height(now.primary?.heightFt)} />
        <View style={styles.stats}>
          <Stat label={now.primaryIsWindSea ? 'Wind sea' : now.swellFt != null ? 'Seas' : 'Swell'} value={trainText(units, now.primary)} />
          <Stat label="Wind" value={windText(units, now.wind)} />
        </View>
      </View>
      {item.outlook.length > 1 ? (
        <View style={styles.outlook}>
          <Text style={styles.cap}>Surf · conditions · 16 day outlook</Text>
          <OutlookBars hours={item.outlook} />
        </View>
      ) : null}
    </>
  );
}

function BuoyReport({ item }: { item: BuoySummary }) {
  const { units } = useUnits();
  const clock = useNow();
  const now = item.now;
  return (
    <>
      {now ? (
        <View style={styles.report}>
          <RatingHeadline height={units.height(now.seasFt)} caption={`Seas · ${ago(now.observedMs, clock)}`} />
          <View style={styles.stats}>
            <Stat label="Swell" value={trainText(units, now.swell)} />
            <Stat label="Wind" value={windText(units, now.wind)} />
            {now.waterTempC != null ? <Stat label="Water" value={units.tempC(now.waterTempC)} /> : null}
          </View>
        </View>
      ) : (
        <Text style={styles.muted}>No recent observations.</Text>
      )}
      {item.error ? <Text style={[styles.muted, { marginTop: 8 }]}>{item.error}</Text> : null}
    </>
  );
}

const styles = StyleSheet.create({
  card: {
    padding: 14,
    backgroundColor: colors.panel,
    borderWidth: 1,
    borderColor: colors.line,
    borderRadius: radius,
  },
  head: { flexDirection: 'row', gap: 10 },
  name: { color: '#fff', fontSize: 16, fontWeight: '600', lineHeight: 21 },
  meta: { flexDirection: 'row', alignItems: 'center', gap: 6, marginTop: 4, flexWrap: 'wrap' },
  metaText: { flexShrink: 1, color: colors.text3, fontSize: 10, fontFamily: fonts.mono, textTransform: 'uppercase' },
  offline: { color: colors.warn, fontSize: 9, fontFamily: fonts.mono, textTransform: 'uppercase' },
  actions: { flexDirection: 'row', gap: 8 },
  action: {
    width: 36,
    height: 36,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.raised,
    borderWidth: 1,
    borderColor: colors.lineStrong,
    borderRadius: radius,
  },
  actionOn: { borderColor: '#47725a', backgroundColor: '#192a22' },
  report: { flexDirection: 'row', gap: 18, marginTop: 14, alignItems: 'flex-start' },
  stats: { flex: 1, gap: 8 },
  outlook: { marginTop: 14, gap: 6 },
  cap: { fontSize: 10, fontWeight: '600', textTransform: 'uppercase', letterSpacing: 0.3, color: colors.text2 },
  muted: { marginTop: 12, color: colors.text2, fontSize: 12 },
});
