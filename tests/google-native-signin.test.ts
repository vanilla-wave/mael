// Phone Google sign-in, through nativeGoogleSignIn and both platform adapters, against fakes of
// Play services' AuthorizationClient (as the local module exposes it), of nitro's GoogleSignIn on
// iOS, and of Drive about.get.
// https://developer.android.com/identity/authorization
// https://developers.google.com/identity/sign-in/ios/reference
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { CloudError } from '../src/sync/provider';
import { DRIVE_SCOPE } from '../src/sync/google/drive';
import {
  androidGoogle,
  iosGoogle,
  nativeGoogleSignIn,
  type GoogleAuthModule,
  type NativeGoogle,
  type NitroSignIn,
} from '../src/sync/google/nativeSignIn';

const ALICE = { id: '0123alice', email: 'alice@example.com' };
const BOB = { id: '0456bob', email: 'bob@example.com' };
const FILES = 'https://www.googleapis.com/drive/v3/files/abc';

const isKind = (kind: CloudError['kind']) => (e: unknown) => e instanceof CloudError && e.kind === kind;
const isAbort = (e: unknown) => e instanceof Error && e.name === 'AbortError';
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const coded = (code: string) => Object.assign(new Error(`failed (${code})`), { code });

/** Drive: knows which account each token belongs to; revoked tokens get 401. */
class FakeDrive {
  owners = new Map<string, typeof ALICE>();
  revoked = new Set<string>();
  /** Tokens that lack the Drive scope. */
  narrow = new Set<string>();
  offline = false;
  refuseAll = false;
  /** While set, requests wait for it, as a slow network would. */
  hold: Promise<void> | null = null;
  sent: { url: string; authorization: string | null; body?: BodyInit | null }[] = [];

  fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    if (this.hold) await this.hold;
    const url = String(input);
    const authorization = new Headers(init?.headers).get('authorization');
    this.sent.push({ url, authorization, body: init?.body });
    if (this.offline) throw new TypeError('Network request failed');
    const token = authorization?.replace('Bearer ', '') ?? '';
    const owner = this.owners.get(token);
    if (!owner || this.revoked.has(token) || this.refuseAll) return Response.json({ error: { code: 401, errors: [{ reason: 'authError' }] } }, { status: 401 });
    if (this.narrow.has(token)) {
      return Response.json({ error: { code: 403, errors: [{ reason: 'insufficientPermissions' }] } }, { status: 403 });
    }
    if (url.startsWith('https://www.googleapis.com/drive/v3/about?')) {
      assert.match(decodeURIComponent(url), /fields=user\(permissionId,emailAddress\)/);
      return Response.json({ user: { permissionId: owner.id, emailAddress: owner.email } });
    }
    return Response.json({ ok: true });
  };

  tokens() {
    return [...this.owners.keys()];
  }
}

/**
 * Play services as the local module exposes them: `authorize` and `token` both resolve the grant
 * map MaelGoogleAuthModule.grant builds. `choose` plays the user at the consent window; a silent
 * `token` never opens one: it answers for the named account or rejects with 'consent'.
 */
class FakePlayServices implements GoogleAuthModule {
  windows = 0;
  revocations = 0;
  granted = new Set<string>();
  cached = new Map<string, string>();
  cleared: string[] = [];
  offline = false;
  missing = false;
  /** Set to answer every silent request with this account's token, as a broken layer would. */
  impostor: typeof ALICE | null = null;
  private counter = 0;
  private answer: ((choice: { account: typeof ALICE; scopes?: string[] } | 'cancel') => void) | null = null;

  constructor(private drive: FakeDrive) {}

  private issue(account: typeof ALICE): string {
    const token = `ya29.${account.id}-${++this.counter}`;
    this.drive.owners.set(token, account);
    this.cached.set(account.email, token);
    return token;
  }

  /** What Kotlin's grant() resolves, for authorize and token alike. */
  private grant(token: string, account: string, scopes = [DRIVE_SCOPE]) {
    return { token, scopes, account };
  }

  authorize(scope: string) {
    assert.equal(scope, DRIVE_SCOPE);
    if (this.missing) return Promise.reject(coded('unavailable'));
    this.windows++;
    return new Promise<unknown>((resolve, reject) => {
      this.answer = (choice) => {
        if (choice === 'cancel') return reject(coded('cancelled'));
        const scopes = choice.scopes ?? [DRIVE_SCOPE];
        if (scopes.includes(DRIVE_SCOPE)) this.granted.add(choice.account.email);
        resolve(this.grant(this.issue(choice.account), choice.account.email, scopes));
      };
    });
  }

  choose(choice: { account: typeof ALICE; scopes?: string[] } | 'cancel') {
    this.answer!(choice);
  }

  tokenCalls = 0;
  async token(scope: string, account: string) {
    this.tokenCalls++;
    assert.equal(scope, DRIVE_SCOPE);
    if (this.missing) throw coded('unavailable');
    if (this.offline) throw coded('offline');
    if (this.impostor) return this.grant(this.issue(this.impostor), this.impostor.email);
    if (!this.granted.has(account)) throw coded('consent');
    const cached = this.cached.get(account);
    if (cached && !this.cleared.includes(cached)) return this.grant(cached, account);
    return this.grant(this.issue([ALICE, BOB].find((a) => a.email === account)!), account);
  }

  async clearToken(token: string) {
    this.cleared.push(token);
  }

  /** Not part of the module: kept to prove nothing revokes. */
  revoke() {
    this.revocations++;
  }
}

class MemoryStorage {
  map = new Map<string, string>();
  getItem(key: string) {
    return this.map.get(key) ?? null;
  }
  setItem(key: string, value: string) {
    this.map.set(key, value);
  }
  removeItem(key: string) {
    this.map.delete(key);
  }
}

function android() {
  const drive = new FakeDrive();
  const play = new FakePlayServices(drive);
  const storage = new MemoryStorage();
  const signIn = nativeGoogleSignIn({ native: androidGoogle(play), storage, fetch: drive.fetch });
  return { drive, play, storage, signIn };
}

async function connect(env: ReturnType<typeof android>, account = ALICE, scopes?: string[]) {
  const signing = env.signIn.signIn();
  await tick();
  env.play.choose({ account, scopes });
  return signing;
}

/** Every error message and stored value, so a test can check that no token is in any. */
function leaks(env: { drive: FakeDrive; storage: MemoryStorage }, errors: unknown[]) {
  const text = [...env.storage.map.values(), ...errors.map((e) => `${(e as Error).message} ${JSON.stringify(e)}`)].join('\n');
  return env.drive.tokens().filter((token) => text.includes(token));
}

test('without a native layer it is unavailable and touches nothing', async () => {
  const drive = new FakeDrive();
  const storage = new MemoryStorage();
  storage.setItem('mael:google-account', JSON.stringify({ ...ALICE, login: ALICE.email }));
  const signIn = nativeGoogleSignIn({ native: null, storage, fetch: drive.fetch });
  assert.equal(signIn.available, false);
  assert.equal(await signIn.account(), null);
  await assert.rejects(signIn.signIn(), isKind('auth'));
  await assert.rejects(signIn.fetch(FILES), isKind('auth'));
  await signIn.signOut();
  assert.deepEqual(drive.sent, []);
});

test('iOS loads the native module on the first sign-in, not when the app opens', async () => {
  let loads = 0;
  const layer = iosGoogle(async () => {
    loads++;
    throw new Error('no native module');
  }, { ios: 'ios.apps.googleusercontent.com', web: '' });
  const signIn = nativeGoogleSignIn({ native: layer, storage: new MemoryStorage(), fetch: new FakeDrive().fetch });
  assert.equal(signIn.available, true);
  assert.equal(await signIn.account(), null);
  await assert.rejects(signIn.fetch(FILES), isKind('auth'));
  assert.equal(loads, 0);
  await assert.rejects(signIn.signIn(), isKind('other'));
  assert.equal(loads, 1);
});

test('signing in lets the user pick an account, learns it from Drive and remembers no token', async () => {
  const env = android();
  assert.equal(await env.signIn.account(), null);
  assert.deepEqual(await connect(env, BOB), BOB);
  assert.deepEqual(await env.signIn.account(), BOB);
  const [about] = env.drive.sent;
  assert.match(about.url, /^https:\/\/www\.googleapis\.com\/drive\/v3\/about\?/);
  const response = await env.signIn.fetch(FILES, { method: 'DELETE' });
  assert.equal(response.status, 200);
  // Sent as given: no slash added, the token from the sign-in, no second about.get for it.
  assert.equal(env.drive.sent.length, 2);
  assert.equal(env.drive.sent[1].url, FILES);
  assert.equal(env.drive.sent[1].authorization, about.authorization);
  assert.deepEqual(leaks(env, []), []);
  // A new instance, as after a restart, knows the account without any request.
  const again = nativeGoogleSignIn({ native: androidGoogle(env.play), storage: env.storage, fetch: env.drive.fetch });
  assert.deepEqual(await again.account(), BOB);
  assert.equal(env.drive.sent.length, 2);
});

test('the token goes to www.googleapis.com only', async () => {
  const env = android();
  await connect(env);
  const before = env.drive.sent.length;
  for (const url of [
    'http://www.googleapis.com/drive/v3/files',
    'https://www.googleapis.com.evil.example/drive',
    'https://www.googleapis.com@evil.example/drive',
    'https://evil.example/https://www.googleapis.com/',
    'https://www.googleapis.com:443/drive',
    'https://www.googleapis.com\\@evil.example/',
    ' https://www.googleapis.com/drive',
    'https://oauth2.googleapis.com/revoke',
  ]) {
    await assert.rejects(env.signIn.fetch(url), isKind('other'), url);
  }
  assert.equal(env.drive.sent.length, before);
});

test('renewal is silent and names the connected account', async () => {
  const env = android();
  await connect(env, ALICE);
  const windows = env.play.windows;
  // Play services renewed the token: it is checked with about.get once, then used.
  env.play.cached.set(ALICE.email, 'stale');
  env.play.cleared.push('stale');
  await env.signIn.fetch(FILES);
  await env.signIn.fetch(FILES);
  const urls = env.drive.sent.map((s) => s.url.split('?')[0]);
  assert.deepEqual(urls, ['https://www.googleapis.com/drive/v3/about', 'https://www.googleapis.com/drive/v3/about', FILES, FILES]);
  // The grant is gone: renewal would need consent, so 'auth', and no window.
  env.play.granted.clear();
  env.play.cleared.push(...env.play.cached.values());
  await assert.rejects(env.signIn.fetch(FILES), isKind('auth'));
  assert.equal(env.play.windows, windows);
});

test('another account never answers for the connected one', async () => {
  const env = android();
  await connect(env, ALICE);
  env.play.cleared.push(...env.play.cached.values());
  env.play.impostor = BOB;
  const before = env.drive.sent.length;
  await assert.rejects(env.signIn.fetch(FILES), isKind('auth'));
  // Only the about.get that caught it; the Drive request never left with Bob's token.
  assert.deepEqual(env.drive.sent.slice(before).map((s) => s.url.split('?')[0]), ['https://www.googleapis.com/drive/v3/about']);
  assert.deepEqual(await env.signIn.account(), ALICE);
});

test('a refused token is dropped and renewed once', async () => {
  const env = android();
  await connect(env, ALICE);
  const first = env.drive.tokens()[0];
  env.drive.revoked.add(first);
  assert.equal((await env.signIn.fetch(FILES, { method: 'POST', body: new Uint8Array([1, 2, 3]) })).status, 200);
  assert.deepEqual(env.play.cleared, [first]);
  const last = env.drive.sent.at(-1)!;
  assert.deepEqual(last.body, new Uint8Array([1, 2, 3]));
  assert.notEqual(last.authorization, 'Bearer ' + first);
  // Google refuses every token now: one renewal, then 'auth', with no third attempt.
  env.drive.refuseAll = true;
  const before = env.drive.sent.length;
  await assert.rejects(env.signIn.fetch(FILES), isKind('auth'));
  assert.equal(env.drive.sent.length - before, 2);
  // The last refused token is dropped too, so the next request starts with a fresh one.
  const lastRefused = env.drive.sent.at(-1)!.authorization!.replace('Bearer ', '');
  assert.ok(env.play.cleared.includes(lastRefused));
});

test('after a restart, a cached token Drive refuses at about.get is dropped and renewed once', async () => {
  const env = android();
  await connect(env, ALICE);
  const first = env.drive.tokens()[0];
  env.drive.revoked.add(first);
  const restarted = nativeGoogleSignIn({ native: androidGoogle(env.play), storage: env.storage, fetch: env.drive.fetch });
  assert.equal((await restarted.fetch(FILES)).status, 200);
  assert.deepEqual(env.play.cleared, [first]);
  assert.notEqual(env.drive.sent.at(-1)!.authorization, 'Bearer ' + first);
  // Every token refused: one renewal, then 'auth', and the request itself never leaves.
  env.drive.refuseAll = true;
  const again = nativeGoogleSignIn({ native: androidGoogle(env.play), storage: env.storage, fetch: env.drive.fetch });
  const before = env.drive.sent.length;
  await assert.rejects(again.fetch(FILES), isKind('auth'));
  assert.deepEqual(env.drive.sent.slice(before).map((s) => s.url.split('?')[0]), [
    'https://www.googleapis.com/drive/v3/about',
    'https://www.googleapis.com/drive/v3/about',
  ]);
});

test('a value from the Android module that is not a grant is a failure and is never sent', async () => {
  const drive = new FakeDrive();
  const storage = new MemoryStorage();
  storage.setItem('mael:google-account', JSON.stringify({ ...ALICE, login: ALICE.email }));
  const values: unknown[] = [
    'ya29.bare-string',
    null,
    {},
    { token: '', scopes: [DRIVE_SCOPE], account: null },
    { token: 'ya29.x', scopes: DRIVE_SCOPE, account: null },
    { token: 'ya29.x', scopes: [DRIVE_SCOPE], account: 7 },
  ];
  for (const value of values) {
    const module: GoogleAuthModule = { authorize: async () => value, token: async () => value, clearToken: async () => {} };
    const signIn = nativeGoogleSignIn({ native: androidGoogle(module), storage, fetch: drive.fetch });
    await assert.rejects(signIn.signIn(), isKind('other'), JSON.stringify(value));
    await assert.rejects(signIn.fetch(FILES), isKind('other'), JSON.stringify(value));
  }
  assert.deepEqual(drive.sent, []);
});

test('no network is offline, no Play services is a clear other', async () => {
  const env = android();
  await connect(env, ALICE);
  env.play.cleared.push(...env.play.cached.values());
  env.play.offline = true;
  const offline = await env.signIn.fetch(FILES).catch((e) => e);
  assert.ok(isKind('offline')(offline));
  env.play.offline = false;
  env.drive.offline = true;
  await assert.rejects(env.signIn.fetch(FILES), isKind('offline'));

  const bare = android();
  bare.play.missing = true;
  const error = await bare.signIn.signIn().catch((e) => e);
  assert.ok(isKind('other')(error));
  assert.match(error.message, /Play services/);
  assert.deepEqual(leaks(env, [offline, error]), []);
});

test('closing the window or aborting is an AbortError and connects nothing', async () => {
  const env = android();
  const closed = env.signIn.signIn();
  await tick();
  env.play.choose('cancel');
  await assert.rejects(closed, isAbort);

  const controller = new AbortController();
  const aborted = env.signIn.signIn(controller.signal);
  await tick();
  controller.abort();
  await assert.rejects(aborted, isAbort);
  // The window answers late; nobody listens any more.
  env.play.choose({ account: ALICE });
  await tick();
  assert.equal(await env.signIn.account(), null);
  await assert.rejects(env.signIn.signIn(AbortSignal.abort()), isAbort);
});

test('a sign-out while a refused request was out asks no token for the forgotten account', async () => {
  const env = android();
  await connect(env, ALICE);
  env.drive.revoked.add(env.drive.tokens()[0]);
  let release!: () => void;
  env.drive.hold = new Promise<void>((resolve) => (release = resolve));
  const request = env.signIn.fetch(FILES);
  await tick();
  await env.signIn.signOut();
  const calls = env.play.tokenCalls;
  env.drive.hold = null;
  release();
  await assert.rejects(request, isKind('auth'));
  assert.equal(env.play.tokenCalls, calls);
});

test('a new grant Drive refuses at sign-in is dropped, so the next sign-in gets a fresh token', async () => {
  const env = android();
  env.drive.revoked.add(`ya29.${ALICE.id}-1`);
  await assert.rejects(connect(env, ALICE), isKind('auth'));
  assert.deepEqual(env.play.cleared, [`ya29.${ALICE.id}-1`]);
  assert.equal(await env.signIn.account(), null);
});

test('partial consent is auth and connects nothing', async () => {
  const env = android();
  await assert.rejects(connect(env, ALICE, ['openid', 'email']), isKind('auth'));
  assert.equal(await env.signIn.account(), null);
  // A token that claims Drive but lacks it is caught by about.get.
  const narrow = android();
  const signing = narrow.signIn.signIn();
  await tick();
  narrow.drive.narrow.add(`ya29.${ALICE.id}-1`);
  narrow.play.choose({ account: ALICE });
  await assert.rejects(signing, isKind('auth'));
  assert.equal(await narrow.signIn.account(), null);
});

test('signing out forgets locally, never revokes, and the next sign-in may pick another account', async () => {
  const env = android();
  await connect(env, ALICE);
  const token = env.drive.tokens()[0];
  await env.signIn.signOut();
  assert.equal(await env.signIn.account(), null);
  assert.equal(env.storage.map.size, 0);
  // The native side follows sign-out without being waited for.
  await tick();
  assert.deepEqual(env.play.cleared, [token]);
  assert.equal(env.play.revocations, 0);
  const before = env.drive.sent.length;
  await assert.rejects(env.signIn.fetch(FILES), isKind('auth'));
  assert.equal(env.drive.sent.length, before);

  assert.deepEqual(await connect(env, BOB), BOB);
  await env.signIn.fetch(FILES);
  assert.equal(env.drive.owners.get(env.drive.sent.at(-1)!.authorization!.replace('Bearer ', ''))?.id, BOB.id);
});

test('a sign-out during sign-in wins', async () => {
  const env = android();
  const signing = env.signIn.signIn();
  await tick();
  await env.signIn.signOut();
  env.play.choose({ account: ALICE });
  await assert.rejects(signing, isAbort);
  assert.equal(await env.signIn.account(), null);
});

/** GoogleSignIn on iOS as nitro exposes it: the Keychain keeps the session; refresh goes through AppAuth. */
class FakeNitro implements NitroSignIn {
  configured: unknown[] = [];
  current: { email: string } | null = null;
  keychain: { account: typeof ALICE; scopes: string[] } | null = null;
  windows = 0;
  refresh: 'ok' | 'offline' | 'revoked' = 'ok';
  revocations = 0;
  private counter = 0;
  private answer: ((choice: { account: typeof ALICE; scopes?: string[] } | 'cancel') => void) | null = null;

  constructor(private drive: FakeDrive) {}

  private issue(account: typeof ALICE) {
    const token = `ya29.ios-${account.id}-${++this.counter}`;
    this.drive.owners.set(token, account);
    return token;
  }
  private success(account: typeof ALICE, scopes: string[]) {
    const user = { id: 'sub-' + account.id, email: account.email, name: null, givenName: null, familyName: null, photo: null };
    return { type: 'success' as const, data: { user, scopes, idToken: 'id-token', serverAuthCode: null } };
  }

  configure = (params: unknown) => void this.configured.push(params);
  presentExplicitSignIn = () => {
    this.windows++;
    return new Promise<any>((resolve) => {
      this.answer = (choice) => {
        if (choice === 'cancel') return resolve({ type: 'cancelled', data: null });
        const scopes = choice.scopes ?? ['openid', 'email', 'profile', DRIVE_SCOPE];
        this.keychain = { account: choice.account, scopes };
        this.current = { email: choice.account.email };
        resolve(this.success(choice.account, scopes));
      };
    });
  };
  choose(choice: { account: typeof ALICE; scopes?: string[] } | 'cancel') {
    const answer = this.answer!;
    this.answer = null;
    answer(choice);
  }
  /** After each test: GoogleSignIn's queue is one per process, so nothing may stay open in it. */
  close() {
    if (this.answer) this.choose('cancel');
    this.hold = null;
    this.release?.();
  }
  release: (() => void) | null = null;
  restores = 0;
  /** GIDSignIn's `_currentOptions`: a second operation replaces the first one's completion. */
  private pending: ((value: any) => void) | null = null;
  private occupy<T>(settle: (resolve: (value: T) => void) => void): Promise<T> {
    return new Promise<T>((resolve) => {
      this.pending = resolve;
      setTimeout(() => settle((value) => {
        const completion = this.pending;
        this.pending = null;
        completion?.(value);
      }), 1);
    });
  }
  /** On iOS only a restore from the Keychain. */
  signIn = (): Promise<any> => {
    this.restores++;
    return this.occupy((resolve) => {
      if (!this.keychain) return resolve({ type: 'noSavedCredentialFound', data: null });
      this.current = { email: this.keychain.account.email };
      resolve(this.success(this.keychain.account, this.keychain.scopes));
    });
  };
  getCurrentUser = (): any => (this.current && this.keychain ? this.success(this.keychain.account, this.keychain.scopes).data : null);
  /** While set, token requests wait for it, as a slow refresh would. */
  hold: Promise<void> | null = null;
  getTokens = async () => {
    if (this.hold) await this.hold;
    if (!this.current) throw Object.assign(new Error('No signed-in Google user.'), { code: 'SIGN_IN_REQUIRED' });
    if (this.refresh === 'offline') throw Object.assign(new Error('The Internet connection appears to be offline.'), { code: 'ONE_TAP_START_FAILED' });
    if (this.refresh === 'revoked') {
      throw Object.assign(new Error('invalid_grant: Token has been expired or revoked.'), { code: 'ONE_TAP_START_FAILED' });
    }
    return { idToken: 'id-token', accessToken: this.issue(this.keychain!.account) };
  };
  clearCachedAccessToken = async () => {};
  signOut = async () => {
    this.current = null;
    this.keychain = null;
  };
  /** Not used by the implementation: kept to prove nothing revokes. */
  revokeAccess = async () => void this.revocations++;
}

const nitros: FakeNitro[] = [];
afterEach(() => {
  for (const nitro of nitros.splice(0)) nitro.close();
});

function ios() {
  const drive = new FakeDrive();
  const nitro = new FakeNitro(drive);
  nitros.push(nitro);
  const storage = new MemoryStorage();
  const make = () => nativeGoogleSignIn({ native: iosGoogle(async () => nitro, { ios: 'ios-1.apps.googleusercontent.com', web: '' }), storage, fetch: drive.fetch });
  return { drive, nitro, storage, make, signIn: make() };
}

test('iOS signs in with Drive, restores the session silently after a restart and maps renewal failures', async () => {
  const env = ios();
  const signing = env.signIn.signIn();
  await tick();
  env.nitro.choose({ account: ALICE });
  assert.deepEqual(await signing, ALICE);
  assert.deepEqual(env.nitro.configured, [
    { webClientId: 'ios-1.apps.googleusercontent.com', iosClientId: 'ios-1.apps.googleusercontent.com', scopes: [DRIVE_SCOPE] },
  ]);
  // A restart: GoogleSignIn has no current user until it restores it from the Keychain.
  env.nitro.current = null;
  const restarted = env.make();
  assert.equal((await restarted.fetch(FILES)).status, 200);
  assert.equal(env.nitro.windows, 1);

  env.nitro.refresh = 'offline';
  const offline = await restarted.fetch(FILES).catch((e) => e);
  assert.ok(isKind('offline')(offline));
  env.nitro.refresh = 'revoked';
  const revoked = await restarted.fetch(FILES).catch((e) => e);
  assert.ok(isKind('auth')(revoked));
  assert.equal(env.nitro.windows, 1);
  assert.deepEqual(leaks(env, [offline, revoked]), []);
});

// Without one queue into GoogleSignIn a lost completion never settles: the timeout turns that into a failure.
test('iOS: requests at once after a restart restore the session once and all settle', { timeout: 2000 }, async () => {
  const env = ios();
  const signing = env.signIn.signIn();
  await tick();
  env.nitro.choose({ account: ALICE });
  await signing;
  env.nitro.current = null;
  const restarted = env.make();
  const responses = await Promise.all([restarted.fetch(FILES), restarted.fetch(FILES), restarted.fetch(FILES), restarted.fetch(FILES)]);
  assert.deepEqual(responses.map((r) => r.status), [200, 200, 200, 200]);
  assert.equal(env.nitro.restores, 1);
});

test('iOS: a sign-in waiting behind another call opens no window once aborted, signed out or replaced', { timeout: 2000 }, async () => {
  const env = ios();
  env.storage.setItem('mael:google-account', JSON.stringify({ ...ALICE, login: ALICE.email }));
  env.nitro.keychain = { account: ALICE, scopes: [DRIVE_SCOPE] };
  const busy = () => {
    let release!: () => void;
    env.nitro.hold = new Promise<void>((resolve) => (release = env.nitro.release = resolve));
    const request = env.signIn.fetch(FILES);
    return async () => {
      env.nitro.hold = null;
      release();
      // Signed out meanwhile, the waiting request is 'auth'; only its order matters here.
      await request.catch(() => {});
    };
  };

  let free = busy();
  const controller = new AbortController();
  const aborted = env.signIn.signIn(controller.signal);
  controller.abort();
  await assert.rejects(aborted, isAbort);
  await free();
  await tick();
  assert.equal(env.nitro.windows, 0);

  free = busy();
  const signedOut = env.signIn.signIn().catch((e) => e);
  await env.signIn.signOut();
  await free();
  assert.ok(isAbort(await signedOut));
  assert.equal(env.nitro.windows, 0);

  env.storage.setItem('mael:google-account', JSON.stringify({ ...ALICE, login: ALICE.email }));
  env.nitro.keychain = { account: ALICE, scopes: [DRIVE_SCOPE] };
  free = busy();
  const replaced = env.signIn.signIn().catch((e) => e);
  const newer = env.signIn.signIn();
  await free();
  assert.ok(isAbort(await replaced));
  await tick();
  assert.equal(env.nitro.windows, 1);
  env.nitro.choose({ account: BOB });
  assert.deepEqual(await newer, BOB);
});

async function iosConnected(account = ALICE) {
  const env = ios();
  const signing = env.signIn.signIn();
  await tick();
  env.nitro.choose({ account });
  await signing;
  return env;
}

test('iOS: a switch mael rejects leaves no session behind; the account before needs a new sign-in', { timeout: 2000 }, async () => {
  // Drive unticked for Bob while Alice is connected.
  const env = await iosConnected(ALICE);
  const unticked = env.signIn.signIn();
  await tick();
  env.nitro.choose({ account: BOB, scopes: ['openid', 'email', 'profile'] });
  await assert.rejects(unticked, isKind('auth'));
  await tick();
  assert.equal(env.nitro.keychain, null);
  assert.deepEqual(await env.signIn.account(), ALICE);
  await assert.rejects(env.signIn.fetch(FILES), isKind('auth'));
  assert.equal(env.nitro.windows, 2);

  // about.get fails for a first sign-in.
  const fresh = ios();
  fresh.drive.offline = true;
  const offline = fresh.signIn.signIn();
  await tick();
  fresh.nitro.choose({ account: BOB });
  await assert.rejects(offline, isKind('offline'));
  await tick();
  assert.equal(fresh.nitro.keychain, null);
  assert.equal(await fresh.signIn.account(), null);
});

test('iOS: an aborted sign-in whose window still answers keeps no session', { timeout: 2000 }, async () => {
  const env = ios();
  const controller = new AbortController();
  const signing = env.signIn.signIn(controller.signal);
  await tick();
  controller.abort();
  await assert.rejects(signing, isAbort);
  env.nitro.choose({ account: ALICE });
  await tick();
  await tick();
  assert.equal(env.nitro.keychain, null);
  assert.equal(await env.signIn.account(), null);
});

test('iOS: a window that answers without tokens leaves no session', { timeout: 2000 }, async () => {
  const env = ios();
  env.nitro.refresh = 'offline';
  const signing = env.signIn.signIn();
  await tick();
  env.nitro.choose({ account: BOB });
  await assert.rejects(signing, isKind('other'));
  assert.equal(env.nitro.keychain, null);
  assert.equal(await env.signIn.account(), null);
});

test('iOS: a replaced sign-in whose window answers, then a newer one cancelled, leaves no session', { timeout: 2000 }, async () => {
  const env = ios();
  const older = env.signIn.signIn().catch((e) => e);
  await tick();
  const newer = env.signIn.signIn().catch((e) => e);
  env.nitro.choose({ account: ALICE });
  assert.ok(isAbort(await older));
  await tick();
  env.nitro.choose('cancel');
  assert.ok(isAbort(await newer));
  assert.equal(env.nitro.keychain, null);
  assert.equal(await env.signIn.account(), null);
});

test('iOS: a sign-in aborted or replaced while its tokens are fetched leaves no session', { timeout: 2000 }, async () => {
  for (const giveUp of ['abort', 'replace'] as const) {
    const env = ios();
    const controller = new AbortController();
    let release!: () => void;
    env.nitro.hold = new Promise<void>((resolve) => (release = env.nitro.release = resolve));
    const signing = env.signIn.signIn(controller.signal).catch((e) => e);
    await tick();
    env.nitro.choose({ account: ALICE });
    await tick();
    // The window answered; its tokens are still on the way.
    let newer: Promise<unknown> | null = null;
    if (giveUp === 'abort') controller.abort();
    else newer = env.signIn.signIn().catch((e) => e);
    env.nitro.hold = null;
    release();
    assert.ok(isAbort(await signing), giveUp);
    await tick();
    if (newer) {
      env.nitro.choose('cancel');
      assert.ok(isAbort(await newer));
    }
    assert.equal(env.nitro.keychain, null, giveUp);
    assert.equal(await env.signIn.account(), null, giveUp);
  }
});

test('iOS: an aborted request settles while its 401 clean-up waits behind a window', { timeout: 2000 }, async () => {
  const env = await iosConnected();
  // The token checked at sign-in comes back from the cache, so the request itself gets the 401.
  const [cached] = env.drive.tokens();
  env.nitro.getTokens = async () => ({ idToken: 'id-token', accessToken: cached });
  env.drive.refuseAll = true;
  const controller = new AbortController();
  let release!: () => void;
  env.drive.hold = new Promise<void>((resolve) => (release = resolve));
  const request = env.signIn.fetch(FILES, { signal: controller.signal }).catch((e) => e);
  await tick();
  // A window opens and holds the queue; the 401 then waits for clearToken behind it.
  const picker = env.signIn.signIn().catch((e) => e);
  await tick();
  env.drive.hold = null;
  release();
  await tick();
  controller.abort();
  assert.ok(isAbort(await request));
  env.nitro.choose('cancel');
  await picker;
});

test('iOS: an older sign-in that fails after a newer one connected leaves the newer session', { timeout: 2000 }, async () => {
  const env = ios();
  let release!: () => void;
  env.drive.hold = new Promise<void>((resolve) => (release = resolve));
  const older = env.signIn.signIn().catch((e) => e);
  await tick();
  env.nitro.choose({ account: ALICE });
  await tick();
  const newer = env.signIn.signIn();
  await tick();
  env.nitro.choose({ account: BOB });
  await tick();
  // Both wait for about.get; Drive refuses the older one's token.
  const [aliceToken] = env.drive.tokens();
  env.drive.revoked.add(aliceToken);
  env.drive.hold = null;
  release();
  assert.ok(isAbort(await older));
  assert.deepEqual(await newer, BOB);
  await tick();
  assert.equal(env.nitro.keychain?.account, BOB);
  assert.deepEqual(await env.signIn.account(), BOB);
});

test('iOS: sign-out forgets at once and does not hang behind a window nobody answers', { timeout: 2000 }, async () => {
  const env = ios();
  const signing = env.signIn.signIn();
  await tick();
  env.nitro.choose({ account: ALICE });
  await signing;
  const open = env.signIn.signIn();
  await tick();
  assert.equal(env.nitro.windows, 2);
  // The window stays open; sign-out still returns and the account is gone.
  await env.signIn.signOut();
  assert.equal(await env.signIn.account(), null);
  await assert.rejects(env.signIn.fetch(FILES), isKind('auth'));
  // Once the window closes, the queued native sign-out runs after it.
  env.nitro.choose({ account: ALICE });
  await assert.rejects(open, isAbort);
  await tick();
  assert.equal(env.nitro.keychain, null);
});

test('iOS: cancel is AbortError, partial consent is auth, sign-out never revokes', async () => {
  const env = ios();
  const cancelled = env.signIn.signIn();
  await tick();
  env.nitro.choose('cancel');
  await assert.rejects(cancelled, isAbort);

  const partial = env.signIn.signIn();
  await tick();
  env.nitro.choose({ account: ALICE, scopes: ['openid', 'email', 'profile'] });
  await assert.rejects(partial, isKind('auth'));
  assert.equal(await env.signIn.account(), null);

  const signing = env.signIn.signIn();
  await tick();
  env.nitro.choose({ account: ALICE });
  await signing;
  await env.signIn.signOut();
  await tick();
  assert.equal(env.nitro.keychain, null);
  assert.equal(env.nitro.revocations, 0);
  await assert.rejects(env.signIn.fetch(FILES), isKind('auth'));
});

test('iOS: a Keychain session of another account never answers for the remembered one', async () => {
  const env = ios();
  env.storage.setItem('mael:google-account', JSON.stringify({ ...ALICE, login: ALICE.email }));
  env.nitro.keychain = { account: BOB, scopes: [DRIVE_SCOPE] };
  const before = env.drive.sent.length;
  await assert.rejects(env.signIn.fetch(FILES), isKind('auth'));
  assert.deepEqual(env.drive.sent.slice(before).map((s) => s.url.split('?')[0]), ['https://www.googleapis.com/drive/v3/about']);
});

test('a native layer that fails with any text never puts it in an error', async () => {
  const secret = 'ya29.secret-from-native';
  const layer: NativeGoogle = {
    authorize: async () => {
      throw Object.assign(new Error(`failed with ${secret}`), { code: 'weird', token: secret });
    },
    token: async () => {
      throw new Error(secret);
    },
    clearToken: async () => {},
    signOut: async () => {},
  };
  const storage = new MemoryStorage();
  storage.setItem('mael:google-account', JSON.stringify({ ...ALICE, login: ALICE.email }));
  const signIn = nativeGoogleSignIn({ native: layer, storage, fetch: new FakeDrive().fetch });
  for (const attempt of [signIn.signIn(), signIn.fetch(FILES)]) {
    const error = await attempt.catch((e) => e);
    assert.ok(isKind('other')(error));
    assert.ok(!`${error.message} ${error.stack} ${JSON.stringify(error)}`.includes(secret));
  }
});
