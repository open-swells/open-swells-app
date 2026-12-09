import { Show } from 'solid-js';
import { appStore } from '../store/appStore';
import { navigate } from '../store/router';

declare global {
  interface Window {
    openswellsInstallLabel?: () => string;
  }
}

// Same wording static/pwa.js uses; pwa.js handles the click
// ([data-install-app]) and hides the item once installed (.os-standalone).
function installLabel(): string {
  if (typeof window.openswellsInstallLabel === 'function') return window.openswellsInstallLabel();
  const ua = navigator.userAgent || '';
  const mobile = /iPhone|iPad|iPod|Android|Mobi/i.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  return mobile ? 'Add to Home Screen' : 'Install desktop app';
}

function closeMenuFrom(el: Element) {
  const menu = el.closest<HTMLElement>('[data-menu]');
  if (!menu) return;
  menu.hidden = true;
  menu.closest('[data-menu-root]')?.querySelector('[data-menu-trigger]')?.setAttribute('aria-expanded', 'false');
}

export function OptionsMenu(props: {
  triggerClass?: string;
  label?: string;
  showMapLayers?: boolean;
  /** Adds a "Share this view" item that calls this. */
  onShare?: () => void;
}) {
  return (
    <div class="options" data-menu-root>
      <button
        type="button"
        class={`options-trigger ${props.triggerClass || 'icon-button'}`}
        data-menu-trigger
        aria-haspopup="true"
        aria-expanded="false"
        aria-label={props.label || 'Options'}
        title={props.label || 'Options'}
      >
        <svg
          viewBox="0 0 24 24"
          width="16"
          height="16"
          fill="none"
          stroke="currentColor"
          stroke-width="1.8"
          stroke-linecap="round"
          aria-hidden="true"
        >
          <path d="M4 7h9M19 7h1M4 17h1M11 17h9" />
          <circle cx="16" cy="7" r="2.5" />
          <circle cx="8" cy="17" r="2.5" />
        </svg>
      </button>
      <div class="menu" data-menu hidden>
        <div class="menu-label">Display</div>
        <div class="menu-row">
          <span>Units</span>
          <div class="segmented" role="radiogroup" aria-label="Units">
            <button
              type="button"
              role="radio"
              aria-checked={appStore.unitSystem() === 'imperial' ? 'true' : 'false'}
              data-units-set="imperial"
              title="Feet, mph, °F"
            >
              Imperial
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={appStore.unitSystem() === 'metric' ? 'true' : 'false'}
              data-units-set="metric"
              title="Meters, km/h, °C"
            >
              Metric
            </button>
          </div>
        </div>

        <Show when={props.showMapLayers}>
          <div class="menu-sep" />
          <div class="menu-label">Map layers</div>
          <label class="menu-item">
            <input type="checkbox" id="arrowsToggle" checked />
            Swell flow
          </label>
          <label class="menu-item" title="Off shows stepped height bands instead">
            <input type="checkbox" id="heatmapToggle" checked />
            Smooth shading
          </label>
        </Show>

        <div class="menu-sep" />
        <Show when={props.onShare}>
          <button
            type="button"
            class="menu-item"
            onClick={(e) => {
              closeMenuFrom(e.currentTarget);
              props.onShare?.();
            }}
          >
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M12 3v12" />
              <path d="m7 8 5-5 5 5" />
              <path d="M5 13v6a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-6" />
            </svg>
            Share this view
          </button>
        </Show>
        <button type="button" class="menu-item" data-install-app>
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M12 3v12" />
            <path d="m7 10 5 5 5-5" />
            <path d="M5 21h14" />
          </svg>
          <span>{installLabel()}</span>
        </button>
        <a
          href="/favorites"
          class="menu-item"
          onClick={(e) => {
            if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
            e.preventDefault();
            navigate('/favorites');
          }}
        >
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" aria-hidden="true">
            <path d="m12 3 2.8 5.7 6.2.9-4.5 4.4 1 6.2L12 17.3 6.5 20.2l1-6.2L3 9.6l6.2-.9z" />
          </svg>
          Favorites
        </a>
        <a href="/research" target="_top" class="menu-item">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M3 17l6-6 4 4 8-8" />
            <path d="M17 7h4v4" />
          </svg>
          Model research
        </a>
        <a href="/about" target="_top" class="menu-item">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true">
            <circle cx="12" cy="12" r="9" />
            <path d="M12 11v5M12 8h.01" />
          </svg>
          About OpenSwells
        </a>
        <a href="https://github.com/open-swells/open-swells-app" target="_top" class="menu-item">
          <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
            <path d="M12 0C5.374 0 0 5.373 0 12c0 5.302 3.438 9.8 8.207 11.387.599.111.793-.261.793-.577v-2.234c-3.338.726-4.033-1.416-4.033-1.416-.546-1.387-1.333-1.756-1.333-1.756-1.089-.745.083-.729.083-.729 1.205.084 1.839 1.237 1.839 1.237 1.07 1.834 2.807 1.304 3.492.997.107-.775.418-1.305.762-1.604-2.665-.305-5.467-1.334-5.467-5.931 0-1.311.469-2.381 1.236-3.221-.124-.303-.535-1.524.117-3.176 0 0 1.008-.322 3.301 1.23A11.487 11.487 0 0112 5.803c1.02.005 2.047.138 3.006.404 2.291-1.552 3.297-1.23 3.297-1.23.653 1.653.242 2.874.118 3.176.77.84 1.235 1.911 1.235 3.221 0 4.609-2.807 5.624-5.479 5.921.43.372.823 1.102.823 2.222v3.293c0 .319.192.694.801.576C20.566 21.797 24 17.3 24 12c0-6.627-5.373-12-12-12z" />
          </svg>
          GitHub
          <span class="menu-hint">↗</span>
        </a>
      </div>
    </div>
  );
}
