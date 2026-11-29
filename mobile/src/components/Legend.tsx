import { StyleSheet, Text, View } from 'react-native';

import { colors, fonts, radius, SWELL_BANDS } from '@/lib/theme';
import { useUnits } from '@/lib/units';

// The web map's swell height legend: one continuous scale, highest on top.
export function Legend() {
  const { units } = useUnits();
  const floor = (i: number) => (units.metric ? SWELL_BANDS[i].min : SWELL_BANDS[i].ft);
  const label = (i: number) => {
    if (i === 0) return `< ${floor(1)}`;
    return i < SWELL_BANDS.length - 1 ? `${floor(i)} – ${floor(i + 1)}` : `${floor(i)}+`;
  };
  return (
    <View style={styles.legend}>
      <View style={styles.head}>
        <Text style={styles.title}>Swell height</Text>
        <Text style={styles.unit}>{units.h}</Text>
      </View>
      {SWELL_BANDS.map((_, j) => {
        const i = SWELL_BANDS.length - 1 - j;
        return (
          <View key={i} style={styles.band}>
            <View style={[styles.swatch, { backgroundColor: SWELL_BANDS[i].color }]} />
            <Text style={styles.label}>{label(i)}</Text>
          </View>
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  legend: {
    width: 128,
    paddingVertical: 9,
    paddingHorizontal: 10,
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.surfaceBorder,
    borderRadius: radius,
  },
  head: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'baseline', marginBottom: 8 },
  title: { fontSize: 11, fontWeight: '500', color: colors.text1 },
  unit: { fontSize: 10, color: colors.text3, fontFamily: fonts.mono },
  band: { flexDirection: 'row', alignItems: 'center', gap: 8, height: 12 },
  swatch: { width: 14, height: '100%' },
  label: { fontSize: 10, color: colors.text2, fontFamily: fonts.mono },
});
