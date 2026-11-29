import { createContext, use, useEffect, useState, type ReactNode } from 'react';
import { Alert } from 'react-native';

import { useAuth } from './auth';

export type FavoriteKind = 'spot' | 'buoy';

type FavoritesState = { spots: string[]; buoys: string[] };

type FavoritesContextValue = FavoritesState & {
  loaded: boolean;
  /** Bumped whenever the set changes, so summary views know to refetch. */
  version: number;
  isFavorite: (kind: FavoriteKind, id: string) => boolean;
  /**
   * Adds or removes a favorite, signing in first when needed. Resolves to
   * the new state, or null when nothing changed (cancelled sign-in, error).
   */
  toggle: (kind: FavoriteKind, id: string, options?: { confirmRemove?: string }) => Promise<boolean | null>;
  refresh: () => Promise<void>;
};

const FavoritesContext = createContext<FavoritesContextValue | null>(null);
const EMPTY: FavoritesState = { spots: [], buoys: [] };

// The two favorite kinds have separate routes on the server
// (app/server/server.go: /api/favorites/:buoyID, /api/spot-favorites/:spotID).
const routeFor = (kind: FavoriteKind, id: string) =>
  kind === 'spot' ? `/api/spot-favorites/${encodeURIComponent(id)}` : `/api/favorites/${encodeURIComponent(id)}`;

export function FavoritesProvider({ children }: { children: ReactNode }) {
  const { user, authFetch, signIn } = useAuth();
  const [state, setState] = useState<FavoritesState>(EMPTY);
  const [loaded, setLoaded] = useState(false);
  const [version, setVersion] = useState(0);

  // A different (or no) user: start over. Adjusting state while rendering,
  // rather than in an effect, avoids a render with the old user's stars.
  const [loadedUid, setLoadedUid] = useState<string | null | undefined>(undefined);
  const uid = user?.uid ?? null;
  if (uid !== loadedUid) {
    setLoadedUid(uid);
    setState(EMPTY);
    setLoaded(uid === null);
    setVersion((v) => v + 1);
  }

  async function fetchFavorites(): Promise<FavoritesState | null> {
    try {
      const response = await authFetch('/api/favorites');
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const body = (await response.json()) as Partial<FavoritesState>;
      return { spots: body.spots ?? [], buoys: body.buoys ?? [] };
    } catch (error) {
      console.warn('Could not load favorites', error);
      return null;
    }
  }

  useEffect(() => {
    if (!uid) return;
    let cancelled = false;
    fetchFavorites().then((next) => {
      if (cancelled) return;
      if (next) setState(next);
      setLoaded(true);
    });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [uid]);

  async function refresh() {
    if (!uid) return;
    const next = await fetchFavorites();
    if (next) setState(next);
  }

  const isFavorite = (kind: FavoriteKind, id: string) =>
    (kind === 'spot' ? state.spots : state.buoys).includes(id);

  async function toggle(kind: FavoriteKind, id: string, options: { confirmRemove?: string } = {}) {
    if (!user) {
      try {
        const signedIn = await signIn();
        if (!signedIn) return null;
      } catch (error) {
        Alert.alert('Sign-in failed', error instanceof Error ? error.message : String(error));
        return null;
      }
      // The favorites list reloads for the new user; add on top of it.
    }
    const saved = isFavorite(kind, id);
    if (saved && options.confirmRemove) {
      const confirmed = await new Promise<boolean>((resolve) =>
        Alert.alert('Remove favorite?', `Remove ${options.confirmRemove} from your favorites?`, [
          { text: 'Cancel', style: 'cancel', onPress: () => resolve(false) },
          { text: 'Remove', style: 'destructive', onPress: () => resolve(true) },
        ]),
      );
      if (!confirmed) return null;
    }
    const key = kind === 'spot' ? 'spots' : 'buoys';
    // Optimistic: the star flips at once and rolls back on failure.
    setState((s) => ({ ...s, [key]: saved ? s[key].filter((x) => x !== id) : [...s[key], id] }));
    try {
      const response = await authFetch(routeFor(kind, id), { method: saved ? 'DELETE' : 'POST' });
      if (!response.ok) {
        const body = await response.json().catch(() => ({}));
        throw new Error(body?.error || `HTTP ${response.status}`);
      }
      setVersion((v) => v + 1);
      return !saved;
    } catch (error) {
      setState((s) => ({ ...s, [key]: saved ? [...s[key], id] : s[key].filter((x) => x !== id) }));
      Alert.alert('Could not update favorites', error instanceof Error ? error.message : String(error));
      return null;
    }
  }

  return (
    <FavoritesContext value={{ ...state, loaded, version, isFavorite, toggle, refresh }}>
      {children}
    </FavoritesContext>
  );
}

export function useFavorites(): FavoritesContextValue {
  const value = use(FavoritesContext);
  if (!value) throw new Error('useFavorites outside FavoritesProvider');
  return value;
}
