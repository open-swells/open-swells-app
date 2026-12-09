// Thin wrapper over the first-party analytics beacon (web/static/events.js,
// loaded by the app shell). A no-op when the script is missing, blocked or
// opted out, so callers never need to guard.
export function track(name: string, props: Record<string, string | number | boolean> = {}): void {
  try {
    window.osTrack?.(name, props);
  } catch {
    /* analytics must never break the app */
  }
}

export function trackSearch(source: string, query: string, results: number): void {
  try {
    window.osTrackSearch?.(source, query, results);
  } catch {
    /* ignore */
  }
}
