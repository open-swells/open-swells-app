import type { ConfigContext, ExpoConfig } from 'expo/config';
import googleIOS from './google-ios.json';

// Public OAuth client IDs for the website's Firebase project. Only the
// registered iOS bundle can use this callback. Signing stays local.
const iosBundleIdentifier = process.env.IOS_BUNDLE_IDENTIFIER?.trim() || googleIOS.bundleIdentifier;
const defaultBundle = iosBundleIdentifier === googleIOS.bundleIdentifier;
const iosClientId =
  process.env.EXPO_PUBLIC_GOOGLE_IOS_CLIENT_ID?.trim() || (defaultBundle ? googleIOS.iosClientId : '');
const webClientId =
  process.env.EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID?.trim() || (defaultBundle ? googleIOS.webClientId : '');
// The iOS URL scheme Google Sign-In redirects to is the reversed iOS client
// ID: 1234-abc.apps.googleusercontent.com -> com.googleusercontent.apps.1234-abc
const iosUrlScheme = iosClientId ? iosClientId.split('.').reverse().join('.') : undefined;

const appleTeamId = process.env.APPLE_TEAM_ID?.trim() || undefined;
const expoOwner = process.env.EXPO_OWNER?.trim() || undefined;
const easProjectId = process.env.EAS_PROJECT_ID?.trim() || undefined;
const blockedTeamIds = (process.env.BLOCKED_APPLE_TEAM_IDS ?? '')
  .split(',')
  .map((id: string) => id.trim().toUpperCase())
  .filter(Boolean);

// Guard against accidentally building or signing under a work/Encore account.
if (expoOwner && /enc[o0]re/i.test(expoOwner)) {
  throw new Error(
    `Refusing to configure Expo with work owner "${expoOwner}". Set EXPO_OWNER in mobile/.env.local to your personal Expo username.`,
  );
}
if (appleTeamId && blockedTeamIds.includes(appleTeamId.toUpperCase())) {
  throw new Error(
    `Refusing to sign iOS with blocked Apple team "${appleTeamId}". Set APPLE_TEAM_ID in mobile/.env.local to your personal Apple Team ID.`,
  );
}

const FONTS = ['Inter-Regular', 'Inter-Medium', 'Inter-SemiBold', 'JetBrainsMono-Regular', 'JetBrainsMono-Medium'].map(
  (name) => `./assets/fonts/${name}.ttf`,
);

export default ({ config }: ConfigContext): ExpoConfig => ({
  ...config,
  name: 'OpenSwells',
  slug: 'openswells',
  ...(expoOwner ? { owner: expoOwner } : {}),
  version: '1.0.0',
  orientation: 'portrait',
  icon: './assets/icon.png',
  scheme: 'openswells',
  // The whole UI (and the forecast pages it embeds) is dark-only, like the web.
  userInterfaceStyle: 'dark',
  backgroundColor: '#0e0f12',
  ios: {
    bundleIdentifier: iosBundleIdentifier,
    // Signing team for physical iPhone builds (`bun run ios:device`). Set
    // APPLE_TEAM_ID in mobile/.env.local to your free Personal Team ID.
    // Simulator builds do not require it.
    ...(appleTeamId ? { appleTeamId } : {}),
    supportsTablet: true,
    infoPlist: {
      ITSAppUsesNonExemptEncryption: false,
      // Lets development builds reach a Go server on the LAN over plain
      // HTTP. Release builds talk to https://openswells.com.
      NSAppTransportSecurity: { NSAllowsLocalNetworking: true },
      // The map's locate button (MapLibre). Asked for on first tap only.
      NSLocationWhenInUseUsageDescription: 'Shows where you are on the swell map. Your location stays on this device.',
    },
  },
  android: {
    package: 'com.openswells.app',
    adaptiveIcon: {
      foregroundImage: './assets/adaptive-icon.png',
      monochromeImage: './assets/adaptive-icon.png',
      backgroundColor: '#ffffff',
    },
    predictiveBackGestureEnabled: false,
  },
  plugins: [
    'expo-router',
    // The brand faces (src/lib/theme.ts), built into the app so text never
    // reflows. Each file is known by its own name on both platforms.
    ['expo-font', { fonts: FONTS }],
    'expo-secure-store',
    'expo-status-bar',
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
    ...(iosUrlScheme ? [['@react-native-google-signin/google-signin', { iosUrlScheme }] as [string, object]] : []),
  ],
  extra: {
    ...config.extra,
    googleSignInIOS: { iosClientId, webClientId },
    ...(easProjectId ? { eas: { projectId: easProjectId } } : {}),
  },
  experiments: {
    reactCompiler: true,
  },
});
