import { For, Show, createEffect, createMemo, createSignal, onCleanup, onMount } from 'solid-js';
import { createMapEngine, type MapEngineHandle } from '../lib/mapEngine';
import { foldText } from '../lib/search';
import { shareOrCopy } from '../lib/share';
import { appStore } from '../store/appStore';
import { track, trackSearch } from '../lib/track';
import { OptionsMenu } from './OptionsMenu';
import { ViewSwitch } from './ViewSwitch';

const SEARCH_RESULT_LIMIT = 20;

export function MapView(props: { active: boolean; onEngineReady?: (engine: MapEngineHandle) => void }) {
  let mapContainer!: HTMLDivElement;
  let searchBoxRef!: HTMLDivElement;
  let searchInputRef!: HTMLInputElement;
  let engine: MapEngineHandle | null = null;

  const [searchTerm, setSearchTerm] = createSignal('');
  const [searchFocused, setSearchFocused] = createSignal(false);
  const [mobileSearchOpen, setMobileSearchOpen] = createSignal(false);
  const [userPopupOpen, setUserPopupOpen] = createSignal(false);

  const [toast, setToast] = createSignal('');
  let toastTimer = 0;

  function showToast(text: string) {
    setToast(text);
    clearTimeout(toastTimer);
    toastTimer = window.setTimeout(() => setToast(''), 2000);
  }

  async function shareView() {
    if (!engine) return;
    track('share_click', { via: 'map_view' });
    const result = await shareOrCopy(engine.shareUrl(), 'OpenSwells surf map');
    if (result === 'copied') showToast('Link to this view copied');
    else if (result === 'failed') showToast('Could not copy the link');
  }

  const searchResults = createMemo(() => {
    if (!searchFocused() && !mobileSearchOpen()) return [];
    const term = foldText(searchTerm().trim());
    const favBuoys = new Set(appStore.userBuoys());
    const favSpots = new Set(appStore.userSpots());

    const buoyMatches = appStore
      .buoys()
      .filter((b) => !term || foldText(b.name).includes(term) || foldText(b.stationId).includes(term))
      .map((b) => ({
        type: 'buoy' as const,
        id: b.stationId,
        name: b.name,
        sub: b.stationId,
        lat: b.latitude,
        lon: b.longitude,
        region: '',
        favorite: favBuoys.has(b.stationId),
      }));

    const spotMatches = appStore
      .spots()
      .filter((s) => !term || foldText(s.name).includes(term) || foldText(s.region).includes(term))
      .map((s) => ({
        type: 'spot' as const,
        id: s.id,
        name: s.name,
        sub: s.region || '',
        lat: s.lat,
        lon: s.lon,
        region: s.region || '',
        favorite: favSpots.has(s.id),
      }));

    return [...buoyMatches, ...spotMatches]
      .filter((m) => Boolean(term) || m.favorite)
      .sort((a, b) => Number(b.favorite) - Number(a.favorite) || a.name.localeCompare(b.name))
      .slice(0, SEARCH_RESULT_LIMIT);
  });

  // Analytics: the debounced beacon sends the final query and its match
  // count once typing pauses (zero-result queries show missing spots). Only
  // while the search box is open and the catalog has loaded: picking a
  // result blurs the box, which empties searchResults() and would otherwise
  // re-report the chosen name as a zero-result search.
  createEffect(() => {
    if ((!searchFocused() && !mobileSearchOpen()) || !appStore.catalogLoaded()) return;
    trackSearch('map', searchTerm().trim(), searchResults().length);
  });

  const showDropdown = () => {
    if (!searchFocused() && !mobileSearchOpen()) return false;
    const term = searchTerm().trim();
    return Boolean(term) || searchResults().length > 0;
  };

  function openMobileSearch() {
    setMobileSearchOpen(true);
    setSearchFocused(true);
    requestAnimationFrame(() => searchInputRef?.focus());
  }

  function closeMobileSearch() {
    if (!mobileSearchOpen()) return;
    setMobileSearchOpen(false);
    setSearchFocused(false);
    setSearchTerm('');
    searchInputRef?.blur();
  }

  function handleSelectMatch(match: ReturnType<typeof searchResults>[number]) {
    setSearchTerm(match.name);
    setSearchFocused(false);
    setMobileSearchOpen(false);
    searchInputRef?.blur();
    engine?.focusMatch(match);
  }

  // Wire popup favorite buttons to the shared store. FavoritesView installs
  // its own (remove-only) handlers while it is active and MapView stays
  // mounted, so re-install these every time the map becomes active.
  // Signed-out visitors save to this device (see appStore), so a star
  // click always saves rather than detouring through sign-in.
  createEffect(() => {
    if (!props.active) return;
    window.toggleFavorite = async (stationId: string) => {
      track('favorite_click', { kind: 'buoy', id: stationId, via: 'map' });
      const isFav = appStore.userBuoys().includes(stationId);
      if (isFav && !window.confirm('Remove this buoy from your favorites?')) return;
      const ok = await appStore.toggleFavorite('buoy', stationId);
      // Guest failures (limit, blocked storage) already told the visitor.
      if (!ok && appStore.user()) window.alert(`Failed to ${isFav ? 'remove' : 'add'} favorite`);
    };
    window.toggleSpotFavorite = async (spotId: string) => {
      track('favorite_click', { kind: 'spot', id: spotId, via: 'map' });
      const isFav = appStore.userSpots().includes(spotId);
      if (isFav && !window.confirm('Remove this beach from your favorites?')) return;
      const ok = await appStore.toggleFavorite('spot', spotId);
      if (!ok && appStore.user()) window.alert(`Failed to ${isFav ? 'remove' : 'add'} favorite`);
    };
  });

  onMount(() => {
    engine = createMapEngine({
      container: mapContainer,
      getUserBuoys: () => appStore.userBuoys(),
      getUserSpots: () => appStore.userSpots(),
    });
    engine.setActive(props.active);
    props.onEngineReady?.(engine);
    appStore.loadCatalog();

    const onKeyDown = (e: KeyboardEvent) => {
      if (!props.active) return;
      const activeTag = document.activeElement?.tagName || '';
      if (e.key === '/' && document.activeElement !== searchInputRef && !['INPUT', 'TEXTAREA'].includes(activeTag)) {
        e.preventDefault();
        if (window.matchMedia('(max-width: 1399px)').matches) openMobileSearch();
        else searchInputRef?.focus();
      } else if (e.key === 'Escape') {
        closeMobileSearch();
        setUserPopupOpen(false);
        if (document.activeElement === searchInputRef) {
          setSearchTerm('');
          setSearchFocused(false);
          searchInputRef?.blur();
        }
      }
    };

    const onResize = () => {
      if (window.matchMedia('(min-width: 1400px)').matches) closeMobileSearch();
    };

    const onDocClick = (e: MouseEvent) => {
      if (searchBoxRef && !searchBoxRef.contains(e.target as Node)) {
        setSearchFocused(false);
      }
    };

    document.addEventListener('keydown', onKeyDown);
    window.addEventListener('resize', onResize);
    window.addEventListener('click', onDocClick);

    onCleanup(() => {
      document.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('resize', onResize);
      window.removeEventListener('click', onDocClick);
      clearTimeout(toastTimer);
      engine?.destroy();
    });
  });

  // Pause/resume WebGL & playback when switching Map <-> Favorites
  createEffect(() => {
    engine?.setActive(props.active);
    if (!props.active) {
      setUserPopupOpen(false);
      closeMobileSearch();
    }
  });

  // Sync catalog into MapLibre once fetched
  createEffect(() => {
    const b = appStore.buoys();
    const s = appStore.spots();
    if (b.length || s.length) {
      engine?.setCatalog(b, s);
    }
  });

  // Sync favorites markers & popup buttons
  createEffect(() => {
    engine?.syncFavorites(appStore.userBuoys(), appStore.userSpots());
  });

  // Handle "Show on map" requests from Favorites
  createEffect(() => {
    const target = appStore.pendingMapFocus();
    if (target && props.active && engine) {
      engine.focusMatch({
        type: target.type,
        id: target.id,
        lat: target.lat,
        lon: target.lng,
      });
      appStore.clearPendingMapFocus();
    }
  });

  const handleAccountClick = (e: MouseEvent) => {
    e.preventDefault();
    if (appStore.user()) {
      setUserPopupOpen((v) => !v);
    } else {
      appStore.setSignInModalOpen(true);
    }
  };

  return (
    <div id="mapView" class={`shell-map-layer ${props.active ? '' : 'is-hidden'}`} aria-hidden={!props.active}>
      <div id="map" ref={mapContainer} class="absolute inset-0 z-0" style={{ background: '#0e0f12' }} />

      {/* Primary view switch */}
      <ViewSwitch class="absolute top-3 left-1/2 -translate-x-1/2 z-30" />

      {/* Header island */}
      <div class="header absolute top-3 left-3 right-3 z-20 flex items-center gap-2">
        <div class="title hidden sm:block justify-self-start min-w-fit">
          <h1>
            <a href="/" class="map-surface map-chip">
              <svg class="brand-mark" width="18" height="18" viewBox="0 0 32 32" aria-hidden="true" style={{ flex: 'none' }}>
                <path d="M4 20c4 0 4-4 8-4s4 4 8 4 4-4 8-4" fill="none" stroke="#3b82f6" stroke-width="3.5" stroke-linecap="round" />
              </svg>
              OpenSwells
            </a>
          </h1>
        </div>

        {/* Compact search trigger */}
        <button
          id="mobileSearchBtn"
          type="button"
          class="compact-only map-surface w-9 h-9 items-center justify-center text-[#d5d7dc] shrink-0"
          onClick={openMobileSearch}
          aria-label="Search stations"
        >
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <circle cx="11" cy="11" r="7" />
            <path d="m20 20-3.5-3.5" />
          </svg>
        </button>

        {/* Search */}
        <div
          id="searchBox"
          ref={searchBoxRef}
          class={`searchbox relative w-full max-w-[440px] ${mobileSearchOpen() ? 'mobile-open' : ''}`}
          onClick={(e) => {
            if (e.target === e.currentTarget) closeMobileSearch();
          }}
        >
          <div class="map-surface relative h-9 flex items-center focus-within:border-[#3b82f6]">
            <svg class="absolute left-3 pointer-events-none text-[#a6aab2]" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
              <circle cx="11" cy="11" r="7" />
              <path d="m20 20-3.5-3.5" />
            </svg>
            <input
              ref={searchInputRef}
              type="text"
              id="searchInput"
              autocomplete="off"
              value={searchTerm()}
              onFocus={() => setSearchFocused(true)}
              onInput={(e) => setSearchTerm(e.currentTarget.value)}
              class="w-full h-full bg-transparent pl-9 pr-10 text-[13px] text-white placeholder-[#8b9099] outline-none border-0"
              placeholder="Search stations..."
            />
            <kbd class="mono absolute right-2 hidden md:flex items-center justify-center w-5 h-5 text-[10px] text-[#8b9099] border border-[#43454c] rounded-[3px] pointer-events-none">
              /
            </kbd>
          </div>
          <div id="searchResults" class="map-surface absolute z-50 left-0 right-0 top-full mt-1 max-h-[280px] overflow-y-auto empty:hidden">
            <Show when={showDropdown()}>
              <Show
                when={searchResults().length > 0}
                fallback={<div class="px-3 py-2.5 text-xs text-[#a6aab2]">No matches found</div>}
              >
                <For each={searchResults()}>
                  {(match) => (
                    <div
                      class="flex items-center justify-between gap-3 px-3 py-2 cursor-pointer border-b border-[#2f3137] last:border-b-0 hover:bg-[#292a30]"
                      onClick={() => handleSelectMatch(match)}
                    >
                      <span class="flex items-center gap-2 min-w-0">
                        <Show when={match.favorite}>
                          <span
                            class={`search-favorite-star favorite-star-${match.type === 'buoy' ? 'buoy' : 'beach'}`}
                            title="Favorite"
                            aria-label="Favorite"
                          >
                            &#9733;
                          </span>
                        </Show>
                        <span class="text-[13px] text-[#d5d7dc] truncate">{match.name}</span>
                      </span>
                      <span class="flex items-center gap-2 shrink-0 max-w-[55%]">
                        <span class={`search-badge shrink-0 ${match.type === 'buoy' ? 'search-badge-buoy' : 'search-badge-beach'}`}>
                          {match.type === 'buoy' ? 'Buoy' : 'Beach'}
                        </span>
                        <span class="mono text-[10px] text-[#a6aab2] truncate">{match.sub}</span>
                      </span>
                    </div>
                  )}
                </For>
              </Show>
            </Show>
          </div>
        </div>

        {/* Top-right controls */}
        <div class="icons map-surface top-menu relative ml-auto flex items-center min-w-fit">
          <OptionsMenu label="Map options" onShare={shareView} />
          <Show when={appStore.authEnabled()}>
            <a
              href="#"
              id="signInBtn"
              class={`desktop-only toolbar-button profile-control map-account-btn ${appStore.user() ? 'is-user' : ''}`}
              onClick={handleAccountClick}
            >
              <Show when={appStore.user()} fallback="Sign in">
                {(u) => (
                  <Show when={u().photoURL} fallback="Account">
                    <img src={u().photoURL!} alt="Profile" class="rounded-full" />
                  </Show>
                )}
              </Show>
            </a>
            <button
              id="mobileAccountBtn"
              type="button"
              class="compact-only icon-button mobile-account-button"
              onClick={handleAccountClick}
              aria-label={appStore.user() ? 'Open account' : 'Sign in'}
              title={appStore.user() ? 'Account' : 'Sign in'}
            >
              <Show
                when={appStore.user()?.photoURL}
                fallback={
                  <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
                    <circle cx="12" cy="8" r="4" />
                    <path d="M4 21a8 8 0 0 1 16 0" />
                  </svg>
                }
              >
                <img src={appStore.user()!.photoURL!} alt="" />
              </Show>
            </button>

            <Show when={userPopupOpen() && appStore.user()}>
              <div id="userPopup" class="map-surface absolute top-full right-[-1px] mt-2 w-56 overflow-hidden z-10">
                <div class="px-3 py-2.5 border-b border-[#2f3137] flex items-start justify-between gap-2">
                  <div class="min-w-0">
                    <p class="text-[13px] font-medium text-white truncate">{appStore.user()?.displayName || 'OpenSwells user'}</p>
                    <p class="text-[11px] text-[#a6aab2] truncate">{appStore.user()?.email || ''}</p>
                  </div>
                  <button
                    type="button"
                    class="icon-button close-button !w-6 !h-6 shrink-0"
                    onClick={() => setUserPopupOpen(false)}
                    aria-label="Close"
                  >
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                      <path d="m18 6-12 12M6 6l12 12" />
                    </svg>
                  </button>
                </div>
                <button
                  type="button"
                  class="w-full text-left block px-3 py-2 text-xs text-[#d5d7dc] hover:bg-[#292a30]"
                  onClick={() => {
                    setUserPopupOpen(false);
                    appStore.signOut();
                  }}
                >
                  Sign out
                </button>
              </div>
            </Show>
          </Show>
        </div>
      </div>

      <Show when={toast()}>
        <div class="map-surface map-toast" role="status">{toast()}</div>
      </Show>

      {/* Legend and layers */}
      <div id="mapLegend" class="map-legend">
        <button
          type="button"
          id="legendToggle"
          class="map-surface legend-toggle"
          aria-expanded="false"
          aria-controls="legendPanel"
          title="Legend and map layers"
        >
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" aria-hidden="true">
            <path d="m12 3 9 5-9 5-9-5z" />
            <path d="m3 13 9 5 9-5" />
          </svg>
          Layers
        </button>
        <div id="legendPanel" class="legend map-surface">
          <div class="legend-head">
            <span class="legend-title">Swell height</span>
            <span id="legendReadout" class="legend-readout mono" title="Swell height at cursor" />
            <span class="legend-unit mono" data-u="hu">
              {appStore.unitSystem() === 'metric' ? 'm' : 'ft'}
            </span>
          </div>
          <div id="legendBands" class="legend-scale" />
          <div class="legend-section">
            <div class="legend-row">
              <span id="shadingLabel">Shading</span>
              <div class="segmented" role="radiogroup" aria-labelledby="shadingLabel">
                <button type="button" role="radio" aria-checked="true" data-shading="heatmap" title="A continuous height field">
                  Smooth
                </button>
                <button type="button" role="radio" aria-checked="false" data-shading="contours" title="Stepped height bands, one per legend color">
                  Bands
                </button>
              </div>
            </div>
            <label class="legend-row" title="Particles drifting along the primary swell direction">
              Swell flow
              <input type="checkbox" id="arrowsToggle" class="switch" checked />
            </label>
          </div>
          <div class="legend-section">
            <div class="legend-key">
              <span><i class="k-spot" />Surf spot</span>
              <span><i class="k-buoy" />Buoy</span>
              <span><i class="k-beach" />Beach zone</span>
              <span><i class="k-tide" />Tide station</span>
            </div>
            <div class="legend-foot mono">
              Updated <span id="metadataTimestamp" />
            </div>
          </div>
        </div>
      </div>

      {/* Forecast model selector and timeline scrubber, bottom center */}
      <div class="bottom-controls absolute bottom-3 left-3 right-3 flex flex-col items-center gap-2 z-10">
        <div id="modelUnavailableBanner" class="map-surface model-banner" role="status" hidden>
          <span id="modelUnavailableText">OpenSwells SFNO forecast data is not published on this server yet.</span>
          <button type="button" id="switchToNoaaBtn" class="toolbar-button">
            Switch to NOAA GFS-Wave
          </button>
          <a href="/research">Read SFNO research &rarr;</a>
        </div>
        <div class="bottom-controls-row flex flex-col sm:flex-row items-end sm:items-center justify-center gap-2">
          <label class="map-surface model-select-wrap map-model-picker min-w-fit" title="Switch swell forecast model">
            <span class="model-select-label">Model</span>
            <select id="modelSelect" class="model-select" aria-label="Forecast model">
              <For
                each={
                  window.__OPENSWELLS_CONFIG__?.models?.length
                    ? window.__OPENSWELLS_CONFIG__.models
                    : [
                        { id: 'noaa', name: 'NOAA GFS-Wave' },
                        { id: 'sfno', name: 'OpenSwells SFNO' },
                      ]
                }
              >
                {(m) => (
                  <option value={m.id} selected={m.id === (window.__OPENSWELLS_CONFIG__?.selectedModel || 'noaa')}>
                    {m.name}
                  </option>
                )}
              </For>
            </select>
            <svg class="model-select-chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" aria-hidden="true">
              <path stroke-linecap="round" stroke-linejoin="round" d="M6 9l6 6 6-6" />
            </svg>
          </label>
          <div class="map-surface timeline-bar flex items-center text-white">
            <button id="playButton" type="button" class="icon-button shrink-0" title="Play forecast (Space)" aria-label="Play forecast">
              <svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="currentColor">
                <path d="M8 5v14l11-7z" />
              </svg>
            </button>
            <button type="button" id="timeNow" class="timeline-now" title="Jump to now">
              <span id="timeDay">--</span>
              <span id="timeClock" class="mono">--:--</span>
            </button>
            <div id="timelineTrack" class="timeline-track">
              <div id="timelineTicks" class="absolute inset-0 pointer-events-none" />
              <div id="timelineProgress" class="timeline-progress" style={{ width: '0%' }} />
              <div id="timelinePlayhead" class="timeline-playhead" style={{ left: '0%' }} />
              <input
                type="range"
                id="timeSlider"
                min="0"
                max="0"
                value="0"
                step="1"
                class="timeline-input"
                aria-label="Forecast time"
              />
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
