import { For, Show, createEffect, createMemo, createSignal, on, onCleanup, onMount, untrack } from 'solid-js';
import { appStore } from '../store/appStore';
import { parseFavoriteKey, type FavoriteKey, type FavoriteKind } from '../lib/guestFavorites';

export type RenderedFavoriteMeta = {
  name: string;
  meta: string;
};

export function moveOrderItem<T>(list: readonly T[], fromIndex: number, toIndex: number): T[] {
  if (fromIndex === toIndex || fromIndex < 0 || toIndex < 0 || fromIndex >= list.length || toIndex >= list.length) {
    return [...list];
  }
  const next = [...list];
  const [moved] = next.splice(fromIndex, 1);
  next.splice(toIndex, 0, moved);
  return next;
}

const FOCUSABLE_SELECTOR =
  'button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])';

export function ReorderFavoritesModal(props: {
  open: boolean;
  onClose: () => void;
  onSaved?: () => void;
  renderedNames?: Record<string, RenderedFavoriteMeta>;
}) {
  const [initialOrder, setInitialOrder] = createSignal<FavoriteKey[]>([]);
  const [draftOrder, setDraftOrder] = createSignal<FavoriteKey[]>([]);
  const [draggingIndex, setDraggingIndex] = createSignal<number | null>(null);
  const [dragOverIndex, setDragOverIndex] = createSignal<number | null>(null);
  const [saving, setSaving] = createSignal(false);
  const [errorMsg, setErrorMsg] = createSignal('');
  const [announcement, setAnnouncement] = createSignal('');

  let dialogRef: HTMLDivElement | undefined;
  let previousFocus: HTMLElement | null = null;
  let openToken = 0;

  const hasChanges = createMemo(() => {
    const initial = initialOrder();
    const draft = draftOrder();
    if (initial.length !== draft.length) return true;
    for (let i = 0; i < initial.length; i++) {
      if (initial[i] !== draft[i]) return true;
    }
    return false;
  });

  // Only initialize when props.open transitions so background catalog loads,
  // summary refreshes, or cross-tab updates never wipe in-progress edits.
  createEffect(
    on(
      () => props.open,
      (open) => {
        if (!open) {
          openToken++;
          if (previousFocus && previousFocus.isConnected) {
            previousFocus.focus();
          }
          previousFocus = null;
          return;
        }
        const token = ++openToken;
        previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        untrack(() => {
          void appStore.loadCatalog();
          const snapshot = [...appStore.userFavoriteOrder()];
          setInitialOrder(snapshot);
          setDraftOrder(snapshot);
          setDraggingIndex(null);
          setDragOverIndex(null);
          setSaving(false);
          setErrorMsg('');
          setAnnouncement('');
          if (!appStore.isGuest()) {
            void appStore.loadUserFavorites().then(() => {
              if (token !== openToken || !props.open) return;
              if (untrack(() => hasChanges())) return;
              const fresh = [...untrack(() => appStore.userFavoriteOrder())];
              setInitialOrder(fresh);
              setDraftOrder(fresh);
            });
          }
        });
        requestAnimationFrame(() => dialogRef?.focus());
      },
    ),
  );

  onMount(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (!props.open) return;
      if (e.key === 'Escape' && !saving()) {
        props.onClose();
        return;
      }
      if (e.key === 'Tab' && dialogRef) {
        const focusables = [...dialogRef.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)];
        if (!focusables.length) return;
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        const active = document.activeElement;
        if (e.shiftKey) {
          if (active === first || !dialogRef.contains(active)) {
            e.preventDefault();
            last.focus();
          }
        } else if (active === last || !dialogRef.contains(active)) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    document.addEventListener('keydown', onKeyDown);
    onCleanup(() => document.removeEventListener('keydown', onKeyDown));
  });

  const buoyMap = createMemo(() => {
    const m = new Map<string, { name: string; meta: string }>();
    for (const b of appStore.buoys()) {
      m.set(b.stationId, { name: b.name || `Buoy ${b.stationId}`, meta: b.stationId });
    }
    return m;
  });

  const spotMap = createMemo(() => {
    const m = new Map<string, { name: string; meta: string }>();
    for (const s of appStore.spots()) {
      m.set(s.id, { name: s.name || s.id, meta: s.region || 'SURF SPOT' });
    }
    return m;
  });

  function resolveItem(key: FavoriteKey): { key: FavoriteKey; type: FavoriteKind; id: string; name: string; meta: string } {
    const parsed = parseFavoriteKey(key);
    const type: FavoriteKind = parsed?.type ?? 'buoy';
    const id = parsed?.id ?? key;
    const fromDom = props.renderedNames?.[key];
    if (fromDom?.name) {
      return { key, type, id, name: fromDom.name, meta: fromDom.meta };
    }
    if (type === 'buoy') {
      const b = buoyMap().get(id);
      return { key, type, id, name: b?.name || `Buoy ${id}`, meta: b?.meta || id };
    }
    const s = spotMap().get(id);
    return { key, type, id, name: s?.name || id, meta: s?.meta || 'SURF SPOT' };
  }

  function move(from: number, to: number, stepDirection?: 'up' | 'down') {
    const current = draftOrder();
    if (from === to || from < 0 || to < 0 || from >= current.length || to >= current.length) return;
    const movedKey = current[from];
    const next = moveOrderItem(current, from, to);
    setDraftOrder(next);
    setErrorMsg('');
    const movedName = resolveItem(movedKey).name;
    setAnnouncement(`${movedName} moved to position ${to + 1} of ${next.length}`);
    if (stepDirection && dialogRef) {
      const targetDir =
        stepDirection === 'up' && to === 0
          ? 'down'
          : stepDirection === 'down' && to === next.length - 1
            ? 'up'
            : stepDirection;
      requestAnimationFrame(() => {
        const btn = dialogRef?.querySelector<HTMLButtonElement>(
          `[data-reorder-key="${CSS.escape(movedKey)}"][data-reorder-dir="${targetDir}"]`,
        );
        btn?.focus();
      });
    }
  }

  function handleDragStart(e: DragEvent, index: number, key: FavoriteKey) {
    setDraggingIndex(index);
    setDragOverIndex(index);
    if (e.dataTransfer) {
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', key);
    }
  }

  function handleDragOver(e: DragEvent, index: number) {
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
    if (dragOverIndex() !== index) {
      setDragOverIndex(index);
    }
  }

  function handleDrop(e: DragEvent, index: number) {
    e.preventDefault();
    const from = draggingIndex();
    setDraggingIndex(null);
    setDragOverIndex(null);
    if (from === null || from === index) return;
    move(from, index);
  }

  function handleDragEnd() {
    setDraggingIndex(null);
    setDragOverIndex(null);
  }

  async function handleSave() {
    if (saving()) return;
    if (!hasChanges()) {
      props.onClose();
      return;
    }
    setSaving(true);
    setErrorMsg('');
    const ok = await appStore.reorderFavorites(draftOrder());
    setSaving(false);
    if (!ok) {
      setErrorMsg('Could not save your order. Please try again.');
      return;
    }
    props.onSaved?.();
    props.onClose();
  }

  return (
    <Show when={props.open}>
      <div
        id="reorderFavoritesModal"
        class="reorder-modal-backdrop"
        role="dialog"
        aria-modal="true"
        aria-labelledby="reorderFavoritesTitle"
        onClick={(e) => {
          if (e.target === e.currentTarget && !saving()) props.onClose();
        }}
      >
        <div ref={dialogRef} tabIndex={-1} class="reorder-modal surface surface-float outline-none">
          <div class="reorder-modal-head">
            <div>
              <h2 id="reorderFavoritesTitle" class="text-sm font-semibold text-white">
                Reorder favorites
              </h2>
              <p class="mt-0.5 text-[11px] text-[#a6aab2]">
                Drag items or use the arrows to set your order.
              </p>
            </div>
            <button
              type="button"
              class="icon-button close-button"
              disabled={saving()}
              onClick={() => props.onClose()}
              aria-label="Close"
            >
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <path d="m18 6-12 12M6 6l12 12" />
              </svg>
            </button>
          </div>

          <div class="sr-only" role="status" aria-live="polite" aria-atomic="true">
            {announcement()}
          </div>

          <div class="reorder-modal-list" role="list" aria-label="Saved locations order">
            <For each={draftOrder()}>
              {(key, index) => {
                const item = () => resolveItem(key);
                const isDragging = () => draggingIndex() === index();
                const isDragOver = () => dragOverIndex() === index() && draggingIndex() !== null && draggingIndex() !== index();
                return (
                  <div
                    role="listitem"
                    draggable={true}
                    class={`reorder-row ${isDragging() ? 'is-dragging' : ''} ${isDragOver() ? 'is-drag-over' : ''}`}
                    onDragStart={(e) => handleDragStart(e, index(), key)}
                    onDragOver={(e) => handleDragOver(e, index())}
                    onDrop={(e) => handleDrop(e, index())}
                    onDragEnd={handleDragEnd}
                  >
                    <span class="reorder-drag-handle" aria-hidden="true" title="Drag to reorder">
                      <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor">
                        <circle cx="9" cy="6" r="1.5" />
                        <circle cx="15" cy="6" r="1.5" />
                        <circle cx="9" cy="12" r="1.5" />
                        <circle cx="15" cy="12" r="1.5" />
                        <circle cx="9" cy="18" r="1.5" />
                        <circle cx="15" cy="18" r="1.5" />
                      </svg>
                    </span>
                    <span class="reorder-index mono">{index() + 1}</span>
                    <div class="reorder-row-main">
                      <span class="reorder-row-name">{item().name}</span>
                      <span class="reorder-row-meta">
                        <span class={`search-row-kind ${item().type === 'buoy' ? 'is-buoy' : 'is-beach'}`}>
                          {item().type === 'buoy' ? 'Buoy' : 'Beach'}
                        </span>
                        <Show when={item().meta}>
                          <span class="truncate">{item().meta}</span>
                        </Show>
                      </span>
                    </div>
                    <div class="reorder-row-actions">
                      <button
                        type="button"
                        class="reorder-step-button"
                        data-reorder-key={key}
                        data-reorder-dir="up"
                        disabled={index() === 0 || saving()}
                        onClick={() => move(index(), index() - 1, 'up')}
                        aria-label={`Move ${item().name} up`}
                        title="Move up"
                      >
                        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                          <path d="m18 15-6-6-6 6" />
                        </svg>
                      </button>
                      <button
                        type="button"
                        class="reorder-step-button"
                        data-reorder-key={key}
                        data-reorder-dir="down"
                        disabled={index() === draftOrder().length - 1 || saving()}
                        onClick={() => move(index(), index() + 1, 'down')}
                        aria-label={`Move ${item().name} down`}
                        title="Move down"
                      >
                        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                          <path d="m6 9 6 6 6-6" />
                        </svg>
                      </button>
                    </div>
                  </div>
                );
              }}
            </For>
          </div>

          <Show when={errorMsg()}>
            <div class="reorder-modal-error" role="alert">
              {errorMsg()}
            </div>
          </Show>

          <div class="reorder-modal-foot">
            <button
              type="button"
              class="button fav-button"
              disabled={saving()}
              onClick={() => props.onClose()}
            >
              Cancel
            </button>
            <button
              type="button"
              class="button fav-button button-primary"
              disabled={saving() || !hasChanges()}
              onClick={handleSave}
            >
              {saving() ? 'Saving…' : 'Save order'}
            </button>
          </div>
        </div>
      </div>
    </Show>
  );
}
