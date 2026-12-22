import { Pressable, StyleSheet, View } from 'react-native';

import type { FavoriteFilter } from '@/lib/favoritesOrder';
import { colors, fonts, radius } from '@/lib/theme';

import { Dropdown } from './Dropdown';
import { Icon } from './Icon';
import { Text } from './Text';

// The web's phone-width filter for the favorites page: one button, badged
// with how many filters are on, over a menu of what to show and its order.

export type FavoriteSort = 'saved' | 'name';

// The chosen kind takes its hue, as on the web.
const SHOW = [
  { value: 'all', label: 'All', color: '#fff' },
  { value: 'buoy', label: 'Buoys', color: colors.accentSoft },
  { value: 'spot', label: 'Spots', color: '#ffc38f' },
] as const;
const ORDER = [
  { value: 'saved', label: 'Saved', color: '#fff' },
  { value: 'name', label: 'A–Z', color: '#fff' },
] as const;

export function FavoritesFilter({
  filter,
  sort,
  onFilter,
  onSort,
}: {
  filter: FavoriteFilter;
  sort: FavoriteSort;
  onFilter: (filter: FavoriteFilter) => void;
  onSort: (sort: FavoriteSort) => void;
}) {
  const active = Number(filter !== 'all') + Number(sort !== 'saved');
  return (
    <Dropdown
      width={248}
      label={`Filter and sort favorites${active ? `, ${active} active` : ''}`}
      style={[styles.trigger, active > 0 && { backgroundColor: colors.btnHover }]}
      button={
        <>
          <Icon name="filter" size={17} color={active ? '#fff' : colors.btnIcon} />
          {active ? (
            <View style={styles.badge}>
              <Text style={styles.badgeText}>{active}</Text>
            </View>
          ) : null}
        </>
      }>
      {() => (
        <View style={styles.menu}>
          <View style={styles.head}>
            <Text style={styles.label}>Show</Text>
            {active ? (
              <Pressable
                hitSlop={12}
                accessibilityRole="button"
                onPress={() => {
                  onFilter('all');
                  onSort('saved');
                }}>
                <Text style={styles.reset}>Reset</Text>
              </Pressable>
            ) : null}
          </View>
          <Segments options={SHOW} value={filter} onChange={onFilter} />
          <Text style={[styles.label, styles.labelGap]}>Order</Text>
          <Segments options={ORDER} value={sort} onChange={onSort} />
        </View>
      )}
    </Dropdown>
  );
}

function Segments<T extends string>({
  options,
  value,
  onChange,
}: {
  options: readonly { value: T; label: string; color: string }[];
  value: T;
  onChange: (value: T) => void;
}) {
  return (
    <View style={styles.track} accessibilityRole="radiogroup">
      {options.map((o) => (
        <Pressable
          key={o.value}
          onPress={() => onChange(o.value)}
          accessibilityRole="radio"
          accessibilityState={{ selected: o.value === value }}
          style={[styles.segment, o.value === value && { backgroundColor: colors.segActive }]}>
          <Text style={[styles.segmentText, o.value === value && { color: o.color }]}>{o.label}</Text>
        </Pressable>
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  trigger: {
    width: 40,
    height: 40,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.btn,
    borderRadius: radius.control,
  },
  badge: {
    position: 'absolute',
    top: -5,
    right: -5,
    minWidth: 18,
    height: 18,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 2,
    borderColor: colors.bg,
    borderRadius: 9,
    backgroundColor: colors.btnPrimary,
  },
  badgeText: { color: '#fff', fontSize: 9, fontWeight: '600', fontFamily: fonts.mono },
  menu: { padding: 10 },
  head: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: 7 },
  label: { color: colors.text3, fontSize: 10, fontWeight: '600', letterSpacing: 0.8, textTransform: 'uppercase' },
  labelGap: { marginTop: 12, marginBottom: 7 },
  reset: { color: colors.accentBright, fontSize: 12, fontWeight: '500' },
  track: {
    flexDirection: 'row',
    gap: 2,
    padding: 2,
    backgroundColor: colors.track,
    borderRadius: radius.control,
  },
  segment: { flex: 1, height: 36, alignItems: 'center', justifyContent: 'center', borderRadius: radius.inner },
  segmentText: { color: colors.text2, fontSize: 13, fontWeight: '500' },
});
