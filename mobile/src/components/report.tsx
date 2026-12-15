import { ScrollView, StyleSheet, Text, View } from 'react-native';

import type { Day, OutlookHour, Train, Wind } from '@/lib/api';
import { cardinal, localDayKey, useNow } from '@/lib/format';
import { colors, conditionColor, fonts, radius } from '@/lib/theme';
import type { Units } from '@/lib/units';

// Small pieces of the web's "now" report (.rp-now / spotprops) and day
// cards (.forecastcard), shared by the map card and the favorites list.

export function trainText(units: Units, t?: Train | null): string {
  if (!t) return '--';
  const parts = [units.height(t.heightFt)];
  if (t.periodS != null) parts.push(`${Math.round(t.periodS)}s`);
  if (t.degrees != null) parts.push(cardinal(t.degrees));
  return parts.join(' · ');
}

export function windText(units: Units, w?: Wind | null): string {
  if (!w) return '--';
  let s = units.speed(w.speedMph);
  if (w.gustMph != null) s += ` (gust ${Math.round(units.metric ? w.gustMph * 1.609344 : w.gustMph)})`;
  if (w.degrees != null) s += ` ${cardinal(w.degrees)}`;
  return s;
}

export function KindBadge({ kind }: { kind: 'spot' | 'buoy' | 'beach' }) {
  const color = kind === 'buoy' ? colors.kindBuoy : kind === 'beach' ? colors.positive : colors.kindBeach;
  const label = kind === 'buoy' ? 'Buoy' : kind === 'beach' ? 'NWS beach' : 'Surf spot';
  return (
    <View style={[styles.badge, { borderColor: color }]}>
      <Text style={[styles.badgeText, { color }]}>{label}</Text>
    </View>
  );
}

export function RatingHeadline({
  condition,
  height,
  caption,
  size = 'large',
}: {
  condition?: string | null;
  height: string;
  caption?: string;
  size?: 'large' | 'small';
}) {
  return (
    <View>
      {condition ? <Text style={[styles.rating, { color: conditionColor(condition) }]}>{condition}</Text> : null}
      <Text style={size === 'large' ? styles.heightLarge : styles.heightSmall}>{height}</Text>
      {caption ? <Text style={styles.caption}>{caption}</Text> : null}
    </View>
  );
}

export function Stat({ label, value, color }: { label: string; value: string; color?: string }) {
  return (
    <View style={styles.stat}>
      <Text style={styles.statLabel}>{label}</Text>
      <Text style={[styles.statValue, color ? { color } : null]} numberOfLines={1}>
        {value}
      </Text>
    </View>
  );
}

/** Day cards from today on (the run can start on what is yesterday here). */
export function upcomingDays(days: Day[], now: number, max = 16): Day[] {
  const today = localDayKey(now);
  return days.filter((d) => d.date >= today).slice(0, max);
}

export function DayStrip({ days, units, max = 16 }: { days: Day[]; units: Units; max?: number }) {
  const now = useNow();
  const upcoming = upcomingDays(days, now, max);
  if (!upcoming.length) return null;
  return (
    <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.days}>
      {upcoming.map((d, i) => (
        <View key={d.date} style={[styles.dayCard, i === 0 && styles.dayToday]}>
          {i === 0 ? <View style={styles.dayRule} /> : null}
          <Text style={[styles.dayLabel, i === 0 && { color: colors.accentSoft }]}>{d.label.split(' ')[0]}</Text>
          <Text style={styles.daySurf}>{units.surf(d.surf)}</Text>
          {d.condition ? (
            <View style={[styles.dayCond, { backgroundColor: conditionColor(d.condition) }]} />
          ) : null}
        </View>
      ))}
    </ScrollView>
  );
}

const MAX_OUTLOOK_BARS = 64;

/**
 * The 16-day outlook as rating-colored bars by surf height (the favorites
 * page's strip, drawn without d3), scaled to the period's peak. Dark hours
 * are greyed, as the web greys night.
 */
export function OutlookBars({ hours, height = 44 }: { hours: OutlookHour[]; height?: number }) {
  const now = useNow();
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  const visible = hours.filter((h) => h.t >= start.getTime());
  if (visible.length < 2) return null;
  // ~64 bars: each the biggest daylight hour of its bucket (or the
  // biggest hour when the bucket is all dark).
  const size = Math.ceil(visible.length / MAX_OUTLOOK_BARS);
  const bars: (OutlookHour & { end: number })[] = [];
  for (let i = 0; i < visible.length; i += size) {
    const bucket = visible.slice(i, i + size);
    const lit = bucket.filter((h) => h.light);
    const pick = (lit.length ? lit : bucket).reduce((a, b) => (b.ft > a.ft ? b : a));
    bars.push({ ...pick, light: lit.length > 0, t: bucket[0].t, end: bucket[bucket.length - 1].t + 3600e3 });
  }
  const peak = Math.max(...bars.map((h) => h.ft), 1);
  return (
    <View style={[styles.outlook, { height }]}>
      {bars.map((h) => (
        <View
          key={h.t}
          style={{
            flex: 1,
            marginRight: 1,
            height: `${Math.max(4, (h.ft / peak) * 100)}%`,
            backgroundColor: h.light ? conditionColor(h.rating) : colors.hover,
            opacity: h.t <= now && now < h.end ? 1 : 0.8,
          }}
        />
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  badge: { borderWidth: 1, paddingHorizontal: 5, minHeight: 19, justifyContent: 'center' },
  badgeText: { fontSize: 10, fontWeight: '600', textTransform: 'uppercase', letterSpacing: 0.4 },
  rating: {
    fontFamily: fonts.mono,
    fontSize: 12,
    fontWeight: '700',
    letterSpacing: 1,
    textTransform: 'uppercase',
  },
  heightLarge: { color: '#fff', fontSize: 30, fontWeight: '600', letterSpacing: -0.5, marginTop: 2 },
  heightSmall: { color: '#fff', fontSize: 22, fontWeight: '600', marginTop: 1 },
  caption: { color: colors.text3, fontSize: 10, marginTop: 1 },
  stat: { minWidth: 0 },
  statLabel: { fontSize: 10, fontWeight: '600', textTransform: 'uppercase', letterSpacing: 0.4, color: colors.text2 },
  statValue: { marginTop: 3, color: colors.text, fontSize: 13, fontFamily: fonts.mono },
  days: { gap: 4, paddingVertical: 2 },
  dayCard: {
    width: 52,
    paddingVertical: 6,
    paddingHorizontal: 4,
    alignItems: 'center',
    backgroundColor: colors.raised,
    borderRadius: radius.inner,
    overflow: 'hidden',
  },
  // The web's selected day card: a blue fill under an accent rule.
  dayToday: { backgroundColor: '#14283a' },
  dayRule: { position: 'absolute', top: 0, left: 0, right: 0, height: 2, backgroundColor: colors.accentBright },
  dayLabel: { fontSize: 10, color: colors.text2, fontWeight: '600' },
  daySurf: { marginTop: 3, fontSize: 11, color: '#fff', fontFamily: fonts.mono },
  dayCond: { marginTop: 5, height: 3, alignSelf: 'stretch', borderRadius: 1 },
  outlook: {
    flexDirection: 'row',
    alignItems: 'flex-end',
    gap: 0,
    borderBottomWidth: 1,
    borderBottomColor: colors.lineStrong,
  },
});
