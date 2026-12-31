// Web Google sign-in against a fake of the documented google.accounts.oauth2 token client
// and a fake Drive about.get. https://developers.google.com/identity/oauth2/web/reference/js-reference
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CloudError } from '../src/sync/provider';
import { DRIVE_SCOPE } from '../src/sync/google/drive';
import { webGoogleSignIn, type GoogleOAuth2, type TokenResponse, type WebGoogleSignInOptions } from '../src/sync/google/webSignIn';

const ALICE = { id: '0123alice', email: 'alice@example.com' };
const BOB = { id: '0456bob', email: 'bob@example.com' };

/** A token client that opens no window: the test answers for Google and the user. */
class FakeGoogle implements GoogleOAuth2 {
  clients = 0;
  requests: Array<{ prompt?: string; login_hint?: string }> = [];
  revoked: string[] = [];
  private callback?: (response: TokenResponse) => void;
  private errorCallback?: (error: { type: string }) => void;

  initTokenClient(config: Parameters<GoogleOAuth2['initTokenClient']>[0]) {
    assert.equal(config.client_id, 'client.apps.googleusercontent.com');
    assert.equal(config.scope, DRIVE_SCOPE);
    this.clients++;
    this.callback = config.callback;
    this.errorCallback = config.error_callback;
    return { requestAccessToken: (override?: { prompt?: string; login_hint?: string }) => void this.requests.push(override ?? {}) };
  }
  hasGrantedAllScopes(response: TokenResponse, ...scopes: string[]) {
    const granted = (response.scope ?? '').split(' ');
    return scopes.every((s) => granted.includes(s));
  }
  /** Not used by the implementation: sign-out never revokes. Kept to prove it. */
  revoke(token: string) {
    this.revoked.push(token);
  }
  grant(token: string, scope = DRIVE_SCOPE) {
    this.callback!({ access_token: token, expires_in: 3599, scope, token_type: 'Bearer' } as TokenResponse);
  }
  answer(response: TokenResponse) {
    this.callback!(response);
  }
  fail(type: string) {
    this.errorCallback!({ type });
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

type Sent = { url: string; authorization: string | null; credentials?: RequestCredentials };

function setup(overrides: Partial<WebGoogleSignInOptions> = {}, shared?: { storage: MemoryStorage }) {
  const google = new FakeGoogle();
  const storage = shared?.storage ?? new MemoryStorage();
  const sent: Sent[] = [];
  const tokens = new Map<string, typeof ALICE>([['tok-alice', ALICE], ['tok-alice-2', ALICE], ['tok-bob', BOB]]);
  let loads = 0;
  let clock = 1_000_000;
  const env = {
    google,
    storage,
    sent,
    tokens,
    get loads() {
      return loads;
    },
    advance(ms: number) {
      clock += ms;
    },
    signIn: webGoogleSignIn({
      clientId: 'client.apps.googleusercontent.com',
      userAgent: 'Mozilla/5.0 Chrome/140.0',
      storage,
      now: () => clock,
      load: async () => {
        loads++;
        return google;
      },
      fetch: async (input, init) => {
        const url = String(input);
        const authorization = new Headers(init?.headers).get('authorization');
        sent.push({ url, authorization, credentials: init?.credentials });
        const account = tokens.get(authorization?.replace('Bearer ', '') ?? '');
        if (!account) return Response.json({ error: { code: 401, errors: [{ reason: 'authError' }] } }, { status: 401 });
        if (url.startsWith('https://www.googleapis.com/drive/v3/about?')) {
          assert.match(decodeURIComponent(url), /fields=user\(permissionId,emailAddress\)/);
          return Response.json({ user: { permissionId: account.id, emailAddress: account.email, displayName: 'x' } });
        }
        return Response.json({ ok: true });
      },
      ...overrides,
    }),
  };
  return env;
}

const isKind = (kind: CloudError['kind']) => (e: unknown) => e instanceof CloudError && e.kind === kind;
const isAbort = (e: unknown) => e instanceof Error && e.name === 'AbortError';
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

/** Signs in, letting Google answer with `token` once the request is made. */
async function connect(env: ReturnType<typeof setup>, token = 'tok-alice') {
  const signing = env.signIn.signIn();
  await tick();
  env.google.grant(token);
  return signing;
}

test('without a client id or under Electron it is unavailable and touches nothing', async () => {
  for (const options of [{ clientId: '' }, { clientId: undefined }, { userAgent: 'Mozilla/5.0 mael/1.3.2 Chrome/140.0 Electron/45.8.2' }]) {
    const env = setup(options);
    assert.equal(env.signIn.available, false);
    await assert.rejects(env.signIn.signIn(), isKind('auth'));
    assert.equal(env.loads, 0);
    assert.deepEqual(env.sent, []);
  }
  assert.equal(setup().signIn.available, true);
});

test('nothing reaches Google before the user signs in', async () => {
  const env = setup();
  assert.equal(await env.signIn.account(), null);
  await assert.rejects(env.signIn.fetch('https://www.googleapis.com/drive/v3/files'), isKind('auth'));
  await env.signIn.signOut();
  assert.equal(env.loads, 0);
  assert.deepEqual(env.sent, []);
});

test('signing in asks for an account, learns it from Drive and keeps the token in memory only', async () => {
  const env = setup();
  assert.deepEqual(await connect(env), ALICE);
  assert.equal(env.loads, 1);
  assert.deepEqual(env.google.requests, [{ prompt: 'select_account' }]);
  assert.deepEqual(await env.signIn.account(), ALICE);

  const response = await env.signIn.fetch('https://www.googleapis.com/drive/v3/files?q=x', {
    headers: { Authorization: 'Bearer forged', 'X-Test': '1' },
  });
  assert.equal(response.status, 200);
  const last = env.sent.at(-1)!;
  assert.equal(last.authorization, 'Bearer tok-alice');
  assert.equal(last.credentials, 'omit');
  for (const value of env.storage.map.values()) assert.doesNotMatch(value, /tok-/);
});

test('the token goes to www.googleapis.com over https only, whatever URL is passed', async () => {
  const env = setup();
  await connect(env);
  const before = env.sent.length;
  for (const url of [
    'http://www.googleapis.com/drive/v3/files',
    'https://googleapis.com/drive/v3/files',
    'https://www.googleapis.com.example.com/drive/v3/files',
    'https://www.googleapis.com:8443/drive/v3/files',
    'https://user:pass@www.googleapis.com/drive/v3/files',
    'https://oauth2.googleapis.com/revoke',
    'https://example.com/?https://www.googleapis.com/',
    '/drive/v3/files',
    'not a url',
  ]) {
    await assert.rejects(env.signIn.fetch(url), (e) => isKind('other')(e) && !String((e as Error).message).includes('tok-'), url);
  }
  assert.equal(env.sent.length, before);
  await env.signIn.fetch('https://www.googleapis.com:443/upload/drive/v3/files');
  assert.equal(env.sent.at(-1)!.url, 'https://www.googleapis.com/upload/drive/v3/files');
});

test('an expired token is never renewed behind the user: fetch rejects with auth', async () => {
  const env = setup();
  await connect(env);
  await env.signIn.fetch('https://www.googleapis.com/drive/v3/files');
  env.advance(3599_000 - 60_000);
  const before = env.sent.length;
  await assert.rejects(env.signIn.fetch('https://www.googleapis.com/drive/v3/files'), isKind('auth'));
  assert.equal(env.sent.length, before);
  assert.equal(env.google.requests.length, 1, 'no window opened');
  assert.deepEqual(await env.signIn.account(), ALICE);
});

test('after a reload the account is known without network, and fetch waits for the user', async () => {
  const first = setup();
  await connect(first);
  const second = setup({}, { storage: first.storage });
  assert.deepEqual(await second.signIn.account(), ALICE);
  await assert.rejects(second.signIn.fetch('https://www.googleapis.com/drive/v3/files'), isKind('auth'));
  assert.equal(second.loads, 0);
  assert.deepEqual(second.sent, []);
});

test('a revoked token is dropped on 401 and the next fetch does not send it', async () => {
  const env = setup();
  await connect(env);
  env.tokens.delete('tok-alice');
  const response = await env.signIn.fetch('https://www.googleapis.com/drive/v3/files');
  assert.equal(response.status, 401);
  const before = env.sent.length;
  await assert.rejects(env.signIn.fetch('https://www.googleapis.com/drive/v3/files'), isKind('auth'));
  assert.equal(env.sent.length, before);
});

test('signing in again picks the connected account; another account comes back as itself', async () => {
  const env = setup();
  await connect(env);
  assert.deepEqual(await connect(env, 'tok-alice-2'), ALICE);
  assert.deepEqual(env.google.requests[1], { prompt: '', login_hint: ALICE.email });
  assert.equal(env.google.clients, 1);

  // The user picks Bob in Google's window despite the hint.
  assert.deepEqual(await connect(env, 'tok-bob'), BOB);
  assert.deepEqual(await env.signIn.account(), BOB);
  await env.signIn.fetch('https://www.googleapis.com/drive/v3/files');
  assert.equal(env.sent.at(-1)!.authorization, 'Bearer tok-bob');
});

test('an address change keeps the account id', async () => {
  const env = setup();
  await connect(env);
  env.tokens.set('tok-alice-2', { id: ALICE.id, email: 'alice@new.example.com' });
  assert.deepEqual(await connect(env, 'tok-alice-2'), { id: ALICE.id, email: 'alice@new.example.com' });
});

test('a token from another tab’s account switch is not used for the new account', async () => {
  const env = setup();
  await connect(env);
  env.storage.setItem('mael:google-account', JSON.stringify(BOB));
  const before = env.sent.length;
  await assert.rejects(env.signIn.fetch('https://www.googleapis.com/drive/v3/files'), isKind('auth'));
  assert.equal(env.sent.length, before);
});

test('unticking Drive access or refusing gives auth and connects nothing', async () => {
  const env = setup();
  const partial = env.signIn.signIn();
  await tick();
  env.google.grant('tok-alice', 'openid');
  await assert.rejects(partial, isKind('auth'));

  const denied = env.signIn.signIn();
  await tick();
  env.google.answer({ error: 'access_denied', error_description: 'secret tok-alice' } as TokenResponse);
  await assert.rejects(denied, (e) => isKind('auth')(e) && /access_denied/.test((e as Error).message) && !/tok-/.test((e as Error).message));

  assert.equal(await env.signIn.account(), null);
  await assert.rejects(env.signIn.fetch('https://www.googleapis.com/drive/v3/files'), isKind('auth'));
  assert.equal(env.sent.length, 0, 'no Drive call with a token lacking the scope');
});

test('a token Drive refuses at about.get connects nothing and is not echoed', async () => {
  const env = setup();
  await assert.rejects(connect(env, 'tok-unknown'), (e) => isKind('auth')(e) && !/tok-/.test((e as Error).message));
  assert.equal(await env.signIn.account(), null);
});

test('a closed window aborts, a blocked one rejects with auth, and both can be retried', async () => {
  const env = setup();
  const closed = env.signIn.signIn();
  await tick();
  env.google.fail('popup_closed');
  await assert.rejects(closed, isAbort);

  const blocked = env.signIn.signIn();
  await tick();
  env.google.fail('popup_failed_to_open');
  await assert.rejects(blocked, isKind('auth'));

  const unknown = env.signIn.signIn();
  await tick();
  env.google.fail('unknown');
  await assert.rejects(unknown, isAbort);

  assert.deepEqual(await connect(env), ALICE);
  assert.equal(env.loads, 1);
});

test('a window that never answers settles the call, and its late answer is ignored', async () => {
  const env = setup({ timeout: 30 });
  const waiting = env.signIn.signIn();
  await assert.rejects(waiting, isAbort);
  env.google.grant('tok-alice');
  await tick();
  assert.equal(await env.signIn.account(), null);
  await assert.rejects(env.signIn.fetch('https://www.googleapis.com/drive/v3/files'), isKind('auth'));
});

test('a caller abort settles the call and drops the late answer', async () => {
  const env = setup();
  const controller = new AbortController();
  const waiting = env.signIn.signIn(controller.signal);
  await tick();
  controller.abort();
  await assert.rejects(waiting, isAbort);
  env.google.grant('tok-alice');
  await tick();
  assert.equal(await env.signIn.account(), null);
});

test('a sign-in aborted or timed out while Google\u2019s script loads opens no window afterwards', async () => {
  for (const ending of ['abort', 'timeout'] as const) {
    let release!: () => void;
    const google = new FakeGoogle();
    const env = setup({
      timeout: ending === 'timeout' ? 20 : undefined,
      load: () => new Promise<GoogleOAuth2>((resolve) => (release = () => resolve(google))),
    });
    const controller = new AbortController();
    const waiting = env.signIn.signIn(controller.signal);
    if (ending === 'abort') controller.abort();
    await assert.rejects(waiting, isAbort);
    release();
    await tick();
    assert.equal(google.requests.length, 0, ending);
  }
});

test('an abort right after the click opens no window, even when Google\u2019s script answers at once', async () => {
  const env = setup();
  const controller = new AbortController();
  const waiting = env.signIn.signIn(controller.signal);
  controller.abort();
  await assert.rejects(waiting, isAbort);
  await tick();
  assert.equal(env.google.requests.length, 0);
});

test('after a sign-in cancelled during the script load, the next click asks within its gesture', async () => {
  let release!: () => void;
  const google = new FakeGoogle();
  let loads = 0;
  const env = setup({
    timeout: 500,
    load: () => {
      loads++;
      return new Promise<GoogleOAuth2>((resolve) => (release = () => resolve(google)));
    },
  });
  const controller = new AbortController();
  const first = env.signIn.signIn(controller.signal);
  controller.abort();
  await assert.rejects(first, isAbort);
  release();
  await tick();
  const second = env.signIn.signIn();
  assert.equal(google.requests.length, 1, 'asked synchronously');
  assert.equal(loads, 1);
  google.grant('tok-alice');
  assert.deepEqual(await second, ALICE);
});

test('Google\u2019s script throwing while it opens the window settles the call at once', async () => {
  const google = new FakeGoogle();
  google.initTokenClient = () => {
    throw new Error('bad config');
  };
  const env = setup({ timeout: 2000, load: async () => google });
  await assert.rejects(env.signIn.signIn(), isKind('other'));
});

test('once Google\u2019s script is preloaded, the first click asks within its gesture', async () => {
  const google = new FakeGoogle();
  const env = setup({ timeout: 500, load: () => google });
  const signing = env.signIn.signIn();
  assert.equal(google.requests.length, 1, 'asked synchronously');
  google.grant('tok-alice');
  assert.deepEqual(await signing, ALICE);
});

test('two sign-ins at once: the newer one wins, the older one aborts', async () => {
  const env = setup({ timeout: 1000 });
  const first = env.signIn.signIn();
  await tick();
  const second = env.signIn.signIn();
  await assert.rejects(first, isAbort);
  await tick();
  env.google.grant('tok-bob');
  assert.deepEqual(await second, BOB);
  assert.deepEqual(await env.signIn.account(), BOB);
});

test('an older sign-in still asking Drive who it is cannot overwrite a newer one', async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const slow = setup({
    fetch: async (url, init) => {
      if (new Headers(init?.headers).get('authorization') === 'Bearer tok-alice') await gate;
      const who = new Headers(init?.headers).get('authorization') === 'Bearer tok-alice' ? ALICE : BOB;
      return Response.json({ user: { permissionId: who.id, emailAddress: who.email } });
    },
  });
  const first = connect(slow, 'tok-alice');
  await tick();
  await tick();
  assert.deepEqual(await connect(slow, 'tok-bob'), BOB);
  release();
  await assert.rejects(first, isAbort);
  assert.deepEqual(await slow.signIn.account(), BOB);
});

test('signing out while a sign-in waits on Drive leaves nothing connected', async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const env = setup({
    fetch: async () => {
      await gate;
      return Response.json({ user: { permissionId: ALICE.id, emailAddress: ALICE.email } });
    },
  });
  const signing = connect(env);
  await tick();
  await tick();
  await env.signIn.signOut();
  release();
  await assert.rejects(signing, isAbort);
  assert.equal(await env.signIn.account(), null);
  await assert.rejects(env.signIn.fetch('https://www.googleapis.com/drive/v3/files'), isKind('auth'));
});

test('signing out forgets the account on this device only, never revokes, and cancels a pending sign-in', async () => {
  const env = setup();
  await connect(env);
  const sent = env.sent.length;
  await env.signIn.signOut();
  assert.deepEqual(env.google.revoked, [], 'revoking would cut off the user\u2019s other devices');
  assert.equal(env.sent.length, sent);
  assert.equal(await env.signIn.account(), null);
  assert.equal(env.storage.map.size, 0);
  await assert.rejects(env.signIn.fetch('https://www.googleapis.com/drive/v3/files'), isKind('auth'));

  const pending = env.signIn.signIn();
  await tick();
  await env.signIn.signOut();
  await assert.rejects(pending, isAbort);
  env.google.grant('tok-alice');
  await tick();
  assert.equal(await env.signIn.account(), null);
});

test('a failed script load is reported as offline and retried on the next sign-in', async () => {
  let attempts = 0;
  const google = new FakeGoogle();
  const env = setup({
    load: async () => {
      if (++attempts === 1) throw new CloudError('offline', 'Google sign-in could not be loaded');
      return google;
    },
  });
  await assert.rejects(env.signIn.signIn(), isKind('offline'));
  const signing = env.signIn.signIn();
  await tick();
  google.grant('tok-alice');
  assert.deepEqual(await signing, ALICE);
});

test('without storage the account lasts for the page only', async () => {
  const env = setup({ storage: null });
  await connect(env);
  assert.deepEqual(await env.signIn.account(), ALICE);
  await env.signIn.fetch('https://www.googleapis.com/drive/v3/files');
});

test('a storage that refuses the write keeps the account for the page', async () => {
  const storage = new MemoryStorage();
  storage.setItem = () => {
    throw new Error('QuotaExceededError');
  };
  const env = setup({ storage });
  assert.deepEqual(await connect(env), ALICE);
  assert.deepEqual(await env.signIn.account(), ALICE);
  assert.equal((await env.signIn.fetch('https://www.googleapis.com/drive/v3/files')).status, 200);
});
