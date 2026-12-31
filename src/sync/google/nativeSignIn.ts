// Google sign-in for the phone app: one GoogleSignIn over a small native layer per platform.
//
// Android: the local module modules/mael-google-auth over Play services' AuthorizationClient.
//   Sign-in asks for Drive and lets the user pick any account; renewal names that account and runs
//   without an activity, so it can never open a window.
// iOS: react-native-nitro-google-signin over Google's GoogleSignIn SDK. Renewal restores the
//   session from the Keychain and refreshes through AppAuth, without a window.
//
// Tokens stay in the native layer and in this closure: the system keeps the grant (Play services,
// the Keychain), this file keeps the last checked access token in memory. Only the account, its
// Drive permission id, address and the phone's name for it, is remembered so account() needs no
// network. Every new token is checked with about.get before use, so another account can never
// answer for the connected one.
import { abortError, CloudError, untilAborted } from '../provider';
import { DRIVE_SCOPE } from './drive';
import { driveError } from './errors';
import type { GoogleAccount, GoogleSignIn } from './signin';
import type { GoogleOneTapSignIn } from 'react-native-nitro-google-signin';

/** Failures of the native layer, by `code`. Anything else counts as 'failed'. */
export type NativeCode = 'cancelled' | 'consent' | 'offline' | 'unavailable' | 'failed';

/** A grant of Drive access. `login` is the phone's name for the account, when it tells. */
export type NativeGrant = { token: string; scopes: string[]; login: string | null };

/** What a platform gives. Rejections carry a NativeCode in `code`. */
export type NativeGoogle = {
  /**
   * Asks the user for Drive access with any account on the phone. Null when the user closed the
   * window, or when `wanted` says no right before a window would open or right after it answered;
   * a session the answer left behind is then dropped, as it is when the answer brings no token.
   */
  authorize(wanted: () => boolean): Promise<NativeGrant | null>;
  /** A current access token for `login`, renewed when needed. Never opens a window. */
  token(login: string): Promise<string>;
  /** Forgets a token Google refused, so the next `token` asks for a new one. */
  clearToken(token: string): Promise<void>;
  /** Forgets the session on this device. Never revokes. */
  signOut(): Promise<void>;
};

type KeyValueStore = { getItem(key: string): string | null; setItem(key: string, value: string): void; removeItem(key: string): void };

export type NativeGoogleSignInOptions = {
  /** Null when this build has no client id or no native layer, as in Expo Go: `available` is false. */
  native: NativeGoogle | null;
  /** Where the account is remembered. Null: only until the app closes. */
  storage: KeyValueStore | null;
  fetch?: typeof fetch;
};

const ABOUT = 'https://www.googleapis.com/drive/v3/about?fields=user(permissionId%2CemailAddress)';
/** The only host that ever receives the token. */
const API_ORIGIN = 'https://www.googleapis.com';
const ACCOUNT_KEY = 'mael:google-account';

type Remembered = GoogleAccount & { login: string };

function isRemembered(value: unknown): value is Remembered {
  const account = value as Remembered | null;
  return (
    typeof account?.id === 'string' &&
    account.id !== '' &&
    typeof account.email === 'string' &&
    typeof account.login === 'string' &&
    account.login !== ''
  );
}

/** The one place a native failure becomes an error: by its code only, never its text. */
function nativeFailure(error: unknown): Error {
  if (error instanceof CloudError || (error as Error | null)?.name === 'AbortError') return error as Error;
  switch ((error as { code?: unknown } | null)?.code) {
    case 'cancelled':
      return abortError();
    case 'consent':
      return new CloudError('auth', 'Sign in to Google again');
    case 'offline':
      return new CloudError('offline', 'Google is unreachable');
    case 'unavailable':
      return new CloudError('other', 'Google Play services are not available on this device');
    default:
      return new CloudError('other', 'Google sign-in failed');
  }
}

async function native<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    throw nativeFailure(error);
  }
}

/**
 * Make it once per native session, as mobileGoogleSignIn does: the order of sign-ins and the checked
 * token live in this object, the session in the process. Tests make a second one only to stand for
 * the app after a restart.
 */
export function nativeGoogleSignIn(options: NativeGoogleSignInOptions): GoogleSignIn {
  const layer = options.native;
  const storage = options.storage;
  const send = options.fetch ?? ((url, init) => globalThis.fetch(url, init));

  // When storage is missing or refuses a write, the account lasts until the app closes.
  let remembered: Remembered | null = null;
  let persisted = storage !== null;
  /** The last token about.get confirmed for the connected account. */
  let checked: { value: string; account: string } | null = null;
  let generation = 0;

  function stored(): Remembered | null {
    if (!layer) return null;
    if (!persisted) return remembered;
    try {
      const text = storage!.getItem(ACCOUNT_KEY);
      const value: unknown = text ? JSON.parse(text) : null;
      return isRemembered(value) ? { id: value.id, email: value.email, login: value.login } : null;
    } catch {
      return remembered;
    }
  }

  function remember(account: Remembered | null) {
    remembered = account;
    try {
      if (account) storage?.setItem(ACCOUNT_KEY, JSON.stringify(account));
      else storage?.removeItem(ACCOUNT_KEY);
      persisted = storage !== null;
    } catch {
      persisted = false;
    }
  }

  /** Drops a token Drive refused, here and in the native cache, so the next `token` renews it. */
  async function refuse(value: string) {
    if (checked?.value === value) checked = null;
    await layer!.clearToken(value).catch(() => {});
  }

  /** Every request with a token goes through here: a 401 drops that token everywhere, whoever sent it. */
  async function sendWith(value: string, url: string, init: RequestInit): Promise<Response> {
    const headers = new Headers(init.headers);
    headers.set('Authorization', 'Bearer ' + value);
    // React Native's networking drops Authorization on a redirect to another host (OkHttp) or
    // on any redirect (iOS, which rebuilds the headers from cookies).
    const response = await send(url, { ...init, headers });
    if (response.status === 401) await refuse(value);
    return response;
  }

  /** The account `value` belongs to. Null when Drive refuses the token itself (401): it is dropped. */
  async function whoIs(value: string, signal?: AbortSignal | null): Promise<GoogleAccount | null> {
    let response: Response;
    try {
      response = await sendWith(value, ABOUT, { signal });
    } catch {
      if (signal?.aborted) throw abortError();
      throw new CloudError('offline', 'Google Drive is unreachable');
    }
    if (response.status === 401) return null;
    // A token without the Drive scope gets 403 insufficientPermissions here, which is 'auth'.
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

  /** A token for `account`, confirmed by about.get when it is new. Null when Drive refused it; it is dropped. */
  async function tokenFor(account: Remembered, signal?: AbortSignal | null): Promise<string | null> {
    const value = await native(() => layer!.token(account.login));
    if (checked?.value !== value || checked.account !== account.id) {
      const owner = await whoIs(value, signal);
      if (!owner) return null;
      if (owner.id !== account.id) throw new CloudError('auth', 'Google answered for another account');
      // Signed out or switched while waiting: this token belongs to nobody now.
      if (stored()?.id !== account.id) throw new CloudError('auth', 'Sign in to Google again');
      checked = { value, account: account.id };
    }
    return value;
  }

  return {
    available: layer !== null,

    async account() {
      const account = stored();
      return account && { id: account.id, email: account.email };
    },

    async signIn(signal) {
      if (!layer) throw new CloudError('auth', 'Google sign-in is not available in this build');
      if (signal?.aborted) throw abortError();
      const mine = ++generation;
      const stale = () => mine !== generation;
      const wanted = () => !stale() && !signal?.aborted;
      // On iOS a grant is also a GoogleSignIn session, saved in the Keychain before mael sees it.
      // An answer no longer wanted, or one without tokens, is dropped by `authorize` itself. One mael
      // rejects after that is dropped here, through the same queue, unless a newer sign-in or a
      // sign-out came meanwhile: they own the session now. GoogleSignIn holds one session, so an
      // account connected before then needs a new sign-in too. On Android there is no session.
      // Accepted: replaced while its about.get runs, and the newer sign-in then cancelled, the
      // older session stays until the next sign-in or sign-out.
      const drop = () => {
        if (!stale()) void layer.signOut().catch(() => {});
      };
      const grant = await untilAborted(native(() => layer.authorize(wanted)), signal);
      if (!grant || stale()) throw abortError();
      try {
        // Granular consent lets the user untick Drive; without it there is nothing to connect.
        if (!grant.scopes.includes(DRIVE_SCOPE)) throw new CloudError('auth', 'Google Drive access was not granted');
        const account = await untilAborted(whoIs(grant.token, signal), signal);
        // A sign-out or a newer sign-in came first; this answer belongs to nobody now.
        if (stale()) throw abortError();
        // Drive refused the new token; it is dropped, so the next sign-in gets a fresh one.
        if (!account) throw new CloudError('auth', 'Google refused the new sign-in');
        remember({ ...account, login: grant.login || account.email });
        checked = { value: grant.token, account: account.id };
        return account;
      } catch (error) {
        drop();
        throw error;
      }
    },

    async signOut() {
      generation++;
      const last = checked?.value;
      checked = null;
      // This device only: revoking would cut off the user's other devices of the same project.
      remember(null);
      if (!layer) return;
      // Forgotten above, at once. The native side follows in its own order and is not waited for:
      // on iOS it queues behind any open GoogleSignIn call, which may be a window nobody answers.
      void layer
        .signOut()
        .catch(() => {})
        .then(() => (last ? layer.clearToken(last) : undefined))
        .catch(() => {});
    },

    async fetch(url, init) {
      // A prefix check, not a parser: with the first slash right after the host, the host can only be
      // www.googleapis.com, and the URL is sent exactly as given.
      if (typeof url !== 'string' || !url.startsWith(API_ORIGIN + '/')) throw new CloudError('other', 'Not a Google API address');
      const account = stored();
      if (!account) throw new CloudError('auth', 'Sign in to Google again');
      const signal = init?.signal;
      // One renewal per request, whether about.get or the request itself is refused.
      for (let attempt = 0; ; attempt++) {
        // Signed out or switched while the last attempt ran: no token is asked for a forgotten account.
        if (stored()?.id !== account.id) throw new CloudError('auth', 'Sign in to Google again');
        const value = await untilAborted(tokenFor(account, signal), signal ?? undefined);
        if (value === null) {
          if (attempt > 0) throw new CloudError('auth', 'Sign in to Google again');
          continue;
        }
        // Expired or revoked early: sendWith dropped it; renew once. A 401 was never carried out.
        // Wrapped like tokenFor: on a 401 sendWith waits for clearToken, which on iOS may queue behind a window.
        const response = await untilAborted(sendWith(value, url, init ?? {}), signal ?? undefined);
        if (response.status !== 401 || attempt > 0) return response;
      }
    },
  };
}

/**
 * The local module modules/mael-google-auth, as React Native sees it. Expo checks no return type,
 * so `authorize` and `token` give `unknown`: both resolve the same grant, read by `grantOf` only.
 */
export type GoogleAuthModule = {
  authorize(scope: string): Promise<unknown>;
  token(scope: string, account: string): Promise<unknown>;
  clearToken(token: string): Promise<void>;
};

/** The one place a value from the Android module is read: `{ token, scopes, account }`, or 'failed'. */
function grantOf(value: unknown): NativeGrant {
  const { token, scopes, account } = (value ?? {}) as { token?: unknown; scopes?: unknown; account?: unknown };
  const valid =
    typeof token === 'string' &&
    token !== '' &&
    Array.isArray(scopes) &&
    scopes.every((scope) => typeof scope === 'string') &&
    (account === null || account === undefined || typeof account === 'string');
  if (!valid) throw { code: 'failed' };
  return { token, scopes, login: account || null };
}

export function androidGoogle(module: GoogleAuthModule): NativeGoogle {
  return {
    authorize: async (wanted) => (wanted() ? grantOf(await module.authorize(DRIVE_SCOPE)) : null),
    token: async (login) => grantOf(await module.token(DRIVE_SCOPE, login)).token,
    clearToken: (token) => module.clearToken(token),
    // Play services keep the grant, which stays, and their own short-lived token cache. Sign-out
    // drops the token mael last checked; one it never held after a restart stays there until it
    // expires. Nothing asks for it once the account is forgotten, and a new sign-in is checked.
    signOut: async () => {},
  };
}

export type NitroSignIn = Pick<
  typeof GoogleOneTapSignIn,
  'configure' | 'signIn' | 'presentExplicitSignIn' | 'getCurrentUser' | 'getTokens' | 'clearCachedAccessToken' | 'signOut'
>;

/** Nitro's error codes, as its `statusCodes`, read back to ours. */
function nitroFailure(error: unknown, renewing: boolean): unknown {
  const { code, message } = (error ?? {}) as { code?: unknown; message?: unknown };
  if (code === 'SIGN_IN_CANCELLED') return { code: 'cancelled' };
  if (code === 'SIGN_IN_REQUIRED') return { code: 'consent' };
  if (renewing && code === 'ONE_TAP_START_FAILED') {
    // AppAuth puts the OAuth error first in its description; invalid_grant is RFC 6749's code for
    // a refresh token that was revoked or expired. Anything else while renewing is the network.
    return { code: typeof message === 'string' && /\binvalid_grant\b/.test(message) ? 'consent' : 'offline' };
  }
  return { code: 'failed' };
}

// GoogleSignIn is one per process and keeps one pending operation: a second call replaces the first
// one's completion, which then never settles (GIDSignIn.m, `_currentOptions`). So every call into
// it, from any instance, waits for the one before, a sign-out after a sign-in included.
let googleSignInTail: Promise<unknown> = Promise.resolve();
function inGoogleSignInQueue<T>(run: () => Promise<T>): Promise<T> {
  const result = googleSignInTail.then(run);
  googleSignInTail = result.catch(() => {});
  return result;
}

/**
 * iOS only: on Android nitro's signIn opens Credential Manager and its getTokens may show consent.
 * `load` is called on first use, never before, so a build without a client id never touches it.
 */
export function iosGoogle(load: () => Promise<NitroSignIn>, ids: { ios: string; web: string }): NativeGoogle {
  let nitro: NitroSignIn | null = null;
  const ready = async () => {
    if (!nitro) {
      const module = await load();
      // serverClientID only sets the ID token's audience, which mael does not use.
      module.configure({ webClientId: ids.web || ids.ios, iosClientId: ids.ios, scopes: [DRIVE_SCOPE] });
      nitro = module;
    }
    return nitro;
  };
  const call = <T>(renewing: boolean, run: (nitro: NitroSignIn) => Promise<T>): Promise<T> =>
    inGoogleSignInQueue(async () => {
      try {
        return await run(await ready());
      } catch (error) {
        throw nitroFailure(error, renewing);
      }
    });
  return {
    authorize: (wanted) =>
      call(false, async (nitro) => {
        // Waited behind another call: the caller may have given up meanwhile; then no window.
        if (!wanted()) return null;
        const response = await nitro.presentExplicitSignIn();
        if (response.type === 'cancelled') return null;
        if (response.type !== 'success' || !response.data) throw { code: 'failed' };
        // The answer saved a session. Not wanted any more, or without tokens, it goes here, in this
        // slot of the queue: before any newer sign-in's window, so a newer session is never touched.
        let tokens: { accessToken: string };
        try {
          tokens = await nitro.getTokens();
          // Checked after the last wait of this slot: only then is the answer kept.
          if (!wanted()) throw abortError();
        } catch (error) {
          await nitro.signOut().catch(() => {});
          if ((error as Error).name === 'AbortError') return null;
          throw error;
        }
        return { token: tokens.accessToken, scopes: response.data.scopes, login: response.data.user.email };
      }),
    token: () =>
      call(true, async (nitro) => {
        // On iOS signIn only restores the session from the Keychain; it shows nothing.
        if (!nitro.getCurrentUser()) {
          const restored = await nitro.signIn();
          if (restored.type !== 'success') throw { code: 'SIGN_IN_REQUIRED' };
        }
        return (await nitro.getTokens()).accessToken;
      }),
    clearToken: (token) => call(false, (nitro) => nitro.clearCachedAccessToken(token)),
    signOut: () => call(false, (nitro) => nitro.signOut()),
  };
}
