import { router, Stack, useLocalSearchParams } from 'expo-router';
import { useEffect, useRef, useState, type ComponentType, type Ref } from 'react';
import { ActivityIndicator, BackHandler, Linking, Platform, Pressable, Share, StyleSheet, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import WebViewBase, { type WebViewMessageEvent, type WebViewProps } from 'react-native-webview';

import { Mark } from '@/components/Brand';
import { Icon } from '@/components/Icon';
import { Text } from '@/components/Text';
import { forecastPageURL } from '@/lib/api';
import { API_URL } from '@/lib/config';
import { useFavorites, type FavoriteKind } from '@/lib/favorites';
import { useModel } from '@/lib/model';
import { colors, radius } from '@/lib/theme';
import { UNITS_STORAGE_KEY, useUnits } from '@/lib/units';

// A spot, buoy or beach forecast: the server-rendered page the web map
// shows in its modal iframe, here in a WebView under a native header. The page's charts (d3),
// day views and exposure map come along unchanged.
//
// The pages already have an "embedded" mode for the map's iframe (close
// button, favorite button driven by the host, no site nav). Setting
// window.OpenSwellsApp before the page loads turns it on (see spot.html /
// favoritecontrol.html), and the host hooks below replace the iframe's
// window.parent calls with messages to the app.

type PageMessage =
  | { type: 'close' }
  | { type: 'page'; kind?: FavoriteKind; id?: string; title?: string }
  | { type: 'toggleFavorite'; kind: FavoriteKind; id: string }
  | { type: 'share'; title?: string; url: string }
  | { type: 'units'; value: string };

function bootstrapScript(units: string): string {
  return `(function () {
  window.OpenSwellsApp = { platform: ${JSON.stringify(Platform.OS)} };
  try { localStorage.setItem(${JSON.stringify(UNITS_STORAGE_KEY)}, ${JSON.stringify(units)}); } catch (e) {}
  // The site takes this as "already installed", and doesn't offer to add
  // itself to the Home Screen (app/web/static/pwa.js).
  try { Object.defineProperty(navigator, 'standalone', { configurable: true, value: true }); } catch (e) {}
  function post(message) { window.ReactNativeWebView.postMessage(JSON.stringify(message)); }
  // The page's close button calls window.parent.closeForecast(); in a
  // top-level WebView, window.parent is window.
  window.closeForecast = function () { post({ type: 'close' }); };
  // Bridge navigator.share so the forecast page's Share button opens the
  // native iOS/Android share sheet instead of falling back to clipboard copy.
  if (navigator && typeof navigator.share !== 'function') {
    try {
      Object.defineProperty(navigator, 'share', {
        configurable: true,
        value: function (data) {
          if (data && data.url) {
            post({ type: 'share', title: data.title || document.title, url: String(data.url) });
            return Promise.resolve();
          }
          return Promise.reject(new Error('Missing share URL'));
        },
      });
    } catch (e) {}
  }
  window.addEventListener('units:change', function (e) {
    post({ type: 'units', value: (e.detail && e.detail.system) || '' });
  });
  document.addEventListener('DOMContentLoaded', function () {
    // Older deployments only enable embedded mode inside an iframe.
    document.documentElement.classList.add('embedded');
    document.body.classList.add('embedded');
    // "Open full page" links target the top window: the app is already it.
    var style = document.createElement('style');
    // The native header has the back arrow, so the page's X goes too.
    style.textContent = 'a.popup-only, .page-close-button { display: none !important; }';
    // Long names wrap rather than being cut off.
    style.textContent += ' .station-title { white-space: normal !important; overflow: visible !important; }';
    document.head.appendChild(style);
    var button = document.querySelector('[data-forecast-favorite]');
    if (!button) { post({ type: 'page' }); return; }
    var kind = button.dataset.favoriteType, id = button.dataset.favoriteId;
    window.__openSwellsSetFavorite = function (saved) {
      button.textContent = '';
      button.setAttribute('aria-pressed', String(saved));
      button.classList.toggle('is-favorite', saved);
      button.title = saved ? 'Remove from favorites' : 'Add to favorites';
      button.setAttribute('aria-label', button.title);
    };
    button.addEventListener('click', function (event) {
      event.preventDefault();
      event.stopImmediatePropagation();
      post({ type: 'toggleFavorite', kind: kind, id: id });
    }, true);
    post({ type: 'page', kind: kind, id: id, title: document.title });
  });
})();
true;`;
}

// react-native-webview's class typing (WebView<P = undefined>) collapses
// its props to never under current TypeScript; this is the same component.
type WebViewHandle = { goBack(): void; reload(): void; injectJavaScript(script: string): void };
const WebView = WebViewBase as unknown as ComponentType<WebViewProps & { ref?: Ref<WebViewHandle> }>;

function isSameOrigin(url: string, origin: string): boolean {
  try {
    return new URL(url).origin === origin;
  } catch {
    return false;
  }
}

function isTopLevelForecastURL(url: string, origin: string): boolean {
  if (!isSameOrigin(url, origin)) return false;
  try {
    const pathname = new URL(url).pathname;
    return pathname.startsWith('/surf-spots/') || pathname.startsWith('/forecast/') || pathname.startsWith('/beach/');
  } catch {
    return false;
  }
}

const apiOrigin = new URL(API_URL).origin;

export default function ForecastScreen() {
  const params = useLocalSearchParams<{
    kind: 'spot' | 'buoy' | 'beach';
    id: string;
    name?: string;
    day?: string;
    from?: string;
  }>();
  const favorites = useFavorites();
  const { units, setSystem } = useUnits();
  const { model } = useModel();
  const webview = useRef<WebViewHandle>(null);
  const [page, setPage] = useState<{ kind: FavoriteKind; id: string; title?: string } | null>(null);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState<string | null>(null);
  const [canGoBack, setCanGoBack] = useState(false);

  // The source is fixed for this screen (the page has its own model picker); units only seed the page's storage.
  const [source] = useState(() => ({
    uri: forecastPageURL(params.kind ?? 'spot', params.id ?? '', { modelId: model.id, day: params.day }),
  }));
  const [bootstrap] = useState(() => bootstrapScript(units.system));

  const saved = page ? favorites.isFavorite(page.kind, page.id) : false;

  // Keep the page's favorite button in step with the app's favorites.
  useEffect(() => {
    if (!page) return;
    webview.current?.injectJavaScript(
      `window.__openSwellsSetFavorite && window.__openSwellsSetFavorite(${saved ? 'true' : 'false'}); true;`,
    );
  }, [page, saved]);

  // Android back: step back through pages opened inside the sheet first.
  useEffect(() => {
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      if (canGoBack) {
        webview.current?.goBack();
        return true;
      }
      return false;
    });
    return () => sub.remove();
  }, [canGoBack]);

  function onMessage(event: WebViewMessageEvent) {
    let message: PageMessage;
    try {
      message = JSON.parse(event.nativeEvent.data);
    } catch {
      return;
    }
    switch (message.type) {
      case 'close':
        router.back();
        break;
      case 'page':
        setPage(message.kind && message.id ? { kind: message.kind, id: message.id, title: message.title } : null);
        break;
      case 'toggleFavorite':
        favorites.toggle(message.kind, message.id, {
          confirmRemove: message.kind === 'spot' ? 'this beach' : 'this buoy',
        });
        break;
      case 'share':
        Share.share({
          title: message.title,
          url: message.url,
          message: Platform.OS === 'android' ? message.url : undefined,
        }).catch(() => {});
        break;
      case 'units':
        if (message.value === 'metric' || message.value === 'imperial') setSystem(message.value);
        break;
    }
  }

  return (
    <SafeAreaView style={styles.screen} edges={['bottom']}>
      <Stack.Screen
        options={{
          headerBackTitle: params.from,
          // After following a link inside the page, back retraces that first.
          gestureEnabled: !canGoBack,
          headerLeft: canGoBack
            ? () => (
                <Pressable
                  onPress={() => webview.current?.goBack()}
                  hitSlop={8}
                  style={styles.back}
                  accessibilityRole="button"
                  accessibilityLabel="Back">
                  <Icon name="previous" size={20} color={colors.text} />
                </Pressable>
              )
            : undefined,
        }}
      />
      <WebView
        ref={webview}
        source={source}
        style={styles.webview}
        containerStyle={{ backgroundColor: colors.bg }}
        injectedJavaScriptBeforeContentLoaded={bootstrap}
        onMessage={onMessage}
        onLoadStart={() => {
          setLoading(true);
          setFailed(null);
        }}
        onLoadEnd={() => setLoading(false)}
        onError={(e) => setFailed(e.nativeEvent.description || 'Could not load the forecast.')}
        onHttpError={(e) => {
          // Ignore subresource / embedded live-cam iframe HTTP errors so they
          // don't replace the whole forecast page with an error screen.
          if (isTopLevelForecastURL(e.nativeEvent.url, apiOrigin)) {
            setFailed(`The server returned ${e.nativeEvent.statusCode}.`);
          }
        }}
        onNavigationStateChange={(nav) => setCanGoBack(nav.canGoBack)}
        onShouldStartLoadWithRequest={(request) => {
          // Allow embedded iframes (e.g. YouTube / live surf cams) to load in place.
          if (request.isTopFrame === false) return true;
          // Pages on our server load here; everything else opens outside.
          if (
            isSameOrigin(request.url, apiOrigin) ||
            request.url.startsWith('about:') ||
            request.url.startsWith('data:')
          ) {
            return true;
          }
          Linking.openURL(request.url).catch(() => {});
          return false;
        }}
        allowsInlineMediaPlayback
        allowsFullscreenVideo
        mediaPlaybackRequiresUserAction={false}
        // No pullToRefreshEnabled: on iOS its refresh control stops the whole screen taking touches.
        allowsBackForwardNavigationGestures={canGoBack}
        decelerationRate="normal"
        setSupportMultipleWindows={false}
        webviewDebuggingEnabled={__DEV__}
      />
      {loading && !failed ? (
        <View style={styles.loading}>
          <Mark />
          <Text style={[styles.failTitle, { marginTop: 8 }]}>{params.name ?? 'Forecast'}</Text>
          <ActivityIndicator color={colors.text2} />
        </View>
      ) : null}
      {failed ? (
        <View style={styles.loading}>
          <Text style={styles.failTitle}>{params.name ?? 'Forecast'}</Text>
          <Text style={styles.loadingText}>{failed}</Text>
          <View style={styles.failActions}>
            <Pressable
              style={({ pressed }) => [styles.button, pressed && { backgroundColor: colors.btnHover }]}
              onPress={() => webview.current?.reload()}>
              <Icon name="refresh" size={14} color={colors.btnIcon} />
              <Text style={styles.buttonText}>Retry</Text>
            </Pressable>
          </View>
        </View>
      ) : null}
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  back: { width: 36, height: 36, alignItems: 'center', justifyContent: 'center' },
  screen: { flex: 1, backgroundColor: colors.bg },
  webview: { flex: 1, backgroundColor: colors.bg },
  loading: {
    ...StyleSheet.absoluteFill,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 10,
    backgroundColor: colors.bg,
    padding: 24,
  },
  loadingText: { color: colors.text2, fontSize: 12, textAlign: 'center' },
  failTitle: { color: '#fff', fontSize: 15, fontWeight: '600' },
  failActions: { flexDirection: 'row', gap: 8, marginTop: 8 },
  button: {
    height: 44,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 14,
    backgroundColor: colors.btn,
    borderRadius: radius.control,
  },
  buttonText: { color: colors.btnText, fontSize: 13, fontWeight: '500' },
});
