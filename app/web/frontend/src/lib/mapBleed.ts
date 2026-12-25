/*
 * Runs the map behind the status bar and floating toolbar in iPhone Safari.
 *
 * Safari paints ordinary page content behind its bars but cuts fixed layers
 * off at them. So while the map is showing, it becomes ordinary content: a
 * screen-tall page, scrolled down a little so its top sits under the status
 * bar. The controls over it are fixed, so they stay where they were. The CSS
 * half is under `html.map-bleed` in styles.css.
 */

/* At least as tall as any iPhone status bar. */
export const BLEED_TOP = 64;

const SNAP_DELAY_MS = 120;

export interface BleedEnvironment {
  iosWebKit: boolean;
  standalone: boolean;
  framed: boolean;
  portrait: boolean;
  screenWidth: number;
}

/* Installed to the home screen there are no browser bars to run behind, and
   in landscape or on an iPad they leave the map's edges alone. */
export function shouldBleed(env: BleedEnvironment): boolean {
  return env.iosWebKit && !env.standalone && !env.framed && env.portrait && env.screenWidth < 768;
}

function readEnvironment(): BleedEnvironment {
  return {
    iosWebKit: Boolean(window.CSS?.supports?.('-webkit-touch-callout', 'none')),
    standalone:
      (navigator as Navigator & { standalone?: boolean }).standalone === true ||
      window.matchMedia('(display-mode: standalone)').matches,
    framed: window.self !== window.top,
    portrait: window.matchMedia('(orientation: portrait)').matches,
    screenWidth: window.screen.width,
  };
}

function isEditing(): boolean {
  return Boolean(document.activeElement?.matches('input:not([type="range"]), textarea'));
}

/** Starts the full-screen map; the returned function puts the page back. */
export function startMapBleed(): () => void {
  const root = document.documentElement;
  const previousRestoration = history.scrollRestoration;
  let snapTimer = 0;

  // The keyboard scrolls the page to reveal the search field; leave it be.
  const snap = () => {
    if (!root.classList.contains('map-bleed') || isEditing()) return;
    if (Math.abs(window.scrollY - BLEED_TOP) > 1) window.scrollTo(0, BLEED_TOP);
  };
  const snapSoon = () => {
    clearTimeout(snapTimer);
    snapTimer = window.setTimeout(snap, SNAP_DELAY_MS);
  };
  const update = () => {
    // The keyboard can make a portrait viewport wider than it is tall.
    if (isEditing()) return;
    const on = shouldBleed(readEnvironment());
    const wasOn = root.classList.contains('map-bleed');
    root.classList.toggle('map-bleed', on);
    if (on) {
      history.scrollRestoration = 'manual';
      root.style.setProperty('--map-bleed-top', `${BLEED_TOP}px`);
      root.style.setProperty('--map-bleed-height', `${window.screen.height + BLEED_TOP}px`);
      snap();
    } else if (wasOn) {
      history.scrollRestoration = previousRestoration;
      window.scrollTo(0, 0);
    }
  };
  const updateSoon = () => {
    clearTimeout(snapTimer);
    snapTimer = window.setTimeout(update, SNAP_DELAY_MS);
  };

  update();
  window.addEventListener('scroll', snapSoon, { passive: true });
  window.addEventListener('resize', update);
  window.addEventListener('pageshow', update);
  document.addEventListener('focusout', updateSoon);

  return () => {
    clearTimeout(snapTimer);
    window.removeEventListener('scroll', snapSoon);
    window.removeEventListener('resize', update);
    window.removeEventListener('pageshow', update);
    document.removeEventListener('focusout', updateSoon);
    if (!root.classList.contains('map-bleed')) return;
    root.classList.remove('map-bleed');
    root.style.removeProperty('--map-bleed-top');
    root.style.removeProperty('--map-bleed-height');
    history.scrollRestoration = previousRestoration;
    window.scrollTo(0, 0);
  };
}
