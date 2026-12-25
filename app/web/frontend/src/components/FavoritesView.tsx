import { For, Show, createEffect, createMemo, createSignal, onCleanup, onMount } from 'solid-js';
import { enhanceSummary, type EnhancedSummaryHandle } from '../lib/outlookCharts';
import { appStore, buildSearchDirectory } from '../store/appStore';
import { track, trackSearch } from '../lib/track';
import { navigate, route } from '../store/router';
import { searchLocations } from '../lib/search';
import { OptionsMenu } from './OptionsMenu';
import { ReorderFavoritesModal, type RenderedFavoriteMeta } from './ReorderFavoritesModal';
import { ViewSwitch } from './ViewSwitch';
import type { ForecastModelInfo, SearchMatch } from '../types';

type FilterType = 'all' | 'buoy' | 'spot';
type SortOrder = 'default' | 'name';

// Compact option text so the picker fits beside the search button on phones;
// the full model name stays on the option's title.
function modelLabel(m: ForecastModelInfo) {
  const name = m.id === 'noaa' ? 'GFS-Wave' : m.shortName || m.name;
  return m.available === false ? `${name} (unavailable)` : name;
}

// Keeps other parameters (e.g. ?model=) and holds the query in ?q= so that Back
// from a forecast page returns to the same results.
function favoritesUrl(path: string, query = '') {
  const params = new URLSearchParams(window.location.search);
  if (query) params.set('q', query);
  else params.delete('q');
  const search = params.toString();
  return search ? `${path}?${search}` : path;
}

export function FavoritesView(props: { active: boolean }) {
  const [filterType, setFilterType] = createSignal<FilterType>('all');
  const [sortOrder, setSortOrder] = createSignal<SortOrder>('default');
  const [mobileFilterOpen, setMobileFilterOpen] = createSignal(false);
  const [userMenuOpen, setUserMenuOpen] = createSignal(false);
  const [reorderOpen, setReorderOpen] = createSignal(false);
  const [renderedNames, setRenderedNames] = createSignal<Record<string, RenderedFavoriteMeta>>({});
  const [searchQuery, setSearchQuery] = createSignal(
    route().favoritesSearchOpen ? new URLSearchParams(route().search).get('q') || '' : '',
  );
  const [filterEmptyMsg, setFilterEmptyMsg] = createSignal('');

  let gridRef!: HTMLDivElement;
  let mobileFilterRef!: HTMLDivElement;
  let searchInputRef!: HTMLInputElement;
  let summaryHandle: EnhancedSummaryHandle | null = null;

  const searchOpen = createMemo(() => props.active && route().favoritesSearchOpen);
  const totalCount = () => appStore.userBuoys().length + appStore.userSpots().length;
  const activeFilterCount = () => Number(filterType() !== 'all') + Number(sortOrder() !== 'default');

  const directory = createMemo(() => buildSearchDirectory(appStore.buoys(), appStore.spots()));

  const searchMatches = createMemo(() => {
    if (!appStore.catalogLoaded()) return [];
    return searchLocations(directory(), searchQuery(), 40);
  });

  createEffect(() => {
    if (!searchOpen() || !appStore.catalogLoaded()) return;
    trackSearch('favorites', searchQuery().trim(), searchMatches().length);
  });

  function toggleFilter(type: FilterType) {
    setFilterType((curr) => (curr === type && type !== 'all' ? 'all' : type));
  }

  function clearFilters() {
    setFilterType('all');
    setSortOrder('default');
  }

  function openSearch() {
    appStore.loadCatalog();
    setSearchQuery('');
    navigate(favoritesUrl('/favorites/search'));
    requestAnimationFrame(() => searchInputRef?.focus());
  }

  function closeSearch() {
    if (route().favoritesSearchOpen) {
      navigate(favoritesUrl('/favorites'));
    }
  }

  // The search stays open underneath, so closing the forecast (or Back, on
  // phones) returns to the results.
  function openResult(item: SearchMatch) {
    // Otherwise Escape in the still-focused field would clear the query.
    searchInputRef?.blur();
    navigate(favoritesUrl('/favorites/search', searchQuery().trim()), { replace: true });
    if (item.type === 'buoy') appStore.openForecast(item.id, item.name);
    else appStore.openSpot(item.id, item.name);
  }

  function openReorder() {
    const names: Record<string, RenderedFavoriteMeta> = {};
    if (gridRef) {
      for (const row of gridRef.querySelectorAll<HTMLElement>('[data-favorite-type][data-favorite-id]')) {
        const type = row.dataset.favoriteType;
        const id = row.dataset.favoriteId;
        if (!type || !id) continue;
        const name = row.querySelector('.favorite-name')?.textContent?.trim() || '';
        const metaEl = row.querySelector('.location-meta');
        let meta = '';
        if (metaEl) {
          const clone = metaEl.cloneNode(true) as HTMLElement;
          clone.querySelector('.location-badge')?.remove();
          meta = clone.textContent?.trim() || '';
        }
        if (name) names[`${type}:${id}`] = { name, meta };
      }
    }
    setRenderedNames(names);
    setReorderOpen(true);
  }

  function applyDomFilterAndSort() {
    if (!gridRef) return;
    const rows = [...gridRef.querySelectorAll<HTMLElement>('[data-favorite-type]')];
    rows.forEach((row, index) => {
      if (!row.dataset.favoriteOrder) row.dataset.favoriteOrder = String(index);
    });
    const savedOrder = appStore.userFavoriteOrder();
    const orderIndex = new Map<string, number>();
    savedOrder.forEach((key, idx) => orderIndex.set(key, idx));

    const order = sortOrder();
    rows
      .sort((left, right) => {
        if (order === 'name') {
          const leftName = left.querySelector('.favorite-name')?.textContent?.trim() || '';
          const rightName = right.querySelector('.favorite-name')?.textContent?.trim() || '';
          return leftName.localeCompare(rightName, undefined, { sensitivity: 'base' });
        }
        const leftKey = left.dataset.favoriteId ? `${left.dataset.favoriteType}:${left.dataset.favoriteId}` : '';
        const rightKey = right.dataset.favoriteId ? `${right.dataset.favoriteType}:${right.dataset.favoriteId}` : '';
        const leftIdx = leftKey && orderIndex.has(leftKey) ? orderIndex.get(leftKey)! : Number.MAX_SAFE_INTEGER;
        const rightIdx = rightKey && orderIndex.has(rightKey) ? orderIndex.get(rightKey)! : Number.MAX_SAFE_INTEGER;
        if (leftIdx !== rightIdx) return leftIdx - rightIdx;
        return Number(left.dataset.favoriteOrder) - Number(right.dataset.favoriteOrder);
      })
      .forEach((row) => row.parentElement?.appendChild(row));

    const f = filterType();
    let visible = 0;
    rows.forEach((row) => {
      const show = f === 'all' || row.dataset.favoriteType === f;
      row.classList.toggle('favorite-filter-hidden', !show);
      if (show) visible++;
    });

    if (f !== 'all' && visible === 0 && totalCount() > 0) {
      setFilterEmptyMsg(f === 'buoy' ? 'No saved buoys yet.' : 'No saved beaches yet.');
    } else {
      setFilterEmptyMsg('');
    }
  }

  // Load the summary when Favorites becomes active, auth changes, or the
  // saved list changes (signed in or saved on this device).
  createEffect(() => {
    const active = props.active;
    appStore.user();
    appStore.summaryDirty();
    const ready = appStore.authReady();
    if (!active || !ready) return;
    // Starring several results should cost one refresh, when search closes.
    if (searchOpen() && appStore.summaryHtml()) return;
    appStore.loadFavoritesSummary(false);
  });

  // Load catalog when search opens
  createEffect(() => {
    if (searchOpen()) {
      appStore.loadCatalog();
      requestAnimationFrame(() => searchInputRef?.focus());
    }
  });

  // Render & enhance cached summary HTML whenever it updates
  createEffect(() => {
    const html = appStore.summaryHtml();
    const version = appStore.summaryVersion();
    const active = props.active;
    if (!active || !gridRef) return;
    void version;
    summaryHandle?.destroy();
    summaryHandle = null;
    if (!html) {
      gridRef.innerHTML = '';
      return;
    }
    gridRef.innerHTML = html;
    summaryHandle = enhanceSummary(gridRef);
    applyDomFilterAndSort();
  });

  // Re-apply DOM filter/sort when controls or custom order change
  createEffect(() => {
    filterType();
    sortOrder();
    totalCount();
    appStore.userFavoriteOrder();
    if (props.active) applyDomFilterAndSort();
  });

  // Redraw D3 outlook charts in place when units change (no page reload!)
  createEffect(() => {
    appStore.unitSystem();
    if (props.active && summaryHandle) {
      summaryHandle.redrawAll();
    }
  });

  // Keep Favorites remove actions refreshing the summary when Favorites is active
  createEffect(() => {
    if (!props.active) return;
    window.toggleFavorite = async (id: string) => {
      if (!window.confirm('Remove this buoy from your favorites?')) return;
      const ok = await appStore.removeFavorite('buoy', id);
      if (ok) appStore.loadFavoritesSummary(false);
    };
    window.toggleSpotFavorite = async (id: string) => {
      if (!window.confirm('Remove this beach from your favorites?')) return;
      const ok = await appStore.removeFavorite('spot', id);
      if (ok) appStore.loadFavoritesSummary(false);
    };
  });

  onMount(() => {
    const onDocClick = (e: MouseEvent) => {
      if (mobileFilterRef && !mobileFilterRef.contains(e.target as Node)) {
        setMobileFilterOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      // An open forecast sits above this view and takes Escape first.
      if (!props.active || e.key !== 'Escape' || appStore.modalForecast()) return;
      setMobileFilterOpen(false);
      setUserMenuOpen(false);
      if (searchOpen()) closeSearch();
    };
    document.addEventListener('click', onDocClick);
    document.addEventListener('keydown', onKeyDown);
    onCleanup(() => {
      document.removeEventListener('click', onDocClick);
      document.removeEventListener('keydown', onKeyDown);
      summaryHandle?.destroy();
    });
  });

  const isSaved = (item: SearchMatch) =>
    (item.type === 'buoy' ? appStore.userBuoys() : appStore.userSpots()).includes(item.id);

  async function toggleSaved(item: SearchMatch) {
    track('favorite_click', { kind: item.type, id: item.id, via: 'search' });
    const saved = isSaved(item);
    if (saved && !window.confirm(`Remove ${item.name} from your favorites?`)) return;
    const ok = await appStore.toggleFavorite(item.type, item.id);
    if (!ok) {
      // Guest failures (limit, blocked storage) already told the visitor.
      if (appStore.user()) window.alert(`Could not ${saved ? 'remove' : 'save'} this location. Please try again.`);
    }
  }

  return (
    <Show when={props.active}>
      <div class="shell-favorites-layer">
        <header class="sticky top-0 z-30 h-16 border-b border-[#2f3137] bg-[#0e0f12]/95 backdrop-blur">
          <div class="relative max-w-[1440px] h-full mx-auto px-4 sm:px-6 flex items-center justify-between">
            <a href="/" class="flex items-center">
              {/* Phones show the square alone, clear of the centered switch. */}
              <picture>
                <source media="(max-width: 760px)" srcset="/assets/brand/openswells-mark-small-white.svg" width="24" height="24" />
                <img class="brand-logo" src="/assets/brand/openswells-white.svg" alt="OpenSwells" width="148" height="24" />
              </picture>
            </a>

            <ViewSwitch class="absolute left-1/2 -translate-x-1/2" />

            <div class="relative flex items-center gap-2">
              <OptionsMenu triggerClass="button fav-button options-square" label="Options" />
              <Show when={appStore.authEnabled()}>
                <button
                  type="button"
                  class={`button fav-button profile-button ${appStore.user() ? 'is-user' : 'is-guest'}`}
                  aria-label={appStore.user() ? 'Account' : 'Sign in to sync favorites across devices'}
                  title={appStore.user() ? 'Account' : 'Sync favorites across devices'}
                  onClick={() => {
                    if (appStore.user()) setUserMenuOpen((v) => !v);
                    else appStore.setSignInModalOpen(true);
                  }}
                >
                  <Show
                    when={appStore.user()}
                    fallback={
                      <>
                        <svg class="profile-guest-icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true">
                          <circle cx="12" cy="8" r="3.5" />
                          <path d="M5 20c1.2-3.6 3.9-5.5 7-5.5s5.8 1.9 7 5.5" />
                        </svg>
                        <span class="profile-guest-label">Sign in</span>
                      </>
                    }
                  >
                    {(u) => (
                      <Show when={u().photoURL} fallback="Account">
                        <img src={u().photoURL!} alt="Profile" class="w-6 h-6 rounded-full" />
                      </Show>
                    )}
                  </Show>
                </button>
                <Show when={userMenuOpen() && appStore.user()}>
                  <div class="surface surface-float absolute top-full right-0 mt-2 w-60 overflow-hidden z-20">
                    <div class="px-3 py-3 border-b border-[#2f3137]">
                      <div class="text-xs font-medium text-white truncate">{appStore.user()?.displayName || 'OpenSwells user'}</div>
                      <div class="mt-0.5 text-[10px] text-[#a6aab2] truncate">{appStore.user()?.email || ''}</div>
                    </div>
                    <button
                      type="button"
                      class="w-full px-3 py-2.5 text-left text-xs text-[#d5d7dc] hover:bg-[#292a30]"
                      onClick={() => {
                        setUserMenuOpen(false);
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
        </header>

        <main class="max-w-[1440px] mx-auto px-4 sm:px-6 py-5 sm:py-7">
          <section>
              <div class="favorites-toolbar">
                <div class="favorites-toolbar-left">
                  <p id="favoriteCount" class="favorites-count truncate">
                    <Show when={appStore.authReady()} fallback="Loading saved locations…">
                      <Show
                        when={!appStore.summaryLoading() || appStore.summaryHtml()}
                        fallback="Loading saved locations…"
                      >
                        <strong>{totalCount()}</strong> saved
                        <span class="favorite-count-noun"> {totalCount() === 1 ? 'location' : 'locations'}</span>
                      </Show>
                    </Show>
                  </p>

                  <Show when={totalCount() > 0}>
                    <div class="favorites-filter desktop-favorites-filter" role="group" aria-label="Filter saved locations">
                      <button
                        id="filterBuoys"
                        class="favorites-filter-button is-buoy"
                        type="button"
                        aria-pressed={filterType() === 'buoy' ? 'true' : 'false'}
                        aria-controls="favoritesGrid"
                        onClick={() => toggleFilter('buoy')}
                      >
                        Buoys <span class="mono text-[9px]">{appStore.userBuoys().length}</span>
                      </button>
                      <button
                        id="filterBeaches"
                        class="favorites-filter-button is-beach"
                        type="button"
                        aria-pressed={filterType() === 'spot' ? 'true' : 'false'}
                        aria-controls="favoritesGrid"
                        onClick={() => toggleFilter('spot')}
                      >
                        Beaches <span class="mono text-[9px]">{appStore.userSpots().length}</span>
                      </button>
                    </div>
                  </Show>
                </div>

                <div class="favorites-toolbar-right">
                  <Show when={totalCount() > 0}>
                    <div ref={mobileFilterRef} class="mobile-favorites-filter">
                      <button
                        id="mobileFilterTrigger"
                        class={`mobile-filter-trigger ${activeFilterCount() > 0 ? 'has-filters' : ''}`}
                        type="button"
                        aria-expanded={mobileFilterOpen() ? 'true' : 'false'}
                        aria-controls="mobileFavoritesFilterMenu"
                        aria-label={
                          activeFilterCount()
                            ? `Filter and sort saved locations, ${activeFilterCount()} active`
                            : 'Filter and sort saved locations'
                        }
                        onClick={() => setMobileFilterOpen((v) => !v)}
                      >
                        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true">
                          <path d="M4 6h16M7 12h10M10 18h4" />
                        </svg>
                        <span class="mobile-filter-count">{activeFilterCount()}</span>
                      </button>
                      <div id="mobileFavoritesFilterMenu" class="mobile-filter-menu" hidden={!mobileFilterOpen()}>
                        <div class="mobile-filter-menu-head">
                          <span class="mobile-filter-label">Show</span>
                          <Show when={activeFilterCount() > 0}>
                            <button class="mobile-filter-clear" type="button" onClick={clearFilters}>
                              Reset
                            </button>
                          </Show>
                        </div>
                        <div class="mobile-filter-options" role="group" aria-label="Location type">
                          <button
                            class="mobile-filter-option"
                            type="button"
                            aria-pressed={filterType() === 'all' ? 'true' : 'false'}
                            onClick={() => setFilterType('all')}
                          >
                            All
                          </button>
                          <button
                            class="mobile-filter-option option-buoy"
                            type="button"
                            aria-pressed={filterType() === 'buoy' ? 'true' : 'false'}
                            onClick={() => toggleFilter('buoy')}
                          >
                            Buoys
                          </button>
                          <button
                            class="mobile-filter-option option-beach"
                            type="button"
                            aria-pressed={filterType() === 'spot' ? 'true' : 'false'}
                            onClick={() => toggleFilter('spot')}
                          >
                            Beaches
                          </button>
                        </div>
                        <span class="mobile-filter-label mobile-filter-label-gap">Order</span>
                        <div class="mobile-filter-options sort-options" role="group" aria-label="Sort saved locations">
                          <button
                            class="mobile-filter-option"
                            type="button"
                            aria-pressed={sortOrder() === 'default' ? 'true' : 'false'}
                            onClick={() => setSortOrder('default')}
                          >
                            Saved
                          </button>
                          <button
                            class="mobile-filter-option"
                            type="button"
                            aria-pressed={sortOrder() === 'name' ? 'true' : 'false'}
                            onClick={() => setSortOrder('name')}
                          >
                            A–Z
                          </button>
                        </div>
                      </div>
                    </div>
                  </Show>

                  <Show when={totalCount() > 0}>
                    <label class="model-select-wrap favorites-model-picker" title="Wave model for beach forecasts">
                      <span class="model-select-label">Model</span>
                      <select
                        class="model-select"
                        aria-label="Forecast model"
                        value={appStore.forecastModel()}
                        onChange={(e) => appStore.setForecastModel(e.currentTarget.value)}
                      >
                        <For each={appStore.forecastModels()}>
                          {(m) => (
                            <option
                              value={m.id}
                              disabled={m.available === false && m.id !== appStore.forecastModel()}
                              selected={m.id === appStore.forecastModel()}
                              title={m.name}
                            >
                              {modelLabel(m)}
                            </option>
                          )}
                        </For>
                      </select>
                      <svg class="model-select-chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" aria-hidden="true">
                        <path stroke-linecap="round" stroke-linejoin="round" d="M6 9l6 6 6-6" />
                      </svg>
                    </label>
                  </Show>

                  <Show when={totalCount() > 1}>
                    <button
                      type="button"
                      class="button fav-button reorder-favorites-button"
                      onClick={openReorder}
                      aria-label="Reorder favorites"
                      title="Reorder favorites"
                    >
                      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                        <path d="m7 15 5 5 5-5" />
                        <path d="m7 9 5-5 5 5" />
                      </svg>
                      <span class="reorder-favorites-label">Reorder</span>
                    </button>
                  </Show>

                  <button type="button" class="button fav-button favorites-search-button" onClick={openSearch} aria-label="Search beaches and buoys" title="Search beaches and buoys">
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">
                      <circle cx="11" cy="11" r="7" />
                      <path d="m20 20-3.5-3.5" />
                    </svg>
                    <span class="favorites-search-label">Search</span>
                  </button>
                </div>
              </div>

              <Show when={appStore.authReady() && appStore.isGuest() && appStore.authEnabled() && totalCount() > 0}>
                <div id="guestSyncNote" class="guest-sync-note" role="note">
                  <span>Saved on this device. Sign in to sync your favorites across devices.</span>
                  <button type="button" class="button fav-button" onClick={() => appStore.setSignInModalOpen(true)}>
                    Sync across devices
                  </button>
                </div>
              </Show>

              <Show when={appStore.authReady() && appStore.favoritesLoaded() && totalCount() === 0 && !appStore.summaryLoading()}>
                <div id="emptyFavoritesState" class="favorites-panel py-14 px-6 text-center">
                  <div class="mx-auto w-9 h-9 grid place-items-center text-[#3b82f6]">☆</div>
                  <h2 class="mt-2 text-sm font-semibold text-white">No saved locations yet</h2>
                  <p class="mt-2 text-xs text-[#a6aab2]">
                    Star a beach or buoy to build your forecast outlook{appStore.isGuest() ? '. No account needed.' : '.'}
                  </p>
                  <div class="mt-5 flex items-center justify-center gap-2 flex-wrap">
                    <button type="button" class="button fav-button button-primary" onClick={openSearch}>
                      Search beaches and buoys
                    </button>
                    <Show when={appStore.isGuest() && appStore.authEnabled()}>
                      <button type="button" class="button fav-button" onClick={() => appStore.setSignInModalOpen(true)}>
                        Sync from another device
                      </button>
                    </Show>
                  </div>
                </div>
              </Show>

              <Show when={!appStore.authReady() || (appStore.summaryLoading() && !appStore.summaryHtml())}>
                <div>
                  <div class="skeleton" />
                  <div class="skeleton" />
                </div>
              </Show>

              <Show when={appStore.summaryError() && !appStore.summaryHtml()}>
                <div class="favorites-panel py-12 px-5 text-center text-xs text-[#a6aab2]">
                  Could not load your forecast outlook. Please try again.
                </div>
              </Show>

              <div
                id="favoritesGrid"
                ref={gridRef}
                class={appStore.summaryLoading() && appStore.summaryHtml() ? 'is-refreshing' : ''}
                style={{ display: totalCount() > 0 && appStore.summaryHtml() ? 'block' : 'none' }}
              />

              <Show when={filterEmptyMsg()}>
                <div id="favoritesFilterEmpty" class="favorites-panel py-12 px-5 text-center text-xs text-[#a6aab2]" role="status">
                  {filterEmptyMsg()}
                </div>
              </Show>
          </section>
        </main>

        {/* Location search */}
        <Show when={searchOpen()}>
          <div
            id="searchModal"
            class="location-search-backdrop"
            role="dialog"
            aria-modal="true"
            aria-label="Search beaches and buoys"
            onClick={(e) => {
              if (e.target === e.currentTarget) closeSearch();
            }}
          >
            <div class="location-search surface surface-float">
              <label class="location-search-field">
                <svg class="shrink-0 text-[#a6aab2]" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                  <circle cx="11" cy="11" r="7" />
                  <path d="m20 20-3.5-3.5" />
                </svg>
                <input
                  id="locationSearch"
                  ref={searchInputRef}
                  type="search"
                  autocomplete="off"
                  enterkeyhint="search"
                  aria-label="Search buoys and surf spots"
                  value={searchQuery()}
                  onInput={(e) => setSearchQuery(e.currentTarget.value)}
                  onKeyDown={(e) => {
                    if (e.key !== 'Enter' || e.isComposing || !searchQuery().trim()) return;
                    const [first] = searchMatches();
                    if (first) openResult(first);
                  }}
                  placeholder="Search beaches and buoys"
                />
                <button type="button" class="location-search-close" onClick={closeSearch} aria-label="Close search">
                  <span class="location-search-esc mono">ESC</span>
                  <svg class="location-search-x" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                    <path d="m18 6-12 12M6 6l12 12" />
                  </svg>
                </button>
              </label>
              <div class="location-search-results">
                <Show when={!appStore.catalogLoaded() && !appStore.catalogError()}>
                  <div class="py-10 text-center text-xs text-[#a6aab2]">Loading…</div>
                </Show>
                <Show when={appStore.catalogError()}>
                  <div class="py-10 text-center text-xs text-[#a6aab2]">
                    Could not load the location directory. Try again shortly.
                  </div>
                </Show>
                <Show when={appStore.catalogLoaded() && !searchMatches().length}>
                  <div class="py-10 text-center text-xs text-[#a6aab2]">No matching locations.</div>
                </Show>
                <For each={searchMatches()}>
                  {(item) => (
                    <div class="search-row">
                      <button type="button" class="search-row-main" onClick={() => openResult(item)}>
                        <span class="search-row-name">{item.name}</span>
                        <span class="search-row-meta">
                          <span class={`search-row-kind ${item.type === 'buoy' ? 'is-buoy' : 'is-beach'}`}>
                            {item.type === 'buoy' ? 'Buoy' : 'Beach'}
                          </span>
                          <span class="truncate">{item.meta}</span>
                        </span>
                      </button>
                      <button
                        type="button"
                        class={`page-header-action page-favorite-button search-row-star ${isSaved(item) ? 'is-favorite' : ''}`}
                        aria-pressed={isSaved(item) ? 'true' : 'false'}
                        aria-label={isSaved(item) ? `Remove ${item.name} from favorites` : `Add ${item.name} to favorites`}
                        title={isSaved(item) ? 'Remove from favorites' : 'Add to favorites'}
                        onClick={() => toggleSaved(item)}
                      />
                    </div>
                  )}
                </For>
              </div>
            </div>
          </div>
        </Show>

        <ReorderFavoritesModal
          open={reorderOpen()}
          onClose={() => setReorderOpen(false)}
          onSaved={() => setSortOrder('default')}
          renderedNames={renderedNames()}
        />
      </div>
    </Show>
  );
}
