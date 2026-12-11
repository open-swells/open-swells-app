import { Show, createEffect, createSignal } from 'solid-js';
import type { BuoyDetailResponse, SpotDetailResponse } from '../types';
import { createForecastClock } from '../lib/forecastClock';
import { canNativeShare, shareOrCopy, withViewParams } from '../lib/share';
import { appStore } from '../store/appStore';
import { track } from '../lib/track';
import { ForecastChart } from './ForecastChart';
import { LiveCamSection } from './LiveCamSection';
import { OptionsMenu } from './OptionsMenu';

type DetailPayload = BuoyDetailResponse | SpotDetailResponse;

// Short-lived in-memory cache (2 min) so reopening a spot/buoy is instant
const DETAIL_TTL_MS = 120_000;
const detailCache = new Map<string, { at: number; data: DetailPayload }>();

const CARDINALS = [
  'N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE',
  'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW',
];

function bearingLabel(degStr: string | undefined): string {
  const deg = Number(degStr);
  if (!degStr || !Number.isFinite(deg)) return '';
  const idx = Math.round((((deg % 360) + 360) % 360) / 22.5) % 16;
  return `${CARDINALS[idx]} ${Math.round(deg)}°`;
}

function condColor(cond: string | undefined): string {
  switch ((cond || '').toLowerCase()) {
    case 'epic':
      return '#b48cf0';
    case 'good':
      return '#2f9e5c';
    case 'fair':
      return '#a8dc7e';
    default:
      return '#e3c35a';
  }
}

export function ForecastDetail(props: {
  kind: 'buoy' | 'spot';
  id: string;
  initialDay?: string | null;
  onClose: () => void;
}) {
  const [data, setData] = createSignal<DetailPayload | null>(null);
  const [loading, setLoading] = createSignal(true);
  const [error, setError] = createSignal<string | null>(null);
  const [copied, setCopied] = createSignal(false);
  let rootRef!: HTMLDivElement;

  createEffect(() => {
    const source = window.location.pathname.startsWith('/favorites') ? 'favorites' : 'map';
    track(props.kind === 'spot' ? 'spot_view' : 'buoy_view', { [props.kind]: props.id, source });
  });

  createEffect(() => {
    const kind = props.kind;
    const id = props.id;
    const modelParam = new URLSearchParams(window.location.search).get('model');
    const modelQuery = modelParam && modelParam !== 'noaa' ? `?model=${encodeURIComponent(modelParam)}` : '';
    const key = `${kind}:${id}:${modelParam || 'noaa'}`;
    const cached = detailCache.get(key);
    if (cached && Date.now() - cached.at < DETAIL_TTL_MS) {
      setData(cached.data);
      setLoading(false);
      setError(null);
      return;
    }

    let cancelled = false;
    setLoading(true);
    setError(null);
    setData(null);

    const url =
      kind === 'buoy'
        ? `/api/detail/buoy/${encodeURIComponent(id)}`
        : `/api/detail/spot/${encodeURIComponent(id)}${modelQuery}`;

    fetch(url)
      .then(async (res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return (await res.json()) as DetailPayload;
      })
      .then((payload) => {
        if (cancelled) return;
        detailCache.set(key, { at: Date.now(), data: payload });
        setData(payload);
        setLoading(false);
      })
      .catch((err) => {
        if (cancelled) return;
        console.error('Failed to load forecast detail:', err);
        setError('Could not load forecast details. Try opening the full page.');
        setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  });

  const isFavorite = () =>
    props.kind === 'spot'
      ? appStore.userSpots().includes(props.id)
      : appStore.userBuoys().includes(props.id);

  async function handleToggleFavorite() {
    track('favorite_click', { kind: props.kind, id: props.id, via: 'detail' });
    if (isFavorite()) {
      const label = props.kind === 'spot' ? 'beach' : 'buoy';
      if (!window.confirm(`Remove this ${label} from your favorites?`)) return;
    }
    await appStore.toggleFavorite(props.kind, props.id);
  }

  // The shared link keeps the model and the forecast day the viewer has
  // selected (not the first day, which the page opens on anyway).
  function activeDay(): string | null {
    const cards = rootRef?.querySelectorAll<HTMLElement>('.forecastcard[data-date]');
    const selected = rootRef?.querySelector<HTMLElement>('.forecastcard.selectedforecast[data-date]');
    return selected && cards && selected !== cards[0] ? selected.dataset.date || null : null;
  }

  async function handleCopyShare() {
    const d = data();
    if (!d?.shareUrl) return;
    const model = new URLSearchParams(window.location.search).get('model');
    const url = withViewParams(d.shareUrl, { model, day: activeDay() });
    track('share_click', { via: 'map' });
    const result = await shareOrCopy(url, d.name);
    if (result === 'copied') {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    }
  }
  const shareLabel = canNativeShare() ? 'Share' : 'Copy link';

  // Reactive unit formatters (depend on appStore.unitSystem())
  const fmtHeight = (ft: string) => {
    void appStore.unitSystem();
    return window.Units ? window.Units.height(ft, { sp: false }) : `${ft}ft`;
  };
  const fmtSpeed = (mph: string) => {
    void appStore.unitSystem();
    return window.Units ? window.Units.speed(mph, { sp: true }) : `${mph} mph`;
  };
  const fmtSpeedNum = (mph: string) => {
    void appStore.unitSystem();
    return window.Units ? String(Math.round(window.Units.mphVal(Number(mph)))) : mph;
  };
  const fmtTemp = (c: string) => {
    void appStore.unitSystem();
    return window.Units ? window.Units.temp(c) : `${c}°C`;
  };
  const fmtSurf = (label: string) => {
    void appStore.unitSystem();
    return window.Units ? window.Units.surf(label) : label;
  };

  const formatLocalTime = (ms: number, tz?: string) => {
    if (!ms) return '';
    try {
      const clock = createForecastClock(tz);
      return clock
        .formatter({ month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' })
        .format(new Date(ms));
    } catch {
      return '';
    }
  };

  return (
    <div ref={rootRef} class="forecast-detail-scroll flex-1 overflow-y-auto bg-[#0e0f12] text-[#edeef1]">
      <Show when={loading()}>
        <div class="flex items-center justify-center h-full min-h-[260px] text-xs text-[#a6aab2]">
          Loading forecast...
        </div>
      </Show>

      <Show when={!loading() && error()}>
        <div class="p-6 text-center">
          <p class="text-xs text-[#a6aab2]">{error()}</p>
          <a
            href={props.kind === 'buoy' ? `/forecast/${encodeURIComponent(props.id)}` : `/surf-spots/${encodeURIComponent(props.id)}`}
            class="button mt-4 inline-flex"
          >
            Open full page
          </a>
        </div>
      </Show>

      <Show when={!loading() && data()}>
        {(detail) => {
          const d = detail();
          const isSpot = d.kind === 'spot';
          const spot = isSpot ? (d as SpotDetailResponse) : null;
          const buoy = !isSpot ? (d as BuoyDetailResponse) : null;

          const currentCond = () => {
            const r = spot?.report;
            if (r?.Rating && r?.Surf) {
              return { Condition: r.Rating, WaveHeight: r.Surf };
            }
            if (!spot?.forecastSummary?.length) return null;
            return spot.forecastSummary[0];
          };

          return (
            <main class="station-shell">
              <div class="station-header flex items-start justify-between gap-4 mb-4">
                <div class="w-full min-w-0">
                  <h1 class="station-title truncate">{d.name}</h1>
                  <div class="station-meta truncate">
                    <Show
                      when={spot}
                      fallback={`BUOY ${d.id} · NDBC OBSERVATIONS`}
                    >
                      {(s) => (
                        <>
                          {s().region ? `${s().region} · ` : 'SURF SPOT · '}
                          {s().facing ? `FACING ${s().facing}` : s().coordinates}
                        </>
                      )}
                    </Show>
                  </div>
                </div>

                <div class="station-header-actions">
                  <OptionsMenu triggerClass="page-header-action page-open-button" label="Options" />
                  <a
                    class="page-header-action page-open-button"
                    href={d.fullPageUrl}
                    aria-label="Open full forecast"
                    title="Open full forecast"
                  >
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
                      <path d="M14 3h7v7M10 14 21 3M21 14v5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5" />
                    </svg>
                    <span>Full page</span>
                  </a>
                  <button
                    type="button"
                    class="page-header-action page-open-button"
                    onClick={handleCopyShare}
                    title={copied() ? 'Link copied' : shareLabel}
                    aria-label={copied() ? 'Link copied' : shareLabel}
                  >
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
                      <path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" />
                      <path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" />
                    </svg>
                    <span>{copied() ? 'Copied' : 'Share'}</span>
                  </button>
                  <button
                    type="button"
                    class={`page-header-action page-favorite-button ${isFavorite() ? 'is-favorite' : ''}`}
                    aria-pressed={isFavorite() ? 'true' : 'false'}
                    title={isFavorite() ? 'Remove from favorites' : 'Add to favorites'}
                    aria-label={isFavorite() ? 'Remove from favorites' : 'Add to favorites'}
                    onClick={handleToggleFavorite}
                  />
                  <button
                    type="button"
                    class="page-header-action page-open-button close-button"
                    onClick={props.onClose}
                    aria-label="Close forecast"
                    title="Close"
                  >
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
                      <path d="m18 6-12 12M6 6l12 12" />
                    </svg>
                  </button>
                </div>
              </div>

              {/* Buoy current observations */}
              <Show when={buoy}>
                {(b) => {
                  const r = b().report;
                  return (
                    <>
                      <div class="section-label mb-2 min-w-0">
                        Report{' '}
                        <Show when={r.ObservedUnixMs}>
                          <span class="normal-case font-normal tracking-normal text-[#8b9099]">
                            &middot; observed {formatLocalTime(r.ObservedUnixMs) || r.Observed}
                          </span>
                        </Show>
                      </div>
                      <div class="buoy-report mb-5">
                        <div class="rp-now">
                          <div class="rp-rating">Observed</div>
                          <div class="rp-height">{r.HasSeas ? fmtSurf(`${r.Seas}ft`) : '--'}</div>
                          <div class="rp-sub">
                            Significant wave height{r.Steepness ? ` · ${r.Steepness}` : ''}
                          </div>
                        </div>
                        <div class="rp-props">
                          <section class="rp-group rp-swell" aria-label="Swell">
                            <h4 class="rp-cap">Swell</h4>
                            <ul>
                              <Show when={r.HasSwell}>
                                <li title="Swell">
                                  <Show when={r.SwellDegrees}>
                                    <svg class="rp-arrow primary" viewBox="0 0 16 16" aria-hidden="true" style={{ transform: `rotate(${r.SwellDegrees}deg)` }}>
                                      <path d="M7 2 H9 V9 H12 L8 14 L4 9 H7 Z" />
                                    </svg>
                                  </Show>
                                  <span class="v">{fmtHeight(r.SwellHeight)}</span>
                                  <span class="d">
                                    <span class="p"><span class="at">@ </span>{r.SwellPeriod}s</span>{' '}
                                    <span class="m">{bearingLabel(r.SwellDegrees)}</span>
                                  </span>
                                </li>
                              </Show>
                              <Show when={r.HasWindSea}>
                                <li title="Wind sea">
                                  <Show when={r.WindSeaDegrees}>
                                    <svg class="rp-arrow wind-sea" viewBox="0 0 16 16" aria-hidden="true" style={{ transform: `rotate(${r.WindSeaDegrees}deg)` }}>
                                      <path d="M7 2 H9 V9 H12 L8 14 L4 9 H7 Z" />
                                    </svg>
                                  </Show>
                                  <span class="v">{fmtHeight(r.WindSeaHeight)}</span>
                                  <span class="d">
                                    <span class="p"><span class="at">@ </span>{r.WindSeaPeriod}s</span>{' '}
                                    <span class="m">{bearingLabel(r.WindSeaDegrees)}</span>
                                  </span>
                                </li>
                              </Show>
                              <Show when={!r.HasSwell && !r.HasWindSea}>
                                <li><span class="m">Unavailable</span></li>
                              </Show>
                            </ul>
                          </section>
                          <div class="rp-side">
                            <section class="rp-group" aria-label="Wind">
                              <h4 class="rp-cap">Wind</h4>
                              <ul>
                                <li>
                                  <Show when={r.HasWind} fallback={<span class="m">Unavailable</span>}>
                                    <Show when={r.WindDir}>
                                      <svg class="rp-arrow wind" viewBox="0 0 16 16" aria-hidden="true" style={{ transform: `rotate(${r.WindDir}deg)` }}>
                                        <path d="M7 2 H9 V9 H12 L8 14 L4 9 H7 Z" />
                                      </svg>
                                    </Show>
                                    <span class="v">{fmtSpeed(r.WindSpeed)}</span>
                                    <Show when={r.WindGust}>
                                      <span class="p">gust {fmtSpeedNum(r.WindGust)}</span>
                                    </Show>
                                    <span class="m">{bearingLabel(r.WindDir)}</span>
                                  </Show>
                                </li>
                              </ul>
                            </section>
                            <Show when={r.WaterTemp || r.AirTemp}>
                              <section class="rp-group" aria-label="Temperature">
                                <h4 class="rp-cap">Water</h4>
                                <ul>
                                  <li>
                                    <span class="v">{r.WaterTemp ? fmtTemp(r.WaterTemp) : '--'}</span>
                                    <Show when={r.AirTemp}>
                                      <span class="p">air {fmtTemp(r.AirTemp)}</span>
                                    </Show>
                                  </li>
                                </ul>
                              </section>
                            </Show>
                          </div>
                        </div>
                      </div>

                      <Show
                        when={!b().hasForecastError && b().forecastData?.Forecast?.length}
                        fallback={
                          <section class="mt-4 border border-[#43454c] bg-[#1f2026] px-5 py-8 text-center" role="status">
                            <h2 class="text-sm font-semibold text-white">Forecast not available</h2>
                            <p class="mt-2 text-[11px] leading-relaxed text-[#a6aab2]">
                              Current buoy observations are shown above, but forecast data is not available for this station right now.
                            </p>
                          </section>
                        }
                      >
                        <ForecastChart
                          options={{
                            stationId: b().id,
                            forecast: b().forecastData.Forecast,
                            forecastDate: b().forecastData.Date,
                            site: b().latitude || b().longitude ? { lat: b().latitude, lon: b().longitude } : null,
                            initialDay: props.initialDay,
                          }}
                        />
                      </Show>
                    </>
                  );
                }}
              </Show>

              {/* Spot current conditions + multi-lane forecast */}
              <Show when={spot}>
                {(s) => {
                  const r = s().report;
                  return (
                    <>
                      <Show when={s().hasCams && s().cams?.length}>
                        <LiveCamSection cams={s().cams!} />
                      </Show>

                      <Show when={s().hasReport}>
                        <div class="section-label mb-2 min-w-0">
                          Current conditions{' '}
                          <Show when={r.ValidUnixMs}>
                            <span class="normal-case font-normal tracking-normal text-[#8b9099]">
                              &middot; {formatLocalTime(r.ValidUnixMs, s().timeZone) || r.ValidTime}
                            </span>
                          </Show>
                        </div>
                        <div class="buoy-report mb-5">
                          <Show
                            when={currentCond()}
                            fallback={
                              <div class="rp-now">
                                <div class="rp-height">{fmtSurf(r.Surf || `${r.PrimaryHeight}ft`)}</div>
                                <div class="rp-sub">{r.Surf ? 'Surf now' : 'Wave height'}</div>
                              </div>
                            }
                          >
                            {(cond) => (
                              <div
                                class="rp-now"
                                style={{ '--condition-color': condColor(cond().Condition) }}
                              >
                                <div class="rp-rating">{cond().Condition}</div>
                                <div class="rp-height">{fmtSurf(r.Surf || cond().WaveHeight)}</div>
                              </div>
                            )}
                          </Show>

                          <div class="rp-props">
                            <section class="rp-group rp-swell" aria-label="Swell">
                              <h4 class="rp-cap">Swell</h4>
                              <ul>
                                <li title={r.PrimaryIsWindSea ? 'Wind sea' : 'Primary swell'}>
                                  <svg class="rp-arrow primary" viewBox="0 0 16 16" aria-hidden="true" style={{ transform: `rotate(${r.PrimaryDegrees}deg)` }}>
                                    <path d="M7 2 H9 V9 H12 L8 14 L4 9 H7 Z" />
                                  </svg>
                                  <span class="v">{fmtHeight(r.PrimaryHeight)}</span>
                                  <span class="d">
                                    <span class="p"><span class="at">@ </span>{r.PrimaryPeriod}s</span>{' '}
                                    <span class="m">{bearingLabel(r.PrimaryDegrees)}</span>
                                  </span>
                                </li>
                                <Show when={r.HasSecondary}>
                                  <li title="Secondary swell">
                                    <svg class="rp-arrow secondary" viewBox="0 0 16 16" aria-hidden="true" style={{ transform: `rotate(${r.SecondaryDegrees}deg)` }}>
                                      <path d="M7 2 H9 V9 H12 L8 14 L4 9 H7 Z" />
                                    </svg>
                                    <span class="v">{fmtHeight(r.SecondaryHeight)}</span>
                                    <span class="d">
                                      <span class="p"><span class="at">@ </span>{r.SecondaryPeriod}s</span>{' '}
                                      <span class="m">{bearingLabel(r.SecondaryDegrees)}</span>
                                    </span>
                                  </li>
                                </Show>
                                <Show when={r.HasWindSea && !r.PrimaryIsWindSea}>
                                  <li title="Wind sea">
                                    <svg class="rp-arrow wind-sea" viewBox="0 0 16 16" aria-hidden="true" style={{ transform: `rotate(${r.WindSeaDegrees}deg)` }}>
                                      <path d="M7 2 H9 V9 H12 L8 14 L4 9 H7 Z" />
                                    </svg>
                                    <span class="v">{fmtHeight(r.WindSeaHeight)}</span>
                                    <span class="d">
                                      <span class="p"><span class="at">@ </span>{r.WindSeaPeriod}s</span>{' '}
                                      <span class="m">{bearingLabel(r.WindSeaDegrees)}</span>
                                    </span>
                                  </li>
                                </Show>
                              </ul>
                            </section>
                            <div class="rp-side">
                              <section class="rp-group" aria-label="Wind">
                                <h4 class="rp-cap">Wind</h4>
                                <ul>
                                  <li>
                                    <Show when={r.HasWind} fallback={<span class="m">Unavailable</span>}>
                                      <svg class="rp-arrow wind" viewBox="0 0 16 16" aria-hidden="true" style={{ transform: `rotate(${r.WindDir}deg)` }}>
                                        <path d="M7 2 H9 V9 H12 L8 14 L4 9 H7 Z" />
                                      </svg>
                                      <span class="v">{fmtSpeed(r.WindSpeed)}</span>
                                      <span class="m">{bearingLabel(r.WindDir)}</span>
                                    </Show>
                                  </li>
                                </ul>
                              </section>
                            </div>
                          </div>
                        </div>
                      </Show>

                      <Show
                        when={s().hasForecast && s().forecastData?.Forecast?.length}
                        fallback={
                          <section class="mt-4 border border-[#43454c] bg-[#1f2026] px-5 py-8 text-center" role="status">
                            <h2 class="text-sm font-semibold text-white">Forecast not available</h2>
                            <p class="mt-2 text-[11px] leading-relaxed text-[#a6aab2]">
                              Wave model forecast data is not available for this spot right now.
                            </p>
                          </section>
                        }
                      >
                        <ForecastChart
                          showFesCredit={s().hasTide && s().tide?.source === 'FES2022'}
                          options={{
                            stationId: s().id,
                            forecast: s().forecastData.Forecast,
                            forecastDate: s().forecastData.Date,
                            timeZone: s().timeZone,
                            site: s().latitude || s().longitude ? { lat: s().latitude, lon: s().longitude } : null,
                            tides: s().hasTide ? s().tide : null,
                            conditions: s().hasConditions ? s().conditions : [],
                            runStartUnixMs: s().runStartUnixMs,
                            initialDay: props.initialDay,
                          }}
                        />
                      </Show>
                    </>
                  );
                }}
              </Show>
            </main>
          );
        }}
      </Show>
    </div>
  );
}
