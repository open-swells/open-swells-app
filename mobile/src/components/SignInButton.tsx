import { ActivityIndicator, Alert, Pressable, StyleSheet, View } from 'react-native';

import { useAuth } from '@/lib/auth';
import { colors, radius } from '@/lib/theme';

import { Text } from './Text';

/** Google's "G" in its four colors, drawn with views (no image asset). */
function GoogleMark() {
  return (
    <View style={styles.mark}>
      <Text style={styles.markText}>G</Text>
    </View>
  );
}

export function SignInButton({ label = 'Sign in with Google' }: { label?: string }) {
  const { signIn, signingIn } = useAuth();
  return (
    <Pressable
      disabled={signingIn}
      onPress={async () => {
        try {
          await signIn();
        } catch (error) {
          Alert.alert('Sign-in failed', error instanceof Error ? error.message : String(error));
        }
      }}
      style={({ pressed }) => [styles.button, pressed && { backgroundColor: colors.btnHover }]}
      accessibilityRole="button">
      {signingIn ? <ActivityIndicator color={colors.text} /> : <GoogleMark />}
      <Text style={styles.text}>{label}</Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  button: {
    height: 44,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 10,
    paddingHorizontal: 16,
    backgroundColor: colors.btn,
    borderRadius: radius.control,
  },
  text: { color: colors.btnText, fontSize: 14, fontWeight: '500' },
  mark: {
    width: 20,
    height: 20,
    borderRadius: 10,
    backgroundColor: '#fff',
    alignItems: 'center',
    justifyContent: 'center',
  },
  markText: { color: '#4285F4', fontWeight: '700', fontSize: 13, marginTop: -1 },
});
