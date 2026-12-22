import { DarkTheme, Stack, ThemeProvider } from 'expo-router';
import * as SplashScreen from 'expo-splash-screen';
import { StatusBar } from 'expo-status-bar';
import { useEffect } from 'react';
import { GestureHandlerRootView } from 'react-native-gesture-handler';

import { AuthProvider, useAuth } from '@/lib/auth';
import { DirectoryProvider } from '@/lib/directory';
import { FavoritesProvider } from '@/lib/favorites';
import { ModelProvider } from '@/lib/model';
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
            <ModelProvider>
              <FavoritesProvider>
                <DirectoryProvider>
                  <StatusBar style="light" />
                  <Stack screenOptions={{ headerShown: false, contentStyle: { backgroundColor: colors.bg } }}>
                    <Stack.Screen name="(tabs)" />
                    {/* A station's full forecast: the web's page, pushed
                      as a screen of its own under a native back arrow. */}
                    <Stack.Screen
                      name="forecast"
                      options={{
                        headerShown: true,
                        title: '',
                        headerStyle: { backgroundColor: colors.bg },
                        headerShadowVisible: false,
                        headerTintColor: colors.text,
                      }}
                    />
                  </Stack>
                </DirectoryProvider>
              </FavoritesProvider>
            </ModelProvider>
          </AuthProvider>
        </UnitsProvider>
      </ThemeProvider>
    </GestureHandlerRootView>
  );
}
