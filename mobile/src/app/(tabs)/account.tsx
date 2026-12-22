import Constants from 'expo-constants';
import { Image, Linking, Pressable, ScrollView, StyleSheet, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { Logo } from '@/components/Brand';
import { Icon } from '@/components/Icon';
import { ModelPicker } from '@/components/ModelPicker';
import { SignInButton } from '@/components/SignInButton';
import { Text } from '@/components/Text';
import { signInConfigured, useAuth } from '@/lib/auth';
import { API_URL, SITE_URL } from '@/lib/config';
import { useFavorites } from '@/lib/favorites';
import { colors, column, radius } from '@/lib/theme';
import { useUnits, type UnitSystem } from '@/lib/units';

export default function AccountScreen() {
  const { user, ready, signOut } = useAuth();
  const favorites = useFavorites();
  const { units, setSystem } = useUnits();
  const saved = favorites.spots.length + favorites.buoys.length;

  return (
    <SafeAreaView style={styles.screen} edges={['top']}>
      <ScrollView contentContainerStyle={styles.content}>
        <View style={styles.header}>
          <Logo />
        </View>
        <View style={styles.body}>
          <View style={styles.section}>
            {!ready ? null : user ? (
              <>
                <View style={styles.profile}>
                  {user.photo ? (
                    <Image source={{ uri: user.photo }} style={styles.avatar} />
                  ) : (
                    <View style={[styles.avatar, styles.avatarEmpty]}>
                      <Icon name="person" size={26} color={colors.text2} />
                    </View>
                  )}
                  <View style={{ flex: 1, minWidth: 0 }}>
                    <Text style={styles.name} numberOfLines={1}>
                      {user.name}
                    </Text>
                    <Text style={styles.email} numberOfLines={1}>
                      {user.email}
                    </Text>
                  </View>
                </View>
                <Text style={styles.note}>
                  {favorites.spots.length} {favorites.spots.length === 1 ? 'beach' : 'beaches'} and{' '}
                  {favorites.buoys.length} {favorites.buoys.length === 1 ? 'buoy' : 'buoys'} saved. Favorites sync with
                  openswells.com.
                </Text>
                <Pressable
                  onPress={signOut}
                  style={({ pressed }) => [styles.row, styles.rowTop, pressed && { backgroundColor: colors.hover }]}>
                  <Icon name="signOut" size={16} color={colors.negative} />
                  <Text style={[styles.rowText, { color: colors.negative }]}>Sign out</Text>
                </Pressable>
              </>
            ) : !signInConfigured ? (
              <>
                <Text style={styles.sectionTitle}>Favorites on this device</Text>
                <Text style={styles.note}>
                  Your spots and buoys are saved here. They won’t sync with openswells.com.
                </Text>
              </>
            ) : (
              <>
                <Text style={styles.sectionTitle}>Sign in</Text>
                <Text style={styles.note}>
                  {saved
                    ? `${saved} saved on this device. Sign in to add ${saved === 1 ? 'it' : 'them'} to your openswells.com account.`
                    : 'See your openswells.com favorites here, and keep them on every device.'}
                </Text>
                <View style={{ marginTop: 14 }}>
                  <SignInButton />
                </View>
              </>
            )}
          </View>

          <Text style={styles.label}>Forecasts</Text>
          <View style={styles.section}>
            <View style={styles.unitsRow}>
              <Text style={styles.rowText}>Units</Text>
              <View style={styles.segmented}>
                {(
                  [
                    ['imperial', 'ft · mph'],
                    ['metric', 'm · km/h'],
                  ] as [UnitSystem, string][]
                ).map(([value, label]) => (
                  <Pressable
                    key={value}
                    onPress={() => setSystem(value)}
                    style={[styles.segment, units.system === value && styles.segmentOn]}
                    accessibilityRole="radio"
                    accessibilityState={{ selected: units.system === value }}>
                    <Text style={[styles.segmentText, units.system === value && { color: '#fff' }]}>{label}</Text>
                  </Pressable>
                ))}
              </View>
            </View>
            <View style={[styles.unitsRow, { marginTop: 10 }]}>
              <Text style={styles.rowText}>Model</Text>
              <ModelPicker />
            </View>
          </View>

          <Text style={styles.label}>About</Text>
          <View style={[styles.section, { paddingVertical: 0 }]}>
            <LinkRow label="About OpenSwells" url={`${SITE_URL}/about`} />
            <LinkRow label="Model research" url={`${SITE_URL}/research`} />
            <LinkRow label="Surf forecasts by region" url={`${SITE_URL}/surf-forecasts`} />
            <LinkRow label="Developers and API" url={`${SITE_URL}/developers`} />
            <LinkRow label="Source code" url="https://github.com/open-swells/open-swells-app" last />
          </View>
          <Text style={styles.footer}>
            Free, open-source swell forecasts from NOAA’s GFS-Wave and NWPS models and our own SFNO.{'\n'}
            Version {Constants.expoConfig?.version ?? '1.0.0'}
            {__DEV__ ? ` · ${API_URL}` : ''}
          </Text>
        </View>
      </ScrollView>
    </SafeAreaView>
  );
}

function LinkRow({ label, url, last }: { label: string; url: string; last?: boolean }) {
  return (
    <Pressable
      onPress={() => {
        Linking.openURL(url).catch(() => {});
      }}
      style={({ pressed }) => [styles.row, !last && styles.rowDivider, pressed && { backgroundColor: colors.hover }]}>
      <Text style={[styles.rowText, { flex: 1 }]}>{label}</Text>
      <Icon name="external" size={14} color={colors.text3} />
    </Pressable>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg },
  content: { paddingBottom: 40 },
  body: { padding: 16, ...column },
  header: {
    paddingHorizontal: 16,
    height: 60,
    justifyContent: 'center',
    borderBottomWidth: 1,
    borderColor: colors.line,
  },
  label: {
    marginTop: 22,
    marginBottom: 8,
    fontSize: 12,
    fontWeight: '600',
    textTransform: 'uppercase',
    letterSpacing: 0.5,
    color: colors.text2,
  },
  section: {
    padding: 14,
    backgroundColor: colors.panel,
    borderRadius: radius.float,
    overflow: 'hidden',
  },
  sectionTitle: { color: '#fff', fontSize: 15, fontWeight: '600' },
  profile: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  avatar: { width: 48, height: 48, borderRadius: 24 },
  avatarEmpty: { backgroundColor: colors.raised, alignItems: 'center', justifyContent: 'center' },
  name: { color: '#fff', fontSize: 16, fontWeight: '600' },
  email: { color: colors.text2, fontSize: 12, marginTop: 2 },
  note: { color: colors.text2, fontSize: 14, lineHeight: 21, marginTop: 10 },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingVertical: 16,
    marginHorizontal: -14,
    paddingHorizontal: 14,
  },
  rowTop: { marginTop: 12, marginBottom: -14, borderTopWidth: 1, borderTopColor: colors.line },
  rowDivider: { borderBottomWidth: 1, borderBottomColor: colors.line },
  rowText: { color: colors.text, fontSize: 15 },
  unitsRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  segmented: {
    flexDirection: 'row',
    backgroundColor: colors.track,
    borderRadius: radius.control,
    padding: 2,
    gap: 2,
  },
  segment: { paddingHorizontal: 10, height: 42, justifyContent: 'center', borderRadius: radius.inner },
  segmentOn: { backgroundColor: colors.segActive },
  segmentText: { color: colors.text2, fontSize: 13, fontWeight: '500' },
  footer: { color: colors.text3, fontSize: 11, lineHeight: 17, textAlign: 'center', marginTop: 24 },
});
