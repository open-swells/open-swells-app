import type { ConfigContext, ExpoConfig } from 'expo/config';

// Native configuration. Secrets aren't involved: the Google OAuth client IDs
// and Firebase web API key are public identifiers. They come from .env (see
// .env.example) so each developer/build can point at their own project.
const iosClientId = process.env.EXPO_PUBLIC_GOOGLE_IOS_CLIENT_ID;
// The iOS URL scheme Google Sign-In redirects to is the reversed iOS client
// ID: 1234-abc.apps.googleusercontent.com -> com.googleusercontent.apps.1234-abc
const iosUrlScheme = iosClientId
  ? iosClientId.split('.').reverse().join('.')
  : undefined;

export default ({ config }: ConfigContext): ExpoConfig => ({
  ...config,
  name: 'OpenSwells',
  slug: 'openswells',
  version: '1.0.0',
  orientation: 'portrait',
  icon: './assets/icon.png',
  scheme: 'openswells',
  // The whole UI (and the forecast pages it embeds) is dark-only, like the web.
  userInterfaceStyle: 'dark',
  backgroundColor: '#0e0f12',
  ios: {
    bundleIdentifier: 'com.openswells.app',
    // Signing team for device builds (`bun run ios --device`). Set
    // APPLE_TEAM_ID in .env.local; simulator builds don't need it.
    appleTeamId: process.env.APPLE_TEAM_ID,
    supportsTablet: true,
    infoPlist: {
      ITSAppUsesNonExemptEncryption: false,
      // Lets development builds reach a Go server on the LAN over plain
      // HTTP. Release builds talk to https://openswells.com.
      NSAppTransportSecurity: { NSAllowsLocalNetworking: true },
    },
  },
  android: {
    package: 'com.openswells.app',
    adaptiveIcon: {
      foregroundImage: './assets/adaptive-icon.png',
      backgroundColor: '#0e0f12',
    },
    predictiveBackGestureEnabled: false,
  },
  plugins: [
    'expo-router',
    'expo-secure-store',
    '@maplibre/maplibre-react-native',
    [
      'expo-splash-screen',
      {
        backgroundColor: '#0e0f12',
        image: './assets/splash-icon.png',
        imageWidth: 120,
      },
    ],
    // Android needs no native config for Google Sign-In beyond the OAuth
    // client in Google Cloud; iOS needs the URL scheme registered. (Without
    // options the plugin expects google-services files, which we don't use.)
    ...(iosUrlScheme
      ? [['@react-native-google-signin/google-signin', { iosUrlScheme }] as [string, object]]
      : []),
  ],
  experiments: {
    reactCompiler: true,
  },
});
