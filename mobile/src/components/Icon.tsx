import { SymbolView } from 'expo-symbols';
import type { ColorValue, StyleProp, ViewStyle } from 'react-native';

import { colors } from '@/lib/theme';

// One name per glyph, mapped to SF Symbols on iOS and Material Symbols on
// Android, so screens stay platform-neutral.
const GLYPHS = {
  map: { ios: 'map', android: 'map' },
  star: { ios: 'star', android: 'star_outline' },
  starFill: { ios: 'star.fill', android: 'star' },
  person: { ios: 'person.crop.circle', android: 'account_circle' },
  search: { ios: 'magnifyingglass', android: 'search' },
  close: { ios: 'xmark', android: 'close' },
  play: { ios: 'play.fill', android: 'play_arrow' },
  pause: { ios: 'pause.fill', android: 'pause' },
  chevronRight: { ios: 'chevron.right', android: 'chevron_right' },
  openForecast: { ios: 'arrow.up.right', android: 'arrow_outward' },
  external: { ios: 'arrow.up.right.square', android: 'open_in_new' },
  signOut: { ios: 'rectangle.portrait.and.arrow.right', android: 'logout' },
  refresh: { ios: 'arrow.clockwise', android: 'refresh' },
  add: { ios: 'plus', android: 'add' },
  layers: { ios: 'square.3.layers.3d', android: 'layers' },
  previous: { ios: 'chevron.left', android: 'chevron_left' },
  info: { ios: 'info.circle', android: 'info' },
  waves: { ios: 'water.waves', android: 'waves' },
  locate: { ios: 'location', android: 'my_location' },
  share: { ios: 'square.and.arrow.up', android: 'share' },
  reorder: { ios: 'arrow.up.arrow.down', android: 'swap_vert' },
  filter: { ios: 'line.3.horizontal.decrease', android: 'filter_list' },
  grip: { ios: 'line.3.horizontal', android: 'drag_handle' },
  chevronDown: { ios: 'chevron.down', android: 'expand_more' },
  check: { ios: 'checkmark', android: 'check' },
  wind: { ios: 'wind', android: 'air' },
} as const;

export type IconName = keyof typeof GLYPHS;

export function Icon({
  name,
  size = 18,
  color = colors.text1,
  style,
}: {
  name: IconName;
  size?: number;
  color?: ColorValue;
  style?: StyleProp<ViewStyle>;
}) {
  return (
    <SymbolView
      name={GLYPHS[name] as never}
      size={size}
      tintColor={color}
      style={[{ width: size, height: size }, style]}
      resizeMode="scaleAspectFit"
    />
  );
}
