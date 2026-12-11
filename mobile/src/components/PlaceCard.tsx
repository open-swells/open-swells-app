import { router } from 'expo-router';
import { useEffect, useState } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native';

import { api, type BeachDetail, type BuoySummary, type SpotSummary } from '@/lib/api';
import { useFavorites } from '@/lib/favorites';
import { ago, useNow } from '@/lib/format';
import { colors, fonts, radius } from '@/lib/theme';
import { useUnits, type Units } from '@/lib/units';

import { Icon } from './Icon';
import type { Place } from './SwellMap';
import { DayStrip, KindBadge, RatingHeadline, Stat, trainText, windText } from './report';

// The map's popup, as a card above the timeline: the place, its current
// report, and the web popup's two actions (open the forecast, favorite).
// Render it with a key per place, so a new place starts from a clean state.

type Detail =
  | { kind: 'spot'; data: SpotSummary }
  | { kind: 'buoy'; data: BuoySummary }
  | { kind: 'beach'; data: BeachDetail };

const RIP_COLORS: Record<string, string> = { low: '#6fcf97', moderate: '#e2b86b', high: '#e06c75' };
const ripColor = (risk?: string) => RIP_COLORS[(risk || '').toLowerCase().split(' ')[0]] || colors.text2;

export function openForecast(place: { kind: Place['kind']; id: string; name: string }) {
  router.push({ pathname: '/forecast', params: { kind: place.kind, id: place.id, name: place.name } });
}

export function PlaceCard({
  place,
  onClose,
  onBeachGeometry,
}: {
  place: Place;
  onClose: () => void;
  onBeachGeometry: (geometry: GeoJSON.Geometry | null) => void;
}) {
  const { units } = useUnits();
  const favorites = useFavorites();
  const [detail, setDetail] = useState<Detail | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    const load: Promise<Detail> =
      place.kind === 'spot'
        ? api.spotReport(place.id).then((data) => ({ kind: 'spot', data }))
        : place.kind === 'buoy'
          ? api.buoyReport(place.id).then((data) => ({ kind: 'buoy', data }))
          : api.beach(place.id).then((data) => ({ kind: 'beach', data }));
    load
      .then((d) => {
        if (cancelled) return;
        setDetail(d);
        if (d.kind === 'beach') onBeachGeometry(d.data.geometry ?? null);
      })
      .catch((e) => !cancelled && setError(e instanceof Error ? e.message : String(e)));
    return () => {
      cancelled = true;
      onBeachGeometry(null);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [place.kind, place.id]);

  const favoriteKind = place.kind === 'beach' ? null : place.kind;
  const saved = favoriteKind ? favorites.isFavorite(favoriteKind, place.id) : false;

  return (
    <View style={styles.card}>
      <View style={styles.head}>
        <View style={{ flex: 1, minWidth: 0 }}>
          <Text style={styles.name} numberOfLines={2}>
            {place.name}
          </Text>
          <View style={styles.meta}>
            <KindBadge kind={place.kind} />
            <Text style={styles.metaText} numberOfLines={1}>
              {place.detail ?? (place.kind === 'buoy' ? place.id : '')}
            </Text>
          </View>
        </View>
        <Pressable onPress={onClose} hitSlop={10} style={styles.close} accessibilityLabel="Close">
          <Icon name="close" size={16} color={colors.text2} />
        </Pressable>
      </View>

      <View style={styles.body}>
        {error ? (
          <Text style={styles.muted}>Could not load this report ({error}).</Text>
        ) : !detail ? (
          <ActivityIndicator color={colors.text2} style={{ paddingVertical: 18 }} />
        ) : detail.kind === 'spot' ? (
          <SpotBody data={detail.data} units={units} />
        ) : detail.kind === 'buoy' ? (
          <BuoyBody data={detail.data} units={units} />
        ) : (
          <BeachBody data={detail.data} />
        )}
      </View>

      <View style={styles.actions}>
        <Pressable
          onPress={() => openForecast(place)}
          style={({ pressed }) => [styles.primary, pressed && { backgroundColor: '#243d30' }]}>
          <Text style={styles.primaryText}>{place.kind === 'beach' ? 'Full forecast' : 'View forecast'}</Text>
          <Icon name="openForecast" size={13} color="#b5f0cc" />
        </Pressable>
        {favoriteKind ? (
          <Pressable
            onPress={() => favorites.toggle(favoriteKind, place.id)}
            style={({ pressed }) => [styles.star, saved && styles.starOn, pressed && { opacity: 0.7 }]}
            accessibilityRole="button"
            accessibilityState={{ selected: saved }}
            accessibilityLabel={saved ? 'Remove from favorites' : 'Add to favorites'}>
            <Icon name={saved ? 'starFill' : 'star'} size={18} color={saved ? colors.positive : colors.text} />
          </Pressable>
        ) : null}
      </View>
    </View>
  );
}

function SpotBody({ data, units }: { data: SpotSummary; units: Units }) {
  if (data.error || !data.now) return <Text style={styles.muted}>{data.error ?? 'No current report.'}</Text>;
  const now = data.now;
  return (
    <>
      <View style={styles.row}>
        <RatingHeadline condition={now.condition} height={units.surf(now.surf) || units.height(now.primary?.heightFt)} caption="Surf now" />
        <View style={styles.stats}>
          <Stat label={now.primaryIsWindSea ? 'Wind sea' : now.swellFt != null ? 'Seas' : 'Swell'} value={trainText(units, now.primary)} />
          {now.secondary ? <Stat label="Secondary" value={trainText(units, now.secondary)} /> : null}
          <Stat label="Wind" value={windText(units, now.wind)} />
        </View>
      </View>
      <DayStrip days={data.days} units={units} max={7} />
    </>
  );
}

function BuoyBody({ data, units }: { data: BuoySummary; units: Units }) {
  const clock = useNow();
  const now = data.now;
  if (!now) return <Text style={styles.muted}>{data.error ?? 'No recent observations.'}</Text>;
  return (
    <>
      <View style={styles.row}>
        <RatingHeadline
          height={units.height(now.seasFt)}
          caption={`Seas · ${data.offline ? `offline since ${data.offlineSince}` : ago(now.observedMs, clock)}`}
        />
        <View style={styles.stats}>
          <Stat label="Swell" value={trainText(units, now.swell)} />
          {now.windSea ? <Stat label="Wind sea" value={trainText(units, now.windSea)} /> : null}
          {now.wind ? <Stat label="Wind" value={windText(units, now.wind)} /> : null}
          {now.waterTempC != null ? <Stat label="Water" value={units.tempC(now.waterTempC)} /> : null}
        </View>
      </View>
    </>
  );
}

function BeachBody({ data }: { data: BeachDetail }) {
  const period = data.periods?.[0];
  return (
    <>
      {(data.headlines ?? []).slice(0, 3).map((h) => (
        <Text key={h} style={styles.headline} numberOfLines={2}>
          {h}
        </Text>
      ))}
      {period ? (
        <View style={{ gap: 6 }}>
          <Text style={styles.periodName}>{period.name}</Text>
          <View style={styles.stats}>
            {period.ripRisk ? <Stat label="Rip current" value={period.ripRisk} color={ripColor(period.ripRisk)} /> : null}
            {period.waterTemp ? <Stat label="Water" value={period.waterTemp} /> : null}
          </View>
          {period.surfHeight ? <Text style={styles.surfText}>{period.surfHeight}</Text> : null}
        </View>
      ) : (
        <Text style={styles.muted}>No current surf zone forecast.</Text>
      )}
    </>
  );
}

const styles = StyleSheet.create({
  card: {
    backgroundColor: colors.panel,
    borderWidth: 1,
    borderColor: colors.lineStrong,
    borderRadius: radius,
    padding: 12,
    shadowColor: '#000',
    shadowOpacity: 0.35,
    shadowRadius: 15,
    shadowOffset: { width: 0, height: 12 },
    elevation: 8,
  },
  head: { flexDirection: 'row', gap: 8 },
  name: { color: '#fff', fontSize: 15, fontWeight: '600', lineHeight: 20 },
  meta: { flexDirection: 'row', alignItems: 'center', gap: 7, marginTop: 5 },
  metaText: { flex: 1, color: colors.text2, fontSize: 10, fontFamily: fonts.mono },
  close: { width: 28, height: 28, alignItems: 'center', justifyContent: 'center', marginTop: -4, marginRight: -4 },
  body: { marginTop: 12, gap: 10 },
  row: { flexDirection: 'row', gap: 16, alignItems: 'flex-start' },
  stats: { flex: 1, flexDirection: 'row', flexWrap: 'wrap', rowGap: 8, columnGap: 10 },
  muted: { color: colors.text2, fontSize: 12 },
  headline: {
    alignSelf: 'flex-start',
    color: colors.warn,
    borderColor: colors.warn,
    borderWidth: 1,
    paddingHorizontal: 6,
    paddingVertical: 2,
    fontSize: 9,
    fontWeight: '600',
    textTransform: 'uppercase',
  },
  periodName: { color: colors.text2, fontSize: 10, fontWeight: '600', fontFamily: fonts.mono, textTransform: 'uppercase' },
  surfText: { color: colors.text1, fontSize: 12, lineHeight: 17 },
  actions: { flexDirection: 'row', gap: 8, marginTop: 12 },
  primary: {
    flex: 1,
    minHeight: 40,
    flexDirection: 'row',
    gap: 6,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
    borderColor: '#47725a',
    backgroundColor: '#192a22',
    borderRadius: radius,
  },
  primaryText: { color: '#b5f0cc', fontSize: 13, fontWeight: '500' },
  star: {
    width: 44,
    minHeight: 40,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
    borderColor: colors.lineStrong,
    backgroundColor: colors.raised,
    borderRadius: radius,
  },
  starOn: { borderColor: '#47725a', backgroundColor: '#192a22' },
});
