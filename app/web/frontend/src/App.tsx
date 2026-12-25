import { Show, createEffect, createSignal, onCleanup, onMount } from 'solid-js';
import type { MapEngineHandle } from './lib/mapEngine';
import { startMapBleed } from './lib/mapBleed';
import { appStore } from './store/appStore';
import { initRouter, route } from './store/router';
import { FavoritesView } from './components/FavoritesView';
import { ForecastModal } from './components/ForecastModal';
import { MapView } from './components/MapView';
import { SignInModal } from './components/SignInModal';

export function App() {
  const [mapMounted, setMapMounted] = createSignal(route().view === 'map');
  let mapEngine: MapEngineHandle | null = null;

  onMount(() => {
    initRouter();
    appStore.initAppStore();
  });

  // Mount MapView the first time the user visits /map, then keep it alive
  createEffect(() => {
    if (route().view === 'map' && !mapMounted()) {
      setMapMounted(true);
    }
  });

  const isMap = () => route().view === 'map';

  createEffect(() => {
    if (isMap()) onCleanup(startMapBleed());
  });

  return (
    <div class={`app-shell ${isMap() ? 'is-map' : 'is-favorites'}`}>
      <Show when={mapMounted()}>
        <MapView
          active={isMap()}
          onEngineReady={(engine) => {
            mapEngine = engine;
          }}
        />
      </Show>

      <FavoritesView active={!isMap()} />

      <ForecastModal
        onOpenChange={(open) => {
          mapEngine?.setPausedForModal(open);
        }}
      />

      <SignInModal />
    </div>
  );
}
