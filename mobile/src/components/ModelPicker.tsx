import { Pressable, StyleSheet, View, type StyleProp, type ViewStyle } from 'react-native';

import { useModel } from '@/lib/model';
import { colors, fonts, radius } from '@/lib/theme';

import { Dropdown } from './Dropdown';
import { Icon } from './Icon';
import { Text } from './Text';

// The web's "Model" select. The choice applies everywhere: map, reports,
// favorites and forecast pages.

/** `compact` is for tight rows: just "SFNO" for "Model OpenSwells SFNO". */
export function ModelPicker({ style, compact }: { style?: StyleProp<ViewStyle>; compact?: boolean }) {
  const { model, models, setModel } = useModel();
  return (
    <Dropdown
      width={224}
      label={`Forecast model: ${model.name}`}
      style={[styles.button, style]}
      button={
        <>
          {compact ? null : <Text style={styles.label}>Model</Text>}
          <Text style={styles.name} numberOfLines={1}>
            {compact ? model.name.split(' ').pop() : model.name}
          </Text>
          <Icon name="chevronDown" size={11} color={colors.text2} />
        </>
      }>
      {(close) => (
        <View style={styles.options}>
          {models.map((m) => {
            const on = m.id === model.id;
            const missing = m.available === false;
            return (
              <Pressable
                key={m.id}
                disabled={missing}
                accessibilityRole="radio"
                accessibilityState={{ selected: on, disabled: missing }}
                onPress={() => {
                  setModel(m.id);
                  close();
                }}
                style={({ pressed }) => [
                  styles.option,
                  on && { backgroundColor: colors.segActive },
                  pressed && { backgroundColor: colors.hover },
                ]}>
                <View style={{ flex: 1 }}>
                  <Text style={[styles.optionName, on && { color: '#fff' }, missing && { color: colors.text3 }]}>
                    {m.name}
                  </Text>
                  {missing ? <Text style={styles.missing}>No forecast right now</Text> : null}
                </View>
                {on ? <Icon name="check" size={14} color={colors.accentBright} /> : null}
              </Pressable>
            );
          })}
        </View>
      )}
    </Dropdown>
  );
}

const styles = StyleSheet.create({
  button: {
    height: 40,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 7,
    paddingHorizontal: 11,
    backgroundColor: colors.btn,
    borderRadius: radius.control,
  },
  label: { color: colors.text3, fontSize: 10, fontWeight: '600', fontFamily: fonts.mono, textTransform: 'uppercase' },
  name: { flexShrink: 1, color: colors.text, fontSize: 13, fontWeight: '500' },
  options: { padding: 4, gap: 2 },
  option: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    minHeight: 44,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: radius.control,
  },
  optionName: { color: colors.text1, fontSize: 14, fontWeight: '500' },
  missing: { color: colors.text3, fontSize: 11, marginTop: 1 },
});
