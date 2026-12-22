import { NativeTabs } from 'expo-router/native-tabs';

import { colors, fontFace } from '@/lib/theme';

// Map, Favorites, Account across the bottom: the web's Map / Favorites
// view switch plus its account menu, as native tab bars on each platform.
export default function TabsLayout() {
  return (
    <NativeTabs
      backgroundColor={colors.panel}
      indicatorColor={colors.raised}
      tintColor={colors.accentBright}
      iconColor={{ default: colors.text2, selected: colors.accentBright }}
      labelStyle={{
        default: { color: colors.text2, fontFamily: fontFace(false, 500) },
        selected: { color: '#fff', fontFamily: fontFace(false, 500) },
      }}>
      <NativeTabs.Trigger name="index">
        <NativeTabs.Trigger.Label>Map</NativeTabs.Trigger.Label>
        <NativeTabs.Trigger.Icon sf={{ default: 'map', selected: 'map.fill' }} md="map" />
      </NativeTabs.Trigger>
      <NativeTabs.Trigger name="favorites">
        <NativeTabs.Trigger.Label>Favorites</NativeTabs.Trigger.Label>
        <NativeTabs.Trigger.Icon sf={{ default: 'star', selected: 'star.fill' }} md="star" />
      </NativeTabs.Trigger>
      <NativeTabs.Trigger name="account">
        <NativeTabs.Trigger.Label>Account</NativeTabs.Trigger.Label>
        <NativeTabs.Trigger.Icon
          sf={{ default: 'person.crop.circle', selected: 'person.crop.circle.fill' }}
          md="account_circle"
        />
      </NativeTabs.Trigger>
    </NativeTabs>
  );
}
