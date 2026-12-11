import Constants from 'expo-constants';
import { Image, Linking, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { Icon } from '@/components/Icon';
import { SignInButton } from '@/components/SignInButton';
import { useAuth } from '@/lib/auth';
import { API_URL } from '@/lib/config';
import { useFavorites } from '@/lib/favorites';
import { colors, fonts, radius } from '@/lib/theme';
import { useUnits, type UnitSystem } from '@/lib/units';

export default function AccountScreen() {
  const { user, ready, signOut } = useAuth();
  const favorites = useFavorites();
  const { units, setSystem } = useUnits();

  return (
    <SafeAreaView style={styles.screen} edges={['top']}>
      <ScrollView contentContainerStyle={styles.content}>
        <Text style={styles.title}>Account</Text>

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
                {favorites.spots.length} {favorites.spots.length === 1 ? 'beach' : 'beaches'} and {favorites.buoys.length}{' '}
                {favorites.buoys.length === 1 ? 'buoy' : 'buoys'} saved. Favorites sync with openswells.com.
              </Text>
              <Pressable
                onPress={signOut}
                style={({ pressed }) => [styles.row, styles.rowTop, pressed && { backgroundColor: colors.hover }]}>
                <Icon name="signOut" size={16} color={colors.negative} />
                <Text style={[styles.rowText, { color: colors.negative }]}>Sign out</Text>
              </Pressable>
            </>
          ) : (
            <>
              <Text style={styles.sectionTitle}>Sign in</Text>
              <Text style={styles.note}>Sign in with Google to save favorite beaches and buoys.</Text>
              <View style={{ marginTop: 14 }}>
                <SignInButton />
              </View>
            </>
          )}
        </View>

        <Text style={styles.label}>Display</Text>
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
                  accessibilityState={{ selected: units.system === value }}>
                  <Text style={[styles.segmentText, units.system === value && { color: '#fff' }]}>{label}</Text>
                </Pressable>
              ))}
            </View>
          </View>
        </View>

        <Text style={styles.label}>About</Text>
        <View style={[styles.section, { paddingVertical: 0 }]}>
          <LinkRow label="About OpenSwells" url="https://openswells.com/about" />
          <LinkRow label="Surf forecasts by region" url="https://openswells.com/surf-forecasts" />
          <LinkRow label="Source code" url="https://github.com/open-swells/open-swells-app" last />
        </View>
        <Text style={styles.footer}>
          Free, open-source swell forecasts from NOAA’s GFS-Wave and NWPS models.{'\n'}
          Version {Constants.expoConfig?.version ?? '1.0.0'}
          {__DEV__ ? ` · ${API_URL}` : ''}
        </Text>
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
  content: { padding: 16, paddingBottom: 40 },
  title: { color: '#fff', fontSize: 22, fontWeight: '600', marginBottom: 16, marginTop: -4 },
  label: {
    marginTop: 22,
    marginBottom: 8,
    fontSize: 10,
    fontWeight: '600',
    textTransform: 'uppercase',
    letterSpacing: 0.5,
    color: colors.text2,
  },
  section: {
    padding: 14,
    backgroundColor: colors.panel,
    borderWidth: 1,
    borderColor: colors.line,
    borderRadius: radius,
  },
  sectionTitle: { color: '#fff', fontSize: 15, fontWeight: '600' },
  profile: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  avatar: { width: 48, height: 48, borderRadius: 24 },
  avatarEmpty: { backgroundColor: colors.raised, alignItems: 'center', justifyContent: 'center' },
  name: { color: '#fff', fontSize: 16, fontWeight: '600' },
  email: { color: colors.text2, fontSize: 12, marginTop: 2 },
  note: { color: colors.text2, fontSize: 12, lineHeight: 18, marginTop: 10 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 12, marginHorizontal: -14, paddingHorizontal: 14 },
  rowTop: { marginTop: 12, marginBottom: -14, borderTopWidth: 1, borderTopColor: colors.line },
  rowDivider: { borderBottomWidth: 1, borderBottomColor: colors.line },
  rowText: { color: colors.text, fontSize: 14 },
  unitsRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  segmented: { flexDirection: 'row', borderWidth: 1, borderColor: colors.lineStrong, borderRadius: radius, padding: 2, gap: 2 },
  segment: { paddingHorizontal: 10, height: 30, justifyContent: 'center', borderRadius: 1 },
  segmentOn: { backgroundColor: colors.accent },
  segmentText: { color: colors.text2, fontSize: 12, fontFamily: fonts.mono },
  footer: { color: colors.text3, fontSize: 11, lineHeight: 17, textAlign: 'center', marginTop: 24 },
});
