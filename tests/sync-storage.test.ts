// One contract for every backend: memory, IndexedDB (fake-indexeddb) and SQLite (Node's engine).
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { IDBKeyRange, IDBObjectStore, indexedDB } from 'fake-indexeddb';
import { LOG_IDS, LOG_WRITES, StaleWrite, memoryBackend, type SyncBackend, type WriteBatch } from '../src/core/backend';
import { exportArchive } from '../src/core/archive';
import { newId, openStoreWith, type Note, type Snapshot, type Store } from '../src/core/index';
import { indexedDbBackend } from '../src/core/storage';

const shim = path.join(__dirname, 'support', 'expo-sqlite.mjs');
registerHooks({
  resolve: (specifier, context, next) =>
    specifier === 'expo-sqlite' ? { url: pathToFileURL(shim).href, shortCircuit: true } : next(specifier, context),
});

type Sqlite = typeof import('../src/core/storage.native');
type Control = { directory: string; failAfter: number };
let sqliteBackend: Sqlite['sqliteBackend'];
let control: Control;
const directory = mkdtempSync(path.join(tmpdir(), 'mael-sqlite-'));
before(async () => {
  ({ sqliteBackend } = await import('../src/core/storage.native'));
  ({ control } = await import(shim));
  control.directory = directory;
});
after(() => rmSync(directory, { recursive: true, force: true }));

// Fail the n-th object store write from now, inside its transaction, like a crash would.
let idbFailAfter = Infinity;
for (const method of ['put', 'delete'] as const) {
  const original = IDBObjectStore.prototype[method] as (...args: unknown[]) => IDBRequest;
  (IDBObjectStore.prototype as unknown as Record<string, unknown>)[method] = function (this: IDBObjectStore, ...args: unknown[]) {
    if (idbFailAfter-- <= 0) {
      idbFailAfter = Infinity;
      throw new Error('Simulated crash');
    }
    return original.apply(this, args);
  };
}

const page = (id: string, parentId: string | null, order: number, title = id): Note => ({
  id, parentId, title, icon: '', cover: '', blocks: [{ id: 'x', type: 'text', text: 'Текст ' + id }],
  favorite: false, deletedAt: null, createdAt: 1, updatedAt: 1, order,
});
const seed = (): Snapshot => ({
  notes: { a: page('a', null, 0), c: page('c', 'a', 0), b: page('b', null, 1) },
  selectedId: 'a',
  expanded: [],
});
const options = { saveDelay: 60000, retryDelay: 60000 };
const sorted = (ids: Iterable<string>) => [...ids].sort();
const json = (note: Note) => JSON.stringify(note);

async function until(condition: () => boolean) {
  for (let i = 0; !condition(); i++) {
    if (i > 500) throw new Error('Timed out');
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

/** Plays the engine: takes every mark, optionally with more changes. */
async function commit(backend: SyncBackend, extra: Partial<Parameters<SyncBackend['commitSync']>[0]> = {}) {
  const read = await backend.readSync();
  const nextRevision = newId();
  await backend.commitSync({ revision: read.revision, syncRevision: read.syncRevision, nextRevision, clear: read.pending, ...extra });
  return nextRevision;
}
const pending = async (backend: SyncBackend) => sorted((await backend.readSync()).pending);

type Kit = { make(db: string): SyncBackend; crash?(n: number): void };
let run = 0;
const kits: Record<string, Kit> = {
  memory: (() => {
    const made = new Map<string, SyncBackend>();
    return {
      make: (db) => made.get(db) ?? made.set(db, memoryBackend()).get(db)!,
    };
  })(),
  IndexedDB: {
    make: (db) => indexedDbBackend(`contract-${run}-${db}`, indexedDB, IDBKeyRange),
    crash: (n) => (idbFailAfter = n),
  },
  SQLite: {
    make: (db) => sqliteBackend(`contract-${run}-${db}.db`),
    crash: (n) => (control.failAfter = n),
  },
};

for (const [name, kit] of Object.entries(kits)) {
  describe(name, () => {
    before(() => void run++);

    test('every note write marks its pages, deletions included, and selection marks nothing', async () => {
      const backend = kit.make('marks');
      const store = await openStoreWith(seed(), backend, options);
      await store.flush();
      assert.deepEqual(await pending(backend), ['a', 'b', 'c'], 'first-launch seed');
      await commit(backend);
      store.select('b');
      store.toggle('a');
      await store.flush();
      assert.deepEqual(await pending(backend), [], 'selection and expanded branches');

      store.update('a', { title: 'Правка' });
      const id = store.create(null);
      store.trash('a');
      await store.flush();
      assert.deepEqual(await pending(backend), sorted(['a', 'c', id]));
      await commit(backend);
      store.purge('a');
      await store.flush();
      assert.deepEqual(await pending(backend), ['a', 'c'], 'permanent deletion');
      assert.deepEqual((await backend.readSync(['a', 'c'])).notes, []);
      await commit(backend);

      const archive = exportArchive({ notes: { z: page('z', null, 0) }, selectedId: 'z', expanded: [] });
      store.importArchive(archive);
      await store.flush();
      const imported = Object.keys(store.getSnapshot().notes).filter((x) => x !== id && x !== 'b');
      assert.deepEqual(await pending(backend), imported);
    });

    test('written() hears each note write of this backend once it is stored, and never its sync commits', async () => {
      const backend = kit.make('written');
      const heard: string[] = [];
      const stop = backend.written((what) => heard.push(what));
      const store = await openStoreWith(seed(), backend, options);
      await store.flush();
      heard.length = 0;
      store.select('b');
      await store.flush();
      assert.deepEqual(heard, [], 'a selection writes no note');
      store.update('a', { title: 'Правка' });
      await store.flush();
      assert.deepEqual(heard, ['saved']);
      await commit(backend);
      assert.deepEqual(heard, ['saved'], 'no echo of its own sync commit');
      backend.nudge('sync');
      assert.deepEqual(heard, ['saved'], 'a nudge is for the other tabs');
      stop();
      store.update('a', { title: 'Ещё' });
      await store.flush();
      assert.deepEqual(heard, ['saved']);
    });

    test('a sync commit writes notes, records and cleared marks together without marking its own notes', async () => {
      const backend = kit.make('commit');
      const store = await openStoreWith(seed(), backend, options);
      await store.flush();
      const before = await backend.readSync();
      await commit(backend, {
        put: [['remote', json(page('remote', null, 5))], ['a', json(page('a', null, 0, 'Из облака'))]],
        remove: ['b'],
        putRecords: [['cursor', '1'], ['device', 'd1']],
        clear: ['a', 'b'],
      });
      const read = await backend.readSync(['remote', 'a', 'b']);
      assert.deepEqual(read.pending, ['c']);
      assert.notEqual(read.revision, before.revision);
      assert.deepEqual(sorted(read.notes.map(([id]) => id)), ['a', 'c', 'remote']);
      assert.deepEqual(new Map(read.records), new Map([['cursor', '1'], ['device', 'd1']]));
      assert.equal((await backend.readSync('all')).notes.length, 3);

      // Records alone leave the notebook revision, and so every open store, alone.
      await commit(backend, { putRecords: [['device', 'd2']], removeRecords: ['cursor'], clear: [] });
      const records = await backend.readSync();
      assert.equal(records.revision, read.revision);
      assert.deepEqual(records.records, [['device', 'd2']]);
      assert.deepEqual(records.pending, ['c']);
    });

    test('a commit on an outdated read is refused whole and cannot swallow a later edit', async () => {
      const backend = kit.make('stale');
      const store = await openStoreWith(seed(), backend, options);
      await store.flush();
      await commit(backend);
      const read = await backend.readSync();
      store.update('a', { title: 'После чтения' });
      await store.flush();
      const attempt = {
        revision: read.revision, syncRevision: read.syncRevision, nextRevision: newId(),
        put: [['x', json(page('x', null, 9))]] as Array<[string, string]>, putRecords: [['k', 'v']] as Array<[string, string]>,
        clear: ['a'],
      };
      await assert.rejects(backend.commitSync(attempt), StaleWrite);
      const after = await backend.readSync(['x']);
      assert.deepEqual(after.pending, ['a']);
      assert.deepEqual(after.notes.map(([id]) => id), ['a']);
      assert.deepEqual(after.records, []);

      // Two engines on the same read: only the first one commits, even without notes.
      const shared = await backend.readSync();
      const records = (value: string) => ({
        revision: shared.revision, syncRevision: shared.syncRevision, nextRevision: newId(), putRecords: [['seq', value]] as Array<[string, string]>,
      });
      await backend.commitSync(records('1'));
      await assert.rejects(backend.commitSync(records('2')), StaleWrite);
      assert.deepEqual((await backend.readSync()).records, [['seq', '1']]);
    });

    test('the open store shows a sync commit, keeps what is being typed and remounts nothing', async () => {
      const backend = kit.make('open');
      const store = await openStoreWith(seed(), backend, options);
      await store.flush();
      await commit(backend);
      const c = store.getSnapshot().notes.c;
      const key = store.editorKey('a');
      store.update('a', { title: 'Набираю' });
      await commit(backend, { put: [['b', json(page('b', null, 1, 'Из облака'))]] });
      await until(() => store.getSnapshot().notes.b.title === 'Из облака');
      const snap = store.getSnapshot();
      assert.equal(snap.notes.a.title, 'Набираю');
      assert.equal(snap.notes.c, c, 'an unaffected page keeps its object');
      assert.equal(store.editorKey('a'), key);
      assert.equal(snap.selectedId, 'a');
      await store.flush();
      assert.deepEqual(await pending(backend), ['a']);
      const reopened = (await openStoreWith(seed(), kit.make('open'), options)).getSnapshot();
      assert.equal(reopened.notes.a.title, 'Набираю');
      assert.equal(reopened.notes.b.title, 'Из облака');
    });

    test('a sync commit that changes notes says which, and those notes are read alone with their revision', async () => {
      const backend = kit.make('change');
      const store = await openStoreWith(seed(), backend, options);
      await store.flush();
      const heard: unknown[] = [];
      const stop = backend.watch((change) => heard.push(change));
      const before = (await backend.readSync()).revision;
      await commit(backend, { putRecords: [['seq', '1']] });
      const revision = await commit(backend, { put: [['b', json(page('b', null, 1, 'Из облака'))]], remove: ['c'] });
      stop();
      assert.deepEqual(heard, [{ revision: before, nextRevision: revision, put: ['b'], remove: ['c'] }], 'records alone change no note');
      const read = await backend.loadNotes(['b', 'c', 'a']);
      assert.equal(read.revision, revision);
      assert.deepEqual(read.notes.map(([id, raw]) => [id, JSON.parse(raw as string).title]).sort(), [['a', 'a'], ['b', 'Из облака']]);
      assert.deepEqual((await backend.loadNotes([])).notes, []);
    });

    test('a page changed on both sides keeps both versions and the editor of the local one', async () => {
      const backend = kit.make('both');
      const store = await openStoreWith(seed(), backend, options);
      await store.flush();
      await commit(backend);
      const key = store.editorKey('a');
      store.update('a', { title: 'Моя версия' });
      await commit(backend, { put: [['a', json(page('a', null, 0, 'Чужая версия'))]] });
      await until(() => store.getSnapshot().notes.a.title === 'Чужая версия');
      const snap = store.getSnapshot();
      const copy = snap.notes[snap.selectedId!];
      assert.equal(copy.title, 'Моя версия');
      assert.equal(copy.conflictOf, 'a');
      assert.equal(store.editorKey(copy.id), key, 'the editor being typed in is not remounted');
      await store.flush();
      assert.deepEqual(await pending(backend), [copy.id]);
    });

    test('a save racing a sync commit ends in one of them or StaleWrite, never another error', async () => {
      const backend = kit.make('race');
      const store = await openStoreWith(seed(), backend, options);
      await store.flush();
      for (let i = 0; i < 20; i++) {
        const read = await backend.readSync('all');
        const results = await Promise.allSettled([
          backend.write({ revision: read.revision, nextRevision: newId(), put: [['a', json(page('a', null, 0, 'Своя ' + i))]], remove: [] }),
          backend.commitSync({
            revision: read.revision, syncRevision: read.syncRevision, nextRevision: newId(), clear: read.pending,
            put: [['b', json(page('b', null, 1, 'Чужая ' + i))]],
          }),
        ]);
        for (const r of results) if (r.status === 'rejected') assert.ok(r.reason instanceof StaleWrite, String(r.reason));
        assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1, 'exactly one of them wins');
        const after = await backend.readSync();
        // A save that won keeps its mark; one that lost left nothing behind.
        assert.equal(after.pending.includes('a'), results[0].status === 'fulfilled');
      }
    });

    test('a write on an old revision is refused, also when it only changes the selection', async () => {
      const backend = kit.make('stale-ui');
      const store = await openStoreWith(seed(), backend, options);
      await store.flush();
      const old = (await backend.readSync()).revision;
      await commit(backend, { put: [['b', json(page('b', null, 1, 'Из облака'))]] });
      await assert.rejects(backend.write({ revision: old, put: [], remove: [], ui: '{"selectedId":"b","expanded":[]}' }), StaleWrite);
    });

    test('any note write after the read refuses the commit, even one that brings back an old revision', async () => {
      const backend = kit.make('replayed');
      const store = await openStoreWith(seed(), backend, options);
      await store.flush();
      await commit(backend);
      const r1 = newId();
      await backend.write({ revision: (await backend.readSync()).revision, nextRevision: r1, put: [['a', json(page('a', null, 0, 'Первая'))]], remove: [] });
      const read = await backend.readSync();
      const r2 = newId();
      await backend.write({ revision: r1, nextRevision: r2, put: [['a', json(page('a', null, 0, 'Вторая'))]], remove: [] });
      // A closed tab's journal replayed on top: it reuses the revision the engine read.
      await backend.write({ revision: r2, nextRevision: r1, put: [['c', json(page('c', 'a', 0, 'Из журнала'))]], remove: [] });
      assert.equal((await backend.readSync()).revision, read.revision);
      await assert.rejects(backend.commitSync({
        revision: read.revision, syncRevision: read.syncRevision, nextRevision: newId(), clear: read.pending,
      }), StaleWrite);
      // A note write without a new revision cannot slip past either.
      const again = await backend.readSync();
      await backend.write({ put: [['b', json(page('b', null, 1, 'Без ревизии'))]], remove: [] });
      await assert.rejects(backend.commitSync({
        revision: again.revision, syncRevision: again.syncRevision, nextRevision: newId(), clear: again.pending,
      }), StaleWrite);
      assert.ok((await pending(backend)).includes('b'));
    });

    if (kit.crash) {
      test('a crash at any point of a write or a sync commit applies all of it or nothing', async () => {
        for (let n = 0, crashed = true; crashed; n++) {
          crashed = false;
          const backend = kit.make('crash-' + n);
          const store = await openStoreWith(seed(), backend, options);
          await store.flush();
          await commit(backend);
          const read = await backend.readSync('all');
          const batch: WriteBatch = {
            revision: read.revision, nextRevision: newId(),
            put: [['a', json(page('a', null, 0, 'Новое'))], ['n', json(page('n', null, 3))]], remove: ['b'],
          };
          kit.crash!(n);
          await backend.write(batch).catch(() => (crashed = true));
          kit.crash!(Infinity);
          const written = await backend.readSync('all');
          if (crashed) assert.deepEqual(written, read, `write crashed after ${n} steps`);
          else assert.deepEqual(sorted(written.pending), ['a', 'b', 'n']);

          kit.crash!(n);
          await commit(backend, {
            put: [['r', json(page('r', null, 4))]], remove: ['c'], putRecords: [['seq', String(n)]],
          }).catch(() => (crashed = true));
          kit.crash!(Infinity);
          const committed = await backend.readSync('all');
          if (committed.syncRevision === written.syncRevision) {
            assert.ok(crashed);
            assert.deepEqual(committed, written, `sync commit crashed after ${n} steps`);
          } else {
            assert.deepEqual(committed.pending, []);
            assert.deepEqual(committed.records, [['seq', String(n)]]);
            const expected = written.notes.map(([id]) => id).filter((id) => id !== 'c').concat('r');
            assert.deepEqual(sorted(committed.notes.map(([id]) => id)), sorted(expected));
          }
        }
      });
    }

    test('a read since an earlier one returns the pages marked since and their notes, while the log holds every write since', async () => {
      const backend = kit.make('since');
      const write = (put: string[], remove: string[] = []) =>
        backend.write({ put: put.map((id) => [id, json(page(id, null, 0, id + ' ' + newId()))]), remove, nextRevision: newId() });
      await write(['a', 'b', 'c', 'd']);
      const first = await backend.readSync();
      assert.deepEqual(first.recent.at(-1)?.slice().sort(), ['a', 'b', 'c', 'd']);
      assert.equal(first.changed, undefined, 'without since');
      await write(['b']);
      // A deletion is a write like any other.
      await write(['e'], ['c']);
      const next = await backend.readSync(['a'], { since: first.written });
      assert.deepEqual(sorted(next.changed!), ['b', 'c', 'e']);
      assert.deepEqual(sorted(next.pending), ['b', 'c', 'e'], 'only those: the rest are the earlier read\'s');
      assert.deepEqual(sorted(next.notes.map(([id]) => id)), ['a', 'b', 'e']);
      const quiet = await backend.readSync([], { since: next.written });
      assert.deepEqual([quiet.changed, quiet.notes], [[], []]);
      // A read since one that went before is as strict a base as any: a write after it makes a commit stale.
      await write(['d']);
      await assert.rejects(backend.commitSync({ revision: quiet.revision, syncRevision: quiet.syncRevision, nextRevision: newId(), clear: ['a'] }), StaleWrite);
      // A sync commit puts notes and clears marks, and logs nothing: storage cannot tell any more.
      await commit(backend, { put: [['f', json(page('f', null, 0))]], clear: [] });
      const after = await backend.readSync([], { since: quiet.written });
      assert.equal(after.changed, undefined);
      assert.deepEqual(sorted(after.pending), ['a', 'b', 'c', 'd', 'e']);
      assert.deepEqual(sorted(after.notes.map(([id]) => id)), ['a', 'b', 'd', 'e']);
      assert.deepEqual((await backend.readSync([], { since: 'not a point' })).changed, undefined);
    });

    test('a write of many pages leaves a gap in the log, and so does a log exactly one write short', async () => {
      const backend = kit.make('gaps');
      const write = (put: string[]) => backend.write({ put: put.map((id) => [id, json(page(id, null, 0, newId()))]), remove: [], nextRevision: newId() });
      await write(['a']);
      const first = await backend.readSync();
      await write(Array.from({ length: LOG_IDS + 1 }, (_, i) => 'many' + i));
      assert.equal((await backend.readSync([], { since: first.written })).changed, undefined, 'a write of many');
      const second = await backend.readSync();
      for (let i = 0; i < LOG_WRITES; i++) await write(['w' + i]);
      const covered = await backend.readSync([], { since: second.written });
      assert.equal(covered.changed?.length, LOG_WRITES, 'the log holds every write since');
      await write(['last']);
      assert.equal((await backend.readSync([], { since: second.written })).changed, undefined, 'one write short');
    });
  });
}

test('a sync commit through another SQLite connection reaches the open store', async () => {
  const store = await openStoreWith(seed(), sqliteBackend('connections.db'), options);
  await store.flush();
  await commit(sqliteBackend('connections.db'), { put: [['b', json(page('b', null, 1, 'Через другое соединение'))]] });
  await until(() => store.getSnapshot().notes.b.title === 'Через другое соединение');
});

test('other tabs show a sync commit made in one of them', async () => {
  const store = await openStoreWith(seed(), indexedDbBackend('tabs', indexedDB, IDBKeyRange), options);
  await store.flush();
  const engineTab = indexedDbBackend('tabs', indexedDB, IDBKeyRange);
  await commit(engineTab, { put: [['b', json(page('b', null, 1, 'Из другой вкладки'))]] });
  await until(() => store.getSnapshot().notes.b.title === 'Из другой вкладки');
});

test('replaying a closed tab\'s journal marks what it writes, also after a sync commit', async (t) => {
  const localStorage = {
    setItem(key: string, value: string) { Reflect.set(this, key, value); },
    getItem(key: string) { return Reflect.get(this, key) ?? null; },
    removeItem(key: string) { Reflect.deleteProperty(this, key); },
  };
  Object.defineProperty(globalThis, 'window', { value: { localStorage }, configurable: true });
  t.after(() => Reflect.deleteProperty(globalThis, 'window'));
  const make = () => indexedDbBackend('journal-marks', indexedDB, IDBKeyRange);
  const engine = make();
  // No other store stays open: it would reload on the sync commit and replay the journal first.
  await engine.write({ revision: '', nextRevision: newId(), put: Object.values(seed().notes).map((n) => [n.id, json(n)]), remove: [], initialize: true });
  await commit(engine);
  const closingTab = make();
  const closing = await openStoreWith(seed(), { ...closingTab, write: () => new Promise<void>(() => {}) }, options);
  closing.update('a', { title: 'Перед закрытием' });
  closing.update('b', { title: 'Тоже перед закрытием' });
  void closing.flush();
  assert.ok(closing.prepareClose());
  closingTab.close();
  await commit(engine, { put: [['a', json(page('a', null, 0, 'Из облака'))]] });

  const restored = (await openStoreWith(seed(), make(), options)).getSnapshot();
  const copy = Object.values(restored.notes).find((n) => n.conflictOf === 'a')!;
  assert.equal(copy.title, 'Перед закрытием');
  assert.equal(restored.notes.a.title, 'Из облака');
  assert.equal(restored.notes.b.title, 'Тоже перед закрытием');
  assert.deepEqual(await pending(engine), sorted(['b', copy.id]));
});

/** What a version before the log writes to IndexedDB: the note, a mark, one more local write, no log entry. */
async function olderWrite(db: IDBDatabase, id: string, title: string) {
  const tx = db.transaction(['notes', 'meta', 'pending'], 'readwrite');
  tx.objectStore('notes').put(json(page(id, null, 2, title)), id);
  tx.objectStore('pending').put(true, id);
  const count = tx.objectStore('meta').get('localWrites');
  count.onsuccess = () => tx.objectStore('meta').put((count.result ?? 0) + 1, 'localWrites');
  tx.objectStore('meta').put(newId(), 'revision');
  await new Promise((resolve) => (tx.oncomplete = resolve));
}

test('IndexedDB: a write of an older version, or a log cleared or broken, leaves a gap; the older version reads the marks as before', async () => {
  const name = 'old-log';
  const backend = indexedDbBackend(name, indexedDB, IDBKeyRange);
  await backend.write({ put: [['a', json(page('a', null, 0))], ['b', json(page('b', null, 1))]], remove: [], nextRevision: 'r1' });
  const db = await openIdb(name);
  const first = await backend.readSync();
  await olderWrite(db, 'a', 'A от старой вкладки');
  const gap = await backend.readSync([], { since: first.written });
  assert.equal(gap.changed, undefined, 'an older version logs nothing');
  assert.deepEqual(sorted(gap.pending), ['a', 'b']);
  assert.equal(JSON.parse(gap.notes.find(([id]) => id === 'a')![1] as string).title, 'A от старой вкладки');
  // After it, the log covers the writes again.
  await backend.write({ put: [['b', json(page('b', null, 1, 'B2'))]], remove: [], nextRevision: 'r2' });
  assert.deepEqual((await backend.readSync([], { since: gap.written })).changed, ['b']);
  for (const value of [undefined, '{', [['x']]]) {
    const before = await backend.readSync();
    await backend.write({ put: [['c', json(page('c', null, 3, newId()))]], remove: [], nextRevision: newId() });
    const tx = db.transaction('meta', 'readwrite');
    if (value === undefined) tx.objectStore('meta').delete('writeLog');
    else tx.objectStore('meta').put(value, 'writeLog');
    await new Promise((resolve) => (tx.oncomplete = resolve));
    assert.equal((await backend.readSync([], { since: before.written })).changed, undefined, `log ${JSON.stringify(value)}`);
  }
  // The older version reads the marks by their keys and clears them by deleting: the log is nothing to it.
  const keys = await new Promise<IDBValidKey[]>((resolve) => {
    const req = db.transaction('pending').objectStore('pending').getAllKeys();
    req.onsuccess = () => resolve(req.result);
  });
  assert.deepEqual(keys.map(String).sort(), ['a', 'b', 'c']);
  db.close();
});

test('SQLite: a write past this storage, or a log cleared or broken, leaves a gap; another backend of the file logs its writes too', async () => {
  const one = sqliteBackend('since-two.db');
  const two = sqliteBackend('since-two.db');
  await one.write({ put: [['a', json(page('a', null, 0))], ['b', json(page('b', null, 1))]], remove: [], nextRevision: 'r1' });
  const first = await one.readSync();
  await two.write({ put: [['b', json(page('b', null, 1, 'B2'))]], remove: [], nextRevision: 'r2' });
  const next = await one.readSync([], { since: first.written });
  assert.deepEqual(next.changed, ['b']);
  const raw = new DatabaseSync(path.join(directory, 'since-two.db'));
  // What a version before the log writes: a mark, the note, one more local write.
  raw.exec(`INSERT OR IGNORE INTO pending (id) VALUES ('a');
    INSERT OR REPLACE INTO notes (id, data) VALUES ('a', '${json(page('a', null, 0, 'A извне'))}');
    UPDATE meta SET value = CAST(value AS INTEGER) + 1 WHERE key = 'localWrites';
    UPDATE meta SET value = 'r3' WHERE key = 'revision';`);
  const gap = await two.readSync([], { since: next.written });
  assert.equal(gap.changed, undefined);
  assert.equal(JSON.parse(gap.notes.find(([id]) => id === 'a')![1] as string).title, 'A извне');
  for (const value of [null, '{', '[["x"]]']) {
    const before = await one.readSync();
    await one.write({ put: [['c', json(page('c', null, 3, newId()))]], remove: [], nextRevision: newId() });
    if (value === null) raw.exec(`DELETE FROM meta WHERE key = 'writeLog'`);
    else raw.prepare(`UPDATE meta SET value = ? WHERE key = 'writeLog'`).run(value);
    assert.equal((await two.readSync([], { since: before.written })).changed, undefined, `log ${value}`);
  }
  raw.close();
});

// ---- upgrades ----------------------------------------------------------------------------

const v1Notes: Array<[string, string]> = [['a', json(page('a', null, 0))], ['broken', '{'], ['c', json(page('c', 'a', 0))]];

function openIdb(name: string, version?: number): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = version ? indexedDB.open(name, version) : indexedDB.open(name);
    req.onupgradeneeded = () => {
      // Exactly what version 1 creates.
      req.result.createObjectStore('notes');
      req.result.createObjectStore('meta');
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function idbVersion1(name: string): Promise<IDBDatabase> {
  const db = await openIdb(name, 1);
  const tx = db.transaction(['notes', 'meta'], 'readwrite');
  for (const [id, value] of v1Notes) tx.objectStore('notes').put(value, id);
  tx.objectStore('meta').put('r1', 'revision');
  tx.objectStore('meta').put(true, 'initialized');
  tx.objectStore('meta').put('{"selectedId":"c","expanded":["a"]}', 'ui');
  await new Promise((resolve) => (tx.oncomplete = resolve));
  return db;
}

test('IndexedDB 1 upgrades with every record kept and marked, while an old tab closes in time', async () => {
  const old = await idbVersion1('upgrade');
  let notified = false;
  // What version 1 does when a newer tab upgrades.
  old.onversionchange = () => {
    notified = true;
    old.close();
  };
  const backend = indexedDbBackend('upgrade', indexedDB, IDBKeyRange);
  const store = await openStoreWith(seed(), backend, options);
  assert.ok(notified);
  assert.equal(store.unreadableCount(), 1);
  assert.equal(store.getSnapshot().selectedId, 'c');
  assert.deepEqual(sorted(Object.keys(store.getSnapshot().notes)), ['a', 'c']);
  assert.deepEqual(await pending(backend), ['a', 'broken', 'c']);
  assert.deepEqual((await backend.readSync(['broken'])).notes.find(([id]) => id === 'broken'), ['broken', '{']);
  await assert.rejects(openIdb('upgrade', 1), { name: 'VersionError' }, 'version 1 code refuses it');
});

test('an interrupted IndexedDB upgrade leaves version 1 as it was', async () => {
  (await idbVersion1('interrupted')).close();
  idbFailAfter = 1;
  await assert.rejects(indexedDbBackend('interrupted', indexedDB, IDBKeyRange).load());
  idbFailAfter = Infinity;
  const db = await openIdb('interrupted');
  assert.equal(db.version, 1);
  assert.deepEqual(Array.from(db.objectStoreNames).sort(), ['meta', 'notes']);
  db.close();
  const backend = indexedDbBackend('interrupted', indexedDB, IDBKeyRange);
  assert.equal((await backend.load()).notes.length, 3);
  assert.deepEqual(await pending(backend), ['a', 'broken', 'c']);
});

function sqliteVersion1(file: string) {
  const db = new DatabaseSync(path.join(directory, file));
  // Exactly what version 1 creates.
  db.exec(`PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS notes (id TEXT PRIMARY KEY NOT NULL, data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL);
    PRAGMA user_version = 1;`);
  for (const [id, value] of v1Notes) db.prepare('INSERT INTO notes (id, data) VALUES (?, ?)').run(id, value);
  db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run('revision', 'r1');
  db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run('initialized', 'true');
  db.close();
}
const sqliteSchema = (file: string) => {
  const db = new DatabaseSync(path.join(directory, file));
  try {
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map((r) => r.name);
    return { version: (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, tables };
  } finally {
    db.close();
  }
};

test('SQLite 1 upgrades with every record kept and marked; a crash during the upgrade leaves it as it was', async () => {
  sqliteVersion1('upgrade.db');
  let n = 0;
  for (; ; n++) {
    control.failAfter = n;
    const failed = await sqliteBackend('upgrade.db').load().then(() => false, () => true);
    control.failAfter = Infinity;
    if (sqliteSchema('upgrade.db').version === 2) break;
    assert.ok(failed);
    assert.deepEqual(sqliteSchema('upgrade.db'), { version: 1, tables: ['meta', 'notes'] }, `crash after ${n} steps`);
  }
  assert.ok(n >= 9, 'each step of the upgrade was interrupted once');
  assert.deepEqual(sqliteSchema('upgrade.db'), { version: 2, tables: ['meta', 'notes', 'pending', 'sync'] });
  const backend = sqliteBackend('upgrade.db');
  const store = await openStoreWith(seed(), backend, options);
  assert.equal(store.unreadableCount(), 1);
  assert.deepEqual(sorted(Object.keys(store.getSnapshot().notes)), ['a', 'c']);
  assert.deepEqual(await pending(backend), ['a', 'broken', 'c']);
});

test('a newer database is refused without being touched', async () => {
  const file = path.join(directory, 'future.db');
  const db = new DatabaseSync(file);
  db.exec('CREATE TABLE notes (id TEXT PRIMARY KEY NOT NULL, data TEXT NOT NULL); PRAGMA user_version = 3;');
  db.close();
  const bytes = readFileSync(file);
  const files = readdirSync(directory).sort();
  const backend = sqliteBackend('future.db');
  await assert.rejects(backend.load(), /newer/);
  await assert.rejects(backend.readSync(), /newer/);
  assert.deepEqual(readFileSync(file), bytes);
  assert.deepEqual(readdirSync(directory).sort(), files);

  const idb = await openIdb('future', 3);
  idb.close();
  await assert.rejects(indexedDbBackend('future', indexedDB, IDBKeyRange).readSync(), { name: 'VersionError' });
});

test('a store keeps its own unsaved state across a sync commit that only changes records', async () => {
  let loads = 0;
  const backend = memoryBackend();
  const store: Store = await openStoreWith(seed(), { ...backend, load: () => (loads++, backend.load()) }, options);
  await store.flush();
  await commit(backend, { putRecords: [['device', 'd']] });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(loads, 1, 'no reload without note changes');
});

test('a save that comes due while a sync commit reloads the store keeps the typed text', async () => {
  const inner = memoryBackend();
  let gate: Promise<void> | null = null;
  const backend: SyncBackend = {
    ...inner,
    load: async () => (await gate, inner.load()),
    loadNotes: async (ids) => (await gate, inner.loadNotes(ids)),
    write: async (batch) => (await gate, inner.write(batch)),
  };
  const store = await openStoreWith(seed(), backend, { saveDelay: 1, retryDelay: 60000 });
  await store.flush();
  let open!: () => void;
  gate = new Promise((resolve) => (open = resolve));
  await commit(inner, { put: [['b', json(page('b', null, 1, 'Из облака'))]] });
  store.update('a', { title: 'Набираю' });
  // The save timer fires while the reload is still reading.
  await new Promise((resolve) => setTimeout(resolve, 20));
  gate = null;
  open();
  await until(() => store.getSnapshot().notes.b.title === 'Из облака');
  await store.flush();
  assert.equal(store.getSnapshot().notes.a.title, 'Набираю');
  assert.equal(JSON.parse(inner.data.notes.get('a') as string).title, 'Набираю');
  assert.deepEqual(sorted(inner.data.pending), ['a']);
});

test('a sync commit whose reload fails once is shown after the retry', async () => {
  const inner = memoryBackend();
  // The read of the changed notes fails, and so does the reload of every note that follows it.
  let fail = 0;
  const backend: SyncBackend = {
    ...inner,
    load: async () => {
      if (!fail) return inner.load();
      fail--;
      throw new Error('Read failed');
    },
    loadNotes: async (ids) => {
      if (!fail) return inner.loadNotes(ids);
      fail--;
      throw new Error('Read failed');
    },
  };
  const store = await openStoreWith(seed(), backend, { saveDelay: 60000, retryDelay: 1 });
  await store.flush();
  fail = 2;
  await commit(inner, { put: [['b', json(page('b', null, 1, 'Из облака'))]] });
  await until(() => store.getSnapshot().notes.b.title === 'Из облака');
});

test('while a reload after a sync commit keeps failing, the store reports an error and writes nothing', async () => {
  const inner = memoryBackend();
  let failing = false;
  const backend: SyncBackend = {
    ...inner,
    load: async () => {
      if (failing) throw new Error('Read failed');
      return inner.load();
    },
    loadNotes: async (ids) => {
      if (failing) throw new Error('Read failed');
      return inner.loadNotes(ids);
    },
  };
  const store = await openStoreWith(seed(), backend, { saveDelay: 1, retryDelay: 1, maxRetryDelay: 5 });
  await store.flush();
  failing = true;
  await commit(inner, { put: [['b', json(page('b', null, 1, 'Из облака'))]] });
  await until(() => store.status() === 'error');
  store.update('a', { title: 'Набираю' });
  store.select('b');
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(store.status(), 'error');
  assert.equal(JSON.parse(inner.data.notes.get('a') as string).title, 'a', 'nothing written on an old read');
  failing = false;
  await until(() => store.getSnapshot().notes.b.title === 'Из облака' && store.status() === 'saved');
  assert.equal(JSON.parse(inner.data.notes.get('a') as string).title, 'Набираю');
});

test('leaving the page while a sync commit reloads the store backs up the typed text at once', async () => {
  const inner = memoryBackend();
  let gate: Promise<void> | null = null;
  let backup: WriteBatch[] = [];
  const backend: SyncBackend = {
    ...inner,
    load: async () => (await gate, inner.load()),
    loadNotes: async (ids) => (await gate, inner.loadNotes(ids)),
    checkpoint: (batches) => ((backup = batches), true),
  };
  const store = await openStoreWith(seed(), backend, options);
  await store.flush();
  let open!: () => void;
  gate = new Promise((resolve) => (open = resolve));
  await commit(inner, { put: [['b', json(page('b', null, 1, 'Из облака'))]] });
  store.update('a', { title: 'Перед уходом' });
  // What the page hide handler does; the page may be gone before anything is awaited.
  const flushing = store.flush();
  const backedUp = backup.flatMap((batch) => batch.put).find(([id]) => id === 'a');
  assert.equal(backedUp && JSON.parse(backedUp[1]).title, 'Перед уходом');
  gate = null;
  open();
  await flushing;
  assert.equal(JSON.parse(inner.data.notes.get('a') as string).title, 'Перед уходом');
});

test('a reload never reuses the revision of a journal another tab replayed', async () => {
  const inner = memoryBackend();
  let failing = false;
  let backup: WriteBatch[] = [];
  const backend: SyncBackend = {
    ...inner,
    load: async () => {
      if (failing) throw new Error('Read failed');
      return inner.load();
    },
    loadNotes: async (ids) => {
      if (failing) throw new Error('Read failed');
      return inner.loadNotes(ids);
    },
    checkpoint: (batches) => ((backup = batches), true),
  };
  const store = await openStoreWith(seed(), backend, options);
  await store.flush();
  failing = true;
  await commit(inner, { put: [['b', json(page('b', null, 1, 'Из облака'))]] });
  await until(() => store.status() === 'error');
  store.update('a', { title: 'Черновик' });
  await store.flush();
  const journaled = backup.at(-1)!.nextRevision!;
  await inner.write({ revision: (await inner.load()).revision, nextRevision: journaled, put: [['a', json(store.getSnapshot().notes.a)]], remove: [] });
  // Another edit stays unsaved across the reload.
  store.update('c', { title: 'Ещё правка' });
  failing = false;
  store.retry();
  await until(() => store.getSnapshot().notes.b.title === 'Из облака');
  await store.flush();
  assert.notEqual((await inner.load()).revision, journaled, 'the write moved the notebook revision on');
});

test('a reload that clears every unsaved edit drops the close journal and its revision', async () => {
  const inner = memoryBackend();
  let failing = false;
  let backup: WriteBatch[] = [];
  const backend: SyncBackend = {
    ...inner,
    load: async () => {
      if (failing) throw new Error('Read failed');
      return inner.load();
    },
    loadNotes: async (ids) => {
      if (failing) throw new Error('Read failed');
      return inner.loadNotes(ids);
    },
    checkpoint: (batches) => ((backup = batches), true),
  };
  const store = await openStoreWith(seed(), backend, options);
  await store.flush();
  failing = true;
  await commit(inner, { put: [['b', json(page('b', null, 1, 'Из облака'))]] });
  await until(() => store.status() === 'error');
  store.update('a', { title: 'Черновик' });
  await store.flush();
  const journaled = backup.at(-1)!.nextRevision!;
  // Another tab replays that journal while this one still cannot read.
  await inner.write({ revision: (await inner.load()).revision, nextRevision: journaled, put: [['a', json(store.getSnapshot().notes.a)]], remove: [] });
  failing = false;
  store.retry();
  await until(() => store.status() === 'saved' && store.getSnapshot().notes.b.title === 'Из облака');
  assert.deepEqual(backup, [], 'nothing left to protect');
  store.update('a', { title: 'Новый черновик' });
  store.prepareClose();
  assert.notEqual((backup as WriteBatch[]).at(-1)!.nextRevision, journaled, 'a newer journal is not taken for the replayed one');
});

test('a reload that shows a sync commit leaves the journal of another open tab alone', async (t) => {
  const localStorage = {
    setItem(key: string, value: string) { Reflect.set(this, key, value); },
    getItem(key: string) { return Reflect.get(this, key) ?? null; },
    removeItem(key: string) { Reflect.deleteProperty(this, key); },
  };
  Object.defineProperty(globalThis, 'window', { value: { localStorage }, configurable: true });
  t.after(() => Reflect.deleteProperty(globalThis, 'window'));
  const make = () => indexedDbBackend('live-journal', indexedDB, IDBKeyRange);
  const store = await openStoreWith(seed(), make(), options);
  await store.flush();
  // A tab that was hidden while its save is still running keeps a journal.
  const hidden = await openStoreWith(seed(), { ...make(), write: () => new Promise<void>(() => {}) }, options);
  hidden.update('b', { title: 'Ещё сохраняется' });
  void hidden.flush();
  const journals = () => Object.keys(localStorage).filter((key) => key.startsWith('live-journal:pending:'));
  assert.equal(journals().length, 1);
  await commit(make(), { put: [['c', json(page('c', 'a', 0, 'Из облака'))]] });
  await until(() => store.getSnapshot().notes.c.title === 'Из облака');
  assert.equal(journals().length, 1);
  assert.equal(store.getSnapshot().notes.b.title, 'b');
});

/** A memory backend whose reads can be made to fail, with the close journal kept in `journal`. */
function journaling() {
  const inner = memoryBackend();
  const state = { failing: false, journal: [] as WriteBatch[], history: [] as WriteBatch[][] };
  const backend: SyncBackend = {
    ...inner,
    load: async () => {
      if (state.failing) throw new Error('Read failed');
      return inner.load();
    },
    loadNotes: async (ids) => {
      if (state.failing) throw new Error('Read failed');
      return inner.loadNotes(ids);
    },
    checkpoint: (batches) => ((state.journal = batches), state.history.push(batches), true),
  };
  return { inner, state, backend };
}

test('every close journal gets a revision of its own, also while reads fail', async () => {
  const { inner, state, backend } = journaling();
  const store = await openStoreWith(seed(), backend, options);
  await store.flush();
  state.failing = true;
  await commit(inner, { put: [['b', json(page('b', null, 1, 'Из облака'))]] });
  await until(() => store.status() === 'error');
  store.update('a', { title: 'Первый черновик' });
  await store.flush();
  const first = state.journal.at(-1)!.nextRevision;
  store.update('a', { title: 'Второй черновик' });
  store.prepareClose();
  assert.notEqual(state.journal.at(-1)!.nextRevision, first, 'a receipt for the first journal must not cover the second');
});

test('a reload that forks an unsaved edit rewrites the close journal to match the next write', async () => {
  const { inner, state, backend } = journaling();
  const store = await openStoreWith(seed(), backend, options);
  await store.flush();
  state.failing = true;
  await commit(inner, { put: [['b', json(page('b', null, 1, 'Из облака'))]] });
  await until(() => store.status() === 'error');
  store.update('a', { title: 'Мой черновик' });
  await store.flush();
  await commit(inner, { put: [['a', json(page('a', null, 0, 'Чужая версия'))]] });
  state.failing = false;
  store.retry();
  await until(() => store.status() !== 'error' && store.getSnapshot().notes.a.title === 'Чужая версия');
  const copy = Object.values(store.getSnapshot().notes).find((n) => n.conflictOf === 'a')!;
  assert.deepEqual(state.journal.at(-1)!.put.map(([id]) => id), [copy.id], 'the journal holds the copy, not the old edit of a');
  await store.flush();
  const lastJournal = state.history.filter((batches) => batches.length).at(-1)!.at(-1)!;
  assert.equal((await inner.load()).revision, lastJournal.nextRevision, 'the write used the last journal revision');
  assert.deepEqual(state.journal, [], 'and the journal is gone once saved');
});

test('a reload after a sync commit keeps a failed journal replay pending and its unreadable journals', async () => {
  const inner = memoryBackend();
  await inner.write({ revision: '', nextRevision: newId(), put: Object.values(seed().notes).map((n) => [n.id, json(n)]), remove: [], initialize: true });
  let replayWorks = false;
  const backend: SyncBackend = {
    ...inner,
    load: async () => ({
      ...(await inner.load()), recoveryFailed: !replayWorks, unreadableJournals: [['listy:pending:x', '{']],
    }),
  };
  const store = await openStoreWith(seed(), backend, { saveDelay: 60000, retryDelay: 60000 });
  assert.equal(store.storageState(), 'recovery');
  await commit(inner, { put: [['b', json(page('b', null, 1, 'Из облака'))]] });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(store.storageState(), 'recovery', 'a reload after the commit does not clear it');
  assert.equal(store.unreadableCount(), 1);
  replayWorks = true;
  store.retry();
  await until(() => store.storageState() === 'ready' && store.getSnapshot().notes.b.title === 'Из облака');
  assert.equal(store.unreadableCount(), 1);
});

test('a save refused as stale leaves the journal of another open tab alone', async (t) => {
  const localStorage = {
    setItem(key: string, value: string) { Reflect.set(this, key, value); },
    getItem(key: string) { return Reflect.get(this, key) ?? null; },
    removeItem(key: string) { Reflect.deleteProperty(this, key); },
  };
  Object.defineProperty(globalThis, 'window', { value: { localStorage }, configurable: true });
  t.after(() => Reflect.deleteProperty(globalThis, 'window'));
  const make = () => indexedDbBackend('stale-journal', indexedDB, IDBKeyRange);
  const store = await openStoreWith(seed(), make(), options);
  await store.flush();
  const hidden = await openStoreWith(seed(), { ...make(), write: () => new Promise<void>(() => {}) }, options);
  hidden.update('b', { title: 'Ещё сохраняется' });
  void hidden.flush();
  const journals = () => Object.keys(localStorage).filter((key) => key.startsWith('stale-journal:pending:'));
  assert.equal(journals().length, 1);
  const other = make();
  const { revision } = await other.load();
  await other.write({ revision, nextRevision: newId(), put: [['c', json(page('c', 'a', 0, 'Из третьей вкладки'))]], remove: [] });
  store.update('a', { title: 'Моя правка' });
  await store.flush();
  assert.equal(store.getSnapshot().notes.c.title, 'Из третьей вкладки', 'the save was refused and the store reloaded');
  assert.equal(journals().length, 1);
  assert.equal(store.getSnapshot().notes.b.title, 'b');
});

test('a closed tab\'s journal is replayed by one of two tabs opening together, and both show it', async (t) => {
  const localStorage = {
    setItem(key: string, value: string) { Reflect.set(this, key, value); },
    getItem(key: string) { return Reflect.get(this, key) ?? null; },
    removeItem(key: string) { Reflect.deleteProperty(this, key); },
  };
  Object.defineProperty(globalThis, 'window', { value: { localStorage }, configurable: true });
  t.after(() => Reflect.deleteProperty(globalThis, 'window'));
  const make = () => indexedDbBackend('closed-journal', indexedDB, IDBKeyRange);
  await (await openStoreWith(seed(), make(), options)).flush();
  const closingTab = make();
  const closing = await openStoreWith(seed(), { ...closingTab, write: () => new Promise<void>(() => {}) }, options);
  closing.update('a', { title: 'Черновик закрытой вкладки' });
  assert.ok(closing.prepareClose());
  closingTab.close();
  const engine = make();
  const [x, y] = await Promise.all([openStoreWith(seed(), make(), options), openStoreWith(seed(), make(), options)]);
  await until(() => [x, y].every((s) => s.getSnapshot().notes.a.title === 'Черновик закрытой вкладки'));
  const copies = (await engine.readSync('all')).notes.filter(([, raw]) => String(raw).includes('Черновик закрытой вкладки'));
  assert.equal(copies.length, 1);
  assert.deepEqual(Object.keys(localStorage).filter((key) => key.startsWith('closed-journal:pending:')), []);
});

function journalStorage(t: { after(fn: () => void): void }) {
  const localStorage = {
    setItem(key: string, value: string) { Reflect.set(this, key, value); },
    getItem(key: string) { return Reflect.get(this, key) ?? null; },
    removeItem(key: string) { Reflect.deleteProperty(this, key); },
  };
  Object.defineProperty(globalThis, 'window', { value: { localStorage }, configurable: true });
  t.after(() => Reflect.deleteProperty(globalThis, 'window'));
  return localStorage;
}

test('a journal rewritten under the same revision after it was replayed is replayed again', async (t) => {
  // A version 1 tab holds no lock and reuses its pending revision for newer edits.
  const localStorage = journalStorage(t);
  const make = () => indexedDbBackend('legacy-journal', indexedDB, IDBKeyRange);
  await (await openStoreWith(seed(), make(), options)).flush();
  const { revision } = await make().load();
  const legacy = 'legacy-journal:pending:v1tab';
  const batch = (title: string): WriteBatch => ({
    revision, nextRevision: 'J', put: [['a', json(page('a', null, 0, title))]], remove: [], previous: [['a', json(seed().notes.a)]],
  });
  localStorage.setItem(legacy, JSON.stringify([batch('Черновик А')]));
  const first = await openStoreWith(seed(), make(), options);
  assert.equal(first.getSnapshot().notes.a.title, 'Черновик А');
  localStorage.setItem(legacy, JSON.stringify([batch('Черновик А, потом Б')]));
  const second = (await openStoreWith(seed(), make(), options)).getSnapshot();
  assert.ok(Object.values(second.notes).some((n) => n.title === 'Черновик А, потом Б'), 'the newer draft is kept');
});

test('a journal rewritten under the same key after it was replayed is taken in at the next sync commit', async (t) => {
  const localStorage = journalStorage(t);
  const make = () => indexedDbBackend('legacy-journal-take-in', indexedDB, IDBKeyRange);
  await (await openStoreWith(seed(), { ...make(), watch: undefined }, options)).flush();
  const { revision } = await make().load();
  const legacy = 'legacy-journal-take-in:pending:v1tab';
  const batch = (title: string): WriteBatch => ({
    revision, nextRevision: 'J', put: [['a', json(page('a', null, 0, title))]], remove: [], previous: [['a', json(seed().notes.a)]],
  });
  localStorage.setItem(legacy, JSON.stringify([batch('Черновик А')]));
  const backend = make();
  const store = await openStoreWith(seed(), backend, options);
  assert.equal(localStorage.getItem(legacy), null);
  localStorage.setItem(legacy, JSON.stringify([batch('Черновик Б')]));
  await commit(backend, { put: [['b', json(page('b', null, 1, 'Из облака'))]] });
  await until(() => store.getSnapshot().notes.b.title === 'Из облака');
  assert.ok(Object.values(store.getSnapshot().notes).some((n) => n.title === 'Черновик Б'), 'the newer draft is shown');
});

test('a journal skipped while another tab held its lock is replayed once the lock is free', async (t) => {
  const localStorage = journalStorage(t);
  const make = () => indexedDbBackend('held-journal', indexedDB, IDBKeyRange);
  await (await openStoreWith(seed(), make(), options)).flush();
  const closingTab = make();
  const closing = await openStoreWith(seed(), { ...closingTab, write: () => new Promise<void>(() => {}) }, options);
  closing.update('a', { title: 'Черновик' });
  assert.ok(closing.prepareClose());
  closingTab.close();
  const id = Object.keys(localStorage).find((key) => key.startsWith('held-journal:pending:'))!;
  // Another tab took the lock to replay it, then died before it committed.
  let die!: () => void;
  const taken = new Promise<void>((resolve) => {
    void navigator.locks.request(id, () => (resolve(), new Promise<void>((r) => (die = r))));
  });
  await taken;
  const store = await openStoreWith(seed(), make(), options);
  assert.equal(store.getSnapshot().notes.a.title, 'a');
  die();
  await until(() => store.getSnapshot().notes.a.title === 'Черновик');
});

test('a journal left by a tab that closed while this one was open is taken in at the next sync commit', async (t) => {
  const localStorage = journalStorage(t);
  const make = () => indexedDbBackend('late-journal', indexedDB, IDBKeyRange);
  const backend = make();
  const store = await openStoreWith(seed(), backend, options);
  await store.flush();
  const closingTab = make();
  const closing = await openStoreWith(seed(), { ...closingTab, watch: undefined }, options);
  closing.update('a', { title: 'Черновик' });
  assert.ok(closing.prepareClose());
  closingTab.close();
  await commit(backend, { put: [['b', json(page('b', null, 1, 'Из облака'))]] });
  await until(() => store.getSnapshot().notes.b.title === 'Из облака');
  await until(() => store.getSnapshot().notes.a.title === 'Черновик');
  assert.ok((await pending(backend)).includes('a'));
  assert.deepEqual(Object.keys(localStorage).filter((key) => key.startsWith('late-journal:pending:')), []);
});

test('a reload that leaves only the selection unsaved drops the close journal of a purged page', async () => {
  const { inner, state, backend } = journaling();
  const store = await openStoreWith(seed(), backend, options);
  await store.flush();
  state.failing = true;
  await commit(inner, { put: [['b', json(page('b', null, 1, 'Из облака'))]] });
  await until(() => store.status() === 'error');
  const id = store.create(null);
  await store.flush();
  assert.ok(state.journal.some((batch) => batch.put.some(([put]) => put === id)), 'the new page is journaled');
  store.trash(id);
  store.purge(id);
  state.failing = false;
  store.retry();
  await until(() => store.status() !== 'error' && store.getSnapshot().notes.b.title === 'Из облака');
  assert.deepEqual(state.journal, [], 'nothing of the purged page is left to replay');
});

test('a journal rewritten while its replay receipt is read is kept, not removed with the old one', async (t) => {
  const localStorage = journalStorage(t);
  const make = () => indexedDbBackend('rewritten-journal', indexedDB, IDBKeyRange);
  // Stores opened before `reader` hear no commit: only `reader` can replay the journal at the next one.
  await (await openStoreWith(seed(), { ...make(), watch: undefined }, options)).flush();
  const { revision } = await make().load();
  const legacy = 'rewritten-journal:pending:v1tab';
  const batch = (title: string): WriteBatch => ({
    revision, nextRevision: 'J', put: [['a', json(page('a', null, 0, title))]], remove: [], previous: [['a', json(seed().notes.a)]],
  });
  const first = JSON.stringify([batch('Черновик А')]);
  localStorage.setItem(legacy, first);
  await openStoreWith(seed(), { ...make(), watch: undefined }, options);
  // The replaying tab died after its receipt committed, before it removed the journal.
  localStorage.setItem(legacy, first);
  // The version 1 tab, still open, rewrites its journal while the next tab reads the receipt.
  const getItem = localStorage.getItem;
  localStorage.getItem = function (key: string) {
    const value = getItem.call(this, key);
    if (key === legacy && value === first) {
      localStorage.getItem = getItem;
      queueMicrotask(() => localStorage.setItem(legacy, JSON.stringify([batch('Черновик А, потом Б')])));
    }
    return value;
  };
  const backend = make();
  const reader = await openStoreWith(seed(), backend, options);
  // The tab that read the receipt, still open, takes the newer draft in at the next sync commit.
  await commit(backend, { put: [['b', json(page('b', null, 1, 'Из облака'))]] });
  await until(() => reader.getSnapshot().notes.b.title === 'Из облака');
  assert.ok(Object.values(reader.getSnapshot().notes).some((n) => n.title === 'Черновик А, потом Б'), 'the open tab shows the newer draft');
  const later = (await openStoreWith(seed(), make(), options)).getSnapshot();
  assert.ok(Object.values(later.notes).some((n) => n.title === 'Черновик А, потом Б'), 'the newer draft is recovered, not dropped');
});

for (const locks of [true, false]) {
  test(`an unreadable or empty journal of another tab costs one read of every note, not one per sync commit${locks ? '' : ', without Web Locks'}`, async (t) => {
    const localStorage = journalStorage(t);
    if (!locks) {
      const navigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
      Object.defineProperty(globalThis, 'navigator', { value: {}, configurable: true });
      t.after(() => (navigator ? Object.defineProperty(globalThis, 'navigator', navigator) : Reflect.deleteProperty(globalThis, 'navigator')));
    }
    const name = 'unreadable-journal-' + locks;
    const inner = indexedDbBackend(name, indexedDB, IDBKeyRange);
    let all = 0;
    const store = await openStoreWith(seed(), { ...inner, load: () => (all++, inner.load()) }, options);
    await store.flush();
    localStorage.setItem(name + ':pending:broken', '{не журнал');
    localStorage.setItem(name + ':pending:empty', '');
    for (let i = 1; i <= 3; i++) {
      all = 0;
      await commit(inner, { put: [['b', json(page('b', null, 1, 'Из облака ' + i))]] });
      await until(() => store.getSnapshot().notes.b.title === 'Из облака ' + i);
      assert.equal(all, i === 1 ? 1 : 0, `commit ${i}`);
    }
    assert.equal(store.unreadableCount(), 1);
  });
}

// ---- journals of other tabs, state by state ----------------------------------------------------------

/** What an open tab remembers of other tabs' journals matches storage: every change of one is taken in. */
const JOURNAL_STATES = ['none', 'empty', 'unreadable', 'unreadable, other text', 'readable', 'held by a live tab', 'its tab closed'] as const;
type JournalState = typeof JOURNAL_STATES[number];

for (const withLocks of [true, false]) {
  test(`a journal of another tab, from each state to each state, shows as a fresh load does${withLocks ? '' : ', without Web Locks'}`, async (t) => {
    const localStorage = journalStorage(t);
    if (!withLocks) {
      const navigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
      Object.defineProperty(globalThis, 'navigator', { value: {}, configurable: true });
      t.after(() => (navigator ? Object.defineProperty(globalThis, 'navigator', navigator) : Reflect.deleteProperty(globalThis, 'navigator')));
    }
    const locks = withLocks ? globalThis.navigator.locks : undefined;
    const quiet = () => new Promise((resolve) => setTimeout(resolve, 15));
    let run = 0;
    for (const from of JOURNAL_STATES) {
      for (const to of JOURNAL_STATES) {
        const name = `journal-states-${withLocks}-${run++}`;
        const id = name + ':pending:other';
        const inner = indexedDbBackend(name, indexedDB, IDBKeyRange);
        let all = 0;
        const store = await openStoreWith(seed(), { ...inner, load: () => (all++, inner.load()) }, options);
        await store.flush();
        let n = 0;
        const commitShown = async () => {
          const title = `Из облака ${++n}`;
          await commit(inner, { put: [['b', json(page('b', null, 1, title))]] });
          await until(() => store.getSnapshot().notes.b?.title === title);
          await quiet();
        };
        // A live tab holds the lock named after its journal until it closes.
        let closeTab: (() => void) | null = null;
        // Read without a load: a load replays journals and would change what the tab remembers of them.
        const draft = async (title: string) => {
          const { revision, notes } = await inner.loadNotes(['a']);
          const stored = notes[0][1] as string;
          return JSON.stringify([{ revision, nextRevision: 'J-' + title, put: [['a', json(page('a', null, 0, title))]], remove: [], previous: [['a', stored]] }]);
        };
        const enter = async (state: JournalState, step: string) => {
          if (state === 'held by a live tab' && locks && !closeTab) {
            await new Promise<void>((held) => void locks.request(id, () => new Promise<void>((free) => ((closeTab = free), held()))));
          }
          if (state === 'none') localStorage.removeItem(id);
          else if (state === 'empty') localStorage.setItem(id, '');
          else if (state === 'unreadable') localStorage.setItem(id, '{не журнал');
          else if (state === 'unreadable, other text') localStorage.setItem(id, '{другой не журнал');
          else localStorage.setItem(id, await draft(`Черновик, ${step}`));
          // The live tab closes, or stays open only while its journal is held.
          if (state !== 'held by a live tab' && closeTab) {
            closeTab();
            closeTab = null;
          }
          await quiet();
        };
        const label = `${from} -> ${to}`;
        await enter(from, 'before');
        await commitShown();
        all = 0;
        await enter(to, 'after');
        await commitShown();
        assert.ok(all <= 1, `${label}: ${all} full reads for the change`);
        all = 0;
        await commitShown();
        assert.equal(all, 0, `${label}: full reads on the next commit`);
        const shown = {
          notes: Object.values(store.getSnapshot().notes).map((note) => note.title).sort(),
          damaged: JSON.parse(store.unreadableData()).sort(),
        };
        const fresh = await openStoreWith(seed(), { ...indexedDbBackend(name, indexedDB, IDBKeyRange), watch: undefined }, options);
        assert.deepEqual(shown, {
          notes: Object.values(fresh.getSnapshot().notes).map((note) => note.title).sort(),
          damaged: JSON.parse(fresh.unreadableData()).sort(),
        }, label);
        (closeTab as (() => void) | null)?.();
      }
    }
  });
}

test('a full read whose journal replay fails leaves what the tab remembers as it was, and the next commit tries again', async (t) => {
  const localStorage = journalStorage(t);
  const name = 'journal-replay-fails';
  const inner = indexedDbBackend(name, indexedDB, IDBKeyRange);
  let all = 0;
  const store = await openStoreWith(seed(), { ...inner, load: () => (all++, inner.load()) }, options);
  await store.flush();
  const { revision, notes } = await inner.loadNotes(['a']);
  const stored = notes[0][1] as string;
  const readable = name + ':pending:closed';
  localStorage.setItem(readable, JSON.stringify([{ revision, nextRevision: 'J', put: [['a', json(page('a', null, 0, 'Черновик'))]], remove: [], previous: [['a', stored]] }]));
  localStorage.setItem(name + ':pending:broken', '{не журнал');
  // Reading the replay receipt of the readable journal fails once.
  const get = IDBObjectStore.prototype.get;
  let failing = true;
  IDBObjectStore.prototype.get = function (this: IDBObjectStore, key: IDBValidKey | IDBKeyRange) {
    if (failing && key === readable) {
      failing = false;
      throw new Error('Read failed');
    }
    return get.call(this, key);
  };
  t.after(() => void (IDBObjectStore.prototype.get = get));
  await commit(inner, { put: [['b', json(page('b', null, 1, 'Первый'))]] });
  await until(() => store.storageState() === 'recovery');
  const kept = localStorage.getItem(readable)!;
  assert.ok(kept, 'the journal is kept');
  // What the tab remembers is as before the failed read: the unreadable one is still unknown to it.
  localStorage.removeItem(readable);
  assert.equal((await inner.loadNotes([])).stale, true);
  localStorage.setItem(readable, kept);
  await commit(inner, { put: [['b', json(page('b', null, 1, 'Второй'))]] });
  await until(() => store.storageState() === 'ready' && store.getSnapshot().notes.b.title === 'Второй');
  assert.equal(store.getSnapshot().notes.a.title, 'Черновик');
  assert.equal(store.unreadableCount(), 1);
  assert.equal(localStorage.getItem(readable), null);
  all = 0;
  await commit(inner, { put: [['b', json(page('b', null, 1, 'Третий'))]] });
  await until(() => store.getSnapshot().notes.b.title === 'Третий');
  assert.equal(all, 0, 'nothing left to read in full');
});
