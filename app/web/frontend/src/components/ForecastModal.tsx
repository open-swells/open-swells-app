import { Show, createEffect, createRoot, createSignal, onCleanup, onMount } from 'solid-js';
import { appStore } from '../store/appStore';
import { track } from '../lib/track';
import { ForecastDetail } from './ForecastDetail';

export function ForecastModal(props: { onOpenChange?: (open: boolean) => void }) {
  const [iframeLoading, setIframeLoading] = createSignal(false);
  let frameEl: HTMLIFrameElement | undefined;
  let disposeFavorite: (() => void) | undefined;

  createEffect(() => {
    const modal = appStore.modalForecast();
    props.onOpenChange?.(Boolean(modal));
    if (!modal) {
      disposeFavorite?.();
      disposeFavorite = undefined;
    }
    if (modal?.kind === 'spot') {
      const source = window.location.pathname.startsWith('/favorites') ? 'favorites' : 'map';
      track('spot_view', { spot: modal.id, source });
    }
    if (modal?.kind === 'beach' || modal?.kind === 'spot') {
      setIframeLoading(true);
    } else {
      setIframeLoading(false);
    }
  });

  onMount(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && appStore.modalForecast()) {
        appStore.closeForecast();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    onCleanup(() => document.removeEventListener('keydown', onKeyDown));
  });

  // An embedded spot page leaves its favorite button to the host
  // (components/favoritecontrol.html); drive it from the app's store so it
  // matches the map and favorites list.
  function bindFavorite(doc: Document | null | undefined, type: 'buoy' | 'spot', id: string) {
    disposeFavorite?.();
    disposeFavorite = undefined;
    const button = doc?.querySelector<HTMLButtonElement>('[data-forecast-favorite]');
    if (!button) return;
    createRoot((dispose) => {
      disposeFavorite = dispose;
      createEffect(() => {
        const saved = (type === 'spot' ? appStore.userSpots() : appStore.userBuoys()).includes(id);
        button.setAttribute('aria-pressed', String(saved));
        button.classList.toggle('is-favorite', saved);
        button.title = saved ? 'Remove from favorites' : 'Add to favorites';
        button.setAttribute('aria-label', button.title);
      });
    });
    button.addEventListener('click', async () => {
      track('favorite_click', { kind: type, id, via: 'detail' });
      const saved = (type === 'spot' ? appStore.userSpots() : appStore.userBuoys()).includes(id);
      if (saved && !window.confirm(`Remove this ${type === 'spot' ? 'beach' : 'buoy'} from your favorites?`)) return;
      await appStore.toggleFavorite(type, id);
    });
  }
  onCleanup(() => disposeFavorite?.());

  const isOpen = () => Boolean(appStore.modalForecast());

  return (
    <div
      id="forecastModal"
      class={`fixed inset-0 z-50 bg-black/70 backdrop-blur-[2px] flex items-center justify-center md:p-6 ${isOpen() ? 'is-open' : ''}`}
      role="dialog"
      aria-modal="true"
      aria-label={appStore.modalForecast()?.title || 'Forecast'}
      onClick={(e) => {
        if (e.target === e.currentTarget) appStore.closeForecast();
      }}
    >
      <div
        id="forecastDialog"
        class="surface surface-float relative w-full max-w-[1180px] h-[88vh] max-h-[900px] flex flex-col overflow-hidden"
      >
        <Show when={appStore.modalForecast()}>
          {(modal) => (
            <Show
              when={modal().kind === 'buoy'}
              fallback={
                <>
                  <Show when={modal().kind !== 'spot'}>
                  <button
                    id="forecastClose"
                    type="button"
                    class="page-header-action page-open-button close-button absolute top-[14px] right-3 z-10"
                    onClick={() => appStore.closeForecast()}
                    aria-label="Close forecast"
                    title="Close"
                  >
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
                      <path d="m18 6-12 12M6 6l12 12" />
                    </svg>
                  </button>
                  </Show>
                  <Show when={iframeLoading()}>
                    <div class="absolute inset-0 flex items-center justify-center text-xs text-[#a6aab2]">
                      Loading forecast...
                    </div>
                  </Show>
                  <iframe
                    ref={frameEl}
                    src={modal().url}
                    class={`relative flex-1 w-full bg-[#0e0f12] ${iframeLoading() ? 'opacity-0' : ''}`}
                    title={modal().title}
                    onLoad={() => {
                      setIframeLoading(false);
                      const fav = modal().favorite;
                      if (fav) bindFavorite(frameEl?.contentDocument, fav.type, fav.id);
                      frameEl?.contentDocument?.addEventListener('keydown', (event: KeyboardEvent) => {
                        if (event.key === 'Escape') appStore.closeForecast();
                      });
                    }}
                  />
                </>
              }
            >
              <ForecastDetail
                kind={modal().kind as 'buoy' | 'spot'}
                id={modal().id}
                initialDay={modal().initialDay}
                onClose={() => appStore.closeForecast()}
              />
            </Show>
          )}
        </Show>
      </div>
    </div>
  );
}
