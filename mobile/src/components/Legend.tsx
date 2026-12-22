import { Pressable, StyleSheet, View } from 'react-native';

import { ago, useNow } from '@/lib/format';
import { colors, floatShadow, fonts, mapColors, radius, SWELL_BANDS } from '@/lib/theme';
import { useUnits } from '@/lib/units';

import { Icon } from './Icon';
import { Text } from './Text';

const layers = [
  ['spot', 'Surf spots'],
  ['buoy', 'Buoys'],
  ['beach', 'Beach zones'],
] as const;

export type Layers = Record<(typeof layers)[number][0], boolean>;

// Match the web heatmap anchors at band midpoints, ending at 12 meters.
const stops = SWELL_BANDS.map(({ min, color }, i) => {
  const next = SWELL_BANDS[i + 1];
  return `${color} ${next ? ((min + next.min) / 24) * 100 : 100}%`;
});

export function Legend({
  visible,
  onChange,
  updated,
  onShare,
}: {
  visible: Layers;
  onChange: (layers: Layers) => void;
  updated?: number;
  onShare: () => void;
}) {
  const { units } = useUnits();
  const now = useNow();
  return (
    <View style={styles.legend}>
      <View style={styles.head}>
        <Text style={styles.title}>Swell height</Text>
        <Text style={styles.label}>{units.h}</Text>
      </View>
      <View style={styles.scale} />
      <View style={styles.head}>
        {[0, 3, 6, 9, 12].map((m) => (
          <Text key={m} style={styles.label}>
            {units.metric ? m : Math.round(m / 0.3048)}
            {m === 12 ? '+' : ''}
          </Text>
        ))}
      </View>
      {layers.map(([key, label]) => (
        <Pressable
          key={key}
          style={styles.row}
          accessibilityRole="switch"
          accessibilityState={{ checked: visible[key] }}
          onPress={() => onChange({ ...visible, [key]: !visible[key] })}>
          <View style={[styles.dot, { backgroundColor: mapColors[key] }]} />
          <Text style={styles.name}>{label}</Text>
          <View style={[styles.toggle, visible[key] && styles.on]}>
            <View style={styles.knob} />
          </View>
        </Pressable>
      ))}
      <Pressable
        style={({ pressed }) => [styles.row, pressed && { backgroundColor: colors.hoverTint }]}
        accessibilityRole="button"
        onPress={onShare}>
        <Icon name="share" size={13} color={colors.text2} />
        <Text style={styles.name}>Share this view</Text>
      </Pressable>
      {updated ? <Text style={[styles.label, styles.foot]}>Updated {ago(updated, now)}</Text> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  legend: {
    width: 244,
    maxWidth: '100%',
    padding: 14,
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.edge,
    borderRadius: radius.float,
    ...floatShadow,
  },
  head: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'baseline', marginBottom: 10 },
  title: { fontSize: 14, fontWeight: '600', color: colors.text },
  scale: {
    height: 12,
    marginBottom: 5,
    borderRadius: radius.inner,
    experimental_backgroundImage: `linear-gradient(to right, ${stops.join(', ')})`,
  },
  label: { fontSize: 11, color: colors.text2, fontFamily: fonts.mono },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    minHeight: 46,
    borderTopWidth: 1,
    borderColor: colors.line,
  },
  foot: { borderTopWidth: 1, borderColor: colors.line, paddingTop: 10 },
  dot: { width: 11, height: 11, borderRadius: 6, borderWidth: 1.5, borderColor: '#fff' },
  name: { flex: 1, fontSize: 14, color: colors.text1 },
  toggle: { width: 34, padding: 3, borderRadius: 11, backgroundColor: colors.lineStrong },
  on: { alignItems: 'flex-end', backgroundColor: colors.accentBright },
  knob: { width: 14, height: 14, borderRadius: 7, backgroundColor: '#fff' },
});
