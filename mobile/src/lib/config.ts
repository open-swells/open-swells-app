import Constants from 'expo-constants';
import { Platform } from 'react-native';

import googleDefaults from '../../google-ios.json';

// Port the Go server listens on by default (app/README.md).
const DEV_SERVER_PORT = 8081;
const PRODUCTION_URL = 'https://openswells.com';

/** The public website, for links people open or share. */
export const SITE_URL = PRODUCTION_URL;

// In development the app is loaded from the machine running Metro, and that
// machine is usually also running the Go server: reuse its address so a
// phone on the same Wi-Fi works without configuration.
function devServerURL(): string | null {
  const hostUri = Constants.expoConfig?.hostUri; // e.g. "192.168.1.20:8082"
  if (!hostUri) return null;
  let host = hostUri.split(':')[0];
  // The Android emulator reaches the host machine at 10.0.2.2.
  if (Platform.OS === 'android' && (host === 'localhost' || host === '127.0.0.1')) {
    host = '10.0.2.2';
  }
  return `http://${host}:${DEV_SERVER_PORT}`;
}

export const API_URL = (process.env.EXPO_PUBLIC_API_URL || (__DEV__ ? devServerURL() : null) || PRODUCTION_URL).replace(
  /\/+$/,
  '',
);

// Release builds can omit Expo's manifest. Bundle the same public defaults
// as the native callback, while honoring custom IDs and bundle overrides.
const bundle = Constants.expoConfig?.ios?.bundleIdentifier;
const defaults =
  Platform.OS === 'ios' && (!bundle || bundle === googleDefaults.bundleIdentifier) ? googleDefaults : undefined;
const googleIOS = Constants.expoConfig?.extra?.googleSignInIOS ?? defaults;
export const GOOGLE_WEB_CLIENT_ID =
  process.env.EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID?.trim() || (Platform.OS === 'ios' ? googleIOS?.webClientId : '') || '';
export const GOOGLE_IOS_CLIENT_ID =
  process.env.EXPO_PUBLIC_GOOGLE_IOS_CLIENT_ID?.trim() || googleIOS?.iosClientId || '';

// The website's Firebase project (app/web/static/firebase-auth.js).
export const FIREBASE_API_KEY = process.env.EXPO_PUBLIC_FIREBASE_API_KEY || 'AIzaSyBKZUgrKoU8MxXIm9H0mGubjfL8TANdH5g';

// Basemap: the web map's CARTO Voyager style (Protomaps schema).
export const BASEMAP_STYLE_URL = 'https://basemaps.cartocdn.com/gl/voyager-gl-style/style.json';
