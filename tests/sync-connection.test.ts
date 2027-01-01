// Sync as the app runs it: real stores, IndexedDB backends (fake-indexeddb), real engines and the Drive
// provider over fake Drives, one per Google account, and the real sign-ins of each platform over fakes
// of what is below them: Google's token client on the web, the main process on desktop, the native layer
// on the phone. A browser profile is one IndexedDB name plus one localStorage; tabs share both.
import assert from 'node:assert/strict';
import { after, afterEach, before, test } from 'node:test';
import { IDBKeyRange, indexedDB } from 'fake-indexeddb';
import { openStoreWith, type Store, type SyncBackend, type SyncRead } from '../src/core';
import { indexedDbBackend } from '../src/core/storage';
import { seed } from '../src/seed';
import { AlreadyConnected, NotSignedOut, WrongAccount, cloudSync, type CloudSync, type CloudSyncOptions } from '../src/sync/connection';
import { DRIVE_SCOPE } from '../src/sync/google/drive';
import { desktopGoogleSignIn, type DesktopBridge, type DriveAnswer } from '../src/sync/google/desktop';
import { nativeGoogleSignIn, type NativeGoogle } from '../src/sync/google/nativeSignIn';
import type { GoogleSignIn } from '../src/sync/google/signin';
import { webGoogleSignIn, type GoogleOAuth2, type TokenResponse } from '../src/sync/google/webSignIn';
import { FakeDrive } from './fake-drive';
import { settled, until } from './support/until';
import { CloudError } from '../src/sync/provider';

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
// After the tabs closed: a stall no request met fails the test that left it.
afterEach(() => {
  const errors = [alice, bob].flatMap((drive) => { try { drive.clearRules(); return []; } catch (e) { return [e]; } });
  if (errors.length) throw errors[0];
});

type Tab = {
  backend: SyncBackend;
  store: Store;
  sync: CloudSync;
  /** Who answers this tab's next sign-in window. */
  answer(...answers: Array<FakeDrive | 'close'>): void;
  reads: () => number;
  /** Sync reads of this tab that answered, and the notes and sync records they returned. */
  read: () => { answered: number; notes: number; records: number };
  loads: () => number;
  close(): void;
};

type Platform = {
  signIn: GoogleSignIn;
  answer(...answers: Array<FakeDrive | 'close'>): void;
  /** Forgets answers no window took. */
  reset?(): void;
};

/** A browser profile: its notebook, its localStorage, and Web Locks of its own. */
function profile() {
  const name = `connection-${++profiles}`;
  const storage = new MemoryStorage();
  const web = (): Platform => {
    const gis = new TokenClient();
    const signIn = webGoogleSignIn({ clientId: 'client.apps.googleusercontent.com', load: () => gis, storage, fetch: google, userAgent: 'test' });
    return { signIn, answer: (...a) => gis.answers.push(...a), reset: () => void (gis.answers.length = 0) };
  };
  return {
    name,
    storage,
    web,
    async tab(platform: Platform = web(), extra: Partial<CloudSyncOptions> = {}): Promise<Tab> {
      const backend = indexedDbBackend(name, indexedDB, IDBKeyRange);
      let reads = 0;
      let loads = 0;
      const read = { answered: 0, notes: 0, records: 0 };
      const readSync = backend.readSync;
      backend.readSync = async (ids, query) => {
        reads++;
        const r = await readSync(ids, query);
        read.answered++;
        read.notes += r.notes.length;
        read.records += r.records.length;
        return r;
      };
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
        backend, store, sync, answer: platform.answer, reads: () => reads, read: () => ({ ...read }), loads: () => loads,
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
  await assert.rejects(tab.sync.signIn(), { name: 'CloudError' });
  assert.equal(tab.reads(), 0, 'not even then');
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

test('a launch learns the binding from the state alone: no note, and no other record, however much is unsent', async () => {
  accounts();
  const p = profile();
  const first = await p.tab();
  for (const id of Object.keys(seed.notes)) await edit(first, id, 'Не отправлено ' + id);
  first.close();
  const tab = await p.tab();
  await until('the launch read', () => tab.read().answered >= 1);
  await pause(100);
  assert.equal(tab.reads(), 1);
  assert.deepEqual(tab.read(), { answered: 1, notes: 0, records: 0 }, 'not connected, every page unsent');
  await connect(tab, alice);
  await until('synced', () => state(tab) === 'synced');
  tab.close();
  const again = await p.tab();
  await edit(again, 'weekly', 'Не отправлено');
  await until('the launch read', () => again.read().answered >= 1);
  await pause(100);
  await until('every read answered', () => again.read().answered === again.reads());
  const reads = again.reads();
  assert.ok(reads >= 1);
  // The launch, the engine's look and the rebuild for its first exchange: the state once each, the pages once.
  assert.equal(again.read().notes, 0, 'no note read');
  assert.ok(again.read().records <= reads + Object.keys(seed.notes).length + 2, JSON.stringify([reads, again.read()]));
  again.close();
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

test('cancelling at any step leaves no connection and no account signed in but the notebook\'s', async () => {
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

  // An account signed in before without a binding has no use: a cancel signs it out too.
  const signIn = webGoogleSignIn({ clientId: 'client.apps.googleusercontent.com', load: () => new TokenClient(), storage: p.storage, fetch: google, userAgent: 'test' });
  p.storage.setItem('mael:google-account', JSON.stringify({ id: ALICE.permissionId, email: ALICE.emailAddress }));
  assert.ok(await signIn.account());
  tab.answer(alice);
  await (await tab.sync.preview()).cancel();
  assert.equal(remembered(), null);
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

test('a disconnect that fails leaves everything as it was, connected and syncing, and tells the caller', async () => {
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
  // Syncing as before: another tab's save reaches the cloud, and that tab, which has no token of its
  // own, does not keep asking for a sign-in it took from holding the lock a moment.
  await edit(other, 'weekly', 'Пока не отключено');
  await until('sent', () => [...alice.files.values()].some((f) => new TextDecoder().decode(f.data).includes('Пока не отключено')));
  await until('the other tab says so', () => state(other) !== 'signin', 2000);
  await tab.sync.disconnect();
  assert.equal(await bound(tab), false);
  assert.equal(p.storage.getItem('mael:google-account'), null);
});

test('two tabs connecting at once end with at most one connection and one account\'s files', async () => {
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
    for (const r of results) if (r.status === 'rejected') assert.ok(r.reason instanceof AlreadyConnected || (r.reason as Error).name === 'CloudError', String(r.reason));
    // The tabs share the sign-in: the one that fails first signs out what it has no binding for, and
    // the other's attempt, not written yet, may end with 'auth' too. Pressing again connects.
    if (!results.some((r) => r.status === 'fulfilled') && !(await bound(a))) await connect(a, first);
    const read: SyncRead = await a.backend.readSync();
    const account = JSON.parse(read.records.find(([k]) => k === 'state')?.[1] ?? 'null')?.account;
    assert.ok(account);
    const [mine, others] = account === ALICE.permissionId ? [alice, bob] : [bob, alice];
    await until('both follow', () => [a, b].every((t) => t.sync.view().account?.id === account || state(t) === 'signin'));
    await pause(100);
    assert.ok(packets(mine) > 0);
    assert.equal(packets(others), 0, 'no packet in the other account');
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
  return { signIn: desktopGoogleSignIn(bridge)!, answer: (...a) => answers.push(...a), reset: () => void (answers.length = 0) };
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
    const a = await p.tab(platform);
    const b = await q.tab();
    await connect(a, alice);
    await connect(b, alice);
    await edit(a, 'weekly', `С ${name}`);
    await until('sent', () => state(a) === 'synced' && a.sync.view().status.unsent === 0);
    await b.sync.sync();
    await until('arrived', () => title(b, 'weekly') === `С ${name}`);
    // A preview of a connected notebook opens no window.
    platform.answer(bob);
    await assert.rejects(a.sync.preview(), AlreadyConnected);
    // Bob signed in on this device, not through the notebook's sync, while the notebook is alice's:
    // not a request of the notebook goes with his access.
    await platform.signIn.signIn();
    assert.equal((await platform.signIn.account())?.id, BOB.permissionId);
    await edit(a, 'weekly', `Не для Боба с ${name}`);
    await until('the edit asks for a sign-in', () => state(a) === 'signin', 2000);
    await pause(200);
    assert.equal(exchanges(bob), 0);
    assert.equal(state(a), 'signin');
    platform.answer(bob);
    await assert.rejects(a.sync.signIn(), WrongAccount);
    assert.equal(await platform.signIn.account(), null, 'the refused account goes, also when it was signed in before');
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

/** What a promise has done after `ms`: 'resolved', the name of its error, or 'pending'. */
const outcome = (p: Promise<unknown>, ms = 1500) =>
  Promise.race([p.then(() => 'resolved', (e: Error) => e.name === 'Error' ? e.constructor.name : e.name), pause(ms).then(() => 'pending')]);
const upload = (r: { path: string }) => r.path === '/upload/drive/v3/files';
const boundTo = async (tab: Tab) => {
  const raw = (await tab.backend.readSync()).records.find(([key]) => key === 'state')?.[1];
  return raw ? (JSON.parse(raw) as { account: string }).account : null;
};

test('disconnect and cancel stop a connection that is being made at once; cancel never removes a binding', async () => {
  // The first upload never answers: the notebook is bound, the first exchange hangs. Disconnect
  // waits for nothing, and removes the binding.
  accounts();
  let tab = await profile().tab();
  tab.answer(alice);
  let offer = await tab.sync.preview();
  alice.stall(upload);
  let connecting = offer.connect();
  connecting.catch(() => {});
  // Uploading: the stall is spent, and the binding written.
  await until('uploading', () => alice.requests.some(upload));
  assert.equal(await outcome(tab.sync.disconnect()), 'resolved');
  assert.equal(await bound(tab), false);
  await outcome(connecting);
  assert.equal(state(tab), 'off');
  assert.equal(await tab.sync.preview().catch((e: Error) => e.name), 'AbortError', 'a new preview can start');

  // The same, with a cancel: the binding is written, so the notebook stays connected and syncs.
  accounts();
  let p = profile();
  tab = await p.tab();
  tab.answer(alice);
  offer = await tab.sync.preview();
  alice.stall(upload);
  connecting = offer.connect();
  connecting.catch(() => {});
  // Uploading: the stall is spent, and the binding written.
  await until('uploading', () => alice.requests.some(upload));
  assert.equal(await outcome(offer.cancel()), 'resolved');
  assert.equal(await outcome(connecting), 'resolved');
  assert.equal(await boundTo(tab), ALICE.permissionId);
  await until('synced', () => state(tab) === 'synced' && tab.sync.view().status.unsent === 0);
  assert.equal(tab.sync.view().account?.email, ALICE.emailAddress);
  assert.ok(packets(alice) > 0);

  // The listing of the join never answers: cancel ends the attempt before anything is written; sync()
  // and disconnect() wait for nothing.
  accounts();
  p = profile();
  tab = await p.tab();
  tab.answer(alice);
  offer = await tab.sync.preview();
  let listing = false;
  void alice.stall((r) => r.path === '/drive/v3/files').then(() => (listing = true));
  connecting = offer.connect();
  connecting.catch(() => {});
  const ended = settled(connecting);
  await until('the join reaches its listing', () => listing, { gone: () => ended() && 'connect() ended first' });
  assert.equal(await outcome(offer.cancel()), 'resolved');
  assert.equal(await outcome(connecting), 'AbortError');
  assert.equal(await outcome(tab.sync.sync()), 'resolved');
  assert.equal(await outcome(tab.sync.disconnect()), 'resolved');
  assert.equal(await bound(tab), false);
  assert.equal(p.storage.getItem('mael:google-account'), null);

  // The signal aborts right after the confirmation, before the join wrote anything: nothing stays.
  accounts();
  p = profile();
  tab = await p.tab();
  tab.answer(alice);
  const controller = new AbortController();
  offer = await tab.sync.preview(controller.signal);
  connecting = offer.connect();
  connecting.catch(() => {});
  controller.abort();
  assert.equal(await outcome(connecting), 'AbortError');
  await pause(200);
  assert.equal(await bound(tab), false);
  assert.equal(packets(alice), 0);
  assert.equal(p.storage.getItem('mael:google-account'), null);
  assert.equal(p.storage.getItem('mael:sync-account'), null);
});

test('a disconnect meant for one account removes nothing once another tab bound another, also while this tab joins', async () => {
  // This tab's join to Alice hangs on its listing; meanwhile another tab connects Bob.
  accounts();
  const p = profile();
  const a = await p.tab();
  a.answer(alice);
  const offer = await a.sync.preview();
  let listing = false;
  void alice.stall((r) => r.path === '/drive/v3/files').then(() => (listing = true));
  const connecting = offer.connect();
  connecting.catch(() => {});
  const ended = settled(connecting);
  await until('the join reaches its listing', () => listing, { gone: () => ended() && 'connect() ended first' });
  const b = await p.tab();
  await connect(b, bob);
  assert.equal(await boundTo(b), BOB.permissionId);
  assert.equal(await outcome(a.sync.disconnect(ALICE.permissionId)), 'AlreadyConnected');
  assert.equal(await boundTo(b), BOB.permissionId, 'Bob stays');
  assert.notEqual(await outcome(connecting), 'pending', 'this tab\'s attempt ended');
  await until('a shows Bob', () => a.sync.view().account?.email === BOB.emailAddress && state(a) !== 'off');
  assert.notEqual(state(b), 'off');

  // Connected, not joining: the same.
  assert.equal(await outcome(b.sync.disconnect(ALICE.permissionId)), 'AlreadyConnected');
  assert.equal(await boundTo(b), BOB.permissionId);
  // Meant for the account bound, or for none: it disconnects.
  assert.equal(await outcome(a.sync.disconnect(BOB.permissionId)), 'resolved');
  assert.equal(await bound(a), false);
  await until('b off', () => state(b) === 'off');
});

test('a disconnect meant for one account that meets another for a moment, then its own again, leaves the tab syncing', async () => {
  accounts();
  const a = await profile().tab();
  await connect(a, alice);
  // Writes as another tab would, with nobody told: only what storage shows can wake this tab.
  const commit = a.backend.commitSync.bind(a.backend);
  const readSync = a.backend.readSync.bind(a.backend);
  const bindTo = async (id: string) => {
    const read = await readSync();
    const raw = read.records.find(([key]) => key === 'state')![1];
    await commit({ revision: read.revision, syncRevision: read.syncRevision, nextRevision: 'other-' + id, putRecords: [['state', JSON.stringify({ ...JSON.parse(raw), account: id })]] });
  };
  let stage = 0;
  a.backend.commitSync = async (c) => {
    // The removal meets Bob's binding: refused, and read again.
    if (stage === 0 && c.removeRecords?.length) [stage] = [1, await bindTo(BOB.permissionId)];
    return commit(c);
  };
  a.backend.readSync = async (ids, query) => {
    const read = await readSync(ids, query);
    // That read shows Bob; right after it, Alice is back.
    if (stage === 1) [stage] = [2, await bindTo(ALICE.permissionId)];
    return read;
  };
  assert.equal(await outcome(a.sync.disconnect(ALICE.permissionId)), 'Error');
  assert.equal(stage, 2);
  assert.equal(await boundTo(a), ALICE.permissionId);
  await until('syncing again', () => state(a) === 'synced');
  await edit(a, 'weekly', 'После отказа');
  await until('the edit goes', () => state(a) === 'synced' && a.sync.view().status.unsent === 0);
  assert.ok([...alice.files.values()].some((f) => new TextDecoder().decode(f.data).includes('После отказа')));
});

test('a disconnect meant for one account that meets another for a moment, then none, ends disconnected and says nothing false', async () => {
  accounts();
  const p = profile();
  const a = await p.tab();
  await connect(a, alice);
  const commit = a.backend.commitSync.bind(a.backend);
  const readSync = a.backend.readSync.bind(a.backend);
  const write = async (change: (raw: string) => Partial<Parameters<typeof commit>[0]>) => {
    const read = await readSync();
    const raw = read.records.find(([key]) => key === 'state')![1];
    await commit({ revision: read.revision, syncRevision: read.syncRevision, nextRevision: 'other-' + Math.random(), ...change(raw) });
  };
  let stage = 0;
  a.backend.commitSync = async (c) => {
    if (stage === 0 && c.removeRecords?.length) {
      stage = 1;
      await write((raw) => ({ putRecords: [['state', JSON.stringify({ ...JSON.parse(raw), account: BOB.permissionId })]] }));
    }
    return commit(c);
  };
  a.backend.readSync = async (ids, query) => {
    const read = await readSync(ids, query);
    // That read shows Bob; right after it, the other tab disconnects.
    if (stage === 1) {
      stage = 2;
      const all = await readSync();
      await write(() => ({ removeRecords: all.records.map(([key]) => key) }));
    }
    return read;
  };
  assert.equal(await outcome(a.sync.disconnect(ALICE.permissionId)), 'resolved');
  assert.equal(stage, 2);
  assert.equal(await bound(a), false);
  assert.equal(state(a), 'off');
  assert.equal(a.sync.view().account, null);
  assert.equal(p.storage.getItem('mael:google-account'), null, 'signed out');
});

test('a request that never answers ends, and sync, signing in again and another tab\'s disconnect come through', async () => {
  accounts();
  const p = profile();
  const limits = { request: 300, read: 300 };
  const platform = p.web();
  const a = await p.tab(platform, { limits });
  const b = await p.tab();
  await connect(a, alice);
  // An upload that never answers holds a's exchange until its limit.
  alice.stall(upload);
  await edit(a, 'weekly', 'Зависло');
  await until('uploading', () => alice.requests.some(upload));
  assert.equal(await outcome(a.sync.sync(), 3000), 'resolved');
  await until('sent after all', () => state(a) === 'synced' && a.sync.view().status.unsent === 0);
  // Signing in again while an upload hangs.
  alice.stall(upload);
  await edit(a, 'weekly', 'Снова зависло');
  await until('uploading again', () => alice.requests.filter(upload).length >= 3);
  platform.answer(alice);
  assert.equal(await outcome(a.sync.signIn(), 3000), 'resolved');
  // Another tab disconnects while a's upload hangs: a follows.
  alice.stall(upload);
  await edit(a, 'weekly', 'И ещё');
  await until('uploading once more', () => alice.requests.filter(upload).length >= 5);
  await b.sync.disconnect();
  await until('a follows', () => state(a) === 'off' && a.sync.view().account === null);
});

test('a launch whose first read of the connection fails still syncs once storage answers', async () => {
  accounts();
  const p = profile();
  const first = await p.tab();
  await connect(first, alice);
  first.close();
  let failures = 1;
  const backend = indexedDbBackend(p.name, indexedDB, IDBKeyRange);
  const store = await openStoreWith(seed, backend, { saveDelay: 5 });
  const readSync = backend.readSync;
  backend.readSync = (ids, query) => (failures-- > 0 ? Promise.reject(new Error('busy')) : readSync(ids, query));
  const platform = p.web();
  const sync = cloudSync({ backend, signIn: platform.signIn, memory: p.storage, engine: { editDelay: 30, interval: 1e9, lockName: p.name } });
  cleanups.push(() => (sync.close(), backend.close()));
  await until('the first read failed', () => failures < 1);
  assert.notEqual(sync.view().status.state, 'off', 'not known is not "not connected"');
  store.update('weekly', { title: 'После сбоя' });
  await store.flush();
  await until('bound again', () => sync.view().status.state === 'signin');
  platform.answer(alice);
  await sync.signIn();
  await until('sent', () => sync.view().status.state === 'synced' && sync.view().status.unsent === 0);
});

test('sync now and wake in a tab without the lock exchange through the tab that holds it', async () => {
  accounts();
  const [p, q] = [profile(), profile()];
  const a = await p.tab();
  const b = await p.tab();
  const other = await q.tab();
  await connect(a, alice);
  await connect(other, alice);
  await a.sync.sync();
  await edit(other, 'weekly', 'С телефона');
  await until('sent', () => state(other) === 'synced' && other.sync.view().status.unsent === 0);
  await b.sync.sync();
  await until('arrived through a', () => title(b, 'weekly') === 'С телефона');
  await edit(other, 'weekly', 'Ещё раз');
  await until('sent again', () => state(other) === 'synced' && other.sync.view().status.unsent === 0);
  b.sync.wake();
  await until('woken through a', () => title(b, 'weekly') === 'Ещё раз');
  // No echo: the nudge is answered with an exchange, not with another nudge.
  const before = alice.requests.length;
  await pause(500);
  assert.ok(alice.requests.length - before < 4, String(alice.requests.length - before));
});

test('a disconnect whose sign-out alone fails says so, and the next one signs out', async () => {
  accounts();
  const p = profile();
  const platform = p.web();
  const tab = await p.tab(platform);
  await connect(tab, alice);
  const signOut = platform.signIn.signOut;
  platform.signIn.signOut = () => Promise.reject(new Error('no'));
  await assert.rejects(tab.sync.disconnect(), NotSignedOut);
  assert.equal(await bound(tab), false);
  assert.equal(state(tab), 'off');
  platform.signIn.signOut = signOut;
  await tab.sync.disconnect();
  assert.equal(await platform.signIn.account(), null);
});

test('a tab whose disconnect failed follows a disconnect in another tab', async () => {
  accounts();
  const p = profile();
  const [a, b] = [await p.tab(), await p.tab()];
  await connect(a, alice);
  await until('b follows', () => state(b) !== 'off');
  const commitSync = a.backend.commitSync;
  a.backend.commitSync = () => Promise.reject(new Error('disk full'));
  await assert.rejects(a.sync.disconnect());
  a.backend.commitSync = commitSync;
  await b.sync.disconnect();
  await until('a follows', () => state(a) === 'off' && a.sync.view().account === null);
});

test('of two tabs joining two accounts at once, the one that binds second is refused and keeps nothing', async () => {
  accounts();
  const p = profile();
  // Sign-ins of their own: on the web, tabs of one profile share theirs, and the second would end the first's.
  const [a, b] = [await p.tab(desktop()), await p.tab(desktop())];
  a.answer(alice);
  const first = await a.sync.preview();
  b.answer(bob);
  const second = await b.sync.preview();
  // Alice's join binds the notebook only once bob's has.
  let release = () => {};
  const gate = new Promise<void>((r) => (release = r));
  let held = false;
  const commitSync = a.backend.commitSync;
  a.backend.commitSync = async (commit) => {
    if (!held) {
      held = true;
      await gate;
    }
    return commitSync(commit);
  };
  const joining = first.connect();
  joining.catch(() => {});
  await until('alice about to bind', () => held);
  await second.connect();
  release();
  await assert.rejects(joining, AlreadyConnected);
  assert.equal(await boundTo(a), BOB.permissionId);
  assert.equal(JSON.parse(p.storage.getItem('mael:sync-account') ?? 'null')?.id, BOB.permissionId);
  assert.equal(packets(alice), 0);
  await until('a follows', () => a.sync.view().account?.id === BOB.permissionId);
});

test('a preview that replaces one still counting undoes both sign-ins when it fails', async () => {
  accounts();
  const p = profile();
  const tab = await p.tab();
  tab.answer(alice, 'close');
  // The first count waits until the second preview is over.
  let release = () => {};
  let held: Promise<void> | null = new Promise((r) => (release = r));
  const real = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const answer = await real(url, init);
    const gate = held;
    if (gate && String(url).startsWith(alice.origin + '/drive/v3/files')) {
      held = null;
      await gate;
    }
    return answer;
  }) as typeof fetch;
  try {
    const first = tab.sync.preview();
    first.catch(() => {});
    await until('counting', () => held === null);
    await assert.rejects(tab.sync.preview(), { name: 'AbortError' });
    release();
    // Replaced: it rejects, whichever way it ends.
    await assert.rejects(first);
  } finally {
    globalThis.fetch = real;
  }
  assert.equal(p.storage.getItem('mael:google-account'), null);
  assert.equal(await bound(tab), false);
});

test('no request leaves while a sign-in of this notebook changes the account', async () => {
  accounts();
  const p = profile();
  const platform = desktop();
  const tab = await p.tab(platform);
  await connect(tab, alice);
  // Bob's sign-in ends between the account check of a request and the request; refused, he stays a while.
  let release = () => {};
  const signedOut = new Promise<void>((r) => (release = r));
  const signOut = platform.signIn.signOut;
  platform.signIn.signOut = async () => {
    await signedOut;
    return signOut();
  };
  const account = platform.signIn.account;
  let armed = true;
  platform.signIn.account = async () => {
    const answer = await account();
    if (armed && answer?.id === ALICE.permissionId && tab.sync.view().status.state !== 'off') {
      armed = false;
      platform.answer(bob);
      void tab.sync.signIn().catch(() => {});
      await pause(20);
    }
    return answer;
  };
  await edit(tab, 'weekly', 'Секрет Алисы');
  await until('checked', () => !armed);
  await pause(500);
  release();
  assert.equal(exchanges(bob), 0);
});

test('typing in another tab never waits longer than a settle when the clock goes back', async () => {
  accounts();
  const p = profile();
  let skew = 0;
  const a = await p.tab(p.web(), { engine: { editDelay: 30, interval: 1e9, lockName: p.name, now: () => Date.now() + skew } });
  const b = await p.tab();
  await connect(a, alice);
  await edit(b, 'weekly', '1');
  await pause(300);
  skew = -3600_000;
  await edit(b, 'weekly', '2');
  await until('uploaded', () => [...alice.files.values()].some((f) => new TextDecoder().decode(f.data).includes('"title":"2"')));
});

test('a disconnect whose read of the connection fails leaves the notebook syncing', async () => {
  accounts();
  const p = profile();
  const tab = await p.tab();
  await connect(tab, alice);
  const before = packets(alice);
  const readSync = tab.backend.readSync;
  tab.backend.readSync = () => Promise.reject(new Error('busy'));
  await assert.rejects(tab.sync.disconnect());
  tab.backend.readSync = readSync;
  await edit(tab, 'weekly', 'После неудачного отключения');
  await until('sent', () => packets(alice) > before);
  assert.equal(await boundTo(tab), ALICE.permissionId);
});

test('a preview replaced while its count hangs ends', async () => {
  accounts();
  const tab = await profile().tab();
  tab.answer(alice, 'close');
  alice.stall((r) => r.path === '/drive/v3/files');
  const first = tab.sync.preview();
  first.catch(() => {});
  await until('counting', () => alice.requests.some((r) => r.path === '/drive/v3/files'));
  await assert.rejects(tab.sync.preview(), { name: 'AbortError' });
  assert.equal(await outcome(first), 'AbortError');
});

test('a sign-in replaced while it waits for Google holds no request back', async () => {
  accounts();
  const p = profile();
  const first = await p.tab();
  await connect(first, alice);
  first.close();
  const tab = await p.tab();
  await until('signin', () => state(tab) === 'signin');
  // The first sign-in never hears from about.get; the second one does.
  alice.stall((r) => r.path === '/drive/v3/about');
  tab.answer(alice, alice);
  const asked = alice.requests.filter((r) => r.path === '/drive/v3/about').length;
  const replaced = tab.sync.signIn();
  replaced.catch(() => {});
  await until('asking', () => alice.requests.filter((r) => r.path === '/drive/v3/about').length > asked);
  await tab.sync.signIn();
  await assert.rejects(replaced, { name: 'AbortError' });
  await edit(tab, 'weekly', 'После второго входа');
  await until('sent', () => state(tab) === 'synced' && tab.sync.view().status.unsent === 0);
});

test('sync now in a tab without the lock ends a backoff in the tab that holds it', async () => {
  accounts();
  const p = profile();
  const a = await p.tab();
  const b = await p.tab();
  await connect(a, alice);
  await until('b follows', () => state(b) !== 'off');
  alice.fail(upload, { status: 403, body: { error: { errors: [{ reason: 'storageQuotaExceeded' }], code: 403, message: 'The user has exceeded their Drive storage quota' } } });
  await edit(a, 'weekly', 'Места нет');
  await until('full', () => state(a) === 'full');
  // Space freed; the person asks for sync where the lock is not.
  await b.sync.sync();
  // Sooner than the backoff of a first failure (at least a second).
  await until('sent at once', () => state(a) === 'synced' && a.sync.view().status.unsent === 0, 600);
});

test('a disconnect while signing in again ends both without a crash', async () => {
  accounts();
  const p = profile();
  const platform = desktop();
  const tab = await p.tab(platform);
  await connect(tab, alice);
  // Once the sign-in returned and the binding was read, the next look at the account waits for a disconnect.
  const signIn = platform.signIn.signIn;
  let armed = false;
  platform.signIn.signIn = async (signal) => {
    const account = await signIn(signal);
    armed = true;
    return account;
  };
  const account = platform.signIn.account;
  let looks = 0;
  let disconnecting: Promise<void> | null = null;
  platform.signIn.account = async () => {
    if (armed && ++looks === 2) await (disconnecting = tab.sync.disconnect());
    return account();
  };
  platform.answer(alice);
  const outcomeOfSignIn = await tab.sync.signIn().then(() => 'resolved', (e: Error) => e.constructor.name);
  assert.notEqual(outcomeOfSignIn, 'TypeError');
  await disconnecting;
  assert.equal(state(tab), 'off');
  assert.equal(await bound(tab), false);
});

test('a preview started while a cancel undoes the one before leaves neither account', async () => {
  accounts();
  const p = profile();
  const tab = await p.tab();
  tab.answer(alice, 'close');
  const first = await tab.sync.preview();
  const cancelling = first.cancel();
  await assert.rejects(tab.sync.preview(), { name: 'AbortError' });
  await cancelling;
  assert.equal(p.storage.getItem('mael:google-account'), null);
});

test('signing in again in one of two reloaded tabs ends "sign in" in the other too', async () => {
  accounts();
  const p = profile();
  const first = await p.tab();
  await connect(first, alice);
  first.close();
  const [a, b] = [await p.tab(), await p.tab()];
  await until('both ask for a sign-in', () => state(a) === 'signin' && state(b) === 'signin');
  a.answer(alice);
  await a.sync.signIn();
  // B's edits go out through A, which holds the lock: B says so instead of asking for a sign-in.
  await until('b no longer asks', () => state(b) !== 'signin', 1500);
  await edit(b, 'weekly', 'Из B');
  await until('sent', () => [...alice.files.values()].some((f) => new TextDecoder().decode(f.data).includes('Из B')));
});

test('a cancel whose read of the binding fails afterwards leaves no account once storage answers', async () => {
  accounts();
  const p = profile();
  const tab = await p.tab();
  tab.answer(alice);
  const offer = await tab.sync.preview();
  // The stall itself: preview() asked for a start token already.
  let joining = false;
  void alice.stall((r) => r.path === '/drive/v3/changes/startPageToken').then(() => (joining = true));
  const connecting = offer.connect();
  connecting.catch(() => {});
  const ended = settled(connecting);
  await until('the join asks for its start token', () => joining, { gone: () => ended() && 'connect() ended first' });
  // Storage is down until the cancel has ended, whatever reads come meanwhile: the sign-out it owes waits.
  const readSync = tab.backend.readSync;
  let down = true;
  tab.backend.readSync = (ids, query) => (down ? Promise.reject(new Error('storage')) : readSync(ids, query));
  await offer.cancel();
  await assert.rejects(connecting);
  assert.notEqual(p.storage.getItem('mael:google-account'), null, 'not settled while storage is down');
  down = false;
  // Signed out and off are two steps that run side by side: both are waited for.
  await until('signed out and off once storage answers', () => p.storage.getItem('mael:google-account') === null && state(tab) === 'off', 4000);
  assert.equal(await bound(tab), false);
});

// ---- Random sequences ----
// Screens may call the actions in any order and at any moment. Each sequence runs random actions on one
// or two tabs, with storage and network faults or without, then checks:
// - whenever no operation of any tab is under way, the sign-in holds the account storage binds the
//   notebook to, or none;
// - a bound notebook syncs: alone in its tab, signed in with the bound account, an edit reaches Drive.
// MAEL_RANDOM=<sequences> runs more; MAEL_SEED=<n> starts elsewhere.

/** A small fast generator, so that a seed replays its sequence. */
function random(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const sequences = Number(process.env.MAEL_RANDOM ?? 25);
const firstSeed = Number(process.env.MAEL_SEED ?? 1);

for (const [tabs, faults] of [[1, 0], [1, 0.1], [2, 0], [2, 0.1]] as const) {
  test(`random sequences in ${tabs} tab(s), faults ${faults}: one sign-in rule, and sync that goes on`, { timeout: 600_000 }, async () => {
    const real = globalThis.fetch;
    const problems: string[] = [];
    try {
      for (let seed = firstSeed; seed < firstSeed + sequences; seed++) {
        const found = await sequence(seed, tabs, faults, real);
        if (found.length) problems.push(`seed ${seed}: ${found.join('; ')}`);
        if (problems.length >= 5 && !process.env.MAEL_RANDOM) break;
      }
    } finally {
      globalThis.fetch = real;
    }
    assert.deepEqual(problems, []);
  });
}

async function sequence(seed: number, count: number, rate: number, real: typeof fetch): Promise<string[]> {
  accounts();
  const r = random(seed * 7919 + count * 31 + Math.round(rate * 100));
  const p = profile();
  let faulty = rate > 0;
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    if (faulty) await pause(r() * 10);
    if (faulty && r() < rate) throw new TypeError('network');
    return real(url, init);
  }) as typeof fetch;
  // Web tabs of one profile share one sign-in; a single tab is the web or the desktop.
  const desk = count === 1 && r() < 0.5;
  const platforms = Array.from({ length: count }, () => (desk ? desktop() : p.web()));
  /** A tab whose storage fails now and then, like the network, while `faulty`. */
  async function open(platform: Platform) {
    // As the app: the desktop window settles its sign-in at launch.
    const tab = await p.tab(platform, { alone: desk });
    for (const name of ['readSync', 'commitSync'] as const) {
      const method = tab.backend[name] as (...args: unknown[]) => Promise<unknown>;
      (tab.backend as unknown as Record<string, unknown>)[name] = async (...args: unknown[]) => {
        if (faulty) await pause(r() * 4);
        if (faulty && r() < rate) throw new Error('storage');
        return method.apply(tab.backend, args);
      };
    }
    return tab;
  }
  const tabs: Tab[] = [];
  for (const platform of platforms) tabs.push(await open(platform));
  const found: string[] = [];
  const log: string[] = [];
  const pending = new Set<Promise<unknown>>();
  const offers = new Map<Promise<unknown>, { tab: number; offer: Awaited<ReturnType<CloudSync['preview']>> }>();
  const track = (name: string, run: Promise<unknown>, after?: (ok: boolean, e?: unknown) => void) => {
    log.push(name);
    const since = reloads;
    if (!/disconnect|sync$/.test(name)) void run.finally(() => since === reloads && (left = false)).catch(() => {});
    const done = run.then(
      (value) => (log.push(name + ':ok'), after?.(true), value),
      (e: Error) => (log.push(`${name}:${e.name === 'Error' ? e.constructor.name : e.name}`), after?.(false, e)),
    );
    pending.add(done);
    void done.finally(() => pending.delete(done));
    return run;
  };
  const accountOf = (t: number) => platforms[t].signIn.account().catch(() => null);
  /** Who answers tab t's next window; an answer no window took (a refused preview) is gone. */
  const say = (t: number, who: FakeDrive | 'close') => {
    platforms[t].reset!();
    platforms[t].answer(who);
  };
  /** A tab reloaded (on the web always, as it settles nothing at launch): the next operation's end settles what it left. */
  let left = false;
  let reloads = 0;
  async function rule(when: string) {
    if (pending.size || offers.size || left) return;
    const binding = await boundTo(tabs[0]).catch(() => undefined);
    if (binding === undefined) return;
    for (let t = 0; t < count; t++) {
      const signed = (await accountOf(t))?.id ?? null;
      if (signed !== null && signed !== binding) found.push(`${when}: tab ${t} signed in to ${signed}, binding ${binding}`);
    }
  }

  const steps = 4 + Math.floor(r() * 8);
  for (let k = 0; k < steps && !found.length; k++) {
    const t = Math.floor(r() * count);
    const tab = tabs[t];
    const x = r();
    if (x < 0.3) {
      const who = r() < 0.7 ? alice : r() < 0.6 ? bob : 'close';
      say(t, who);
      const name = `${t}.preview#${k}(${who === 'close' ? 'x' : who === alice ? 'a' : 'b'})`;
      const asked = track(name, tab.sync.preview());
      asked.then((offer) => {
        const entry = { tab: t, offer: offer as Awaited<ReturnType<CloudSync['preview']>> };
        const key = Promise.resolve(k);
        offers.set(key, entry);
        if (r() < 0.75) {
          setTimeout(() => {
            // Reloaded meanwhile: the screen that would press went with the tab.
            if (tabs[t] !== tab) return;
            offers.delete(key);
            track(`${t}.connect#${k}`, entry.offer.connect());
          }, r() * 20);
        }
      }, () => {});
      if (r() < 0.6) await Promise.race([asked.catch(() => {}), pause(150)]);
    } else if (x < 0.42 && offers.size) {
      const [key, entry] = [...offers][Math.floor(r() * offers.size)];
      offers.delete(key);
      track(`${entry.tab}.cancel`, entry.offer.cancel());
    } else if (x < 0.55) {
      track(`${t}.disconnect`, tab.sync.disconnect());
    } else if (x < 0.65) track(`${t}.sync`, tab.sync.sync());
    else if (x < 0.7) tab.sync.wake();
    else if (x < 0.8) {
      const who = r() < 0.7 ? alice : bob;
      say(t, who);
      track(`${t}.signIn(${who === alice ? 'a' : 'b'})`, tab.sync.signIn());
    } else if (x < 0.88) {
      // A reload: the tab's operations and offers go with it; a desktop window keeps its sign-in.
      // The web does not settle at launch: what the closed tab had under way, or still due because
      // storage did not answer, waits for the next operation (a documented limit). The desktop settles.
      if (!desk || pending.size || [...offers.values()].some((entry) => entry.tab === t)) left = true;
      reloads++;
      for (const [key, entry] of [...offers]) if (entry.tab === t) offers.delete(key);
      // Gone at once: a press timed for its screen never comes.
      tabs[t] = undefined as unknown as Tab;
      tab.close();
      platforms[t] = desk ? platforms[t] : p.web();
      tabs[t] = await open(platforms[t]);
      log.push(`${t}.reload`);
    } else void edit(tab, 'weekly', `e${k}`).catch(() => {});
    await pause(r() < 0.3 ? 0 : r() * 50);
    if (!faulty) await rule(`after ${log.at(-1)}`);
  }

  // Quiet: no faults, every operation over, offers left open are cancelled.
  faulty = false;
  for (let w = 0; w < 300 && pending.size; w++) await pause(20);
  for (const name of [...pending].length ? ['still running'] : []) found.push(`${name}: ${log.join(' ')}`);
  for (const [key, entry] of [...offers]) {
    offers.delete(key);
    await entry.offer.cancel().catch(() => {});
  }
  // A read now settles what an unreadable storage left due; an operation what a reload left.
  for (const tab of tabs) tab.sync.wake();
  if (left) {
    say(0, 'close');
    await tabs[0].sync.preview().catch(() => {});
  }
  await pause(200);
  await rule('at the end');

  // One tab alone, as after closing the others.
  const t = Math.floor(r() * count);
  for (let o = 0; o < count; o++) if (o !== t) tabs[o].close();
  const tab = tabs[t];
  await pause(100);
  const binding = await boundTo(tab);
  if (binding && !found.length) {
    const drive = binding === ALICE.permissionId ? alice : bob;
    const sent = (text: string) => [...drive.files.values()].some((f) => new TextDecoder().decode(f.data).includes(text));
    // As it is, before anything that repairs: it sends, or it says honestly that it needs a sign-in.
    await edit(tab, 'weekly', `as is ${seed}`);
    // After a storage fault the engine may wait out a backoff of a few seconds first.
    let arrived = await until('sent as is', () => sent(`as is ${seed}`), rate ? 7000 : 1500).then(() => true, () => false);
    if (!arrived && state(tab) === 'offline') {
      // What the app does when the window comes back to the front.
      tab.sync.wake();
      arrived = await until('sent after wake', () => sent(`as is ${seed}`), 1500).then(() => true, () => false);
    }
    if (!arrived && state(tab) !== 'signin') found.push('standstill as is: ' + JSON.stringify(tab.sync.view().status));
    // This tab may hold no token (on the web each tab has its own): sign in again in any case.
    say(t, drive);
    await tab.sync.signIn().catch((e: Error) => found.push('sign-in again: ' + e.message));
    await tab.sync.sync();
    await edit(tab, 'weekly', `final ${seed}`);
    await until('sent', () => [...drive.files.values()].some((f) => new TextDecoder().decode(f.data).includes(`final ${seed}`)), 2000)
      .catch(() => found.push('standstill: ' + JSON.stringify(tab.sync.view().status)));
  }
  if (found.length) found.push(`[${desk ? 'desktop' : 'web'}] ${log.join(' ')}`);
  for (const each of tabs) each.close();
  return found;
}

test('on the desktop files on a slow line arrive on the first try, within the fixed read limit', async () => {
  accounts();
  // Two packets of another device wait in alice's Drive.
  const other = await profile().tab();
  await connect(other, alice);
  await edit(other, 'weekly', 'С другого устройства');
  await until('sent', () => state(other) === 'synced' && other.sync.view().status.unsent === 0);
  // The desktop bridge answers a file read only once its whole body is in, here after 300 ms; a read
  // may take 1 s, any other request 100 ms.
  const platform = desktop();
  const fetch = platform.signIn.fetch;
  platform.signIn.fetch = async (url, init) => {
    if (/alt=media/.test(url)) await pause(300);
    return fetch(url, init);
  };
  const tab = await profile().tab(platform, { limits: { request: 100, per10KB: 10, read: 1000 } });
  await connect(tab, alice);
  await until('arrived', () => title(tab, 'weekly') === 'С другого устройства');
});

test('on the desktop a file listed before a restart arrives after it on a slow line', async () => {
  accounts();
  const other = await profile().tab();
  await connect(other, alice);
  const p = profile();
  const platform = desktop();
  let slow = false;
  let cut = false;
  const fetch = platform.signIn.fetch;
  platform.signIn.fetch = async (url, init) => {
    if (cut && /alt=media/.test(url)) throw new CloudError('offline', 'Google Drive is unreachable');
    if (slow && /alt=media/.test(url)) await pause(300);
    return fetch(url, init);
  };
  const limits = { request: 100, per10KB: 10, read: 1000 };
  let tab = await p.tab(platform, { limits, alone: true });
  await connect(tab, alice);
  // The packet is listed and stored to read, but the network cuts every read; then the app restarts.
  cut = true;
  await edit(other, 'weekly', 'Издалека');
  await until('sent', () => state(other) === 'synced' && other.sync.view().status.unsent === 0);
  await tab.sync.sync();
  await until('cut', () => state(tab) === 'offline');
  tab.close();
  [cut, slow] = [false, true];
  tab = await p.tab(platform, { limits, alone: true });
  await until('arrived', () => title(tab, 'weekly') === 'Издалека', 8000);
});

test('a disconnect that fails during the first exchange keeps the lock, so a tab without a token does not ask for a sign-in', async () => {
  accounts();
  const p = profile();
  const [a, b] = [await p.tab(), await p.tab()];
  a.answer(alice);
  const offer = await a.sync.preview();
  alice.stall(upload);
  const connecting = offer.connect();
  connecting.catch(() => {});
  await until('uploading', () => alice.requests.some(upload));
  // B has no token of its own; it waits for the lock.
  await until('b follows', () => b.sync.view().account?.id === ALICE.permissionId || state(b) !== 'off');
  const commitSync = a.backend.commitSync;
  a.backend.commitSync = () => Promise.reject(new Error('disk full'));
  await assert.rejects(a.sync.disconnect(), /disk full/);
  a.backend.commitSync = commitSync;
  assert.equal(await bound(a), true);
  await edit(b, 'weekly', 'Из B');
  await until('sent by a', () => [...alice.files.values()].some((f) => new TextDecoder().decode(f.data).includes('Из B')));
  await pause(300);
  assert.notEqual(state(b), 'signin');
});

test('a web reload of a bound notebook signs out another account left signed in', async () => {
  accounts();
  const p = profile();
  let tab = await p.tab();
  await connect(tab, alice);
  tab.close();
  // Bob left signed in (a refused sign-in whose settling could not read storage, then a reload).
  p.storage.setItem('mael:google-account', JSON.stringify({ id: BOB.permissionId, email: BOB.emailAddress }));
  tab = await p.tab();
  await until('signed out', () => p.storage.getItem('mael:google-account') === null, 2000);
  assert.equal(await boundTo(tab), ALICE.permissionId);
});

test('a read that vanishes always ends at the fixed read limit, also after many did', async () => {
  accounts();
  const other = await profile().tab();
  await connect(other, alice);
  const platform = desktop();
  let hang = false;
  const fetch = platform.signIn.fetch;
  platform.signIn.fetch = async (url, init) => {
    if (hang && /alt=media/.test(url)) await new Promise(() => {});
    return fetch(url, init);
  };
  const tab = await profile().tab(platform, { limits: { request: 100, per10KB: 10, read: 150 } });
  await connect(tab, alice);
  hang = true;
  await edit(other, 'weekly', 'Сквозь туннель');
  await until('sent', () => state(other) === 'synced' && other.sync.view().status.unsent === 0);
  for (let n = 0; n < 5; n++) await tab.sync.sync();
  const begun = Date.now();
  await tab.sync.sync();
  assert.ok(Date.now() - begun < 600, String(Date.now() - begun));
  hang = false;
  await tab.sync.sync();
  await until('arrived', () => title(tab, 'weekly') === 'Сквозь туннель');
});

test('coming back to the window ends a read that hangs longer than usual', async () => {
  accounts();
  const other = await profile().tab();
  await connect(other, alice);
  const platform = desktop();
  let hang = false;
  let hanging = false;
  const fetch = platform.signIn.fetch;
  platform.signIn.fetch = async (url, init) => {
    if (hang && /alt=media/.test(url)) {
      hanging = true;
      await new Promise(() => {});
    }
    return fetch(url, init);
  };
  // A read may take 2 s; one that ran past 50 ms goes on wake().
  const tab = await profile().tab(platform, { limits: { request: 1000, per10KB: 10, read: 2000, cutAfter: 50 } });
  await connect(tab, alice);
  hang = true;
  await edit(other, 'weekly', 'Где-то в пути');
  await until('sent', () => state(other) === 'synced' && other.sync.view().status.unsent === 0);
  const begun = Date.now();
  const syncing = tab.sync.sync();
  // The read hangs and has run past cutAfter: measured from its start, as the product does.
  const synced = settled(syncing);
  await until('a read hangs', () => hanging, { gone: () => synced() && 'the sync ended without it' });
  await pause(60);
  hang = false;
  tab.sync.wake();
  await syncing;
  assert.ok(Date.now() - begun < 1000, String(Date.now() - begun));
  // And the engine goes again at once, not after the backoff of the read it ended.
  await until('arrived', () => title(tab, 'weekly') === 'Где-то в пути', 1000);
});

test('after a long read was cut, the status is no longer offline while the same file loads again', async () => {
  accounts();
  const other = await profile().tab();
  await connect(other, alice);
  const platform = desktop();
  let mode: 'hang' | 'slow' | null = null;
  let [hanging, reading] = [false, false];
  const fetch = platform.signIn.fetch;
  platform.signIn.fetch = async (url, init) => {
    if (mode === 'hang' && /alt=media/.test(url)) {
      hanging = true;
      await new Promise(() => {});
    }
    if (mode === 'slow' && /alt=media/.test(url)) {
      reading = true;
      await pause(600);
      reading = false;
    }
    return fetch(url, init);
  };
  const tab = await profile().tab(platform, { limits: { request: 1000, per10KB: 10, read: 5000, cutAfter: 50 } });
  await connect(tab, alice);
  mode = 'hang';
  await edit(other, 'weekly', 'Долгая дорога');
  await until('sent', () => state(other) === 'synced' && other.sync.view().status.unsent === 0);
  const synced = settled(tab.sync.sync());
  // The read hangs and has run past cutAfter: measured from its start, as the product does.
  await until('a read hangs', () => hanging, { gone: () => synced() && 'the sync ended without it' });
  await pause(60);
  // The read is cut: offline for a moment, and the same file is read again, slowly this time.
  mode = 'slow';
  tab.sync.wake();
  await until('reading again', () => reading);
  assert.equal(state(tab), 'working');
  await until('arrived', () => title(tab, 'weekly') === 'Долгая дорога', 3000);
  await until('synced', () => state(tab) === 'synced');
});

test('a clock set back during a file read leaves the next reads their time', async () => {
  accounts();
  const other = await profile().tab();
  await connect(other, alice);
  const platform = desktop();
  let skew = 0;
  let first = true;
  const fetch = platform.signIn.fetch;
  platform.signIn.fetch = async (url, init) => {
    if (/alt=media/.test(url)) {
      if (first) [first, skew] = [false, skew - 60_000];
      await pause(20);
    }
    return fetch(url, init);
  };
  const tab = await profile().tab(platform, { limits: { request: 100, per10KB: 10, read: 100 }, engine: { editDelay: 30, interval: 1e9, now: () => Date.now() + skew } });
  await connect(tab, alice);
  await edit(other, 'weekly', 'Раз');
  await edit(other, 'travel', 'Два');
  await until('sent', () => state(other) === 'synced' && other.sync.view().status.unsent === 0);
  await tab.sync.sync();
  await until('both arrived', () => title(tab, 'weekly') === 'Раз' && title(tab, 'travel') === 'Два');
});

test('sync now in a tab without the lock ends a read that hangs in the tab that holds it', async () => {
  accounts();
  const other = await profile().tab();
  await connect(other, alice);
  const p = profile();
  const platform = desktop();
  let hang = false;
  let hanging = false;
  const fetch = platform.signIn.fetch;
  platform.signIn.fetch = async (url, init) => {
    if (hang && /alt=media/.test(url)) {
      hanging = true;
      await new Promise(() => {});
    }
    return fetch(url, init);
  };
  const limits = { request: 1000, per10KB: 10, read: 5000, cutAfter: 50 };
  const a = await p.tab(platform, { limits });
  await connect(a, alice);
  const b = await p.tab(desktop(), { limits });
  await until('b follows', () => b.sync.view().account !== null || state(b) !== 'off');
  hang = true;
  await edit(other, 'weekly', 'Издалека');
  await until('sent', () => state(other) === 'synced' && other.sync.view().status.unsent === 0);
  // A's read hangs and may wait 5 s; "sync now" in B ends it once it ran past 50 ms.
  const synced = settled(a.sync.sync());
  // The read hangs and has run past cutAfter: measured from its start, as the product does.
  await until('a read hangs', () => hanging, { gone: () => synced() && 'the sync ended without it' });
  await pause(60);
  hang = false;
  await b.sync.sync();
  await until('arrived', () => title(a, 'weekly') === 'Издалека', 1500);
});

test('sync now ends a read that hangs and resolves once the exchange after it is over', async () => {
  accounts();
  const other = await profile().tab();
  await connect(other, alice);
  const platform = desktop();
  let hang = false;
  let hanging = false;
  const fetch = platform.signIn.fetch;
  platform.signIn.fetch = async (url, init) => {
    if (hang && /alt=media/.test(url)) {
      hanging = true;
      await new Promise(() => {});
    }
    return fetch(url, init);
  };
  const tab = await profile().tab(platform, { limits: { request: 1000, per10KB: 10, read: 100, cutAfter: 50 } });
  await connect(tab, alice);
  hang = true;
  await edit(other, 'weekly', 'Наконец');
  await until('sent', () => state(other) === 'synced' && other.sync.view().status.unsent === 0);
  // Reads vanish a few times: the engine backs off longer each time.
  for (let n = 0; n < 3; n++) await tab.sync.sync();
  hanging = false;
  const reading = tab.sync.sync();
  reading.catch(() => {});
  // The read hangs and has run past cutAfter: measured from its start, as the product does.
  const synced = settled(reading);
  await until('a read hangs', () => hanging, { gone: () => synced() && 'the sync ended without it' });
  await pause(60);
  hang = false;
  await tab.sync.sync();
  // sync() resolves once the exchange is in storage; the store reads it from there on its own.
  const stored = (await tab.backend.readSync(['weekly'])).notes.find(([id]) => id === 'weekly')?.[1];
  assert.equal((typeof stored === 'string' ? JSON.parse(stored) : stored as { title?: string })?.title, 'Наконец');
  await until('the store shows it', () => title(tab, 'weekly') === 'Наконец');
});

test('a read of storage that fails after a disconnect during the first exchange keeps the lock', async () => {
  accounts();
  const p = profile();
  const [a, b] = [await p.tab(), await p.tab()];
  a.answer(alice);
  const offer = await a.sync.preview();
  alice.stall(upload);
  const connecting = offer.connect();
  connecting.catch(() => {});
  await until('uploading', () => alice.requests.some(upload));
  await until('b follows', () => b.sync.view().account?.id === ALICE.permissionId || state(b) !== 'off');
  const readSync = a.backend.readSync;
  a.backend.readSync = () => Promise.reject(new Error('storage busy'));
  await assert.rejects(a.sync.disconnect(), /storage busy|Could not read/);
  a.backend.readSync = readSync;
  await edit(b, 'weekly', 'Из B');
  await until('sent by a', () => [...alice.files.values()].some((f) => new TextDecoder().decode(f.data).includes('Из B')));
  await pause(300);
  assert.notEqual(state(b), 'signin');
});

test('on the phone a launch settles a left account also when a second look at it would fail', async () => {
  accounts();
  const p = profile();
  // A phone with an account left signed in and no connection.
  const kept = new MemoryStorage();
  const first = phone(kept);
  first.answer(alice);
  await first.signIn.signIn();
  assert.ok(await first.signIn.account());
  // Relaunch: the account storage fails every look after the first.
  let looks = 0;
  const getItem = kept.getItem.bind(kept);
  kept.getItem = (key: string) => {
    if (++looks > 1 && !key.includes('sync')) throw new Error('storage');
    return getItem(key);
  };
  const platform = phone(kept);
  await p.tab(platform, { alone: true });
  await until('signed out', () => !kept.map.has('mael:google-account'), 2000);
  kept.getItem = getItem;
  assert.equal(await platform.signIn.account(), null);
});

test('a disconnect during the first exchange whose later reads fail ends off at once', async () => {
  accounts();
  const tab = await profile().tab();
  tab.answer(alice);
  const offer = await tab.sync.preview();
  alice.stall(upload);
  const connecting = offer.connect();
  connecting.catch(() => {});
  await until('uploading', () => alice.requests.some(upload));
  // Storage answers until the records are removed, then not.
  const [readSync, commitSync] = [tab.backend.readSync, tab.backend.commitSync];
  let broken = false;
  tab.backend.commitSync = async (commit) => {
    await commitSync(commit);
    if (commit.removeRecords?.includes('state')) broken = true;
  };
  tab.backend.readSync = (ids, query) => (broken ? Promise.reject(new Error('storage')) : readSync(ids, query));
  await tab.sync.disconnect();
  assert.equal(state(tab), 'off', 'not "working"');
  tab.backend.readSync = readSync;
  tab.backend.commitSync = commitSync;
  assert.equal(await bound(tab), false);
});

test('a disconnect during the first exchange: connect does not report a connection the disconnect is removing', async () => {
  accounts();
  const p = profile();
  const tab = await p.tab();
  tab.answer(alice);
  const offer = await tab.sync.preview();
  alice.stall(upload);
  const connecting = offer.connect().then(() => 'connected', (e: Error) => e.name);
  await until('uploading', () => alice.requests.some(upload));
  // The removal commit takes a while.
  const commitSync = tab.backend.commitSync;
  tab.backend.commitSync = async (commit) => {
    if (commit.removeRecords?.includes('state')) await pause(60);
    return commitSync(commit);
  };
  const disconnecting = tab.sync.disconnect();
  assert.equal(await Promise.race([connecting, pause(30).then(() => 'pending')]), 'pending');
  await disconnecting;
  tab.backend.commitSync = commitSync;
  assert.equal(await connecting, 'AbortError');
  assert.equal(await bound(tab), false);
  assert.equal(state(tab), 'off');
  assert.equal(p.storage.getItem('mael:sync-account'), null);
});

test('a disconnect whose later reads fail still follows a connection another tab makes meanwhile', async () => {
  accounts();
  const p = profile();
  // Sign-ins of their own: on the web the disconnect's sign-out would end B's too.
  const [a, b] = [await p.tab(desktop()), await p.tab(desktop())];
  a.answer(alice);
  const offer = await a.sync.preview();
  b.answer(alice);
  const other = await b.sync.preview();
  alice.stall(upload);
  // B reads storage only once A's own first exchange hangs. B, signed in on its own, may otherwise follow
  // A's binding and take the tab lock first: A's connect() then ends before any upload, as it should,
  // the upload that hangs is B's, and no disconnect ends A's connection while it is made (#15).
  const readB = b.backend.readSync;
  let letB = () => {};
  const later = new Promise<void>((resolve) => (letB = resolve));
  b.backend.readSync = (ids, query) => later.then(() => readB(ids, query));
  const connecting = offer.connect();
  connecting.catch(() => {});
  const ended = settled(connecting);
  await until('A uploads', () => alice.requests.some(upload), { gone: () => ended() && "A's connect() ended first" });
  b.backend.readSync = readB;
  letB();
  assert.equal(ended(), false, 'A is still connecting');
  // Once A's disconnect removed the records, A's reads fail for a while, and B connects the notebook.
  const [readSync, commitSync] = [a.backend.readSync, a.backend.commitSync];
  let down = false;
  let joined: Promise<unknown> = Promise.resolve();
  // A failing read takes a moment, as a busy database does.
  a.backend.readSync = (ids, query) => (down ? pause(10).then(() => Promise.reject(new Error('storage'))) : readSync(ids, query));
  a.backend.commitSync = async (commit) => {
    await commitSync(commit);
    if (commit.removeRecords?.includes('state')) {
      down = true;
      joined = other.connect();
    }
  };
  await a.sync.disconnect();
  await assert.rejects(connecting, { name: 'AbortError' });
  await joined;
  [down, a.backend.readSync, a.backend.commitSync] = [false, readSync, commitSync];
  // A asks storage again by itself, and follows B's connection: not "off" for good.
  // Synced, not the "working" of a binding it could not read yet.
  await until('a follows', () => state(a) === 'synced', 4000);
  assert.equal(await boundTo(a), ALICE.permissionId);
});

test('a tab without a token of its own that follows a connection before the connecting tab takes the lock does not keep asking for a sign-in', async () => {
  accounts();
  const p = profile();
  // On the web each tab has its own token: B has none.
  const a = await p.tab();
  let asked = false;
  const locks = { request: (...args: Parameters<LockManager['request']>) => ((asked = true), navigator.locks.request(...args)) };
  const b = await p.tab(p.web(), { engine: { editDelay: 30, interval: 1e9, lockName: p.name, random: () => 0.5, locks: locks as LockManager } });
  const commitSync = a.backend.commitSync;
  a.backend.commitSync = async (commit) => {
    await commitSync(commit);
    // A's join wrote the binding: B follows it, and asks for the tab lock, before A would have.
    if (writesBinding(commit) && !asked) await until('b asks for the lock', () => asked);
  };
  await connect(a, alice);
  a.backend.commitSync = commitSync;
  // Syncing through A: B's save reaches the cloud.
  await edit(b, 'weekly', 'Из B');
  await until('sent by a', () => sentBy(alice, 'Из B'));
  await until('b says so', () => state(b) === 'synced', 2000);
});

test('a tab in line for the lock when the notebook is connected again does not exchange first on the new connection', async () => {
  accounts();
  const p = profile();
  const [a, b] = [await p.tab(), await p.tab()];
  await connect(a, alice);
  await until('b synced', () => state(b) === 'synced');
  await until('b in line', async () => !!(await navigator.locks.query()).pending?.some((l) => l.name === p.name));
  // B's reads wait: the lock A lets go at its disconnect reaches B before B reads that the notebook is off.
  let go!: () => void;
  const gate = new Promise<void>((resolve) => (go = resolve));
  const readSync = b.backend.readSync;
  b.backend.readSync = async (ids, query) => (await gate, readSync(ids, query));
  await a.sync.disconnect();
  a.answer(alice);
  const offer = await a.sync.preview();
  assert.equal(await outcome(offer.connect()), 'resolved');
  go();
  b.backend.readSync = readSync;
  await until('a synced again', () => state(a) === 'synced');
  await edit(b, 'weekly', 'После нового подключения');
  await until('sent by a', () => sentBy(alice, 'После нового подключения'));
  await until('b says so', () => state(b) === 'synced', 2000);
});

test('a tab that asks for a sign-in follows a new connection made while its read of storage failed', async () => {
  accounts();
  const p = profile();
  const [a, b] = [await p.tab(), await p.tab()];
  await connect(a, alice);
  await until('b synced', () => state(b) === 'synced');
  // B takes over without a token: rightly asks for a sign-in.
  a.close();
  await until('b asks for a sign-in', () => state(b) === 'signin');
  const c = await p.tab();
  let failed = false;
  const readSync = b.backend.readSync;
  b.backend.readSync = (ids, query) => (failed ? readSync(ids, query) : ((failed = true), Promise.reject(new Error('storage'))));
  await c.sync.disconnect();
  await until('b read failed', () => failed);
  await connect(c, alice);
  await edit(b, 'weekly', 'После сбоя чтения');
  await until('sent by c', () => sentBy(alice, 'После сбоя чтения'));
  await until('b says so', () => state(b) === 'synced', 4000);
});

for (const lost of [false, true]) {
  test(`a copied profile whose signed-in tab takes a new device id keeps the lock there${lost ? ', also when the answer to that commit is lost' : ''}: the tab without a token asks again behind it`, async () => {
    accounts();
    const [p, q] = [profile(), profile()];
    const original = await p.tab();
    await connect(original, alice);
    // The copy: everything the profile's database holds, in another one.
    const filler = await q.tab();
    const [from, at] = [await original.backend.readSync('all'), await filler.backend.readSync('all')];
    await filler.backend.commitSync({ revision: at.revision, syncRevision: at.syncRevision, nextRevision: 'copy', put: from.notes as Array<[string, string]>, putRecords: from.records, clear: at.pending });
    filler.close();
    // The original goes on: the copy's next number is taken, and the copy takes a new id at its next exchange.
    await edit(original, 'weekly', 'Оригинал');
    await until('sent', () => sentBy(alice, 'Оригинал'));
    original.close();
    const grants: string[] = [];
    const tab = (name: string) => {
      const locks = { request: (lock: string, opts: LockOptions, grant: LockGrantedCallback<unknown>) => navigator.locks.request(lock, opts, (l) => (l && grants.push(name), grant(l))) };
      return q.tab(q.web(), { engine: { editDelay: 30, interval: 1e9, lockName: q.name, random: () => 0.5, locks: locks as LockManager } });
    };
    const [a, b] = [await tab('a'), await tab('b')];
    await until('both ask for a sign-in', () => state(a) === 'signin' && state(b) === 'signin');
    const device = async () => (JSON.parse((await a.backend.readSync()).records.find(([key]) => key === 'state')![1]) as { device: string }).device;
    const before = await device();
    // Lost: the commit that stores the new id is applied, and the caller hears an error.
    const commitSync = a.backend.commitSync;
    let dropped = false;
    if (lost) {
      a.backend.commitSync = async (commit) => {
        const put = commit.putRecords?.find(([key]) => key === 'state');
        await commitSync(commit);
        if (!dropped && put && (JSON.parse(put[1]) as { device: string }).device !== before) {
          dropped = true;
          throw new Error('The answer was lost');
        }
      };
    }
    a.answer(alice);
    await a.sync.signIn();
    await until('a synced', () => state(a) === 'synced');
    assert.equal(dropped, lost);
    assert.notEqual(await device(), before);
    grants.length = 0;
    // B's save brings a look in A, which sees the id A took itself: A keeps the lock, and B stays in line.
    await edit(b, 'travel', 'Правка B');
    await until('sent by a', () => sentBy(alice, 'Правка B'));
    await edit(b, 'travel', 'Ещё B');
    await until('sent again', () => sentBy(alice, 'Ещё B'));
    await until('b says so', () => state(b) === 'synced', 2000);
    assert.equal(state(a), 'synced');
    assert.deepEqual(grants, []);
  });
}

/** A commit that writes the state record: the first one of a connect stores the binding. */
const writesBinding = (commit: Parameters<SyncBackend['commitSync']>[0]) => !!commit.putRecords?.some(([key]) => key === 'state');
const sentBy = (drive: FakeDrive, text: string) => [...drive.files.values()].some((f) => new TextDecoder().decode(f.data).includes(text));

test('a connect whose binding cannot be stored gives the tab lock back: another tab then connects and syncs', async () => {
  accounts();
  const p = profile();
  const [a, b] = [await p.tab(), await p.tab(desktop())];
  a.answer(alice);
  const offer = await a.sync.preview();
  const commitSync = a.backend.commitSync;
  a.backend.commitSync = (commit) => (writesBinding(commit) ? Promise.reject(new Error('disk full')) : commitSync(commit));
  await assert.rejects(offer.connect(), /disk full/);
  a.backend.commitSync = commitSync;
  assert.equal(await bound(a), false);
  assert.equal(state(a), 'off');
  await connect(b, alice);
  await edit(b, 'weekly', 'После сбоя');
  await until('sent', () => sentBy(alice, 'После сбоя'));
});

test('a connect cancelled while its binding is stored, which fails, gives the tab lock back', async () => {
  accounts();
  const p = profile();
  const [a, b] = [await p.tab(), await p.tab(desktop())];
  a.answer(alice);
  const offer = await a.sync.preview();
  const commitSync = a.backend.commitSync;
  let cancelled: Promise<void> = Promise.resolve();
  a.backend.commitSync = async (commit) => {
    if (!writesBinding(commit)) return commitSync(commit);
    cancelled = offer.cancel();
    await pause(20);
    throw new Error('disk full');
  };
  await assert.rejects(offer.connect());
  await cancelled;
  a.backend.commitSync = commitSync;
  assert.equal(await bound(a), false);
  await until('a is off', () => state(a) === 'off');
  await connect(b, alice);
  await edit(b, 'weekly', 'После отмены');
  await until('sent', () => sentBy(alice, 'После отмены'));
});

test('a connect cancelled once its binding is stored keeps the tab lock: a tab without a token does not take it', async () => {
  accounts();
  const p = profile();
  const [a, b] = [await p.tab(), await p.tab()];
  a.answer(alice);
  const offer = await a.sync.preview();
  const commitSync = a.backend.commitSync;
  let cancelled: Promise<void> = Promise.resolve();
  a.backend.commitSync = async (commit) => {
    await commitSync(commit);
    if (!writesBinding(commit)) return;
    a.backend.commitSync = commitSync;
    cancelled = offer.cancel();
    // B follows the binding and asks for the lock while A's attempt ends.
    await until('b follows', () => state(b) !== 'off');
  };
  await offer.connect().catch(() => {});
  await cancelled;
  // Connected all the same, and syncing through A.
  assert.equal(await boundTo(a), ALICE.permissionId);
  await edit(b, 'weekly', 'Из B');
  await until('sent by a', () => sentBy(alice, 'Из B'));
  await until('b says so', () => state(b) !== 'signin', 2000);
  await pause(200);
  assert.notEqual(state(b), 'signin');
});

test('two tabs whose connects store their bindings at the same moment: one wins, the other follows, neither hangs', async () => {
  for (const second of [alice, bob]) {
    accounts();
    const p = profile();
    // Sign-ins of their own: on the web one tab's sign-in ends the other's token.
    const [a, b] = [await p.tab(desktop()), await p.tab(desktop())];
    a.answer(alice);
    b.answer(second);
    const offers = [await a.sync.preview(), await b.sync.preview()];
    // Both joins reach their commit before either is stored.
    let arrived = 0;
    let go = () => {};
    const both = new Promise<void>((resolve) => (go = resolve));
    for (const tab of [a, b]) {
      const commitSync = tab.backend.commitSync;
      tab.backend.commitSync = async (commit) => {
        if (writesBinding(commit) && ++arrived <= 2) {
          if (arrived === 2) go();
          await both;
        }
        return commitSync(commit);
      };
    }
    const results = await Promise.all(offers.map((o) => outcome(o.connect(), 3000)));
    assert.ok(!results.includes('pending'), String(results));
    assert.ok(results.includes('resolved'), String(results));
    const account = await boundTo(a);
    assert.ok(account);
    const winner = account === ALICE.permissionId ? alice : bob;
    if (second === alice) assert.deepEqual(results, ['resolved', 'resolved']);
    else assert.ok(results.includes('AlreadyConnected'), String(results));
    // The loser follows the binding: it waits for the lock, or asks for a sign-in of the winner's account.
    await until('both follow', () => [a, b].every((t) => state(t) !== 'off'));
    const [withToken] = [a, b].filter((t) => state(t) !== 'signin');
    assert.ok(withToken);
    await edit(withToken, 'weekly', 'Вдвоём');
    await until('sent', () => sentBy(winner, 'Вдвоём'));
  }
});

test('a tab lock held by another tab, of an older version say, does not keep a connect waiting', async () => {
  accounts();
  const p = profile();
  const tab = await p.tab();
  // Another tab holds the lock, unconnected, and lets it go only later.
  let letGo = () => {};
  const held = new Promise<void>((resolve) => (letGo = resolve));
  let granted = () => {};
  const holding = new Promise<void>((resolve) => (granted = resolve));
  void navigator.locks.request(p.name, () => (granted(), held));
  await holding;
  tab.answer(alice);
  const offer = await tab.sync.preview();
  assert.equal(await outcome(offer.connect()), 'resolved');
  assert.equal(await boundTo(tab), ALICE.permissionId);
  assert.notEqual(state(tab), 'synced');
  letGo();
  await until('synced', () => state(tab) === 'synced');
  assert.ok(packets(alice) > 0);
});

test('the tab with the lock closes: a tab without a token takes over, and only then asks for a sign-in, for good', async () => {
  accounts();
  const p = profile();
  const [a, b] = [await p.tab(), await p.tab()];
  await connect(a, alice);
  await edit(b, 'weekly', 'Из B');
  await until('sent by a', () => sentBy(alice, 'Из B'));
  await until('b follows', () => state(b) === 'synced');
  a.close();
  await edit(b, 'weekly', 'Из B без A');
  await until('b asks', () => state(b) === 'signin');
  await pause(300);
  assert.equal(state(b), 'signin');
  assert.equal(sentBy(alice, 'Из B без A'), false);
});

test('a tab that asks for a sign-in, whose read of storage fails as another tab disconnects, ends off', async () => {
  accounts();
  const p = profile();
  const [a, b] = [await p.tab(), await p.tab()];
  await connect(a, alice);
  await until('b follows', () => state(b) === 'synced');
  a.close();
  await edit(b, 'weekly', 'Из B');
  await until('b asks', () => state(b) === 'signin');
  const c = await p.tab();
  await until('c follows', () => c.sync.view().account !== null || state(c) !== 'off');
  // B's reads fail from the removal on, until one of them did.
  const [readSync, commitSync] = [b.backend.readSync, c.backend.commitSync];
  let failing = false;
  let failed = false;
  b.backend.readSync = (ids, query) => (failing ? ((failing = false), (failed = true), Promise.reject(new Error('storage busy'))) : readSync(ids, query));
  c.backend.commitSync = async (commit) => {
    if (commit.removeRecords?.includes('state')) failing = true;
    await commitSync(commit);
  };
  await c.sync.disconnect().catch(() => {});
  assert.equal(await bound(c), false);
  await until('b read and failed', () => failed);
  await until('b is off', () => state(b) === 'off', 4000);
});

test('without a lock manager a tab connects and syncs as before', async () => {
  accounts();
  const p = profile();
  const tab = await p.tab(p.web(), { engine: { editDelay: 30, interval: 1e9, locks: null, random: () => 0.5 } });
  await connect(tab, alice);
  await edit(tab, 'weekly', 'Без замка');
  await until('sent', () => sentBy(alice, 'Без замка'));
  await until('synced again', () => state(tab) === 'synced');
});
