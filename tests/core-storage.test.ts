import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openStore, openStoreWith, type Note, type Snapshot } from '../src/core/index';
import { indexedDbBackend } from '../src/core/storage';

type FakeIdb = { indexedDB: IDBFactory; IDBKeyRange: unknown };
const fakeLoad: Promise<FakeIdb | null> = import('fake-indexeddb' as string).then(
  (m) => (m.indexedDB ? m : m.default) as FakeIdb,
  () => null,
);
const SKIP = 'fake-indexeddb is not installed';

function seed(): Snapshot {
  const n: Note = {
    id: 'welcome',
    parentId: null,
    title: 'Welcome',
    icon: '👋',
    cover: '',
    blocks: [{ id: 'b1', type: 'text', text: 'Hi' }],
    favorite: false,
    deletedAt: null,
    createdAt: 1,
    updatedAt: 1,
    order: 0,
  };
  return { notes: { welcome: n }, selectedId: 'welcome', expanded: [] };
}

test('openStore persists to IndexedDB and reloads', async (t) => {
  const fake = await fakeLoad;
  if (!fake) return t.skip(SKIP);
  (globalThis as { indexedDB?: IDBFactory }).indexedDB = fake.indexedDB;
  const s = await openStore(seed());
  await s.flush();
  assert.equal(s.status(), 'saved');
  const id = s.create('welcome');
  s.update(id, { title: 'Child', blocks: [{ id: 'x', type: 'todo', text: 'do', checked: false }] });
  await s.flush();

  const again = await openStore({ notes: {}, selectedId: null, expanded: [] });
  const snap = again.getSnapshot();
  assert.equal(snap.notes.welcome.title, 'Welcome');
  assert.equal(snap.notes[id].parentId, 'welcome');
  assert.equal(snap.notes[id].blocks[0].type, 'todo');
  assert.equal(snap.selectedId, id);
  assert.deepEqual(snap.expanded, ['welcome']);

  again.trash(id);
  again.purge(id);
  await again.flush();
  const third = await openStore(seed());
  assert.equal(third.getSnapshot().notes[id], undefined);
});

test('a database from a newer version is never written', async (t) => {
  const fake = await fakeLoad;
  if (!fake) return t.skip(SKIP);
  const idb = fake.indexedDB;
  await new Promise<void>((resolve, reject) => {
    const req = idb.open('listy-future', 99);
    req.onupgradeneeded = () => req.result.createObjectStore('notes');
    req.onsuccess = () => {
      req.result.close();
      resolve();
    };
    req.onerror = () => reject(req.error);
  });
  const backend = indexedDbBackend('listy-future', idb);
  await assert.rejects(backend.load());
  await assert.rejects(backend.write({ put: [['x', '{}']], remove: [] }));
});

test('without IndexedDB the store still opens, in memory, with an error status', async () => {
  const backend = indexedDbBackend('none', undefined);
  const saved = (globalThis as { indexedDB?: IDBFactory }).indexedDB;
  delete (globalThis as { indexedDB?: IDBFactory }).indexedDB;
  try {
    await assert.rejects(backend.load());
    const s = await openStore(seed(), { retryDelay: 60000, maxRetryDelay: 60000 });
    assert.equal(s.status(), 'error');
    assert.equal(s.getSnapshot().notes.welcome.title, 'Welcome');
  } finally {
    if (saved) (globalThis as { indexedDB?: IDBFactory }).indexedDB = saved;
  }
});

test('simultaneous first launches cannot overwrite edited seed pages or resurrect purged ones', async (t) => {
  const fake = await fakeLoad;
  if (!fake) return t.skip(SKIP);
  const open = () => openStoreWith(seed(), indexedDbBackend('first-tabs', fake.indexedDB), { saveDelay: 60000 });
  const first = await open();
  const second = await open();
  const third = await open();
  first.update('welcome', { title: 'Important' });
  await first.flush();
  await second.flush();
  assert.equal(second.getSnapshot().notes.welcome.title, 'Important');
  second.trash('welcome');
  second.purge('welcome');
  await second.flush();
  const id = third.create(null);
  await third.flush();
  const reopened = await open();
  assert.deepEqual(Object.keys(reopened.getSnapshot().notes), [id]);
});

test('stale tab edits keep both drafts and unrelated changes through a restart', async (t) => {
  const fake = await fakeLoad;
  if (!fake) return t.skip(SKIP);
  const open = () => openStoreWith(seed(), indexedDbBackend('two-tabs', fake.indexedDB), { saveDelay: 60000 });
  const first = await open();
  await first.flush();
  const second = await open();
  first.update('welcome', { title: 'First edit' });
  const id = first.create(null);
  await first.flush();
  second.update('welcome', { title: 'Second edit' });
  await second.flush();
  assert.equal(second.status(), 'saved');
  const snap = (await open()).getSnapshot();
  assert.ok(snap.notes[id]);
  assert.equal(snap.notes.welcome.title, 'First edit');
  assert.equal(snap.notes[snap.selectedId!].title, 'Second edit');
});

test('close mid-save recovers both the pending transaction and the last keystroke exactly once', async (t) => {
  const fake = await fakeLoad;
  if (!fake) return t.skip(SKIP);
  const localStorage = {
    setItem(key: string, value: string) { Object.assign(this, { [key]: value }); },
    getItem(key: string) { return Reflect.get(this, key) ?? null; },
    removeItem(key: string) { Reflect.deleteProperty(this, key); },
  };
  Object.defineProperty(globalThis, 'window', { value: { localStorage }, configurable: true });
  t.after(() => Reflect.deleteProperty(globalThis, 'window'));
  const backend = () => indexedDbBackend('quit', fake.indexedDB);
  const quitting = backend();
  const store = await openStoreWith(seed(), {
    ...quitting,
    // Simulate the renderer exiting before IndexedDB handles its first write.
    write: () => new Promise<void>(() => {}),
  }, { saveDelay: 60000 });
  const id = store.create('welcome');
  void store.flush();
  store.update(id, { title: 'Last keystroke' });
  void store.flush();
  const journal = Object.keys(localStorage).find(k => k.startsWith('quit:pending:'))!;
  assert.ok(journal);
  const backup = localStorage.getItem(journal);
  quitting.close();
  const restored = await openStoreWith(seed(), backend());
  assert.equal(restored.getSnapshot().notes[id].title, 'Last keystroke');
  assert.equal(restored.getSnapshot().selectedId, id);
  assert.equal(localStorage.getItem(journal), null);
  restored.trash(id);
  restored.purge(id);
  await restored.flush();
  localStorage.setItem(journal, backup);
  const again = await openStoreWith(seed(), backend());
  assert.equal(again.getSnapshot().notes[id], undefined, 'an obsolete backup cannot undo a purge');
});
