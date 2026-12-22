import { useLayoutEffect, useRef, useState, type ComponentRef } from 'react';
import { PanResponder, Pressable, StyleSheet, View } from 'react-native';

import { clockFormatter, dayFormatter, tickFormatter, useNow } from '@/lib/format';
import { nearestHourIndex, type ForecastRun } from '@/lib/forecastRun';
import { tick } from '@/lib/haptics';
import { colors, floatShadow, fonts, radius } from '@/lib/theme';

import { Icon } from './Icon';
import { Text } from './Text';

// The web map's forecast scrubber: a 16-day track with day ticks and a
// playhead positioned by forecast hour (not index, since hours go hourly
// then 3-hourly), a play button, and the valid time.

type Props = {
  run: ForecastRun | null;
  index: number;
  onIndex: (index: number) => void;
  playing: boolean;
  onTogglePlay: () => void;
};

const MIN_LABEL_SPACING = 46;

/** Index of the run hour nearest to `hour`. */
function indexForHour(hours: number[], hour: number): number {
  let lo = 0;
  let hi = hours.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (hours[mid] < hour) lo = mid + 1;
    else hi = mid;
  }
  if (lo > 0 && Math.abs(hours[lo - 1] - hour) <= Math.abs(hours[lo] - hour)) return lo - 1;
  return lo;
}

export function Timeline({ run, index, onIndex, playing, onTogglePlay }: Props) {
  const [width, setWidth] = useState(0);
  const trackX = useRef(0);
  const trackRef = useRef<ComponentRef<typeof View>>(null);
  // The pan handlers are created once; they read the latest props here.
  const state = useRef({ run, width, onIndex, index });
  useLayoutEffect(() => {
    state.current = { run, width, onIndex, index };
  });

  const lastHour = run ? run.hours[run.hours.length - 1] : 384;
  const hour = run ? run.hours[Math.min(index, run.hours.length - 1)] : 0;
  const pct = lastHour ? hour / lastHour : 0;

  const scrubTo = (pageX: number) => {
    const { run: r, width: w, onIndex: set, index: current } = state.current;
    if (!r || w <= 0) return;
    const x = Math.max(0, Math.min(w, pageX - trackX.current));
    const last = r.hours[r.hours.length - 1];
    const next = indexForHour(r.hours, (x / w) * last);
    if (next === current) return;
    // A tick under the finger as each day goes by.
    const day = (i: number) => new Date(r.start + r.hours[i] * 3600e3).getDate();
    if (day(next) !== day(current)) tick();
    set(next);
  };

  const [pan] = useState(() =>
    PanResponder.create({
      onStartShouldSetPanResponder: () => true,
      onMoveShouldSetPanResponder: () => true,
      // Keep the gesture from the map / tab navigator while scrubbing.
      onPanResponderTerminationRequest: () => false,
      onPanResponderGrant: (e) => {
        const pageX = e.nativeEvent.pageX;
        if (trackRef.current?.measureInWindow) {
          trackRef.current.measureInWindow((x) => {
            trackX.current = x;
            scrubTo(pageX);
          });
        } else {
          scrubTo(pageX);
        }
      },
      onPanResponderMove: (e) => scrubTo(e.nativeEvent.pageX),
    }),
  );

  const ticks: { pct: number; label: string | null }[] = [];
  if (run && width > 0) {
    const dayWidth = (24 / lastHour) * width;
    const labelEvery = Math.max(1, Math.ceil(MIN_LABEL_SPACING / dayWidth));
    for (let h = 24, day = 1; h < lastHour; h += 24, day++) {
      ticks.push({
        pct: h / lastHour,
        label:
          day % labelEvery === 0 && (1 - h / lastHour) * width > 18
            ? tickFormatter.format(new Date(run.start + h * 3600e3))
            : null,
      });
    }
  }
  const now = useNow();
  const nowPct = run ? Math.max(0, Math.min(1, (now - run.start) / 3600e3 / lastHour)) : 0;

  const valid = run ? new Date(run.start + hour * 3600e3) : null;

  return (
    <View style={styles.bar}>
      <View style={styles.controls}>
        <Pressable
          onPress={onTogglePlay}
          style={({ pressed }) => [styles.play, pressed && { backgroundColor: colors.btnPrimaryHover }]}
          accessibilityRole="button"
          accessibilityLabel={playing ? 'Pause forecast' : 'Play forecast'}
          disabled={!run}>
          <Icon name={playing ? 'pause' : 'play'} size={17} color="#fff" />
        </Pressable>
        <Pressable
          style={({ pressed }) => [styles.step, pressed && { backgroundColor: colors.hoverTint }]}
          accessibilityLabel="Previous forecast time"
          accessibilityRole="button"
          disabled={!run || index === 0}
          onPress={() => onIndex(index - 1)}>
          <Icon name="previous" size={15} color={index ? colors.text : colors.lineStrong} />
        </Pressable>
        <View style={styles.time}>
          <Text style={styles.day} numberOfLines={1}>
            {valid ? dayFormatter.format(valid) : 'Forecast'}
          </Text>
          <Text style={styles.clock}>{valid ? clockFormatter.format(valid) : '—'}</Text>
        </View>
        <Pressable
          style={({ pressed }) => [styles.step, pressed && { backgroundColor: colors.hoverTint }]}
          accessibilityLabel="Next forecast time"
          accessibilityRole="button"
          disabled={!run || hour === lastHour}
          onPress={() => onIndex(index + 1)}>
          <Icon name="chevronRight" size={15} color={hour === lastHour ? colors.lineStrong : colors.text} />
        </Pressable>
        <Pressable
          style={({ pressed }) => [styles.reset, pressed && { backgroundColor: colors.segActive }]}
          disabled={!run}
          accessibilityRole="button"
          accessibilityLabel="Return to current time"
          onPress={() => run && onIndex(nearestHourIndex(run, Date.now()))}>
          <Text style={styles.resetText}>Now</Text>
        </Pressable>
      </View>
      <View
        ref={trackRef}
        style={styles.track}
        onLayout={(e) => {
          setWidth(e.nativeEvent.layout.width);
          trackRef.current?.measureInWindow((x) => {
            trackX.current = x;
          });
        }}
        accessible
        accessibilityRole="adjustable"
        accessibilityLabel="Forecast time"
        accessibilityValue={{ text: valid ? `${dayFormatter.format(valid)} ${clockFormatter.format(valid)}` : '' }}
        accessibilityActions={[{ name: 'increment' }, { name: 'decrement' }]}
        onAccessibilityAction={(e) => {
          if (!run) return;
          const step = e.nativeEvent.actionName === 'increment' ? 1 : -1;
          onIndex(Math.max(0, Math.min(run.hours.length - 1, index + step)));
        }}
        {...pan.panHandlers}>
        <View style={styles.rail} />
        <View style={[styles.progress, { width: `${pct * 100}%` }]} />
        {ticks.map((t) => (
          <View key={t.pct} style={[styles.tickWrap, { left: `${t.pct * 100}%` }]} pointerEvents="none">
            <View style={styles.tick} />
            {t.label ? <Text style={styles.tickLabel}>{t.label}</Text> : null}
          </View>
        ))}
        {run && nowPct > 0 ? (
          <View style={[styles.nowMark, { left: `${nowPct * 100}%` }]} pointerEvents="none" />
        ) : null}
        <View style={[styles.playhead, { left: `${pct * 100}%` }]} pointerEvents="none">
          <View style={styles.playheadKnob} />
        </View>
      </View>
    </View>
  );
}

const RAIL_BOTTOM = 16;

const styles = StyleSheet.create({
  bar: {
    padding: 8,
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.edge,
    borderRadius: radius.float,
    ...floatShadow,
  },
  controls: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  play: {
    width: 44,
    height: 44,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: radius.control,
    backgroundColor: colors.btnPrimary,
  },
  step: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center', borderRadius: radius.control },
  reset: {
    minWidth: 52,
    height: 44,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: radius.control,
    backgroundColor: colors.hoverTint,
  },
  resetText: { color: colors.btnText, fontWeight: '500', fontSize: 14 },
  time: { flex: 1, alignItems: 'center' },
  day: { color: '#fff', fontSize: 14, fontWeight: '600' },
  clock: { color: colors.text2, fontSize: 12, fontFamily: fonts.mono, marginTop: 2 },
  track: { height: 44, marginHorizontal: 10, justifyContent: 'flex-end' },
  rail: { position: 'absolute', left: 0, right: 0, bottom: RAIL_BOTTOM, height: 1, backgroundColor: colors.line },
  progress: { position: 'absolute', left: 0, bottom: RAIL_BOTTOM, height: 1, backgroundColor: colors.accentBright },
  tickWrap: { position: 'absolute', bottom: 0, top: 0, width: 0, alignItems: 'center' },
  tick: { position: 'absolute', bottom: RAIL_BOTTOM, width: 1, height: 7, backgroundColor: '#565961' },
  tickLabel: {
    position: 'absolute',
    bottom: 0,
    width: 60,
    textAlign: 'center',
    fontFamily: fonts.mono,
    fontSize: 10,
    color: colors.text3,
  },
  nowMark: {
    position: 'absolute',
    bottom: RAIL_BOTTOM - 3,
    width: 5,
    height: 5,
    marginLeft: -2.5,
    borderRadius: 3,
    backgroundColor: colors.accentSoft,
  },
  playhead: {
    position: 'absolute',
    top: 4,
    bottom: RAIL_BOTTOM - 4,
    width: 1,
    marginLeft: -0.5,
    backgroundColor: '#fff',
  },
  playheadKnob: {
    position: 'absolute',
    top: -3,
    left: -3,
    width: 7,
    height: 7,
    borderRadius: 1,
    backgroundColor: '#fff',
  },
});
