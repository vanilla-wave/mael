// Sync as the app runs it: real stores, IndexedDB backends (fake-indexeddb), real engines and the Drive
// provider over fake Drives, one per Google account, and the real sign-ins of each platform over fakes
// of what is below them: Google's token client on the web, the main process on desktop, the native layer
// on the phone. A browser profile is one IndexedDB name plus one localStorage; tabs share both.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { indexedDB } from 'fake-indexeddb';
import { openStoreWith, type Store, type SyncBackend, type SyncRead } from '../src/core';
import { indexedDbBackend } from '../src/core/storage';
import { seed } from '../src/seed';
import { AlreadyConnected, WrongAccount, cloudSync, type CloudSync, type CloudSyncOptions } from '../src/sync/connection';
import { DRIVE_SCOPE } from '../src/sync/google/drive';
import { desktopGoogleSignIn, type DesktopBridge, type DriveAnswer } from '../src/sync/google/desktop';
import { nativeGoogleSignIn, type NativeGoogle } from '../src/sync/google/nativeSignIn';
import type { GoogleSignIn } from '../src/sync/google/signin';
import { webGoogleSignIn, type GoogleOAuth2, type TokenResponse } from '../src/sync/google/webSignIn';
import { FakeDrive } from './fake-drive';

const ORIGIN = 'https://www.googleapis.com';
const ALICE = { permissionId: '0123alice', emailAddress: 'alice@example.com' };
const BOB = { permissionId: '0456bob', emailAddress: 'bob@example.com' };

let alice: FakeDrive;
let bob: FakeDrive;
before(async () => {
  alice = await new FakeDrive().start();
  bob = await new FakeDrive().start();
});
after(async () => {
  await alice.stop();
  await bob.stop();
});

/** Each account's Drive, reset: no files, no requests, its own token. */
function accounts() {
  for (const [drive, user] of [[alice, ALICE], [bob, BOB]] as const) {
    drive.files.clear();
    drive.log.length = 0;
    drive.requests.length = 0;
    drive.user = { ...user };
    drive.token = 'token-' + user.permissionId + '-' + Math.random().toString(36).slice(2);
  }
}

/** Requests that reached Drive's files or changes, not the sign-in's about.get. */
const exchanges = (drive: FakeDrive) => drive.requests.filter((r) => r.path !== '/drive/v3/about').length;
const packets = (drive: FakeDrive) => [...drive.files.values()].filter((f) => /^p\./.test(f.name)).length;

/** Google's servers: a token goes to the Drive of the account it was issued for. */
const google: typeof fetch = async (url, init) => {
  const href = String(url);
  assert.ok(href.startsWith(ORIGIN + '/'), 'only www.googleapis.com');
  const token = new Headers(init?.headers).get('authorization');
  const drive = [alice, bob].find((d) => token === 'Bearer ' + d.token) ?? alice;
  return fetch(drive.origin + href.slice(ORIGIN.length), init);
};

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

/** Google's token client in one tab. The person answers each window with an account, or closes it. */
class TokenClient implements GoogleOAuth2 {
  answers: Array<FakeDrive | 'close'> = [];
  initTokenClient(config: Parameters<GoogleOAuth2['initTokenClient']>[0]) {
    return {
      requestAccessToken: () => {
        const answer = this.answers.shift() ?? 'close';
        setTimeout(() => {
          if (answer === 'close') config.error_callback?.({ type: 'popup_closed' });
          else config.callback({ access_token: answer.token, expires_in: 3599, scope: DRIVE_SCOPE } as TokenResponse);
        }, 5);
      },
    };
  }
  hasGrantedAllScopes(response: TokenResponse, ...scopes: string[]) {
    return scopes.every((s) => (response.scope ?? '').split(' ').includes(s));
  }
}

let profiles = 0;
const cleanups: Array<() => void> = [];
test.afterEach(() => {
  for (const clean of cleanups.splice(0)) clean();
});

type Tab = {
  backend: SyncBackend;
  store: Store;
  sync: CloudSync;
  /** Who answers this tab's next sign-in window. */
  answer(...answers: Array<FakeDrive | 'close'>): void;
  reads: () => number;
  loads: () => number;
  close(): void;
};

type Platform = {
  signIn: GoogleSignIn;
  answer(...answers: Array<FakeDrive | 'close'>): void;
};

/** A browser profile: its notebook, its localStorage, and Web Locks of its own. */
function profile() {
  const name = `connection-${++profiles}`;
  const storage = new MemoryStorage();
  const web = (): Platform => {
    const gis = new TokenClient();
    const signIn = webGoogleSignIn({ clientId: 'client.apps.googleusercontent.com', load: () => gis, storage, fetch: google, userAgent: 'test' });
    return { signIn, answer: (...a) => gis.answers.push(...a) };
  };
  return {
    name,
    storage,
    web,
    async tab(platform: Platform = web(), extra: Partial<CloudSyncOptions> = {}): Promise<Tab> {
      const backend = indexedDbBackend(name, indexedDB);
      let reads = 0;
      let loads = 0;
      const readSync = backend.readSync;
      backend.readSync = (ids) => (reads++, readSync(ids));
      const load = backend.load;
      backend.load = () => (loads++, load());
      const store = await openStoreWith(seed, backend, { saveDelay: 5 });
      loads = 0;
      const sync = cloudSync({
        backend,
        signIn: platform.signIn,
        memory: storage,
        engine: { editDelay: 30, interval: 1e9, lockName: name, random: () => 0.5 },
        settle: 150,
        ...extra,
      });
      const tab: Tab = {
        backend, store, sync, answer: platform.answer, reads: () => reads, loads: () => loads,
        close() {
          sync.close();
          backend.close();
        },
      };
      cleanups.push(() => tab.close());
      return tab;
    },
  };
}

async function until(what: string, check: () => boolean | Promise<boolean>, ms = 4000) {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) assert.fail('timed out: ' + what);
    await new Promise((r) => setTimeout(r, 10));
  }
}
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
const state = (tab: Tab) => tab.sync.view().status.state;
const bound = async (tab: Tab) => (await tab.backend.readSync()).records.some(([key]) => key === 'state');
const title = (tab: Tab, id: string) => tab.store.getSnapshot().notes[id]?.title;

async function edit(tab: Tab, id: string, text: string) {
  tab.store.update(id, { title: text });
  await tab.store.flush();
}

/** Signs in with `drive`'s account and connects, as a screen would. */
async function connect(tab: Tab, drive: FakeDrive) {
  tab.answer(drive);
  const offer = await tab.sync.preview();
  await offer.connect();
  await until('synced', () => state(tab) === 'synced');
}

test('a build without a sign-in reads nothing and asks nobody', async () => {
  accounts();
  const p = profile();
  const signIn = webGoogleSignIn({ clientId: undefined, load: () => assert.fail('no script'), storage: p.storage, fetch: google, userAgent: 'test' });
  const tab = await p.tab({ signIn, answer: () => {} });
  const other = await p.tab({ signIn, answer: () => {} });
  await edit(other, 'weekly', 'Где-то ещё');
  await pause(50);
  assert.equal(tab.sync.available, false);
  assert.equal(tab.reads() + other.reads(), 0, 'no sync read');
  assert.equal(alice.requests.length + bob.requests.length, 0);
  assert.equal(state(tab), 'off');
  await assert.rejects(tab.sync.preview(), { name: 'CloudError' });
  // Desktop outside Electron and the phone without a client id are the same.
  assert.equal(desktopGoogleSignIn(undefined), null);
  assert.equal(nativeGoogleSignIn({ native: null, storage: null }).available, false);
});

test('a notebook that is not connected makes no request, also while another tab types', async () => {
  accounts();
  const p = profile();
  const tab = await p.tab();
  const other = await p.tab();
  for (let i = 0; i < 5; i++) await edit(other, 'weekly', 'Неделя ' + i);
  await pause(200);
  assert.equal(state(tab), 'off');
  assert.equal(alice.requests.length + bob.requests.length, 0);
  // One look at launch per tab; typing elsewhere reads nothing more here.
  assert.equal(tab.reads(), 1);
});

test('connecting: a sign-in, a count, and only the confirmation connects; edits then travel', async () => {
  accounts();
  const [p, q] = [profile(), profile()];
  const a = await p.tab();
  a.answer(alice);
  const offer = await a.sync.preview();
  assert.deepEqual(offer.account, { id: ALICE.permissionId, email: ALICE.emailAddress });
  assert.equal(offer.cloud, 0);
  assert.ok(offer.here > 0);
  assert.equal(await bound(a), false, 'nothing connected before the confirmation');
  assert.equal(packets(alice), 0);
  await offer.connect();
  await until('a synced', () => state(a) === 'synced');
  assert.deepEqual(a.sync.view().account, { id: ALICE.permissionId, email: ALICE.emailAddress });

  const b = await q.tab();
  b.answer(alice);
  const second = await b.sync.preview();
  assert.equal(second.cloud, offer.here, 'the second device counts what the first sent');
  await second.connect();
  await until('b synced', () => state(b) === 'synced');

  // A save reaches the engine once stored; the other device takes it at its next exchange.
  await edit(a, 'weekly', 'Из первого профиля');
  await until('uploaded', () => state(a) === 'synced' && a.sync.view().status.unsent === 0);
  await b.sync.sync();
  await until('arrived', () => title(b, 'weekly') === 'Из первого профиля');
  assert.equal(exchanges(bob), 0, 'nothing went to another account');
});

test('cancelling at any step leaves no connection and no account that was not there before', async () => {
  accounts();
  const p = profile();
  const tab = await p.tab();
  const remembered = () => p.storage.getItem('mael:google-account');

  // The window closed.
  tab.answer('close');
  await assert.rejects(tab.sync.preview(), { name: 'AbortError' });
  // The count failed.
  tab.answer(alice);
  alice.fail((r) => r.path === '/drive/v3/files', { status: 500, body: {} });
  await assert.rejects(tab.sync.preview(), { name: 'CloudError' });
  assert.equal(remembered(), null);
  // Cancelled after the count.
  tab.answer(alice);
  await (await tab.sync.preview()).cancel();
  assert.equal(remembered(), null);
  // Aborted after the count, by the screen closing.
  const closing = new AbortController();
  tab.answer(alice);
  const offer = await tab.sync.preview(closing.signal);
  closing.abort();
  await until('forgotten', () => remembered() === null);
  await assert.rejects(offer.connect(), { name: 'AbortError' });
  // The connection itself failed.
  tab.answer(alice);
  const failing = await tab.sync.preview();
  alice.fail((r) => r.path.startsWith('/drive/v3/'), { status: 403, body: { error: { errors: [{ reason: 'insufficientPermissions' }], code: 403, message: 'no' } } });
  await assert.rejects(failing.connect());
  assert.equal(remembered(), null);
  assert.equal(await bound(tab), false);
  assert.equal(state(tab), 'off');
  assert.equal(packets(alice), 0);

  // An account signed in before stays signed in after a cancel.
  const signIn = webGoogleSignIn({ clientId: 'client.apps.googleusercontent.com', load: () => new TokenClient(), storage: p.storage, fetch: google, userAgent: 'test' });
  p.storage.setItem('mael:google-account', JSON.stringify({ id: ALICE.permissionId, email: ALICE.emailAddress }));
  assert.ok(await signIn.account());
  tab.answer(alice);
  await (await tab.sync.preview()).cancel();
  assert.ok(remembered(), 'kept');
});

test('another tab of the profile follows a connect, a disconnect and a change of account', async () => {
  accounts();
  const p = profile();
  const a = await p.tab();
  const b = await p.tab();
  await connect(a, alice);
  // B never signed in: it knows the account from the profile, and has no token of its own.
  await until('b follows', () => state(b) !== 'off' && b.sync.view().account?.email === ALICE.emailAddress);
  await edit(b, 'weekly', 'Из второй вкладки');
  await until('b\'s save sent by a', async () => {
    const files = [...alice.files.values()].filter((f) => /^p\./.test(f.name));
    return files.some((f) => new TextDecoder().decode(f.data).includes('Из второй вкладки'));
  });

  await a.sync.disconnect();
  assert.equal(state(a), 'off');
  await until('b off', () => state(b) === 'off' && b.sync.view().account === null);
  assert.equal(p.storage.getItem('mael:google-account'), null, 'signed out');

  await connect(a, bob);
  await until('b on bob', () => b.sync.view().account?.email === BOB.emailAddress && state(b) !== 'off');
  const before = exchanges(alice);
  await edit(b, 'weekly', 'Для Боба');
  await until('sent to bob', () => state(a) === 'synced' && a.sync.view().status.unsent === 0);
  await pause(100);
  assert.equal(exchanges(alice), before, 'nothing more goes to the first account');
});

test('typing in one tab starts another tab\'s engine about once a settle, reloads nobody, and echoes nothing', async () => {
  accounts();
  const p = profile();
  const a = await p.tab();
  const b = await p.tab();
  await connect(a, alice);
  await until('b follows', () => state(b) !== 'off');
  await pause(200);
  const [reads, loads] = [b.reads(), b.loads()];
  const started = Date.now();
  for (let i = 0; i < 30; i++) await edit(a, 'weekly', 'Буква ' + i);
  const typed = Date.now() - started;
  await until('a synced', () => state(a) === 'synced' && a.sync.view().status.unsent === 0);
  await pause(300);
  // Sync commits by A start B at once; saves are joined.
  const looks = b.reads() - reads;
  assert.ok(looks <= Math.ceil(typed / 150) + 2 + 8, `${looks} looks in ${typed} ms`);
  assert.ok(looks < 30, 'fewer looks than saves');
  assert.equal(b.loads(), loads, 'B\'s store never reloaded for A\'s saves or A\'s record commits');
  // And then everything is quiet: no tab answers another for ever.
  const quiet = [a.reads(), b.reads()];
  await pause(400);
  assert.deepEqual([a.reads(), b.reads()], quiet);
});

test('the last save of a burst still reaches the other tab\'s engine', async () => {
  accounts();
  const p = profile();
  const a = await p.tab();
  const b = await p.tab();
  await connect(a, alice);
  await until('b follows', () => state(b) !== 'off');
  // B holds no lock and no token: its status shows what storage holds, so a save in A shows there as unsent.
  await edit(b, 'weekly', 'Один');
  await edit(b, 'weekly', 'Два');
  await until('a hears and sends', () => state(a) === 'synced' && a.sync.view().status.unsent === 0);
  await until('b shows it sent', () => b.sync.view().status.unsent === 0);
});

test('a reload without a token says sign-in is needed, makes no request, and signing in again goes on', async () => {
  accounts();
  const p = profile();
  const first = await p.tab();
  await connect(first, alice);
  first.close();
  const requests = alice.requests.length;
  const tab = await p.tab();
  await until('signin', () => state(tab) === 'signin');
  assert.equal(alice.requests.length, requests, 'no request without a token');
  assert.equal(tab.sync.view().account?.email, ALICE.emailAddress);
  await edit(tab, 'weekly', 'После перезагрузки');
  tab.answer(alice);
  await tab.sync.signIn();
  await until('synced', () => state(tab) === 'synced' && tab.sync.view().status.unsent === 0);
});

test('signing in again with another account mixes nothing and keeps the notebook\'s address', async () => {
  accounts();
  const p = profile();
  const first = await p.tab();
  await connect(first, alice);
  first.close();
  const tab = await p.tab();
  await until('signin', () => state(tab) === 'signin');
  tab.answer(bob);
  await assert.rejects(tab.sync.signIn(), WrongAccount);
  assert.equal(p.storage.getItem('mael:google-account'), null, 'bob is forgotten again');
  assert.equal(exchanges(bob), 0, 'nothing of the notebook went to bob');
  assert.equal(state(tab), 'signin');
  // The sign-in forgot alice too; the screen can still name her, also after a reload.
  assert.equal(tab.sync.view().account?.email, ALICE.emailAddress);
  tab.close();
  const again = await p.tab();
  await until('signin', () => state(again) === 'signin' && again.sync.view().account?.email === ALICE.emailAddress);
  again.answer(alice);
  await again.sync.signIn();
  await until('synced', () => state(again) === 'synced');
  // Gone with the connection.
  await again.sync.disconnect();
  assert.equal(again.sync.view().account, null);
  assert.equal(p.storage.getItem('mael:sync-account'), null);
  assert.ok(!JSON.stringify([...p.storage.map.values()]).includes(alice.token), 'no token in storage');
});

test('a disconnect that fails keeps the connection, the sign-in and a stopped engine, and tells the caller', async () => {
  accounts();
  const p = profile();
  const tab = await p.tab();
  const other = await p.tab();
  await connect(tab, alice);
  const commit = tab.backend.commitSync;
  tab.backend.commitSync = () => Promise.reject(new Error('disk full'));
  await assert.rejects(tab.sync.disconnect(), /disk full/);
  tab.backend.commitSync = commit;
  assert.equal(await bound(tab), true);
  assert.ok(p.storage.getItem('mael:google-account'), 'still signed in');
  assert.notEqual(state(tab), 'off');
  // Stopped: another tab's save does not start it again.
  const requests = alice.requests.length;
  await edit(other, 'weekly', 'Пока не отключено');
  await pause(500);
  assert.equal(alice.requests.length, requests);
  await tab.sync.disconnect();
  assert.equal(await bound(tab), false);
  assert.equal(p.storage.getItem('mael:google-account'), null);
});

test('two tabs connecting at once end with one connection and one account\'s files', async () => {
  for (const [first, second] of [[alice, alice], [alice, bob]] as const) {
    accounts();
    const p = profile();
    const a = await p.tab();
    const b = await p.tab();
    a.answer(first);
    b.answer(second);
    // On the web the profile remembers one account: a sign-in in one tab ends the other's token.
    const offers = await Promise.allSettled([a.sync.preview(), b.sync.preview()]);
    const results = await Promise.allSettled(offers.map((o) => (o.status === 'fulfilled' ? o.value.connect() : Promise.reject(o.reason))));
    assert.ok(results.some((r) => r.status === 'fulfilled'), JSON.stringify(results));
    const read: SyncRead = await a.backend.readSync();
    const account = JSON.parse(read.records.find(([k]) => k === 'state')?.[1] ?? 'null')?.account;
    assert.ok(account);
    const [mine, others] = account === ALICE.permissionId ? [alice, bob] : [bob, alice];
    await until('both follow', () => [a, b].every((t) => t.sync.view().account?.id === account || state(t) === 'signin'));
    await pause(100);
    assert.ok(packets(mine) > 0);
    assert.equal(packets(others), 0, 'no packet in the other account');
    for (const r of results) if (r.status === 'rejected') assert.ok(r.reason instanceof AlreadyConnected || (r.reason as Error).name === 'CloudError', String(r.reason));
  }
});

test('a preview is refused while the notebook is connected', async () => {
  accounts();
  const p = profile();
  const tab = await p.tab();
  await connect(tab, alice);
  tab.answer(alice);
  await assert.rejects(tab.sync.preview(), AlreadyConnected);
  assert.ok(p.storage.getItem('mael:google-account'), 'the connected account stays signed in');
});

/** The Electron main process behind window.maelGoogle, over the fake Drives. */
function desktop(): Platform {
  let session: FakeDrive | null = null;
  const answers: Array<FakeDrive | 'close'> = [];
  const user = (d: FakeDrive) => ({ id: d.user.permissionId, email: d.user.emailAddress });
  const bridge: DesktopBridge = {
    available: true,
    account: async () => ({ value: session && user(session) }),
    async signIn() {
      const answer = answers.shift() ?? 'close';
      if (answer === 'close') return { error: { kind: 'abort', message: 'closed' } };
      session = answer;
      return { value: user(answer) };
    },
    signOut: async () => ((session = null), { value: null }),
    async fetch(_id, request) {
      if (!session) return { error: { kind: 'auth', message: 'Sign in' } };
      const headers = new Headers(request.headers);
      headers.set('authorization', 'Bearer ' + session.token);
      const response = await fetch(session.origin + request.url.slice(ORIGIN.length), {
        method: request.method, headers, body: request.body as BodyInit | null,
      });
      const answer: DriveAnswer = { status: response.status, headers: [...response.headers], body: new Uint8Array(await response.arrayBuffer()) };
      return { value: answer };
    },
    abort() {},
  };
  return { signIn: desktopGoogleSignIn(bridge)!, answer: (...a) => answers.push(...a) };
}

/** Play services or GoogleSignIn on the phone, over the fake Drives. */
function phone(storage: MemoryStorage): Platform {
  const answers: Array<FakeDrive | 'close'> = [];
  const byLogin = new Map<string, FakeDrive>();
  const native: NativeGoogle = {
    async authorize(wanted) {
      const answer = answers.shift() ?? 'close';
      if (answer === 'close' || !wanted()) return null;
      byLogin.set(answer.user.emailAddress, answer);
      return { token: answer.token, scopes: [DRIVE_SCOPE], login: answer.user.emailAddress };
    },
    token: async (login) => byLogin.get(login)!.token,
    clearToken: async () => {},
    signOut: async () => {},
  };
  return { signIn: nativeGoogleSignIn({ native, storage, fetch: google }), answer: (...a) => answers.push(...a) };
}

const platforms: Array<[string, (p: ReturnType<typeof profile>) => Platform]> = [
  ['web', (p) => p.web()],
  ['desktop', () => desktop()],
  ['phone', () => phone(new MemoryStorage())],
];
for (const [name, make] of platforms) {
  test(`on the ${name}: connect, edits travel, another account mixes nothing, disconnect`, async () => {
    accounts();
    const [p, q] = [profile(), profile()];
    const platform = make(p);
    // The screen may be slow to sign out an account it refused: the engine runs meanwhile.
    let hold = Promise.resolve();
    const signOut = platform.signIn.signOut;
    platform.signIn.signOut = async () => {
      await hold;
      return signOut();
    };
    const a = await p.tab(platform);
    const b = await q.tab();
    await connect(a, alice);
    await connect(b, alice);
    await edit(a, 'weekly', `С ${name}`);
    await until('sent', () => state(a) === 'synced' && a.sync.view().status.unsent === 0);
    await b.sync.sync();
    await until('arrived', () => title(b, 'weekly') === `С ${name}`);
    // Bob signed in on this device while the notebook is alice's: not a request of the notebook goes with his access.
    let release = () => {};
    hold = new Promise((r) => (release = r));
    platform.answer(bob);
    const refused = assert.rejects(a.sync.preview(), AlreadyConnected);
    await until('bob signed in', async () => (await platform.signIn.account())?.id === BOB.permissionId);
    await edit(a, 'weekly', `Не для Боба с ${name}`);
    await until('the edit was due', () => state(a) !== 'working', 2000).catch(() => {});
    await pause(200);
    release();
    await refused;
    assert.equal(exchanges(bob), 0);
    assert.equal(state(a), 'signin');
    platform.answer(bob);
    await assert.rejects(a.sync.signIn(), WrongAccount);
    assert.equal(exchanges(bob), 0);
    assert.equal(a.sync.view().account?.email, ALICE.emailAddress);
    platform.answer(alice);
    await a.sync.signIn();
    await a.sync.disconnect();
    assert.equal(state(a), 'off');
    assert.equal(await platform.signIn.account(), null);
    assert.equal(await bound(a), false);
  });
}

test('a second preview over an open one leaves no trace of either', async () => {
  accounts();
  const p = profile();
  const tab = await p.tab();
  const remembered = () => p.storage.getItem('mael:google-account');
  for (const second of [alice, bob, 'close'] as const) {
    tab.answer(alice);
    const first = await tab.sync.preview();
    tab.answer(second);
    if (second === 'close') await assert.rejects(tab.sync.preview(), { name: 'AbortError' });
    else await (await tab.sync.preview()).cancel();
    assert.equal(remembered(), null, String(second === 'close' ? second : second.user.emailAddress));
    await assert.rejects(first.connect(), { name: 'AbortError' });
  }
  assert.equal(await bound(tab), false);
});
