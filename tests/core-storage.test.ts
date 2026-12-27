import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openStore, type Note, type Snapshot } from '../src/core/index';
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
