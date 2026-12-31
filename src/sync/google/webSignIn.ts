// Google sign-in for the web app, with the token model of Google Identity Services.
// https://developers.google.com/identity/oauth2/web/guides/use-token-model
// https://developers.google.com/identity/oauth2/web/reference/js-reference
//
// Google's script is added to the page on the first signIn or preloadGoogleSignIn, never before,
// so an unconnected mael makes no request to Google. The service worker leaves other origins to
// the network.
// The access token lives in this closure only. It is lost on reload and when it expires;
// fetch then rejects with 'auth' until the user signs in again. Only the account, its Drive
// permission id and address, is kept in localStorage so account() needs no network.
import { CloudError, abortError, untilAborted } from '../provider';
import { DRIVE_SCOPE } from './drive';
import { driveError } from './errors';
import type { GoogleAccount, GoogleSignIn } from './signin';

/** The part of `google.accounts.oauth2` this file uses, as documented in the reference above. */
export type GoogleOAuth2 = {
  initTokenClient(config: {
    client_id: string;
    scope: string;
    callback: (response: TokenResponse) => void;
    error_callback?: (error: { type: string }) => void;
  }): { requestAccessToken(override?: { prompt?: string; login_hint?: string }): void };
  hasGrantedAllScopes(response: TokenResponse, scope: string, ...rest: string[]): boolean;
};
export type TokenResponse = { access_token?: string; expires_in?: number | string; scope?: string; error?: string };

type KeyValueStore = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

export type WebGoogleSignInOptions = {
  /**
   * The web client id, `process.env.EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID` at the call site so Expo
   * inlines it at build time. Empty or missing: `available` is false.
   */
  clientId: string | undefined;
  /** Google Identity Services, at once when already loaded. Defaults to adding Google's script to the page. */
  load?: () => GoogleOAuth2 | Promise<GoogleOAuth2>;
  /** Where the account is remembered. Defaults to localStorage. */
  storage?: KeyValueStore | null;
  fetch?: typeof fetch;
  now?: () => number;
  /** Defaults to navigator.userAgent; Electron gets its own sign-in. */
  userAgent?: string;
  /** Milliseconds a sign-in may wait for Google and the user before it gives up. */
  timeout?: number;
};

const SCRIPT = 'https://accounts.google.com/gsi/client';
const ABOUT = 'https://www.googleapis.com/drive/v3/about?fields=user(permissionId%2CemailAddress)';
/** The only host that ever receives the token. */
const API_HOST = 'www.googleapis.com';
const ACCOUNT_KEY = 'mael:google-account';
/** A token this close to its end counts as expired, so a request does not die halfway. */
const EXPIRY_MARGIN = 60_000;
const TIMEOUT = 5 * 60_000;

type Token = { value: string; account: string; expires: number };

let loading: Promise<GoogleOAuth2> | null = null;

/**
 * Adds Google's script once per page and returns the API at once when it is already there.
 * A failed load is forgotten so the next call tries again.
 */
function loadGoogleScript(): GoogleOAuth2 | Promise<GoogleOAuth2> {
  const loaded = () => (globalThis as { google?: { accounts?: { oauth2?: GoogleOAuth2 } } }).google?.accounts?.oauth2;
  const api = loaded();
  if (api) return api;
  loading ??= new Promise<GoogleOAuth2>((resolve, reject) => {
    const script = document.createElement('script');
    script.src = SCRIPT;
    script.async = true;
    // The page sends no referrer; Google recommends this policy for its script.
    // https://developers.google.com/identity/gsi/web/guides/get-google-api-clientid
    script.referrerPolicy = 'strict-origin-when-cross-origin';
    script.onload = () => {
      const oauth2 = loaded();
      if (oauth2) resolve(oauth2);
      else fail();
    };
    const fail = () => {
      script.remove();
      loading = null;
      reject(new CloudError('offline', 'Google sign-in could not be loaded'));
    };
    script.onerror = fail;
    document.head.appendChild(script);
  });
  return loading;
}

/**
 * Loads Google's sign-in script ahead of the click, for example when the user opens sync settings,
 * so signIn opens Google's window within the click itself: a browser may block a window opened after
 * the script arrives. This is a request to Google; call it only when `available` is true and the user
 * is on the way to connecting. Rejects with CloudError 'offline' when the script cannot be loaded.
 */
export async function preloadGoogleSignIn(): Promise<void> {
  await loadGoogleScript();
}

function isAccount(value: unknown): value is GoogleAccount {
  const account = value as GoogleAccount | null;
  return typeof account?.id === 'string' && account.id !== '' && typeof account.email === 'string';
}

function defaultStorage(): KeyValueStore | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

/** Only the error code: the description is for developers and could carry anything. */
function oauthError(code: string): CloudError {
  const safe = /^[a-z_]{1,64}$/.test(code) ? code : 'unknown';
  return new CloudError('auth', `Google sign-in failed (${safe})`);
}

export function webGoogleSignIn(options: WebGoogleSignInOptions): GoogleSignIn {
  const clientId = options.clientId ?? '';
  const userAgent = options.userAgent ?? globalThis.navigator?.userAgent ?? '';
  const available = clientId !== '' && !/\bElectron\//.test(userAgent);
  const load = options.load ?? loadGoogleScript;
  const storage = options.storage === undefined ? defaultStorage() : options.storage;
  const send = options.fetch ?? ((url, init) => globalThis.fetch(url, init));
  const now = options.now ?? Date.now;
  const timeout = options.timeout ?? TIMEOUT;

  let token: Token | null = null;
  // When storage is unavailable or refuses a write, the account lasts until reload, like the token.
  let remembered: GoogleAccount | null = null;
  let persisted = storage !== null;
  let client: { requestAccessToken(override?: { prompt?: string; login_hint?: string }): void } | null = null;
  let oauth2: GoogleOAuth2 | null = null;
  /** The sign-in waiting for Google. Only it may receive a token response; a newer one replaces it. */
  let pending: { resolve: (response: TokenResponse) => void; reject: (error: unknown) => void } | null = null;
  let generation = 0;

  function stored(): GoogleAccount | null {
    if (!persisted) return remembered;
    try {
      const text = storage!.getItem(ACCOUNT_KEY);
      const value: unknown = text ? JSON.parse(text) : null;
      return isAccount(value) ? { id: value.id, email: value.email } : null;
    } catch {
      return remembered;
    }
  }

  function remember(account: GoogleAccount | null) {
    remembered = account;
    try {
      if (account) storage?.setItem(ACCOUNT_KEY, JSON.stringify(account));
      else storage?.removeItem(ACCOUNT_KEY);
      persisted = storage !== null;
    } catch {
      persisted = false;
    }
  }

  /** The token, when it is still valid and belongs to the account connected now, also in other tabs. */
  function current(): Token | null {
    if (token && (token.expires - EXPIRY_MARGIN <= now() || stored()?.id !== token.account)) token = null;
    return token;
  }

  function settle(): typeof pending {
    const waiting = pending;
    pending = null;
    return waiting;
  }

  function ensureClient(api: GoogleOAuth2) {
    client ??= api.initTokenClient({
      client_id: clientId,
      scope: DRIVE_SCOPE,
      callback: (response) => settle()?.resolve(response),
      // popup_closed and popup_failed_to_open; 'unknown' also ends the wait rather than hanging.
      error_callback: (error) =>
        settle()?.reject(error?.type === 'popup_failed_to_open' ? new CloudError('auth', 'Google sign-in window was blocked') : abortError()),
    });
    return client;
  }

  /** Opens Google's window and waits for its answer, synchronously within the gesture once the script is there. */
  function requestToken(hint: string | undefined): Promise<TokenResponse> {
    settle()?.reject(abortError());
    return new Promise<TokenResponse>((resolve, reject) => {
      const mine = { resolve, reject };
      pending = mine;
      const ask = (api: GoogleOAuth2) => {
        // Kept even when this call has ended, so the next click asks within its gesture.
        oauth2 = api;
        if (pending !== mine) return;
        try {
          // With a hint Google skips the account chooser and asks for consent only when needed.
          ensureClient(api).requestAccessToken(hint ? { prompt: '', login_hint: hint } : { prompt: 'select_account' });
        } catch {
          fail(new CloudError('other', 'Google sign-in could not start'));
        }
      };
      const fail = (error: unknown) => {
        if (pending === mine) settle()?.reject(error);
      };
      try {
        const ready = oauth2 ?? load();
        if (ready instanceof Promise) ready.then(ask, fail);
        else ask(ready);
      } catch (error) {
        fail(error);
      }
    });
  }

  async function whoIs(value: string, signal?: AbortSignal): Promise<GoogleAccount> {
    let response: Response;
    try {
      response = await send(ABOUT, { headers: { Authorization: 'Bearer ' + value }, credentials: 'omit', signal });
    } catch (error) {
      if (signal?.aborted) throw abortError();
      throw new CloudError('offline', 'Google Drive is unreachable');
    }
    if (!response.ok) throw await driveError(response);
    let body: { user?: { permissionId?: unknown; emailAddress?: unknown } };
    try {
      body = await response.json();
    } catch {
      throw new CloudError('offline', 'Google Drive response was cut off');
    }
    const id = body?.user?.permissionId;
    const email = body?.user?.emailAddress;
    if (typeof id !== 'string' || !id || typeof email !== 'string') throw new CloudError('other', 'Google Drive returned no account');
    return { id, email };
  }

  return {
    available,

    async account() {
      return stored();
    },

    async signIn(signal) {
      if (!available) throw new CloudError('auth', 'Google sign-in is not available in this build');
      if (signal?.aborted) throw abortError();
      const mine = ++generation;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const expired = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(abortError()), timeout);
      });
      const stale = () => mine !== generation;
      // The moment this call ends, by abort, timeout or answer, its request may no longer open a window.
      const release = () => {
        if (!stale()) settle();
      };
      signal?.addEventListener('abort', release);
      try {
        const requested = requestToken(stored()?.email || undefined);
        const response = await untilAborted(Promise.race([requested, expired]), signal);
        if (stale()) throw abortError();
        if (response.error || !response.access_token) throw oauthError(response.error ?? 'no_token');
        // Granular consent lets the user untick Drive; without it there is nothing to connect.
        if (!oauth2!.hasGrantedAllScopes(response, DRIVE_SCOPE)) {
          throw new CloudError('auth', 'Google Drive access was not granted');
        }
        const lifetime = Number(response.expires_in);
        const value = response.access_token;
        const issued = now();
        const account = await untilAborted(Promise.race([whoIs(value, signal), expired]), signal);
        // A sign-out or a newer sign-in came first; this answer belongs to nobody now.
        if (stale()) throw abortError();
        remember(account);
        token = { value, account: account.id, expires: issued + (Number.isFinite(lifetime) ? lifetime * 1000 : 0) };
        return account;
      } finally {
        signal?.removeEventListener('abort', release);
        clearTimeout(timer);
        release();
      }
    },

    async signOut() {
      generation++;
      settle()?.reject(abortError());
      // This device only: revoking would cut off the user's other devices of the same project.
      token = null;
      remember(null);
    },

    async fetch(url, init) {
      let target: URL;
      try {
        target = new URL(url);
      } catch {
        throw new CloudError('other', 'Not a Google API address');
      }
      if (target.protocol !== 'https:' || target.host !== API_HOST || target.username || target.password) {
        throw new CloudError('other', 'Not a Google API address');
      }
      const live = current();
      if (!live) throw new CloudError('auth', 'Sign in to Google again');
      const headers = new Headers(init?.headers);
      headers.set('Authorization', 'Bearer ' + live.value);
      // Browsers drop Authorization when a redirect leaves the origin (Fetch standard, HTTP-redirect fetch).
      const response = await send(target.href, { ...init, headers, credentials: 'omit' });
      // Revoked or expired early: forget it, unless a newer sign-in already replaced it.
      if (response.status === 401 && token === live) token = null;
      return response;
    },
  };
}
