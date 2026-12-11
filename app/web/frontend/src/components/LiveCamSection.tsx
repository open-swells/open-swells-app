import { For, Show, createEffect, createSignal, onCleanup } from 'solid-js';
import type { SpotCam } from '../types';

declare global {
  interface Window {
    Hls?: {
      isSupported(): boolean;
      new (opts?: Record<string, unknown>): {
        loadSource(url: string): void;
        attachMedia(video: HTMLVideoElement): void;
        on(event: string, cb: (event: string, data: { fatal?: boolean }) => void): void;
        destroy(): void;
      };
      Events: { ERROR: string };
    };
  }
}

let hlsScriptPromise: Promise<void> | null = null;
function loadHlsJs(): Promise<void> {
  if (typeof window === 'undefined') return Promise.resolve();
  if (window.Hls) return Promise.resolve();
  if (!hlsScriptPromise) {
    hlsScriptPromise = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = 'https://cdn.jsdelivr.net/npm/hls.js@1/dist/hls.min.js';
      script.async = true;
      script.onload = () => resolve();
      script.onerror = () => {
        hlsScriptPromise = null;
        reject(new Error('Failed to load hls.js'));
      };
      document.head.appendChild(script);
    });
  }
  return hlsScriptPromise;
}

function HlsPlayer(props: { src: string; label: string }) {
  let videoRef!: HTMLVideoElement;
  const [error, setError] = createSignal<string | null>(null);

  createEffect(() => {
    const url = props.src;
    let hlsInstance: { destroy(): void } | null = null;
    let cancelled = false;
    setError(null);

    if (videoRef.canPlayType('application/vnd.apple.mpegurl')) {
      videoRef.src = url;
      videoRef.play().catch(() => {});
    } else {
      loadHlsJs()
        .then(() => {
          if (cancelled || !window.Hls) return;
          if (!window.Hls.isSupported()) {
            setError('HLS live playback is not supported in this browser.');
            return;
          }
          const hls = new window.Hls({ lowLatencyMode: true });
          hlsInstance = hls;
          hls.loadSource(url);
          hls.attachMedia(videoRef);
          hls.on(window.Hls.Events.ERROR, (_evt, data) => {
            if (data?.fatal) {
              setError('Stream unavailable right now.');
            }
          });
        })
        .catch(() => {
          if (!cancelled) setError('Could not load HLS player.');
        });
    }

    onCleanup(() => {
      cancelled = true;
      if (hlsInstance) hlsInstance.destroy();
    });
  });

  return (
    <div class="relative h-full w-full bg-black">
      <video
        ref={videoRef}
        class="h-full w-full object-contain"
        controls
        autoplay
        muted
        playsinline
        aria-label={props.label}
      />
      <Show when={error()}>
        <div class="absolute inset-0 flex items-center justify-center bg-black/80 px-4 text-center text-xs text-[#a6aab2]">
          {error()}
        </div>
      </Show>
    </div>
  );
}

function SnapshotPlayer(props: { src: string; label: string }) {
  const [tick, setTick] = createSignal(Date.now());
  const timer = window.setInterval(() => setTick(Date.now()), 30_000);
  onCleanup(() => window.clearInterval(timer));

  const bustedUrl = () => {
    const sep = props.src.includes('?') ? '&' : '?';
    return `${props.src}${sep}_t=${tick()}`;
  };

  return (
    <div class="relative h-full w-full bg-black">
      <img src={bustedUrl()} alt={props.label} class="h-full w-full object-cover" />
      <button
        type="button"
        onClick={() => setTick(Date.now())}
        class="absolute right-2 top-2 rounded bg-black/75 px-2 py-1 font-mono text-[10px] uppercase tracking-wider text-[#edeef1] hover:bg-black"
      >
        Refresh
      </button>
    </div>
  );
}

export function LiveCamSection(props: { cams: SpotCam[] }) {
  const [activeIndex, setActiveIndex] = createSignal(0);

  // Reset to the first cam when navigating to another spot
  createEffect(() => {
    void props.cams;
    setActiveIndex(0);
  });

  const activeCam = () => props.cams[activeIndex()] || props.cams[0];
  const isNearby = () => Boolean(activeCam()?.nearby);
  const nearbyMeta = () => {
    const cam = activeCam();
    if (!cam?.nearby) return '';
    const parts: string[] = [];
    if (cam.from_spot_name) parts.push(cam.from_spot_name);
    if (typeof cam.distance_mi === 'number' && cam.distance_mi > 0) {
      parts.push(`${cam.distance_mi.toFixed(1)} mi`);
    }
    return parts.join(' · ');
  };

  return (
    <Show when={props.cams.length > 0}>
      <section class="mb-5 border border-[#2f3137] bg-[#1f2026]" aria-label={isNearby() ? 'Nearby live surf cams' : 'Live surf cams'}>
        <div class="flex flex-wrap items-center justify-between gap-2 border-b border-[#2f3137] px-3 py-2">
          <div class="flex flex-wrap items-center gap-2 font-mono text-[10px] font-semibold uppercase tracking-[0.06em] text-[#d5d7dc]">
            <span class="inline-block h-2 w-2 rounded-full bg-[#e06c75]" aria-hidden="true" />
            <span>{isNearby() ? 'Nearby Live Cam' : 'Live Cam'}</span>
            <Show when={nearbyMeta()}>
              <span class="rounded border border-[#43454c] bg-[#17181b] px-1.5 py-0.5 font-sans text-[10px] font-normal normal-case tracking-normal text-[#a6aab2]">
                {nearbyMeta()}
              </span>
            </Show>
            <Show when={props.cams.length > 1}>
              <span class="font-normal text-[#8b9099]">({props.cams.length})</span>
            </Show>
          </div>
          <Show when={props.cams.length > 1}>
            <div class="flex flex-wrap items-center gap-1" role="tablist" aria-label="Choose camera">
              <For each={props.cams}>
                {(cam, idx) => (
                  <button
                    type="button"
                    role="tab"
                    aria-selected={activeIndex() === idx()}
                    onClick={() => setActiveIndex(idx())}
                    class={`rounded px-2 py-0.5 text-[11px] transition-colors ${
                      activeIndex() === idx()
                        ? 'bg-[#292a30] text-white'
                        : 'text-[#8b9099] hover:text-[#d5d7dc]'
                    }`}
                  >
                    {cam.label}
                  </button>
                )}
              </For>
            </div>
          </Show>
        </div>

        <Show when={activeCam()}>
          {(cam) => (
            <>
              <div class="relative aspect-video w-full overflow-hidden bg-[#0e0f12]">
                <Show when={cam().type === 'youtube' || cam().type === 'iframe'}>
                  <iframe
                    src={cam().embed_url}
                    title={cam().label}
                    class="h-full w-full border-0"
                    allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; fullscreen"
                    allowfullscreen
                    referrerpolicy="strict-origin-when-cross-origin"
                  />
                </Show>
                <Show when={cam().type === 'hls' && cam().stream_url}>
                  <HlsPlayer src={cam().stream_url!} label={cam().label} />
                </Show>
                <Show when={cam().type === 'image' && cam().stream_url}>
                  <SnapshotPlayer src={cam().stream_url!} label={cam().label} />
                </Show>
              </div>

              <div class="flex flex-wrap items-center justify-between gap-2 border-t border-[#2f3137] px-3 py-1.5 text-[11px] text-[#8b9099]">
                <span class="truncate text-[#a6aab2]">
                  {cam().label}
                  <Show when={cam().credit}>
                    <span class="text-[#8b9099]"> &middot; {cam().credit}</span>
                  </Show>
                </span>
                <Show when={cam().source_url}>
                  <a
                    href={cam().source_url}
                    target="_blank"
                    rel="noopener noreferrer"
                    class="shrink-0 text-[#bfdbfe] underline underline-offset-2 hover:text-white"
                  >
                    Open source ↗
                  </a>
                </Show>
              </div>
            </>
          )}
        </Show>
      </section>
    </Show>
  );
}
