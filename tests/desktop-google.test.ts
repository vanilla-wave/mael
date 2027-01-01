// Desktop sign-in: the main-process module (desktop/google.cjs) run under Node, reached
// through the renderer adapter over a stand-in for IPC that clones every message, against
// fake Google OAuth and Drive servers.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import { request as httpRequest } from 'node:http';
import { connect } from 'node:net';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { CloudError } from '../src/sync/provider';
import { googleDriveProvider } from '../src/sync/google/drive';
import { desktopGoogleSignIn, type DesktopBridge } from '../src/sync/google/desktop';
import type { GoogleSignIn } from '../src/sync/google/signin';
import { FakeDrive } from './fake-drive';
import { CLIENT, FakeGoogle } from './fake-google';

type Handler = (event: unknown, ...args: unknown[]) => unknown;
type Auth = {
  available: boolean;
  account(): Promise<unknown>;
  signIn(signal?: AbortSignal): Promise<unknown>;
  signOut(): Promise<void>;
  fetch(request: unknown, signal?: AbortSignal): Promise<{ status: number; headers: [string, string][]; body: Uint8Array }>;
  close(): void;
};
type Store = { read(): Promise<string | null>; write(text: string): Promise<void>; remove(): Promise<void> };
type Main = {
  googleAuth(options: Record<string, unknown>): Auth;
  safeStore(safeStorage: unknown, file: string, platform?: string): Store;
  serveIpc(ipcMain: unknown, auth: Auth, trusted: (event: unknown) => boolean): void;
  fromAppFrame(event: unknown, contents: unknown): boolean;
  driveRequest(request: unknown): unknown;
  MAX_BODY: number;
};
const main: Main = createRequire(import.meta.url)('../desktop/google.cjs');

const DRIVE = 'https://www.googleapis.com/drive/v3';
const bytes = (text: string) => new TextEncoder().encode(text);
const isKind = (kind: CloudError['kind']) => (e: unknown) => e instanceof CloudError && e.kind === kind;
const isAbort = (e: unknown) => e instanceof Error && e.name === 'AbortError';
const tick = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * A keyring stand-in: safeStorage's async API with a reversible scramble. Chromium marks data
 * sealed by a keyring "v11" and data sealed with its hardcoded fallback key "v10".
 */
function keyring(backend = 'gnome_libsecret', available = true, prefix = backend === 'basic_text' ? 'v10' : 'v11') {
  const scramble = (data: Buffer) => Buffer.from(data.map((b) => b ^ 0xa5));
  return {
    isAsyncEncryptionAvailable: async () => available,
    getSelectedStorageBackend: () => backend,
    encryptStringAsync: async (text: string) => Buffer.concat([Buffer.from(prefix), scramble(Buffer.from(text))]),
    decryptStringAsync: async (data: Buffer) => ({ result: scramble(data.subarray(3)).toString(), shouldReEncrypt: false }),
  };
}

/** A GET over plain HTTP, as the browser sends the redirect; rejects when nothing listens. */
function get(url: string, headers: Record<string, string> = {}): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(url, { headers }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => (text += chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, text }));
    });
    req.on('error', reject);
    req.end();
  });
}

type Call = { url: string; headers: Headers; body: unknown; signal?: AbortSignal };

class App {
  oauth = new FakeGoogle();
  drive = new FakeDrive();
  dir = mkdtempSync(join(tmpdir(), 'mael-google-'));
  file = join(this.dir, 'google-account');
  clock = { now: Date.now() };
  offline = false;
  /** Every request the main process put on the network. */
  calls: Call[] = [];
  /** Every answer that crossed IPC to the window. */
  answers: unknown[] = [];
  opened: string[] = [];
  pages: Promise<{ status: number; text: string }>[] = [];
  /** What the user does in the browser; by default consents. */
  browse: (url: string) => void = (url) => {
    const grant = this.oauth.consent(url);
    this.pages.push(get(`${grant.redirectUri}?state=${encodeURIComponent(grant.state)}&code=${encodeURIComponent(grant.code)}&scope=x`));
  };
  safeStorage = keyring();
  timeout = 60_000;
  auth!: Auth;
  signIn!: GoogleSignIn;
  handlers = new Map<string, Handler>();
  listeners = new Map<string, Handler>();
  sender = Object.assign(new EventEmitter(), { id: 1 });
  event = { sender: this.sender, senderFrame: { parent: null, origin: 'listy://app' } };

  net = (url: string, init: RequestInit = {}) => {
    this.calls.push({ url, headers: new Headers(init.headers), body: init.body, signal: init.signal ?? undefined });
    const target = new URL(url);
    const base =
      target.origin === 'https://oauth2.googleapis.com' ? this.oauth.origin : target.origin === 'https://www.googleapis.com' ? this.drive.origin : null;
    if (this.offline || !base) return Promise.reject(new TypeError('fetch failed'));
    return fetch(base + target.pathname + target.search, init);
  };

  async start(): Promise<this> {
    await this.oauth.start();
    await this.drive.start();
    this.oauth.onToken = (token) => (this.drive.token = token);
    this.launch();
    return this;
  }

  /** Starts the main process anew, over the same disk and servers. */
  launch(client: unknown = CLIENT) {
    this.auth?.close();
    this.handlers.clear();
    this.listeners.clear();
    this.auth = main.googleAuth({
      client,
      store: main.safeStore(this.safeStorage, this.file, 'linux'),
      openBrowser: async (url: string) => {
        this.opened.push(url);
        this.browse(url);
      },
      fetch: this.net,
      now: () => this.clock.now,
      timeout: this.timeout,
    });
    main.serveIpc(
      { handle: (c: string, h: Handler) => this.handlers.set(c, h), on: (c: string, h: Handler) => this.listeners.set(c, h) },
      this.auth,
      (event) => main.fromAppFrame(event, this.sender),
    );
    this.signIn = desktopGoogleSignIn(this.bridge())!;
  }

  invoke = async (channel: string, ...args: unknown[]) => {
    const result = structuredClone(await this.handlers.get(channel)!(this.event, ...structuredClone(args)));
    this.answers.push(result);
    return result as never;
  };

  bridge(): DesktopBridge {
    return {
      available: this.auth.available,
      account: () => this.invoke('google:account'),
      signIn: (id) => this.invoke('google:sign-in', id),
      signOut: () => this.invoke('google:sign-out'),
      fetch: (id, request) => this.invoke('google:fetch', id, request),
      abort: (id) => void this.listeners.get('google:abort')!(this.event, structuredClone(id)),
    };
  }

  redirectUri(): string {
    return new URL(this.opened.at(-1)!).searchParams.get('redirect_uri')!;
  }

  async stop() {
    this.auth.close();
    await this.oauth.stop();
    await this.drive.stop();
    rmSync(this.dir, { recursive: true, force: true });
  }
}

async function withApp(run: (app: App) => Promise<void>, setup: (app: App) => void = () => {}) {
  const app = new App();
  setup(app);
  await app.start();
  try {
    await run(app);
  } finally {
    await app.stop();
  }
}

/** Waits for the browser to have been opened, so the listener is up. */
async function opened(app: App, count = 1) {
  for (let i = 0; i < 200 && app.opened.length < count; i++) await tick(5);
  assert.equal(app.opened.length, count, 'browser opened');
}

/** Sends a request line as written, for targets an HTTP client would not send. */
function raw(base: string, line: string): Promise<string> {
  const { hostname, port } = new URL(base);
  return new Promise((resolve, reject) => {
    const socket = connect(Number(port), hostname, () => socket.write(`${line}\r\nHost: ${hostname}:${port}\r\nConnection: close\r\n\r\n`));
    let text = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk) => (text += chunk));
    socket.on('end', () => resolve(text));
    socket.on('error', reject);
  });
}

const closed = (redirectUri: string) =>
  assert.rejects(get(redirectUri + '/'), (e: NodeJS.ErrnoException) => e.code === 'ECONNREFUSED', 'listener is closed');

test('signs in through the system browser with PKCE and a one-time loopback listener', () =>
  withApp(async (app) => {
    assert.equal(app.signIn.available, true);
    assert.equal(await app.signIn.account(), null);
    const account = await app.signIn.signIn();
    assert.deepEqual(account, { id: app.drive.user.permissionId, email: app.drive.user.emailAddress });
    assert.deepEqual(await app.signIn.account(), account);

    const auth = new URL(app.opened[0]);
    const redirect = new URL(auth.searchParams.get('redirect_uri')!);
    assert.equal(redirect.hostname, '127.0.0.1');
    assert.ok(Number(redirect.port) > 0);
    assert.ok(auth.searchParams.get('state')!.length >= 43, 'state is long and random');
    const page = await app.pages[0];
    assert.equal(page.status, 200);
    assert.match(page.text, /Google Drive подключён/);
    await closed(app.redirectUri());

    // The exchange carried the verifier the fake checked against the challenge.
    const exchange = app.oauth.requests.find((r) => r.form.get('grant_type') === 'authorization_code')!;
    assert.equal(exchange.form.get('redirect_uri'), auth.searchParams.get('redirect_uri'));
    assert.ok(exchange.form.get('code_verifier'));

    // A second sign-in uses another port.
    await app.signIn.signIn();
    assert.notEqual(app.redirectUri(), redirect.origin);
  }));

test('the Drive provider works through the bridge: bytes, status and Retry-After survive', () =>
  withApp(async (app) => {
    await app.signIn.signIn();
    const provider = googleDriveProvider({ fetch: app.signIn.fetch });
    const all = new Uint8Array(256).map((_, i) => i);
    const file = await provider.create('packet', all);
    assert.deepEqual(await provider.read(file.id), all);
    const listed = await provider.changes(null);
    assert.deepEqual(listed.files.map((f) => f.id), [file.id]);
    await provider.remove(file.id);
    await assert.rejects(provider.read(file.id), isKind('missing'));

    app.drive.fail((r) => r.method === 'GET', { status: 429, body: { error: { errors: [{ reason: 'rateLimitExceeded' }] } }, headers: { 'Retry-After': '7' } });
    await assert.rejects(provider.changes(null), (e: unknown) => isKind('rate')(e) && (e as CloudError).retryAfter === 7);
    app.drive.fail((r) => r.method === 'GET', { status: 204 });
    const empty = await app.signIn.fetch(`${DRIVE}/about?fields=user`);
    assert.equal(empty.status, 204);
  }));

test('tokens stay in the main process: not over IPC, not on disk, not to other hosts', () =>
  withApp(async (app) => {
    await app.signIn.signIn();
    const provider = googleDriveProvider({ fetch: app.signIn.fetch });
    await provider.create('a', bytes('1'));
    app.clock.now += 2 * 3600_000;
    await provider.changes(null);
    await assert.rejects(app.signIn.fetch('https://example.com/drive/v3/files'), isKind('other'));
    await app.signIn.signOut();
    await assert.rejects(app.signIn.fetch(`${DRIVE}/files`), isKind('auth'));

    assert.ok(app.oauth.issued.length >= 3);
    const crossed = JSON.stringify(app.answers, (_k, v) => (v instanceof Uint8Array ? Buffer.from(v).toString('latin1') : v));
    for (const token of app.oauth.issued) assert.ok(!crossed.includes(token), 'no token crossed IPC');
    for (const call of app.calls) {
      const host = new URL(call.url).host;
      if (call.headers.has('authorization')) assert.equal(host, 'www.googleapis.com');
      const text = typeof call.body === 'string' ? call.body : '';
      if (app.oauth.issued.some((t) => text.includes(encodeURIComponent(t)))) assert.equal(host, 'oauth2.googleapis.com');
    }
  }));

test('the refresh token is kept encrypted, and the account comes back without network', () =>
  withApp(async (app) => {
    const account = await app.signIn.signIn();
    const stored = readFileSync(app.file);
    for (const token of app.oauth.issued) assert.ok(!stored.includes(token), 'no token in clear on disk');
    assert.ok(!stored.includes(app.drive.user.emailAddress));

    app.offline = true;
    app.launch();
    const callsBefore = app.calls.length;
    assert.deepEqual(await app.signIn.account(), account);
    assert.equal(app.calls.length, callsBefore, 'account() uses no network');
    await assert.rejects(app.signIn.fetch(`${DRIVE}/files`), isKind('offline'));
    assert.deepEqual(await app.signIn.account(), account, 'offline keeps the account');
    app.offline = false;
    const response = await app.signIn.fetch(`${DRIVE}/about?fields=user(emailAddress)`);
    assert.equal(response.status, 200);
  }));

for (const [name, storage] of [
  ['basic_text', keyring('basic_text')],
  ['no encryption', keyring('gnome_libsecret', false)],
  // A GNOME or KDE session whose keyring daemon is not running.
  ['a keyring backend that falls back to the hardcoded key', keyring('gnome_libsecret', true, 'v10')],
] as const) {
  test(`with ${name} the account lasts for the session and nothing is written`, () =>
    withApp(
      async (app) => {
        writeFileSync(join(app.dir, 'notes.db'), 'existing');
        const account = await app.signIn.signIn();
        assert.deepEqual(await app.signIn.account(), account);
        assert.equal((await app.signIn.fetch(`${DRIVE}/about?fields=user`)).status, 200);
        assert.deepEqual(readdirSync(app.dir), ['notes.db']);
        assert.equal(readFileSync(join(app.dir, 'notes.db'), 'utf8'), 'existing');
        app.launch();
        assert.equal(await app.signIn.account(), null);
      },
      (app) => (app.safeStorage = storage),
    ));
}

test('a save that fails leaves no account on disk: neither an older one nor a temp file', () =>
  withApp(async (app) => {
    await app.signIn.signIn();
    assert.ok(existsSync(app.file));
    // The keyring refuses the next encryption, as when its unlock prompt is dismissed.
    const encrypt = app.safeStorage.encryptStringAsync;
    app.safeStorage.encryptStringAsync = async () => {
      throw new Error('locked');
    };
    app.drive.user = { permissionId: '09999999999999999999', emailAddress: 'other@example.com' };
    const other = await app.signIn.signIn();
    assert.deepEqual(await app.signIn.account(), other, 'the new account lasts for this session');
    assert.deepEqual(readdirSync(app.dir), [], 'the older account does not come back');
    app.safeStorage.encryptStringAsync = encrypt;
    // A temp file left by a save that died before its rename does not outlive sign-out.
    await app.signIn.signIn();
    writeFileSync(app.file + '.tmp', 'sealed token');
    await app.signIn.signOut();
    assert.deepEqual(readdirSync(app.dir), []);
  }));

test('an account saved with a keyring is not overwritten in clear later, and is dropped when replaced', () =>
  withApp(async (app) => {
    await app.signIn.signIn();
    assert.ok(existsSync(app.file));
    app.safeStorage = keyring('basic_text');
    app.launch();
    assert.equal(await app.signIn.account(), null, 'cannot decrypt now');
    assert.ok(existsSync(app.file), 'kept for a launch with the keyring');
    await app.signIn.signIn();
    assert.ok(!existsSync(app.file), 'the older account does not come back');
  }));

test('the listener ignores other local requests and serves only the one answer', () =>
  withApp(
    async (app) => {
      const pending = app.signIn.signIn();
      await opened(app);
      const grant = app.oauth.consent(app.opened[0]);
      const base = grant.redirectUri;
      const q = (state: string) => `?state=${encodeURIComponent(state)}&code=${encodeURIComponent(grant.code)}`;
      assert.equal((await get(base + q('wrong'))).status, 400);
      assert.equal((await get(base + '?code=' + grant.code)).status, 400);
      assert.equal((await get(base + q(grant.state) + '&state=' + grant.state)).status, 400, 'state given twice');
      assert.equal((await get(base + '/other' + q(grant.state))).status, 404);
      assert.equal((await get(base + q(grant.state), { host: 'evil.example' })).status, 404, 'rebinding host');
      assert.match(await raw(base, 'GET //:80 HTTP/1.1'), /^HTTP\/1\.1 400/, 'a target no URL parser takes');
      assert.equal((await get(base + q(grant.state))).status, 200);
      await pending;
      await closed(base);
    },
    (app) => (app.browse = () => {}),
  ));

test('cancel, timeout, abort, a newer sign-in and quit all close the listener', async () => {
  // The user declines at Google.
  await withApp(async (app) => {
    app.browse = (url) => {
      const grant = app.oauth.consent(url);
      app.pages.push(get(`${grant.redirectUri}?state=${grant.state}&error=access_denied`));
    };
    await assert.rejects(app.signIn.signIn(), isAbort);
    assert.match((await app.pages[0]).text, /Вход отменён/);
    await closed(app.redirectUri());
    assert.equal(app.oauth.requests.length, 0);
    assert.equal(await app.signIn.account(), null);
  });
  // Nobody answers.
  await withApp(
    async (app) => {
      app.browse = () => {};
      await assert.rejects(app.signIn.signIn(), isAbort);
      await closed(app.redirectUri());
    },
    (app) => (app.timeout = 50),
  );
  await withApp(async (app) => {
    app.browse = () => {};
    // The window aborts.
    const controller = new AbortController();
    const first = app.signIn.signIn(controller.signal);
    await opened(app);
    controller.abort();
    await assert.rejects(first, isAbort);
    await tick();
    await closed(app.redirectUri());
    // A newer sign-in replaces one still waiting.
    const second = assert.rejects(app.signIn.signIn(), isAbort);
    await opened(app, 2);
    const third = assert.rejects(app.signIn.signIn(), isAbort);
    await opened(app, 3);
    await second;
    await closed(new URL(app.opened[1]).searchParams.get('redirect_uri')!);
    // Quit.
    app.auth.close();
    await third;
    await closed(app.redirectUri());
  });
  // A double click: the second sign-in replaces the first before its listener is up.
  await withApp(async (app) => {
    app.browse = () => {};
    const first = app.signIn.signIn();
    const controller = new AbortController();
    const second = app.signIn.signIn(controller.signal);
    await assert.rejects(first, isAbort);
    await opened(app);
    controller.abort();
    await assert.rejects(second, isAbort);
  });
  // The window is reloaded: its calls stop, and the new page may reuse their ids.
  await withApp(async (app) => {
    app.browse = () => {};
    const before = app.invoke('google:sign-in', 7) as Promise<{ error?: { kind: string } }>;
    await opened(app);
    // The main frame committed a new document (a reload or another page of the app).
    app.sender.emit('did-navigate', {}, 'listy://app/');
    assert.equal((await before).error?.kind, 'abort');
    await tick();
    await closed(app.redirectUri());
    const after = app.invoke('google:sign-in', 7) as Promise<{ error?: { kind: string } }>;
    await opened(app, 2);
    // A link the window refuses in will-navigate starts a navigation that never commits.
    app.sender.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false, url: 'https://myaccount.google.com/permissions' });
    app.sender.emit('did-navigate-in-page', {}, 'listy://app/#x', true);
    await tick();
    const third = app.invoke('google:sign-in', 7) as Promise<{ error?: { kind: string; message: string } }>;
    assert.equal((await third).error?.message, 'Request not allowed', 'a navigation that does not replace the page leaves the call running');
    app.sender.emit('destroyed');
    assert.equal((await after).error?.kind, 'abort');
  });
});

test('a Drive scope left unticked is not a connection', () =>
  withApp(async (app) => {
    app.browse = (url) => {
      const grant = app.oauth.consent(url, 'openid');
      app.pages.push(get(`${grant.redirectUri}?state=${grant.state}&code=${encodeURIComponent(grant.code)}`));
    };
    await assert.rejects(app.signIn.signIn(), isKind('auth'));
    assert.equal(await app.signIn.account(), null);
    assert.ok(!existsSync(app.file));
  }));

test('a sign-in that fails after consent keeps the earlier connection', () =>
  withApp(async (app) => {
    const account = await app.signIn.signIn();
    app.drive.fail((r) => r.path === '/drive/v3/about', { status: 503, body: {} });
    await assert.rejects(app.signIn.signIn(), isKind('rate'));
    assert.deepEqual(await app.signIn.account(), account);
    assert.equal((await app.signIn.fetch(`${DRIVE}/about?fields=user`)).status, 200);
  }));

test('only Drive v3 on www.googleapis.com is reachable, checked before any network', () =>
  withApp(async (app) => {
    await app.signIn.signIn();
    const before = app.calls.length;
    const refused = [
      'http://www.googleapis.com/drive/v3/files',
      'https://oauth2.googleapis.com/drive/v3/files',
      'https://www.googleapis.com.evil.example/drive/v3/files',
      'https://evil.example/www.googleapis.com/drive/v3/files',
      'https://user:pass@www.googleapis.com/drive/v3/files',
      'https://www.googleapis.com@evil.example/drive/v3/files',
      'https://www.googleapis.com:8443/drive/v3/files',
      'https://www.googleapis.com./drive/v3/files',
      'https://www.googleapis.com/drive/v3/../../gmail/v1/users/me/messages',
      'https://www.googleapis.com/drive/v3/%2e%2e/%2e%2e/gmail/v1/users',
      'https://www.googleapis.com/drive/v3/files/..%2f..%2foauth2',
      'https://www.googleapis.com/drive/v3/files/a%2Fb',
      'https://www.googleapis.com/drive/v3\\..\\..\\gmail',
      'https://www.googleapis.com/drive/v2/files',
      'https://www.googleapis.com/drive/v3x/files',
      'https://www.googleapis.com/upload/gmail/v1/files',
      'https://www.googleapis.com/drive/v3',
      'https://www.googleapis.com/drive/v3/files#x',
      'javascript:alert(1)',
    ];
    for (const url of refused) await assert.rejects(app.signIn.fetch(url), isKind('other'), url);
    for (const init of [
      { method: 'PUT' },
      { method: 'TRACE' },
      { headers: { Authorization: 'Bearer stolen' } },
      { headers: { Cookie: 'a=b' } },
      { headers: { 'X-HTTP-Method-Override': 'DELETE' } },
      { method: 'POST', body: new Uint8Array(main.MAX_BODY + 1) },
    ] as RequestInit[]) {
      await assert.rejects(app.signIn.fetch(`${DRIVE}/files`, init), isKind('other'), JSON.stringify(init.headers ?? init.method));
    }
    for (const request of [{ url: `${DRIVE}/files`, method: 'GET', headers: [], body: 'x' }, { url: `${DRIVE}/files`, method: 'get', headers: [], body: null }, null]) {
      assert.throws(() => main.driveRequest(request));
    }
    assert.equal(app.calls.length, before, 'nothing was sent');
    const allowed = [`${DRIVE}/about?fields=user`, `${DRIVE}/changes/startPageToken`, `${DRIVE}/files/abc-_1?alt=media`, 'https://WWW.googleapis.com:443/upload/drive/v3/files?uploadType=multipart'];
    for (const url of allowed) await app.signIn.fetch(url, url.includes('upload') ? { method: 'POST', body: 'x' } : {});
    assert.equal(app.calls.length, before + allowed.length);
  }));

test('a file above 5 MB goes through the bridge in a resumable session; a 401 on the bytes is renewed, and a new session carries them', () =>
  withApp(async (app) => {
    await app.signIn.signIn();
    const provider = googleDriveProvider({ fetch: app.signIn.fetch });
    const data = new Uint8Array(5_000_001).map((_, i) => i * 7);
    const file = await provider.create('snapshot', data);
    assert.ok(Buffer.from(await provider.read(file.id)).equals(Buffer.from(data)));
    const puts = () => app.calls.filter((c) => c.url.includes('upload_id=')).length;
    assert.equal(puts(), 1);
    // Google revokes the token once the session has started: the main process renews and sends again,
    // the session is spent after the 4xx (404), and the provider starts a new one.
    app.drive.after((r) => r.query.get('uploadType') === 'resumable' && r.method === 'POST', () => (app.drive.token = 'revoked-by-google'));
    await provider.create('snapshot', data);
    assert.equal(puts(), 4);
    assert.equal(app.oauth.refreshes(), 1);
    assert.equal(app.drive.tagged('sync-file').length, 2);
  }));

test('PUT goes only to an upload session, and Location comes back only from its start', () =>
  withApp(async (app) => {
    await app.signIn.signIn();
    const before = app.calls.length;
    const UPLOAD = 'https://www.googleapis.com/upload/drive/v3/files';
    for (const url of [`${DRIVE}/files?uploadType=resumable&upload_id=x`, `${UPLOAD}?uploadType=resumable`, `${UPLOAD}?uploadType=multipart&upload_id=x`, `${UPLOAD}/abc?uploadType=resumable&upload_id=x`]) {
      await assert.rejects(app.signIn.fetch(url, { method: 'PUT', body: 'x' }), isKind('other'), url);
    }
    assert.equal(app.calls.length, before, 'nothing was sent');
    const at = 'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=abc';
    app.drive.fail(() => true, { status: 200, headers: { Location: at } });
    const started = await app.signIn.fetch(`${UPLOAD}?uploadType=resumable`, { method: 'POST', body: '{}', headers: { 'Content-Type': 'application/json', 'X-Upload-Content-Length': '9' } });
    assert.equal(started.headers.get('location'), at);
    assert.equal(app.calls.at(-1)!.headers.get('x-upload-content-length'), '9');
    for (const [url, method] of [[`${UPLOAD}?uploadType=multipart`, 'POST'], [`${DRIVE}/files`, 'GET'], [at, 'PUT']]) {
      app.drive.fail(() => true, { status: 200, headers: { Location: at } });
      const answer = await app.signIn.fetch(url, { method, body: method === 'GET' ? undefined : 'x' });
      assert.equal(answer.headers.get('location'), null, url);
    }
    // Content-Range goes only with a PUT to the session, and Range comes back only from its 308.
    const before2 = app.calls.length;
    await assert.rejects(app.signIn.fetch(`${UPLOAD}?uploadType=resumable`, { method: 'POST', body: '{}', headers: { 'Content-Range': 'bytes */9' } }), isKind('other'));
    assert.equal(app.calls.length, before2, 'nothing was sent');
    for (const [url, method, status] of [[at, 'PUT', 308], [at, 'PUT', 200], [`${DRIVE}/files`, 'GET', 308]] as const) {
      app.drive.fail(() => true, { status, headers: { Range: 'bytes=0-4' } });
      const answer = await app.signIn.fetch(url, { method, headers: method === 'PUT' ? { 'Content-Range': 'bytes */9' } : {} });
      assert.equal(answer.headers.get('range'), method === 'PUT' && status === 308 ? 'bytes=0-4' : null, `${method} ${status}`);
    }
  }));

test('a redirect from Drive is handed back, not followed with the token', () =>
  withApp(async (app) => {
    await app.signIn.signIn();
    app.drive.fail(() => true, { status: 302, headers: { Location: 'https://evil.example/steal' } });
    const response = await app.signIn.fetch(`${DRIVE}/files/abc?alt=media`);
    assert.equal(response.status, 302);
    assert.equal(response.headers.get('location'), null);
    assert.ok(app.calls.every((c) => new URL(c.url).host !== 'evil.example'));
  }));

test('abort reaches the real request, and quit stops requests in flight', () =>
  withApp(async (app) => {
    await app.signIn.signIn();
    const provider = googleDriveProvider({ fetch: app.signIn.fetch });
    const file = await provider.create('a', bytes('1'));
    app.drive.stall((r) => r.query.get('alt') === 'media');
    const controller = new AbortController();
    const reading = provider.read(file.id, controller.signal);
    await tick(50);
    const sent = app.calls.at(-1)!;
    assert.equal(sent.signal?.aborted, false);
    controller.abort();
    await assert.rejects(reading, isAbort);
    await tick();
    assert.equal(sent.signal?.aborted, true, 'the main-process request was aborted');

    app.drive.stall((r) => r.query.get('alt') === 'media');
    const stalled = app.signIn.fetch(`${DRIVE}/files/${file.id}?alt=media`);
    await tick(50);
    app.auth.close();
    await assert.rejects(stalled, isAbort);
    assert.equal(app.calls.at(-1)!.signal?.aborted, true);
  }));

test('an answer larger than the IPC limit is refused', () =>
  withApp(async (app) => {
    await app.signIn.signIn();
    const big = app.drive.add({ name: 'big', data: new Uint8Array(main.MAX_BODY + 1), app: true });
    await assert.rejects(app.signIn.fetch(`${DRIVE}/files/${big.id}?alt=media`), isKind('other'));
  }));

test('concurrent requests share one token refresh', () =>
  withApp(async (app) => {
    await app.signIn.signIn();
    app.clock.now += 2 * 3600_000;
    let release!: () => void;
    app.oauth.hold = new Promise((resolve) => (release = resolve));
    const all = Promise.all(Array.from({ length: 5 }, () => app.signIn.fetch(`${DRIVE}/about?fields=user`)));
    await tick(50);
    release();
    const answers = await all;
    assert.deepEqual(answers.map((r) => r.status), [200, 200, 200, 200, 200]);
    assert.equal(app.oauth.refreshes(), 1);
  }));

test('a request waiting on a refresh does not go out after sign-out', () =>
  withApp(async (app) => {
    await app.signIn.signIn();
    app.clock.now += 2 * 3600_000;
    let release!: () => void;
    app.oauth.hold = new Promise((resolve) => (release = resolve));
    const waiting = app.signIn.fetch(`${DRIVE}/about?fields=user`);
    await tick(50);
    await app.signIn.signOut();
    release();
    await assert.rejects(waiting, isKind('auth'));
    assert.equal(app.drive.requests.filter((r) => r.path === '/drive/v3/about').length, 1, 'only the sign-in asked Drive');
  }));

test('a request begun for one account never goes out with another account\'s token', () =>
  withApp(async (app) => {
    await app.signIn.signIn();
    app.clock.now += 2 * 3600_000;
    let release!: () => void;
    app.oauth.hold = new Promise((resolve) => (release = resolve));
    const waiting = app.signIn.fetch(`${DRIVE}/files`, { method: 'POST', body: '{}', headers: { 'Content-Type': 'application/json' } });
    await tick(50);
    app.drive.user = { permissionId: '09999999999999999999', emailAddress: 'other@example.com' };
    const other = await app.signIn.signIn();
    assert.equal(other.email, 'other@example.com');
    release();
    await assert.rejects(waiting, isKind('auth'));
    assert.ok(!app.calls.some((c) => c.url === `${DRIVE}/files`), 'the old request did not go out');
  }));

test('a token Google rejects early is renewed once', () =>
  withApp(async (app) => {
    await app.signIn.signIn();
    app.drive.token = 'revoked-by-google';
    assert.equal((await app.signIn.fetch(`${DRIVE}/about?fields=user`)).status, 200);
    assert.equal(app.oauth.refreshes(), 1);
  }));

test('a revoked refresh token gives auth and keeps the account; trouble at Google does not', () =>
  withApp(async (app) => {
    const account = await app.signIn.signIn();
    app.clock.now += 2 * 3600_000;
    app.oauth.fail('/token', { status: 503, body: {}, headers: { 'Retry-After': '30' } });
    await assert.rejects(app.signIn.fetch(`${DRIVE}/files`), (e: unknown) => isKind('rate')(e) && (e as CloudError).retryAfter === 30);
    app.offline = true;
    await assert.rejects(app.signIn.fetch(`${DRIVE}/files`), isKind('offline'));
    app.offline = false;
    app.oauth.refreshTokens.clear();
    await assert.rejects(app.signIn.fetch(`${DRIVE}/files`), isKind('auth'));
    assert.deepEqual(await app.signIn.account(), account);
    const refreshes = app.oauth.refreshes();
    await assert.rejects(app.signIn.fetch(`${DRIVE}/files`), isKind('auth'));
    assert.equal(app.oauth.refreshes(), refreshes, 'a dead token is not tried again');
    app.launch();
    assert.deepEqual(await app.signIn.account(), account, 'the account survives a restart');
    await assert.rejects(app.signIn.fetch(`${DRIVE}/files`), isKind('auth'));
  }));

test('sign-out forgets the account on this device only, without asking Google', () =>
  withApp(async (app) => {
    await app.signIn.signIn();
    const provider = googleDriveProvider({ fetch: app.signIn.fetch });
    await provider.create('a', bytes('1'));
    const calls = app.calls.length;
    const files = app.drive.files.size;
    await app.signIn.signOut();
    assert.equal(await app.signIn.account(), null);
    assert.ok(!existsSync(app.file));
    assert.equal(app.calls.length, calls, 'nothing revoked: that would cut off every other device');
    assert.equal(app.drive.files.size, files, 'cloud files stay');
    app.launch();
    assert.equal(await app.signIn.account(), null);
  }));

test('sign-out rejects when the saved account cannot be deleted', () =>
  withApp(async (app) => {
    await app.signIn.signIn();
    // Something in the way that rm without recursion cannot remove, even as root.
    rmSync(app.file);
    mkdirSync(app.file);
    writeFileSync(join(app.file, 'x'), '');
    await assert.rejects(app.signIn.signOut(), isKind('other'));
    assert.equal(await app.signIn.account(), null, 'not used for the rest of the session either');
    rmSync(app.file, { recursive: true });
  }));

test('a build without a client id is unavailable and changes nothing', () =>
  withApp(async (app) => {
    app.launch(null);
    assert.equal(app.signIn.available, false);
    assert.equal(await app.signIn.account(), null);
    await assert.rejects(app.signIn.signIn(), isKind('other'));
    assert.equal(app.opened.length, 0);
    assert.deepEqual(readdirSync(app.dir), []);
  }));

test('IPC is answered only for the app top frame of the window', () =>
  withApp(async (app) => {
    await app.signIn.signIn();
    const frame = { parent: null, origin: 'listy://app' };
    const ok = { sender: app.sender, senderFrame: frame };
    assert.equal(main.fromAppFrame(ok, app.sender), true);
    const strangers = [
      { sender: app.sender, senderFrame: { parent: frame, origin: 'listy://app' } },
      { sender: app.sender, senderFrame: { parent: null, origin: 'https://evil.example' } },
      { sender: app.sender, senderFrame: { parent: null, origin: 'null' } },
      { sender: app.sender, senderFrame: null },
      { sender: Object.assign(new EventEmitter(), { id: 2 }), senderFrame: frame },
    ];
    for (const event of strangers) {
      assert.equal(main.fromAppFrame(event, app.sender), false);
      for (const channel of ['google:account', 'google:sign-in', 'google:sign-out', 'google:fetch']) {
        const result = (await app.handlers.get(channel)!(event, 1, { url: `${DRIVE}/files`, method: 'GET', headers: [], body: null })) as {
          error?: unknown;
        };
        assert.deepEqual(result, { error: { kind: 'other', message: 'Not allowed' } }, channel);
      }
    }
    assert.notEqual(await app.signIn.account(), null, 'a stranger did not sign out');
    assert.equal(main.fromAppFrame(ok, null), false);
  }));
