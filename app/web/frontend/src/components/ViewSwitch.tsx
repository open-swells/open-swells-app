import { navigate, route } from '../store/router';

export function ViewSwitch(props: { class?: string }) {
  const handleNav = (path: string) => (e: MouseEvent) => {
    // Allow cmd/ctrl/middle click to open in new tab normally
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
    e.preventDefault();
    navigate(path);
  };

  return (
    <nav
      class={`segmented view-switch ${props.class || ''}`}
      aria-label="Primary view"
    >
      <a
        href="/map"
        aria-current={route().view === 'map' ? 'page' : undefined}
        onClick={handleNav('/map')}
      >
        Map
      </a>
      <a
        href="/favorites"
        aria-current={route().view === 'favorites' ? 'page' : undefined}
        onClick={handleNav('/favorites')}
      >
        Favorites
      </a>
    </nav>
  );
}
