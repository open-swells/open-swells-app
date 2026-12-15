import AsyncStorage from '@react-native-async-storage/async-storage';
import { createContext, use, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Alert } from 'react-native';

import { signInConfigured, useAuth } from './auth';

export type FavoriteKind = 'spot' | 'buoy';

type FavoritesState = { spots: string[]; buoys: string[]; order: string[] };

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
const DEVICE_KEY = 'openswells.deviceFavorites';
const EMPTY: FavoritesState = { spots: [], buoys: [], order: [] };

// The two favorite kinds have separate routes on the server
// (app/server/server.go: /api/favorites/:buoyID, /api/spot-favorites/:spotID).
const routeFor = (kind: FavoriteKind, id: string) =>
  kind === 'spot' ? `/api/spot-favorites/${encodeURIComponent(id)}` : `/api/favorites/${encodeURIComponent(id)}`;

const orderKey = (kind: FavoriteKind, id: string) => `${kind}:${id}`;

function parseFavoritesPayload(body: Partial<FavoritesState>): FavoritesState {
  return {
    spots: Array.isArray(body.spots) ? body.spots : [],
    buoys: Array.isArray(body.buoys) ? body.buoys : [],
    order: Array.isArray(body.order) ? body.order : [],
  };
}

export function FavoritesProvider({ children }: { children: ReactNode }) {
  const { user, authFetch, signIn } = useAuth();
  const [state, setState] = useState<FavoritesState>(EMPTY);
  const [loaded, setLoaded] = useState(false);
  const [version, setVersion] = useState(0);
  const stateRef = useRef(state);
  useLayoutEffect(() => {
    stateRef.current = state;
  });
  // Incremented on any local mutation so an in-flight initial load cannot
  // clobber a newer add/remove.
  const mutationSeq = useRef(0);

  // A different (or no) user: start over. Adjusting state while rendering,
  // rather than in an effect, avoids a render with the old user's stars.
  const [loadedUid, setLoadedUid] = useState<string | null | undefined>(undefined);
  const uid = user?.uid ?? null;
  if (uid !== loadedUid) {
    setLoadedUid(uid);
    setState(EMPTY);
    setLoaded(uid === null && signInConfigured);
    setVersion((v) => v + 1);
  }

  async function fetchFavorites(): Promise<FavoritesState | null> {
    try {
      if (!uid && !signInConfigured) {
        const raw = await AsyncStorage.getItem(DEVICE_KEY);
        return raw ? parseFavoritesPayload(JSON.parse(raw)) : EMPTY;
      }
      const response = await authFetch('/api/favorites');
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const body = (await response.json()) as Partial<FavoritesState>;
      return parseFavoritesPayload(body);
    } catch (error) {
      console.warn('Could not load favorites', error);
      return null;
    }
  }

  useEffect(() => {
    if (!uid && signInConfigured) return;
    let cancelled = false;
    const seq = mutationSeq.current;
    fetchFavorites().then((next) => {
      if (cancelled) return;
      if (next && mutationSeq.current === seq) setState(next);
      setLoaded(true);
    });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [uid]);

  async function refresh() {
    if (!uid && signInConfigured) return;
    const next = await fetchFavorites();
    if (next) setState(next);
  }

  const isFavorite = (kind: FavoriteKind, id: string) =>
    (kind === 'spot' ? state.spots : state.buoys).includes(id);

  async function toggle(kind: FavoriteKind, id: string, options: { confirmRemove?: string } = {}) {
    let current = stateRef.current;
    if (!user && signInConfigured) {
      try {
        const signedIn = await signIn();
        if (!signedIn) return null;
      } catch (error) {
        Alert.alert('Sign-in failed', error instanceof Error ? error.message : String(error));
        return null;
      }
      // Load the newly signed-in user's real favorites before deciding whether
      // this place is already saved, so we never overwrite or double-add.
      const fetched = await fetchFavorites();
      if (fetched) {
        current = fetched;
        setState(fetched);
        setLoaded(true);
        if ((kind === 'spot' ? fetched.spots : fetched.buoys).includes(id)) {
          setVersion((v) => v + 1);
          return true;
        }
      }
    }
    const key = kind === 'spot' ? 'spots' : 'buoys';
    const itemOrderKey = orderKey(kind, id);
    const saved = current[key].includes(id);
    if (saved && options.confirmRemove) {
      const confirmed = await new Promise<boolean>((resolve) =>
        Alert.alert('Remove favorite?', `Remove ${options.confirmRemove} from your favorites?`, [
          { text: 'Cancel', style: 'cancel', onPress: () => resolve(false) },
          { text: 'Remove', style: 'destructive', onPress: () => resolve(true) },
        ]),
      );
      if (!confirmed) return null;
    }
    mutationSeq.current += 1;
    const previous = current;
    // Optimistic: the star flips at once and rolls back on failure.
    const s = current;
    const next = {
      ...s,
      [key]: saved ? s[key].filter((x) => x !== id) : s[key].includes(id) ? s[key] : [...s[key], id],
      order: saved
        ? s.order.filter((x) => x !== itemOrderKey)
        : s.order.includes(itemOrderKey)
          ? s.order
          : [...s.order, itemOrderKey],
    };
    stateRef.current = next;
    setState(next);
    try {
      if (!user && !signInConfigured) {
        await AsyncStorage.setItem(DEVICE_KEY, JSON.stringify(next));
        setVersion((v) => v + 1);
        return !saved;
      }
      const response = await authFetch(routeFor(kind, id), { method: saved ? 'DELETE' : 'POST' });
      const body = (await response.json().catch(() => ({}))) as Partial<FavoritesState> & { error?: string };
      if (!response.ok) {
        throw new Error(body?.error || `HTTP ${response.status}`);
      }
      if (!saved && (Array.isArray(body.spots) || Array.isArray(body.buoys))) {
        setState(parseFavoritesPayload(body));
      }
      setVersion((v) => v + 1);
      return !saved;
    } catch (error) {
      setState(previous);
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
