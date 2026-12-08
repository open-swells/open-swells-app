import { Show, createEffect, createSignal, onCleanup, onMount } from 'solid-js';
import { appStore } from '../store/appStore';
import { ForecastDetail } from './ForecastDetail';

export function ForecastModal(props: { onOpenChange?: (open: boolean) => void }) {
  const [iframeLoading, setIframeLoading] = createSignal(false);
  let frameEl: HTMLIFrameElement | undefined;

  createEffect(() => {
    const modal = appStore.modalForecast();
    props.onOpenChange?.(Boolean(modal));
    if (modal?.kind === 'beach') {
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
              when={modal().kind === 'buoy' || modal().kind === 'spot'}
              fallback={
                <>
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
