import AsyncStorage from '@react-native-async-storage/async-storage';
import { createContext, use, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Alert } from 'react-native';

import { useAuth } from './auth';
import {
  afterMerge,
  FAVORITES_LIMIT,
  NO_FAVORITES,
  parseFavorites,
  withFavorite,
  type FavoriteKind,
  type FavoritesState,
} from './deviceFavorites';
import { saved as savedHaptic } from './haptics';

export type { FavoriteKind };

type FavoritesContextValue = FavoritesState & {
  loaded: boolean;
  /** Bumped whenever the set changes, so summary views know to refetch. */
  version: number;
  isFavorite: (kind: FavoriteKind, id: string) => boolean;
  /**
   * Adds or removes a favorite: in the account, or on this device when
   * signed out. Resolves to the new state, or null when nothing changed
   * (declined, full, failed).
   */
  toggle: (kind: FavoriteKind, id: string, options?: { confirmRemove?: string }) => Promise<boolean | null>;
  /** Saves a new display order. Resolves to whether it was kept. */
  reorder: (order: string[]) => Promise<boolean>;
};

const FavoritesContext = createContext<FavoritesContextValue | null>(null);
const DEVICE_KEY = 'openswells.deviceFavorites';

// The two favorite kinds have separate routes on the server
// (app/server/server.go: /api/favorites/:buoyID, /api/spot-favorites/:spotID).
const routeFor = (kind: FavoriteKind, id: string) =>
  kind === 'spot' ? `/api/spot-favorites/${encodeURIComponent(id)}` : `/api/favorites/${encodeURIComponent(id)}`;

async function readDevice(): Promise<FavoritesState> {
  try {
    return parseFavorites(JSON.parse((await AsyncStorage.getItem(DEVICE_KEY)) ?? 'null'));
  } catch {
    return NO_FAVORITES;
  }
}

const writeDevice = (list: FavoritesState) => AsyncStorage.setItem(DEVICE_KEY, JSON.stringify(list));

export function FavoritesProvider({ children }: { children: ReactNode }) {
  const { user, ready, authFetch } = useAuth();
  const [state, setState] = useState<FavoritesState>(NO_FAVORITES);
  const [loaded, setLoaded] = useState(false);
  const [version, setVersion] = useState(0);
  const uid = user?.uid ?? null;

  // The latest list and account, for requests that outlive a render.
  const latest = useRef({ state, uid });
  useLayoutEffect(() => {
    latest.current = { state, uid };
  });
  // Incremented on any local change so an in-flight load cannot clobber it.
  const mutationSeq = useRef(0);

  // A different (or no) user: start over. Adjusting state while rendering,
  // rather than in an effect, avoids a render with the old user's stars.
  const [loadedUid, setLoadedUid] = useState<string | null>(null);
  if (uid !== loadedUid) {
    setLoadedUid(uid);
    setState(NO_FAVORITES);
    setLoaded(false);
    setVersion((v) => v + 1);
  }

  /** Copies places saved while signed out into the account. */
  async function mergeDeviceFavorites() {
    const local = await readDevice();
    if (!local.order.length) return;
    try {
      const response = await authFetch('/api/favorites', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ customOrder: false, ...local }),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const body = (await response.json()) as { overflow?: string[] };
      // Only now that the account has them. A failure keeps the device copy
      // for the next sign-in.
      await writeDevice(afterMerge(await readDevice(), local, body.overflow));
    } catch (error) {
      console.warn('Could not add saved favorites to the account', error);
    }
  }

  useEffect(() => {
    if (!ready) return;
    let cancelled = false;
    const seq = mutationSeq.current;
    (async () => {
      let next: FavoritesState | null = null;
      try {
        if (uid) {
          await mergeDeviceFavorites();
          const response = await authFetch('/api/favorites');
          if (!response.ok) throw new Error(`HTTP ${response.status}`);
          next = parseFavorites(await response.json());
        } else {
          next = await readDevice();
        }
      } catch (error) {
        console.warn('Could not load favorites', error);
      }
      if (cancelled) return;
      if (next && mutationSeq.current === seq) {
        setState(next);
        setVersion((v) => v + 1);
      }
      setLoaded(true);
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [uid, ready]);

  const isFavorite = (kind: FavoriteKind, id: string) => (kind === 'spot' ? state.spots : state.buoys).includes(id);

  /** Shows `next` at once, saves it, and rolls back if that fails. */
  async function change(next: FavoritesState, request: () => Promise<Response>): Promise<void> {
    const previous = latest.current.state;
    const seq = ++mutationSeq.current;
    // Another change, or another account, has taken over since.
    const superseded = () => mutationSeq.current !== seq || latest.current.uid !== uid;
    latest.current.state = next;
    setState(next);
    try {
      if (!uid) {
        await writeDevice(next);
      } else {
        const response = await request();
        const body = (await response.json().catch(() => ({}))) as Partial<FavoritesState> & { error?: string };
        if (!response.ok) throw new Error(body?.error || `HTTP ${response.status}`);
        // Adds and reorders answer with the account's list.
        if (Array.isArray(body.spots) && Array.isArray(body.buoys) && !superseded()) {
          setState(parseFavorites({ order: next.order, ...body }));
        }
      }
    } catch (error) {
      if (!superseded()) {
        latest.current.state = previous;
        setState(previous);
      }
      throw error;
    }
  }

  async function toggle(kind: FavoriteKind, id: string, options: { confirmRemove?: string } = {}) {
    const has = () => latest.current.state[kind === 'spot' ? 'spots' : 'buoys'].includes(id);
    const adding = !has();
    if (!adding && options.confirmRemove) {
      const confirmed = await new Promise<boolean>((resolve) =>
        Alert.alert('Remove favorite?', `Remove ${options.confirmRemove} from your favorites?`, [
          { text: 'Cancel', style: 'cancel', onPress: () => resolve(false) },
          { text: 'Remove', style: 'destructive', onPress: () => resolve(true) },
        ]),
      );
      if (!confirmed) return null;
    }
    const current = latest.current.state;
    if (adding && current.order.length >= FAVORITES_LIMIT) {
      Alert.alert('Favorites are full', `You can save up to ${FAVORITES_LIMIT} locations. Remove one to add another.`);
      return null;
    }
    if (adding) savedHaptic();
    try {
      await change(withFavorite(current, kind, id, adding), () =>
        authFetch(routeFor(kind, id), { method: adding ? 'POST' : 'DELETE' }),
      );
      setVersion((v) => v + 1);
      return adding;
    } catch (error) {
      Alert.alert('Could not update favorites', error instanceof Error ? error.message : String(error));
      return null;
    }
  }

  async function reorder(order: string[]) {
    try {
      await change(parseFavorites({ ...latest.current.state, order, customOrder: true }), () =>
        authFetch('/api/favorites/order', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ order }),
        }),
      );
      return true;
    } catch {
      return false;
    }
  }

  return (
    <FavoritesContext value={{ ...state, loaded, version, isFavorite, toggle, reorder }}>{children}</FavoritesContext>
  );
}

export function useFavorites(): FavoritesContextValue {
  const value = use(FavoritesContext);
  if (!value) throw new Error('useFavorites outside FavoritesProvider');
  return value;
}
