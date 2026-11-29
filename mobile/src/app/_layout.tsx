import { DarkTheme, Stack, ThemeProvider } from 'expo-router';
import * as SplashScreen from 'expo-splash-screen';
import { StatusBar } from 'expo-status-bar';
import { useEffect } from 'react';
import { GestureHandlerRootView } from 'react-native-gesture-handler';

import { AuthProvider, useAuth } from '@/lib/auth';
import { DirectoryProvider } from '@/lib/directory';
import { FavoritesProvider } from '@/lib/favorites';
import { colors } from '@/lib/theme';
import { UnitsProvider } from '@/lib/units';

SplashScreen.preventAutoHideAsync();

const theme = {
  ...DarkTheme,
  colors: {
    ...DarkTheme.colors,
    background: colors.bg,
    card: colors.panel,
    border: colors.line,
    primary: colors.accentBright,
    text: colors.text,
  },
};

function HideSplashWhenReady() {
  const { ready } = useAuth();
  useEffect(() => {
    if (ready) SplashScreen.hideAsync();
  }, [ready]);
  return null;
}

export default function RootLayout() {
  return (
    <GestureHandlerRootView style={{ flex: 1, backgroundColor: colors.bg }}>
      <ThemeProvider value={theme}>
        <UnitsProvider>
          <AuthProvider>
            <HideSplashWhenReady />
            <FavoritesProvider>
              <DirectoryProvider>
                <StatusBar style="light" />
                <Stack screenOptions={{ headerShown: false, contentStyle: { backgroundColor: colors.bg } }}>
                  <Stack.Screen name="(tabs)" />
                  {/* A station's full forecast: the page the web map opens
                      in its modal, in a native sheet. */}
                  <Stack.Screen name="forecast" options={{ presentation: 'modal' }} />
                </Stack>
              </DirectoryProvider>
            </FavoritesProvider>
          </AuthProvider>
        </UnitsProvider>
      </ThemeProvider>
    </GestureHandlerRootView>
  );
}
