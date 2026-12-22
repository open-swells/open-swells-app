import { useEffect, useRef, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, View, type ScrollViewInstance } from 'react-native';

import type { BuoySummary, Day, OutlookHour, SpotSummary, Train, Wind } from '@/lib/api';
import { bearing, clockFormatter, localDayKey, tickFormatter, useNow } from '@/lib/format';
import { tick } from '@/lib/haptics';
import { useTide, type TideTable } from '@/lib/tides';
import { colors, conditionColor, fonts, radius } from '@/lib/theme';
import type { Units } from '@/lib/units';

import { Text } from './Text';

// Small pieces of the web's "now" report (.rp-now / spotprops) and day
// cards (.forecastcard), shared by the map card and the favorites list.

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
}: {
  condition?: string | null;
  height: string;
  caption?: string;
}) {
  return (
    <View>
      {condition ? <Text style={[styles.rating, { color: conditionColor(condition) }]}>{condition}</Text> : null}
      <Text style={styles.height}>{height}</Text>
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

/**
 * The web's direction arrow (.rp-arrow), drawn with views: it points the way
 * the swell or wind is going, given the bearing it comes from.
 */
export function DirectionArrow({ degrees, color }: { degrees: number; color: string }) {
  return (
    <View style={[styles.arrow, { transform: [{ rotate: `${degrees}deg` }] }]}>
      <View style={[styles.arrowShaft, { backgroundColor: color }]} />
      <View style={[styles.arrowHead, { borderTopColor: color }]} />
    </View>
  );
}

function Reading({
  label,
  name,
  value,
  detail,
  note,
  degrees,
  color = colors.text2,
}: {
  /** Set on a group's first row. */
  label?: string;
  /** What the row is, for screen readers. */
  name: string;
  value: string;
  detail?: string;
  /** The right-hand column, when it isn't the bearing. */
  note?: string;
  degrees?: number | null;
  color?: string;
}) {
  const from = note ? '' : bearing(degrees);
  return (
    <View
      accessible
      accessibilityLabel={[name, value, detail, note, from && `from ${from}`].filter(Boolean).join(', ')}
      style={styles.reading}>
      <Text style={styles.readingLabel}>{label ?? ''}</Text>
      <View style={styles.arrow}>{degrees != null ? <DirectionArrow degrees={degrees} color={color} /> : null}</View>
      <Text style={styles.readingValue}>{value}</Text>
      <Text style={styles.readingDetail} numberOfLines={1}>
        {detail ?? ''}
      </Text>
      <Text style={styles.readingNote}>{note ?? from}</Text>
    </View>
  );
}

type TrainRow = { name: string; train?: Train | null; color: string };

function SwellReadings({ rows, units }: { rows: TrainRow[]; units: Units }) {
  // A train too small to register (0.0) is only noise in a summary.
  const present = rows.filter((r): r is TrainRow & { train: Train } => r.train != null && r.train.heightFt >= 0.05);
  if (!present.length) return <Reading label="Swell" name="Swell" value="--" />;
  return present.map(({ name, train, color }, i) => (
    <Reading
      key={name}
      label={i === 0 ? 'Swell' : undefined}
      name={name}
      value={units.height(train.heightFt).replace(' ', '')}
      detail={train.periodS != null ? `${train.periodS.toFixed(1)}s` : undefined}
      degrees={train.degrees}
      color={color}
    />
  ));
}

function WindReading({ wind, units }: { wind?: Wind | null; units: Units }) {
  const gust = wind?.gustMph != null ? `gust ${parseInt(units.speed(wind.gustMph), 10)}` : undefined;
  return (
    <Reading
      label="Wind"
      name="Wind"
      value={wind ? units.speed(wind.speedMph) : '--'}
      detail={gust}
      degrees={wind?.degrees}
      color={colors.wind}
    />
  );
}

function TideReading({ spotId, table, units }: { spotId: string; table?: TideTable; units: Units }) {
  const tide = useTide(spotId, table);
  if (!tide) return null;
  const { ft, next } = tide;
  const height = (feet: number) => units.height(feet).replace(' ', '');
  const time = clockFormatter.format(next.t).toLowerCase().replace(/\s/g, '');
  return (
    <Reading
      label="Tide"
      name={next.high ? 'Tide, rising' : 'Tide, falling'}
      value={ft != null ? height(ft) : next.high ? 'Rising' : 'Falling'}
      note={`${next.high ? 'High' : 'Low'} ${height(next.ft)} ${time}`}
      // The arrow points up for a rising tide, down for a falling one.
      degrees={next.high ? 180 : 0}
      color={colors.tide}
    />
  );
}

/** A spot's report, as its forecast page gives it: the surf, beside every swell train, the wind and the tide. */
export function SpotNow({
  spot,
  now,
  units,
}: {
  spot: SpotSummary;
  now: NonNullable<SpotSummary['now']>;
  units: Units;
}) {
  return (
    <View style={styles.now}>
      <RatingHeadline condition={now.condition} height={units.surf(now.surf) || units.height(now.primary?.heightFt)} />
      <View style={styles.readings}>
        <SwellReadings
          units={units}
          rows={[
            { name: now.primaryIsWindSea ? 'Wind sea' : 'Primary swell', train: now.primary, color: colors.swell },
            { name: 'Secondary swell', train: now.secondary, color: colors.swell2 },
            { name: 'Local wind sea', train: now.windSea, color: colors.windSea },
          ]}
        />
        <WindReading wind={now.wind} units={units} />
        <TideReading spotId={spot.id} table={spot.tide} units={units} />
      </View>
    </View>
  );
}

/** A buoy's latest observations, as its page shows them. */
export function BuoyNow({
  now,
  units,
  caption,
}: {
  now: NonNullable<BuoySummary['now']>;
  units: Units;
  caption: string;
}) {
  return (
    <View style={styles.now}>
      <RatingHeadline condition="Observed" height={units.height(now.seasFt).replace(' ', '')} caption={caption} />
      <View style={styles.readings}>
        <SwellReadings
          units={units}
          rows={[
            { name: 'Swell', train: now.swell, color: colors.swell },
            { name: 'Wind sea', train: now.windSea, color: colors.windSea },
          ]}
        />
        <WindReading wind={now.wind} units={units} />
        {now.waterTempC != null || now.airTempC != null ? (
          <Reading
            label="Water"
            name="Water"
            value={units.tempC(now.waterTempC)}
            detail={now.airTempC != null ? `air ${units.tempC(now.airTempC)}` : undefined}
          />
        ) : null}
      </View>
    </View>
  );
}

/** Day cards from today on (the run can start on what is yesterday here). */
export function upcomingDays(days: Day[], now: number, max = 16): Day[] {
  const today = localDayKey(now);
  return days.filter((d) => d.date >= today).slice(0, max);
}

const DAY_CARD = 66;
const DAY_GAP = 4;

/** The day cards. With onSelect, tapping one picks it (see DayOutlook). */
export function DayStrip({
  days,
  units,
  selected,
  onSelect,
}: {
  days: Day[];
  units: Units;
  /** A day's date; today when unset. */
  selected?: string;
  onSelect?: (date: string) => void;
}) {
  const now = useNow();
  const scroll = useRef<ScrollViewInstance>(null);
  const upcoming = upcomingDays(days, now);
  const index = Math.max(
    upcoming.findIndex((d) => d.date === selected),
    0,
  );
  // Keep the picked day in view, with the one before it peeking in.
  useEffect(() => {
    scroll.current?.scrollTo({ x: Math.max(index - 1, 0) * (DAY_CARD + DAY_GAP), animated: true });
  }, [index]);
  if (!upcoming.length) return null;
  return (
    <ScrollView ref={scroll} horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.days}>
      {upcoming.map((d, i) => (
        <Pressable
          key={d.date}
          disabled={!onSelect}
          accessibilityRole={onSelect ? 'button' : undefined}
          accessibilityState={{ selected: i === index }}
          accessibilityLabel={`${d.label}: ${units.surf(d.surf)}${d.condition ? `, ${d.condition}` : ''}`}
          onPress={() => onSelect?.(d.date)}
          style={({ pressed }) => [
            styles.dayCard,
            pressed && { backgroundColor: colors.hover },
            i === index && styles.daySelected,
          ]}>
          <Text style={[styles.dayLabel, i === index && { color: colors.accentSoft }]} numberOfLines={1}>
            {d.label}
          </Text>
          <Text style={styles.daySurf} numberOfLines={1}>
            {units.surf(d.surf)}
          </Text>
          {d.condition ? (
            <Text style={[styles.dayCond, { color: conditionColor(d.condition) }]}>{d.condition}</Text>
          ) : null}
        </Pressable>
      ))}
    </ScrollView>
  );
}

/**
 * A spot's 16 days: the outlook over its day cards. Picking a day, on either,
 * highlights it on both, as on the web's favorites page.
 */
export function DayOutlook({ days, hours, units }: { days: Day[]; hours: OutlookHour[]; units: Units }) {
  const [selected, setSelected] = useState<string>();
  const select = (date: string) => {
    tick();
    setSelected(date);
  };
  return (
    <View style={styles.dayOutlook}>
      <Outlook hours={hours} units={units} selected={selected} onSelect={select} />
      <DayStrip days={days} units={units} selected={selected} onSelect={select} />
    </View>
  );
}

const HOUR = 3600e3;
const OUTLOOK_STEP = 3 * HOUR;
const SURF_LANE = 42;
const CONDITIONS_LANE = 14;

/**
 * The forecast page's 16-day strip, drawn without d3: the surf as a filled
 * curve with its peak marked, over the conditions (height is the score, color
 * the rating), both on one day grid. Each step is its three hours' best.
 */
function Outlook({
  hours,
  units,
  selected,
  onSelect,
}: {
  hours: OutlookHour[];
  units: Units;
  selected?: string;
  onSelect: (date: string) => void;
}) {
  const now = useNow();
  const [chartWidth, setChartWidth] = useState(0);
  const today = new Date(now);
  const start = today.setHours(0, 0, 0, 0);
  const visible = hours.filter((h) => h.t >= start);
  if (visible.length < 2) return null;

  const span = visible[visible.length - 1].t + HOUR - start;
  const at = (t: number): `${number}%` => `${((t - start) / span) * 100}%`;
  const width = at(start + OUTLOOK_STEP);
  const steps = new Map<number, { t: number; ft: number; best: OutlookHour }>();
  for (const h of visible) {
    const t = start + Math.floor((h.t - start) / OUTLOOK_STEP) * OUTLOOK_STEP;
    const step = steps.get(t);
    steps.set(t, {
      t,
      ft: Math.max(step?.ft ?? 0, h.ft),
      best: step && step.best.score >= h.score ? step.best : h,
    });
  }
  const bars = [...steps.values()];
  const peak = visible.reduce((a, b) => (b.ft > a.ft ? b : a));
  const top = Math.max(peak.ft, 1);
  const days: number[] = [];
  for (const day = new Date(start); day.getTime() < start + span; day.setDate(day.getDate() + 1)) {
    days.push(day.getTime());
  }
  const peakAt = (peak.t - start) / span;
  const picked = Math.max(
    days.findIndex((t) => localDayKey(t) === selected),
    0,
  );
  const pickedEnd = Math.min(days[picked + 1] ?? start + span, start + span);

  return (
    <View>
      <Text style={styles.laneLabel}>Surf and conditions · 16 days</Text>
      <Pressable
        accessibilityLabel={`16 day outlook, surf peaks at ${units.surf(peak.surf)}`}
        onLayout={(e) => setChartWidth(e.nativeEvent.layout.width)}
        onPress={(e) => {
          if (!chartWidth) return;
          const t = start + (e.nativeEvent.locationX / chartWidth) * span;
          const day = days.findLast((d) => d <= t);
          if (day != null) onSelect(localDayKey(day));
        }}>
        {/* Out of the way of touches, so the press is measured from the chart. */}
        <View pointerEvents="none">
          <View
            style={[
              styles.pickedDay,
              { left: at(days[picked]), width: `${((pickedEnd - days[picked]) / span) * 100}%` },
            ]}
          />
          {days.slice(1).map((t) => (
            <View key={t} style={[styles.dayLine, { left: at(t) }]} />
          ))}
          <View style={[styles.lane, { height: SURF_LANE }]}>
            {bars.map((b) => (
              <View
                key={b.t}
                style={[styles.surfStep, { left: at(b.t), width, height: 1.5 + (b.ft / top) * (SURF_LANE - 16) }]}
              />
            ))}
            <Text
              style={[
                styles.peak,
                { bottom: SURF_LANE - 13 },
                peakAt > 0.5 ? { right: `${(1 - peakAt) * 100}%` } : { left: `${peakAt * 100}%` },
              ]}>
              {units.surf(peak.surf)}
            </Text>
          </View>
          <View style={[styles.lane, { height: CONDITIONS_LANE, marginTop: 4 }]}>
            {bars.map((b) => (
              <View
                key={b.t}
                style={[
                  styles.conditionStep,
                  {
                    left: at(b.t),
                    width,
                    height: `${Math.max(b.best.score, 14)}%`,
                    backgroundColor: conditionColor(b.best.rating),
                  },
                ]}
              />
            ))}
          </View>
          <View style={styles.dayTicks}>
            {days.map((t, i) =>
              i % 4 === 2 ? (
                <Text key={t} style={[styles.dayTick, { left: at(t) }]} numberOfLines={1}>
                  {tickFormatter.format(t)}
                </Text>
              ) : null,
            )}
          </View>
        </View>
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  badge: { borderWidth: 1, borderRadius: radius.inner, paddingHorizontal: 5, minHeight: 19, justifyContent: 'center' },
  badgeText: { fontSize: 10, fontWeight: '600', textTransform: 'uppercase', letterSpacing: 0.4 },
  rating: {
    fontFamily: fonts.mono,
    fontSize: 12,
    fontWeight: '700',
    letterSpacing: 1,
    textTransform: 'uppercase',
  },
  height: { color: '#fff', fontSize: 27, fontWeight: '600', letterSpacing: -0.5, marginTop: 1 },
  caption: { color: colors.text3, fontSize: 10, marginTop: 1 },
  stat: { minWidth: 0 },
  statLabel: { fontSize: 10, fontWeight: '600', textTransform: 'uppercase', letterSpacing: 0.4, color: colors.text2 },
  statValue: { marginTop: 3, color: colors.text, fontSize: 13, fontFamily: fonts.mono },
  now: { flexDirection: 'row', gap: 14 },
  readings: { flex: 1, minWidth: 0, gap: 3 },
  reading: { flexDirection: 'row', alignItems: 'center', gap: 5 },
  readingLabel: {
    width: 34,
    fontFamily: fonts.mono,
    fontSize: 9,
    fontWeight: '600',
    letterSpacing: 0.3,
    textTransform: 'uppercase',
    color: colors.text3,
  },
  readingValue: { minWidth: 42, fontSize: 13, fontWeight: '600', color: '#fff', fontVariant: ['tabular-nums'] },
  readingDetail: { flex: 1, fontSize: 12, fontWeight: '500', color: colors.text1, fontVariant: ['tabular-nums'] },
  readingNote: { fontFamily: fonts.mono, fontSize: 10, color: colors.text2 },
  arrow: { width: 16, height: 16, alignItems: 'center', justifyContent: 'center' },
  arrowShaft: { width: 2.5, height: 6 },
  arrowHead: {
    width: 0,
    height: 0,
    borderLeftWidth: 4,
    borderRightWidth: 4,
    borderTopWidth: 5,
    borderLeftColor: 'transparent',
    borderRightColor: 'transparent',
  },
  dayOutlook: { gap: 8 },
  days: { gap: DAY_GAP },
  dayCard: {
    width: DAY_CARD,
    paddingVertical: 6,
    paddingHorizontal: 2,
    alignItems: 'center',
    backgroundColor: colors.raised,
    borderRadius: radius.inner,
  },
  // The web's selected day card: a blue fill.
  daySelected: { backgroundColor: '#14283a' },
  dayLabel: { fontSize: 10, color: colors.text2, fontFamily: fonts.mono },
  daySurf: { marginTop: 2, fontSize: 13, fontWeight: '600', color: '#fff' },
  dayCond: { marginTop: 1, fontSize: 9, fontWeight: '600', letterSpacing: 0.3, textTransform: 'uppercase' },
  laneLabel: {
    fontFamily: fonts.mono,
    fontSize: 10,
    fontWeight: '600',
    letterSpacing: 0.5,
    textTransform: 'uppercase',
    color: colors.text3,
  },
  lane: { borderBottomWidth: 1, borderBottomColor: colors.lineStrong },
  pickedDay: { position: 'absolute', top: 0, bottom: 0, backgroundColor: 'rgba(29, 78, 216, 0.24)' },
  dayLine: { position: 'absolute', top: 0, bottom: 0, width: 1, backgroundColor: 'rgba(255, 255, 255, 0.05)' },
  surfStep: {
    position: 'absolute',
    bottom: 0,
    backgroundColor: 'rgba(59, 130, 246, 0.28)',
    borderTopWidth: 1.5,
    borderTopColor: colors.swell,
  },
  conditionStep: { position: 'absolute', bottom: 0 },
  peak: { position: 'absolute', fontFamily: fonts.mono, fontSize: 10, color: '#e6e6e6' },
  dayTicks: { height: 14, marginTop: 3 },
  dayTick: {
    position: 'absolute',
    width: 60,
    marginLeft: -30,
    textAlign: 'center',
    fontFamily: fonts.mono,
    fontSize: 9,
    color: colors.text3,
  },
});
