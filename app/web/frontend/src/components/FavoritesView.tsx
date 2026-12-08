import { For, Show, createEffect, createMemo, createSignal, onCleanup, onMount } from 'solid-js';
import { enhanceSummary, type EnhancedSummaryHandle } from '../lib/outlookCharts';
import { appStore, buildSearchDirectory } from '../store/appStore';
import { navigate, route } from '../store/router';
import { OptionsMenu } from './OptionsMenu';
import { ViewSwitch } from './ViewSwitch';

type FilterType = 'all' | 'buoy' | 'spot';
type SortOrder = 'default' | 'name';

export function FavoritesView(props: { active: boolean }) {
  const [filterType, setFilterType] = createSignal<FilterType>('all');
  const [sortOrder, setSortOrder] = createSignal<SortOrder>('default');
  const [mobileFilterOpen, setMobileFilterOpen] = createSignal(false);
  const [userMenuOpen, setUserMenuOpen] = createSignal(false);
  const [searchQuery, setSearchQuery] = createSignal('');
  const [filterEmptyMsg, setFilterEmptyMsg] = createSignal('');

  let gridRef!: HTMLDivElement;
  let mobileFilterRef!: HTMLDivElement;
  let searchInputRef!: HTMLInputElement;
  let summaryHandle: EnhancedSummaryHandle | null = null;

  const searchOpen = () => props.active && route().favoritesSearchOpen;
  const totalCount = () => appStore.userBuoys().length + appStore.userSpots().length;
  const activeFilterCount = () => Number(filterType() !== 'all') + Number(sortOrder() !== 'default');

  const directory = createMemo(() => buildSearchDirectory(appStore.buoys(), appStore.spots()));

  const searchMatches = createMemo(() => {
    if (!appStore.catalogLoaded()) return [];
    const q = searchQuery().trim().toLowerCase();
    const terms = q.split(/\s+/).filter(Boolean);
    return directory()
      .filter((item) => terms.every((term) => item.key.includes(term)))
      .slice(0, 40);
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
    navigate('/favorites/search');
    requestAnimationFrame(() => searchInputRef?.focus());
  }

  function closeSearch() {
    if (route().favoritesSearchOpen) {
      navigate('/favorites');
    }
  }

  function applyDomFilterAndSort() {
    if (!gridRef) return;
    const rows = [...gridRef.querySelectorAll<HTMLElement>('[data-favorite-type]')];
    rows.forEach((row, index) => {
      if (!row.dataset.favoriteOrder) row.dataset.favoriteOrder = String(index);
    });
    const order = sortOrder();
    rows
      .sort((left, right) => {
        if (order === 'name') {
          const leftName = left.querySelector('.favorite-name')?.textContent?.trim() || '';
          const rightName = right.querySelector('.favorite-name')?.textContent?.trim() || '';
          return leftName.localeCompare(rightName, undefined, { sensitivity: 'base' });
        }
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

  // Load summary when Favorites becomes active or auth changes while active
  createEffect(() => {
    const active = props.active;
    const u = appStore.user();
    const ready = appStore.authReady();
    if (!active || !ready) return;
    if (u) {
      appStore.loadFavoritesSummary(false);
    }
  });

  // Load catalog when Add Location modal opens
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

  // Re-apply DOM filter/sort when controls change
  createEffect(() => {
    filterType();
    sortOrder();
    totalCount();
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
      if (ok) appStore.loadFavoritesSummary(true);
    };
    window.toggleSpotFavorite = async (id: string) => {
      if (!window.confirm('Remove this beach from your favorites?')) return;
      const ok = await appStore.removeFavorite('spot', id);
      if (ok) appStore.loadFavoritesSummary(true);
    };
  });

  onMount(() => {
    const onDocClick = (e: MouseEvent) => {
      if (mobileFilterRef && !mobileFilterRef.contains(e.target as Node)) {
        setMobileFilterOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (!props.active || e.key !== 'Escape') return;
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

  async function handleAddFavorite(type: 'buoy' | 'spot', id: string) {
    const ok = await appStore.addFavorite(type, id);
    if (!ok) {
      if (appStore.user()) window.alert('Could not add this location. Please try again.');
      return;
    }
    appStore.loadFavoritesSummary(true);
  }

  return (
    <Show when={props.active}>
      <div class="shell-favorites-layer">
        <header class="sticky top-0 z-30 h-16 border-b border-[#2f3137] bg-[#0e0f12]/95 backdrop-blur">
          <div class="relative max-w-[1440px] h-full mx-auto px-4 sm:px-6 flex items-center justify-between">
            <a href="/" class="flex items-center gap-2 text-sm font-semibold text-white">
              <svg class="brand-mark" width="18" height="18" viewBox="0 0 32 32" aria-hidden="true" style={{ flex: 'none' }}>
                <path d="M4 20c4 0 4-4 8-4s4 4 8 4 4-4 8-4" fill="none" stroke="#3b82f6" stroke-width="3.5" stroke-linecap="round" />
              </svg>
              <span class="brand-word">OpenSwells</span>
            </a>

            <ViewSwitch class="absolute left-1/2 -translate-x-1/2" />

            <div class="relative flex items-center gap-2">
              <OptionsMenu triggerClass="button fav-button options-square" label="Options" />
              <Show when={appStore.authEnabled()}>
                <button
                  type="button"
                  class={`button fav-button profile-button ${appStore.user() ? 'is-user' : ''}`}
                  onClick={() => {
                    if (appStore.user()) setUserMenuOpen((v) => !v);
                    else appStore.setSignInModalOpen(true);
                  }}
                >
                  <Show when={appStore.user()} fallback="Sign in">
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
          <Show
            when={appStore.authEnabled()}
            fallback={
              <div class="surface py-14 px-6 text-center">
                <h2 class="text-sm font-semibold text-white">Favorites unavailable</h2>
                <p class="mt-2 text-xs text-[#a6aab2]">This server has no Firebase credentials configured.</p>
              </div>
            }
          >
            <section>
              <div class="mb-3 flex flex-wrap items-center justify-between gap-3">
                <div class="flex flex-wrap items-center gap-3">
                  <p id="favoriteCount" class="mono text-[11px] uppercase tracking-wide text-[#a6aab2]">
                    <Show
                      when={appStore.authReady()}
                      fallback="Loading saved locations…"
                    >
                      <Show
                        when={appStore.user()}
                        fallback="Sign in to load saved locations"
                      >
                        <Show
                          when={!appStore.summaryLoading() || appStore.summaryHtml()}
                          fallback="Loading saved locations…"
                        >
                          {totalCount()} saved {totalCount() === 1 ? 'location' : 'locations'}
                        </Show>
                      </Show>
                    </Show>
                  </p>

                  <Show when={appStore.user() && totalCount() > 0}>
                    <div id="favoritesFilters" class="relative">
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
                            <span class="text-[11px] font-semibold text-white">Filter favorites</span>
                            <button class="mobile-filter-clear" type="button" onClick={clearFilters}>
                              Reset
                            </button>
                          </div>
                          <div class="mobile-filter-section">
                            <span class="mobile-filter-label">Location type</span>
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
                                Buoys <span class="mono text-[9px]">{appStore.userBuoys().length}</span>
                              </button>
                              <button
                                class="mobile-filter-option option-beach"
                                type="button"
                                aria-pressed={filterType() === 'spot' ? 'true' : 'false'}
                                onClick={() => toggleFilter('spot')}
                              >
                                Beaches <span class="mono text-[9px]">{appStore.userSpots().length}</span>
                              </button>
                            </div>
                          </div>
                          <div class="mobile-filter-section">
                            <span class="mobile-filter-label">Order</span>
                            <div class="mobile-filter-options sort-options" role="group" aria-label="Sort saved locations">
                              <button
                                class="mobile-filter-option"
                                type="button"
                                aria-pressed={sortOrder() === 'default' ? 'true' : 'false'}
                                onClick={() => setSortOrder('default')}
                              >
                                Saved order
                              </button>
                              <button
                                class="mobile-filter-option"
                                type="button"
                                aria-pressed={sortOrder() === 'name' ? 'true' : 'false'}
                                onClick={() => setSortOrder('name')}
                              >
                                Name A–Z
                              </button>
                            </div>
                          </div>
                        </div>
                      </div>
                    </div>
                  </Show>
                </div>

                <button type="button" class="button fav-button shrink-0 whitespace-nowrap" onClick={openSearch}>
                  <span class="text-base leading-none">+</span> Add location
                </button>
              </div>

              <Show when={appStore.authReady() && !appStore.user()}>
                <div id="signedOutState" class="surface py-14 px-6 text-center">
                  <div class="mx-auto w-9 h-9 border border-[#565961] grid place-items-center text-[#3b82f6]">☆</div>
                  <h2 class="mt-4 text-sm font-semibold text-white">Sign in to see your outlook</h2>
                  <p class="mt-2 text-xs text-[#a6aab2]">Favorites stay synced to your OpenSwells account.</p>
                  <button type="button" class="button fav-button button-primary mt-5" onClick={() => appStore.signIn()}>
                    Sign in with Google
                  </button>
                </div>
              </Show>

              <Show when={!appStore.authReady() || (appStore.user() && appStore.summaryLoading() && !appStore.summaryHtml())}>
                <div>
                  <div class="skeleton" />
                  <div class="skeleton" />
                </div>
              </Show>

              <Show when={appStore.user() && appStore.summaryError() && !appStore.summaryHtml()}>
                <div class="surface py-12 px-5 text-center text-xs text-[#a6aab2]">
                  Could not load your forecast outlook. Please try again.
                </div>
              </Show>

              <div
                id="favoritesGrid"
                ref={gridRef}
                style={{ display: appStore.user() && appStore.summaryHtml() ? 'block' : 'none' }}
                onClick={(e) => {
                  if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
                  const card = (e.target as HTMLElement).closest<HTMLAnchorElement>('a.forecastcard[data-date]');
                  if (!card) return;
                  const outlook = card.closest<HTMLElement>('[data-outlook]');
                  const station = outlook?.dataset.station;
                  const kind = outlook?.dataset.outlook;
                  const day = card.dataset.date;
                  if (!station || !kind) return;
                  e.preventDefault();
                  if (kind === 'spot') appStore.openSpot(station, '', day);
                  else appStore.openForecast(station, '', day);
                }}
              />

              <Show when={filterEmptyMsg()}>
                <div id="favoritesFilterEmpty" class="surface py-12 px-5 text-center text-xs text-[#a6aab2]" role="status">
                  {filterEmptyMsg()}
                </div>
              </Show>
            </section>
          </Show>
        </main>

        {/* Add Location Search Modal */}
        <Show when={searchOpen()}>
          <div
            id="searchModal"
            class="fixed inset-0 z-40 flex bg-black/65 backdrop-blur-[5px] items-start justify-center pt-[10vh] sm:pt-[14vh] px-3"
            role="dialog"
            aria-modal="true"
            aria-labelledby="searchTitle"
            onClick={(e) => {
              if (e.target === e.currentTarget) closeSearch();
            }}
          >
            <div class="surface surface-float w-full max-w-2xl max-h-[76vh] flex flex-col overflow-hidden shadow-2xl">
              <div class="h-12 px-4 border-b border-[#2f3137] flex items-center justify-between shrink-0">
                <div>
                  <h2 id="searchTitle" class="text-sm font-semibold text-white">
                    Add location
                  </h2>
                  <p class="text-[10px] text-[#a6aab2]">Buoys and surf spots</p>
                </div>
                <button type="button" class="icon-button close-button" onClick={closeSearch} aria-label="Close search">
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                    <path d="m18 6-12 12M6 6l12 12" />
                  </svg>
                </button>
              </div>
              <label class="h-12 flex items-center border-b border-[#2f3137] focus-within:bg-[#1f2026] shrink-0">
                <svg class="ml-4 shrink-0 text-[#a6aab2]" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                  <circle cx="11" cy="11" r="7" />
                  <path d="m20 20-3.5-3.5" />
                </svg>
                <input
                  id="locationSearch"
                  ref={searchInputRef}
                  type="search"
                  autocomplete="off"
                  value={searchQuery()}
                  onInput={(e) => setSearchQuery(e.currentTarget.value)}
                  class="w-full h-full px-3 bg-transparent outline-none text-[13px] text-white placeholder-[#8b9099]"
                  placeholder="Search by beach, region, buoy name, or station ID"
                />
                <kbd class="mono mr-4 text-[9px] text-[#8b9099]">ESC</kbd>
              </label>
              <div class="h-9 px-4 border-b border-[#2f3137] flex items-center justify-between shrink-0">
                <span class="text-[10px] font-semibold uppercase tracking-wide text-[#a6aab2]">Results</span>
                <span class="mono text-[10px] text-[#8b9099]">
                  <Show when={!appStore.catalogError()} fallback="Unavailable">
                    <Show when={appStore.catalogLoaded()} fallback="Loading directory…">
                      {searchQuery().trim()
                        ? `${searchMatches().length}${searchMatches().length === 40 ? '+' : ''} matches`
                        : `${directory().length} locations`}
                    </Show>
                  </Show>
                </span>
              </div>
              <div class="px-4 overflow-y-auto overscroll-contain">
                <Show when={appStore.catalogError()}>
                  <div class="py-10 text-center text-xs text-[#a6aab2]">
                    Could not load the location directory. Try again shortly.
                  </div>
                </Show>
                <Show when={appStore.catalogLoaded() && !searchMatches().length}>
                  <div class="py-10 text-center text-xs text-[#a6aab2]">No matching locations.</div>
                </Show>
                <For each={searchMatches()}>
                  {(item) => {
                    const added = () =>
                      item.type === 'buoy'
                        ? appStore.userBuoys().includes(item.id)
                        : appStore.userSpots().includes(item.id);
                    const href = () =>
                      item.type === 'buoy'
                        ? `/forecast/${encodeURIComponent(item.id)}`
                        : `/surf-spots/${encodeURIComponent(item.id)}`;
                    return (
                      <div class="search-row items-center gap-4 py-3">
                        <a href={href()} class="min-w-0 group">
                          <div class="flex items-center gap-2">
                            <span class={`location-badge ${item.type === 'buoy' ? 'location-badge-buoy' : 'location-badge-beach'}`}>
                              {item.type === 'buoy' ? 'Buoy' : 'Beach'}
                            </span>
                            <span class="mono text-[10px] text-[#8b9099] truncate">{item.meta}</span>
                          </div>
                          <div class="mt-1 text-[13px] font-medium text-[#edeef1] group-hover:text-white truncate">
                            {item.name}
                          </div>
                        </a>
                        <button
                          type="button"
                          class={`page-header-action page-favorite-button ${added() ? 'is-favorite' : ''}`}
                          disabled={added()}
                          onClick={() => handleAddFavorite(item.type, item.id)}
                          title={added() ? 'Already in favorites' : 'Add to favorites'}
                          aria-label={added() ? 'Already in favorites' : `Add ${item.name} to favorites`}
                        />
                      </div>
                    );
                  }}
                </For>
              </div>
            </div>
          </div>
        </Show>
      </div>
    </Show>
  );
}
