import { expect, test } from 'bun:test';
import type { ConfigContext } from 'expo/config';
import appConfig from '../app.config';

test('the iOS Google callback matches the client supplied to the native SDK', () => {
  const config = appConfig({ config: { name: 'OpenSwells', slug: 'openswells' } } as ConfigContext);
  const { iosClientId, webClientId } = config.extra?.googleSignInIOS;
  const plugin = config.plugins?.find(
    (entry) => Array.isArray(entry) && entry[0] === '@react-native-google-signin/google-signin',
  );
  if (config.ios?.bundleIdentifier === 'com.openswells.app') {
    expect(iosClientId).toEndWith('.apps.googleusercontent.com');
    expect(webClientId).toEndWith('.apps.googleusercontent.com');
    expect(webClientId).not.toBe(iosClientId);
  }
  if (iosClientId) {
    expect(plugin).toEqual([
      '@react-native-google-signin/google-signin',
      { iosUrlScheme: iosClientId.split('.').reverse().join('.') },
    ]);
  } else {
    expect(plugin).toBeUndefined();
  }
});
