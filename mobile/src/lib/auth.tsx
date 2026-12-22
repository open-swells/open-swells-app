import { GoogleSignin, isErrorWithCode, statusCodes } from '@react-native-google-signin/google-signin';
import * as SecureStore from 'expo-secure-store';
import { createContext, use, useEffect, useRef, useState, type ReactNode } from 'react';
import { Platform } from 'react-native';
import Constants from 'expo-constants';

import { API_URL, FIREBASE_API_KEY, GOOGLE_IOS_CLIENT_ID, GOOGLE_WEB_CLIENT_ID } from './config';

// Sign-in is Google only, into the website's Firebase project, so the Go
// server's existing Firebase ID-token checks (requireAuth) cover the app.
//
// The native Google Sign-In SDK returns a Google ID token; Firebase's
// Identity Toolkit REST API trades it for a Firebase session (ID token +
// refresh token). That's what the Firebase JS SDK does internally, without
// pulling the web SDK into React Native. Only the refresh token and the
// profile are persisted (Keychain / Android Keystore via SecureStore); ID
// tokens live in memory and are refreshed an hour at a time.

export type User = { uid: string; email: string; name: string; photo: string | null };

type StoredSession = User & { refreshToken: string };

const SESSION_KEY = 'openswells.session';
const IDENTITY_TOOLKIT = 'https://identitytoolkit.googleapis.com/v1';
const SECURE_TOKEN = 'https://securetoken.googleapis.com/v1';

export const signInConfigured =
  Boolean(GOOGLE_WEB_CLIENT_ID) && (Platform.OS !== 'ios' || Boolean(GOOGLE_IOS_CLIENT_ID));

// Without client IDs, configure() rejects on iOS (no GoogleService-Info.plist
// to fall back on), so skip it; signIn() explains what's missing instead.
if (signInConfigured) {
  GoogleSignin.configure({
    webClientId: GOOGLE_WEB_CLIENT_ID,
    iosClientId: GOOGLE_IOS_CLIENT_ID || undefined,
    scopes: ['email', 'profile'],
  });
}

async function firebaseRequest<T>(url: string, init: RequestInit): Promise<T> {
  const headers = new Headers(init.headers);
  // What an API key restricted to our iOS app is checked against. Google's
  // own SDKs send it; plain REST calls have to add it.
  const bundleId = Constants.expoConfig?.ios?.bundleIdentifier;
  if (Platform.OS === 'ios' && bundleId) headers.set('X-Ios-Bundle-Identifier', bundleId);
  const response = await fetch(url, { ...init, headers });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    let message: string = body?.error?.message || `HTTP ${response.status}`;
    if (response.status === 403) {
      message = `This app's Firebase API key was refused (${message}) Set EXPO_PUBLIC_FIREBASE_API_KEY to a key that allows this app; see mobile/README.md.`;
    }
    throw new FirebaseAuthError(response.status, message);
  }
  return body as T;
}

export class FirebaseAuthError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

async function exchangeGoogleIdToken(googleIdToken: string) {
  return firebaseRequest<{
    idToken: string;
    refreshToken: string;
    expiresIn: string;
    localId: string;
    email?: string;
    displayName?: string;
    photoUrl?: string;
  }>(`${IDENTITY_TOOLKIT}/accounts:signInWithIdp?key=${FIREBASE_API_KEY}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      postBody: `id_token=${encodeURIComponent(googleIdToken)}&providerId=google.com`,
      requestUri: 'http://localhost',
      returnIdpCredential: true,
      returnSecureToken: true,
    }),
  });
}

async function refreshIdToken(refreshToken: string) {
  return firebaseRequest<{ id_token: string; refresh_token: string; expires_in: string; user_id: string }>(
    `${SECURE_TOKEN}/token?key=${FIREBASE_API_KEY}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: `grant_type=refresh_token&refresh_token=${encodeURIComponent(refreshToken)}`,
    },
  );
}

type AuthContextValue = {
  user: User | null;
  /** False until the stored session has been read. */
  ready: boolean;
  signingIn: boolean;
  /** Resolves to the user, or null when the person cancelled. */
  signIn: () => Promise<User | null>;
  signOut: () => Promise<void>;
  /** fetch against the Go server with the Firebase ID token attached. */
  authFetch: (path: string, init?: RequestInit) => Promise<Response>;
};

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [ready, setReady] = useState(false);
  const [signingIn, setSigningIn] = useState(false);
  // Token state lives in refs: it changes hourly and nothing renders it.
  const session = useRef<StoredSession | null>(null);
  const idToken = useRef<{ token: string; expiresAt: number } | null>(null);
  const refreshing = useRef<Promise<string> | null>(null);

  useEffect(() => {
    SecureStore.getItemAsync(SESSION_KEY)
      .then((raw) => {
        if (!raw) return;
        const stored = JSON.parse(raw) as StoredSession;
        if (!stored?.refreshToken || !stored.uid) return;
        session.current = stored;
        setUser({ uid: stored.uid, email: stored.email, name: stored.name, photo: stored.photo });
      })
      .catch(() => {})
      .finally(() => setReady(true));
  }, []);

  async function persist(next: StoredSession | null) {
    session.current = next;
    if (next) await SecureStore.setItemAsync(SESSION_KEY, JSON.stringify(next));
    else await SecureStore.deleteItemAsync(SESSION_KEY);
  }

  async function clearSession() {
    idToken.current = null;
    await persist(null);
    setUser(null);
  }

  async function signIn(): Promise<User | null> {
    if (!signInConfigured) {
      throw new Error(
        'Google sign-in is not configured. Set EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID' +
          (Platform.OS === 'ios' ? ' and EXPO_PUBLIC_GOOGLE_IOS_CLIENT_ID' : '') +
          ' in mobile/.env.local and rebuild.',
      );
    }
    setSigningIn(true);
    try {
      if (Platform.OS === 'android') {
        await GoogleSignin.hasPlayServices({ showPlayServicesUpdateDialog: true });
      }
      const result = await GoogleSignin.signIn();
      if (result.type !== 'success') return null;
      const googleIdToken = result.data.idToken;
      if (!googleIdToken) {
        throw new Error('Google returned no ID token. Check EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID.');
      }
      const firebase = await exchangeGoogleIdToken(googleIdToken);
      const profile = result.data.user;
      const next: StoredSession = {
        uid: firebase.localId,
        email: firebase.email || profile.email,
        name: firebase.displayName || profile.name || profile.email,
        photo: firebase.photoUrl || profile.photo,
        refreshToken: firebase.refreshToken,
      };
      idToken.current = { token: firebase.idToken, expiresAt: Date.now() + Number(firebase.expiresIn) * 1000 };
      await persist(next);
      const nextUser = { uid: next.uid, email: next.email, name: next.name, photo: next.photo };
      setUser(nextUser);
      return nextUser;
    } catch (error) {
      if (isErrorWithCode(error) && error.code === statusCodes.IN_PROGRESS) return null;
      throw error;
    } finally {
      setSigningIn(false);
    }
  }

  async function signOut() {
    try {
      if (signInConfigured) await GoogleSignin.signOut();
    } catch {}
    await clearSession();
  }

  async function getIdToken(force = false): Promise<string> {
    const current = idToken.current;
    if (!force && current && current.expiresAt - 60_000 > Date.now()) return current.token;
    const stored = session.current;
    if (!stored) throw new Error('Not signed in');
    if (!refreshing.current) {
      refreshing.current = refreshIdToken(stored.refreshToken)
        .then(async (r) => {
          idToken.current = { token: r.id_token, expiresAt: Date.now() + Number(r.expires_in) * 1000 };
          if (r.refresh_token !== stored.refreshToken) await persist({ ...stored, refreshToken: r.refresh_token });
          return r.id_token;
        })
        .catch(async (error) => {
          // A revoked or expired refresh token can't recover: sign out.
          if (error instanceof FirebaseAuthError && error.status === 400) await clearSession();
          throw error;
        })
        .finally(() => {
          refreshing.current = null;
        });
    }
    return refreshing.current;
  }

  async function authFetch(path: string, init: RequestInit = {}): Promise<Response> {
    const send = async (force: boolean) => {
      const headers = new Headers(init.headers);
      headers.set('Authorization', `Bearer ${await getIdToken(force)}`);
      return fetch(`${API_URL}${path}`, { ...init, headers });
    };
    const response = await send(false);
    // An ID token the server rejects (clock skew, revoked) gets one fresh try.
    if (response.status === 401) return send(true);
    return response;
  }

  return <AuthContext value={{ user, ready, signingIn, signIn, signOut, authFetch }}>{children}</AuthContext>;
}

export function useAuth(): AuthContextValue {
  const value = use(AuthContext);
  if (!value) throw new Error('useAuth outside AuthProvider');
  return value;
}
