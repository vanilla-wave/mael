// After a sync commit the store reads only the notes it changed. Whatever happens around it, the
// snapshot is the one a reload of every note gives.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { IDBFactory } from 'fake-indexeddb';
import { memoryBackend, type NotesChange, type SyncBackend, type SyncCommit, type WriteBatch } from '../src/core/backend';
import { exportArchive } from '../src/core/archive';
import {
  children, favorites, isWithin, newId, openStoreWith, parentOf, trashed, type Note, type Snapshot, type Store,
} from '../src/core/index';
import { indexedDbBackend } from '../src/core/storage';

const page = (id: string, parentId: string | null, order: number, title = id, text = 'текст ' + id): Note => ({
  id, parentId, title, icon: '', cover: '', blocks: [{ id: 'b', type: 'text', text }],
  favorite: false, deletedAt: null, createdAt: 1, updatedAt: 1, order,
});
const json = (note: Note) => JSON.stringify(note);
const options = { saveDelay: 60000, retryDelay: 60000 };

async function settle(ticks = 12) {
  for (let i = 0; i < ticks; i++) await new Promise((resolve) => setTimeout(resolve, 0));
}

/** Plays the engine: a commit on the current revisions, taking every pending mark. */
async function commit(backend: SyncBackend, extra: Partial<SyncCommit> = {}) {
  const read = await backend.readSync();
  const nextRevision = newId();
  await backend.commitSync({ revision: read.revision, syncRevision: read.syncRevision, nextRevision, clear: read.pending, ...extra });
  return nextRevision;
}

/** Counts the store's reads of every note and of some. */
function counted(inner: SyncBackend) {
  const reads = { all: 0, some: [] as string[][] };
  const backend: SyncBackend = {
    ...inner,
    load: () => (reads.all++, inner.load()),
    loadNotes: (ids) => (reads.some.push([...ids].sort()), inner.loadNotes(ids)),
  };
  return { backend, reads };
}

const notebook = (count: number): Snapshot => {
  const notes: Record<string, Note> = {};
  for (let i = 0; i < count; i++) notes['n' + i] = page('n' + i, i > 2 ? 'n' + (i % 3) : null, i);
  return { notes, selectedId: 'n3', expanded: ['n0'] };
};

test('a page that arrives is read alone; every other page keeps its object', async () => {
  const { backend, reads } = counted(memoryBackend());
  const store = await openStoreWith(notebook(50), backend, options);
  await store.flush();
  await commit(backend);
  const before = store.getSnapshot();
  reads.all = 0;
  await commit(backend, { put: [['n7', json(page('n7', 'n1', 7, 'Из облака'))], ['new', json(page('new', null, 99, 'Новая'))]], remove: ['n9'] });
  await settle();
  const after = store.getSnapshot();
  assert.equal(reads.all, 0, 'no reload of the notebook');
  assert.deepEqual(reads.some, [['n7', 'n9', 'new']]);
  assert.equal(after.notes.n7.title, 'Из облака');
  assert.equal(after.notes.new.title, 'Новая');
  assert.equal(after.notes.n9, undefined);
  assert.notEqual(after.notes.n7, before.notes.n7);
  for (const id of Object.keys(before.notes)) if (!['n7', 'n9'].includes(id)) assert.equal(after.notes[id], before.notes[id], id);
  assert.deepEqual(children(after, null).map((n) => n.id), ['n0', 'n1', 'n2', 'new']);
  assert.equal(store.status(), 'saved');
});

test('a page that arrives with the same content as stored keeps its object', async () => {
  const { backend } = counted(memoryBackend());
  const store = await openStoreWith(notebook(5), backend, options);
  await store.flush();
  const before = store.getSnapshot().notes.n4;
  await commit(backend, { put: [['n4', json(before)]] });
  await settle();
  assert.equal(store.getSnapshot().notes.n4, before);
});

test('typing in the page that arrives keeps both versions; typing elsewhere merges, for several pages at once', async () => {
  const { backend, reads } = counted(memoryBackend());
  const store = await openStoreWith(notebook(8), backend, options);
  await store.flush();
  await commit(backend);
  reads.all = 0;
  const key = store.editorKey('n3');
  store.update('n3', { title: 'Моя версия' });
  store.update('n4', { title: 'Тоже моя' });
  store.update('n5', { title: 'И эта' });
  await commit(backend, {
    put: [['n3', json(page('n3', 'n0', 3, 'Чужая версия'))], ['n5', json(page('n5', 'n2', 5, 'Чужая пятая'))], ['n6', json(page('n6', 'n0', 6, 'Чужая шестая'))]],
  });
  await settle();
  assert.equal(reads.all, 0);
  const snap = store.getSnapshot();
  const copy = snap.notes[snap.selectedId!];
  assert.equal(copy.conflictOf, 'n3');
  assert.equal(copy.title, 'Моя версия');
  assert.equal(store.editorKey(copy.id), key, 'the page being typed in is not remounted');
  assert.equal(snap.notes.n3.title, 'Чужая версия');
  assert.equal(snap.notes.n4.title, 'Тоже моя', 'a page the commit did not touch keeps its typing');
  const fifth = Object.values(snap.notes).find((n) => n.conflictOf === 'n5');
  assert.equal(fifth?.title, 'И эта');
  assert.equal(snap.notes.n5.title, 'Чужая пятая');
  assert.equal(snap.notes.n6.title, 'Чужая шестая');
  await store.flush();
  const saved = (await openStoreWith(notebook(8), backend, options)).getSnapshot();
  assert.equal(saved.notes.n4.title, 'Тоже моя');
  assert.equal(saved.notes[copy.id].title, 'Моя версия');
});

test('a page removed by sync while it has unsaved typing keeps the typing as a page', async () => {
  const { backend, reads } = counted(memoryBackend());
  const store = await openStoreWith(notebook(6), backend, options);
  await store.flush();
  await commit(backend);
  reads.all = 0;
  store.update('n4', { title: 'Набираю' });
  await commit(backend, { remove: ['n4'] });
  await settle();
  assert.equal(reads.all, 0);
  const snap = store.getSnapshot();
  const kept = Object.values(snap.notes).find((n) => n.title === 'Набираю');
  assert.ok(kept, 'the typing is still there');
  await store.flush();
  assert.ok([...(await backend.load()).notes].some(([, raw]) => JSON.parse(raw as string).title === 'Набираю'));
});

test('a page deleted for good here and changed by sync before that is saved comes back, as on a reload', async () => {
  const { backend, reads } = counted(memoryBackend());
  const store = await openStoreWith(notebook(6), backend, options);
  await store.flush();
  await commit(backend);
  reads.all = 0;
  store.trash('n5');
  await store.flush();
  store.purge('n5');
  await commit(backend, { put: [['n5', json({ ...page('n5', 'n2', 5, 'Изменена в облаке'), deletedAt: 7 })]] });
  await settle();
  assert.equal(reads.all, 0);
  assert.equal(store.getSnapshot().notes.n5?.title, 'Изменена в облаке', 'a delete applies only to the version it saw');
  await store.flush();
  assert.ok((await backend.load()).notes.some(([id]) => id === 'n5'));
});

/** A backend whose store hears the changes that `deliver` lets through. */
function relayed(inner: SyncBackend, deliver: (change: NotesChange | undefined, pass: (c?: NotesChange) => void) => void) {
  const { backend, reads } = counted(inner);
  return { backend: { ...backend, watch: (changed: (c?: NotesChange) => void) => inner.watch((c) => deliver(c, changed)) }, reads };
}

test('a missed change is noticed at the next one, and every note is read again', async () => {
  const inner = memoryBackend();
  let drop = false;
  const { backend, reads } = relayed(inner, (c, pass) => (drop ? (drop = false) : pass(c)));
  const store = await openStoreWith(notebook(6), backend, options);
  await store.flush();
  await commit(inner);
  reads.all = 0;
  drop = true;
  await commit(inner, { put: [['n1', json(page('n1', null, 1, 'Пропущенная'))]] });
  await settle();
  assert.equal(store.getSnapshot().notes.n1.title, 'n1', 'nothing heard yet');
  await commit(inner, { put: [['n2', json(page('n2', null, 2, 'Следующая'))]] });
  await settle();
  assert.equal(reads.all, 1);
  assert.equal(store.getSnapshot().notes.n1.title, 'Пропущенная');
  assert.equal(store.getSnapshot().notes.n2.title, 'Следующая');
});

test('changes heard late, twice or out of order are each taken in once', async () => {
  const inner = memoryBackend();
  const held: Array<NotesChange | undefined> = [];
  let hold = false;
  let pass!: (c?: NotesChange) => void;
  const { backend, reads } = relayed(inner, (c, p) => ((pass = p), hold ? held.push(c) : p(c)));
  const store = await openStoreWith(notebook(6), backend, options);
  await store.flush();
  await commit(inner);
  reads.all = 0;
  reads.some = [];
  hold = true;
  await commit(inner, { put: [['n1', json(page('n1', null, 1, 'Первая'))]] });
  await commit(inner, { put: [['n2', json(page('n2', null, 2, 'Вторая'))]] });
  await commit(inner, { put: [['n1', json(page('n1', null, 1, 'Третья'))]] });
  hold = false;
  // Out of order, one of them twice, all before the store takes any in.
  for (const c of [held[2], held[0], held[1], held[0]]) pass(c);
  await settle();
  assert.equal(reads.all, 0);
  assert.deepEqual(reads.some, [['n1', 'n2']]);
  assert.equal(store.getSnapshot().notes.n1.title, 'Третья');
  assert.equal(store.getSnapshot().notes.n2.title, 'Вторая');
  // Heard again after they were taken in: nothing to read.
  for (const c of held) pass(c);
  await settle();
  assert.equal(reads.all, 0);
  assert.equal(reads.some.length, 1);
});

test('a change from a base the store never saw, or without ids, reads every note', async () => {
  const inner = memoryBackend();
  const { backend, reads } = relayed(inner, (c, pass) => pass(c));
  const store = await openStoreWith(notebook(6), backend, options);
  await store.flush();
  await commit(inner);
  // Another tab's save: this store hears nothing of it.
  const read = await inner.readSync();
  await inner.write({ revision: read.revision, nextRevision: 'other-tab', put: [['n3', json(page('n3', 'n0', 3, 'Из другой вкладки'))]], remove: [] });
  reads.all = 0;
  await commit(inner, { put: [['n2', json(page('n2', null, 2, 'Из облака'))]] });
  await settle();
  assert.equal(reads.all, 1);
  assert.equal(store.getSnapshot().notes.n3.title, 'Из другой вкладки');
  assert.equal(store.getSnapshot().notes.n2.title, 'Из облака');
});

test('a commit that lands while the changed notes are read is followed, not reloaded', async () => {
  const inner = memoryBackend();
  let gate: Promise<void> | null = null;
  const { backend, reads } = counted({ ...inner, loadNotes: async (ids) => (await gate, inner.loadNotes(ids)) });
  const store = await openStoreWith(notebook(6), backend, options);
  await store.flush();
  await commit(inner);
  reads.all = 0;
  let open!: () => void;
  gate = new Promise((resolve) => (open = resolve));
  await commit(inner, { put: [['n1', json(page('n1', null, 1, 'Первая'))]] });
  await commit(inner, { put: [['n2', json(page('n2', null, 2, 'Вторая'))]] });
  gate = null;
  open();
  await settle();
  assert.equal(reads.all, 0);
  assert.equal(store.getSnapshot().notes.n1.title, 'Первая');
  assert.equal(store.getSnapshot().notes.n2.title, 'Вторая');
});

test('two commits that land while the changed notes are read are followed with one more read', async () => {
  const inner = memoryBackend();
  let during: (() => Promise<void>) | null = null;
  const { backend, reads } = relayed(
    { ...inner, loadNotes: async (ids) => {
      const around = during;
      during = null;
      if (!around) return inner.loadNotes(ids);
      await commit(inner, { put: [['n2', json(page('n2', null, 2, 'Вторая'))]] });
      const read = await inner.loadNotes(ids);
      await around();
      return read;
    } },
    (c, pass) => pass(c),
  );
  const store = await openStoreWith(notebook(6), backend, options);
  await store.flush();
  await commit(inner);
  await settle();
  reads.all = 0;
  reads.some = [];
  during = async () => void (await commit(inner, { put: [['n3', json(page('n3', null, 3, 'Третья'))]] }));
  await commit(inner, { put: [['n1', json(page('n1', null, 1, 'Первая'))]] });
  await settle();
  assert.equal(reads.all, 0);
  assert.deepEqual(reads.some, [['n1'], ['n1', 'n2', 'n3']]);
  assert.deepEqual(['n1', 'n2', 'n3'].map((id) => store.getSnapshot().notes[id].title), ['Первая', 'Вторая', 'Третья']);
});

test('a message of an older version heard while a later change is awaited still reads every note, and later ones', async () => {
  const inner = memoryBackend();
  let notify!: (c?: NotesChange) => void;
  let during: (() => void) | null = null;
  const store = await openStoreWith(notebook(6), {
    ...inner,
    watch: (changed) => ((notify = changed), () => {}),
    loadNotes: async (ids) => {
      const around = during;
      during = null;
      if (around) setTimeout(around, 0);
      return inner.loadNotes(ids);
    },
  }, options);
  await store.flush();
  const revision = (await inner.readSync()).revision;
  const nextRevision = await commit(inner, { put: [['n1', json(page('n1', null, 1, 'Первая'))]] });
  await commit(inner, { put: [['n2', json(page('n2', null, 2, 'Вторая'))]] });
  // The second commit's change is not heard; an older tab's bare revision is, while the store waits for it.
  during = () => notify();
  notify({ revision, nextRevision, put: ['n1'], remove: [] });
  await settle();
  assert.deepEqual(['n1', 'n2'].map((id) => store.getSnapshot().notes[id].title), ['Первая', 'Вторая']);
  const read = await inner.readSync();
  const third = await commit(inner, { put: [['n3', json(page('n3', null, 3, 'Третья'))]] });
  notify({ revision: read.revision, nextRevision: third, put: ['n3'], remove: [] });
  await settle();
  assert.equal(store.getSnapshot().notes.n3.title, 'Третья');
  assert.equal(store.status(), 'saved');
});

test('a take-in that fails in any way reads every note, and the next commit is still taken in', async () => {
  const inner = memoryBackend();
  let broken = false;
  const { backend, reads } = counted({
    ...inner,
    loadNotes: async (ids) => {
      const read = await inner.loadNotes(ids);
      return broken ? { ...read, notes: null as unknown as typeof read.notes } : read;
    },
  });
  const store = await openStoreWith(notebook(6), backend, options);
  await store.flush();
  reads.all = 0;
  broken = true;
  await commit(inner, { put: [['n1', json(page('n1', null, 1, 'Первая'))]] });
  await settle();
  assert.equal(reads.all, 1);
  assert.equal(store.getSnapshot().notes.n1.title, 'Первая');
  broken = false;
  reads.some = [];
  await commit(inner, { put: [['n2', json(page('n2', null, 2, 'Вторая'))]] });
  await settle();
  assert.deepEqual(reads.some, [['n2']]);
  assert.equal(store.getSnapshot().notes.n2.title, 'Вторая');
  store.update('n3', { title: 'Набрано' });
  await store.flush();
  assert.equal(store.status(), 'saved');
});

test('a commit that lands before a save costs the save its reload, and nothing more', async () => {
  const inner = memoryBackend();
  const held: Array<NotesChange | undefined> = [];
  let hold = false;
  let pass!: (c?: NotesChange) => void;
  const { backend, reads } = relayed(inner, (c, p) => ((pass = p), hold ? held.push(c) : p(c)));
  const store = await openStoreWith(notebook(6), backend, options);
  await store.flush();
  reads.all = 0;
  reads.some = [];
  store.update('n3', { title: 'Набрано' });
  hold = true;
  await commit(inner, { put: [['n1', json(page('n1', null, 1, 'Из облака'))]] });
  await store.flush();
  assert.equal(reads.all, 1, 'the save met StaleWrite and read every note');
  hold = false;
  for (const c of held) pass(c);
  await settle();
  assert.equal(reads.all, 1);
  assert.deepEqual(reads.some, []);
  assert.equal(store.getSnapshot().notes.n1.title, 'Из облака');
  assert.equal(JSON.parse(inner.data.notes.get('n3') as string).title, 'Набрано');
});

test('a read of every note that had to wait never runs beside a save: typing during the save stays', async () => {
  const inner = memoryBackend();
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  let fail = 0;
  let slow = 0;
  let duringWrite: (() => void) | null = null;
  const backend: SyncBackend = {
    ...inner,
    load: async () => {
      if (fail) {
        fail--;
        throw new Error('Read failed');
      }
      if (slow) {
        const ms = slow;
        slow = 0;
        await sleep(ms);
      }
      return inner.load();
    },
    loadNotes: async (ids) => {
      if (fail) {
        fail--;
        throw new Error('Read failed');
      }
      return inner.loadNotes(ids);
    },
    write: (batch) => {
      const written = inner.write(batch);
      const during = duringWrite;
      duringWrite = null;
      during?.();
      return written;
    },
  };
  const store = await openStoreWith(notebook(3), backend, { saveDelay: 60, retryDelay: 60000 });
  await store.flush();
  store.update('n0', { title: 'раз' });
  // Both reads of the take-in fail: the store shows an error.
  fail = 2;
  await commit(inner, { put: [['n1', json(page('n1', null, 1, 'Первая'))]] });
  await sleep(15);
  assert.equal(store.status(), 'error');
  // A read of every note runs; the save timer fires meanwhile and the save waits for the read.
  slow = 100;
  await commit(inner, { put: [['n1', json(page('n1', null, 1, 'Вторая'))]] });
  await sleep(70);
  duringWrite = () => store.update('n0', { title: 'раз два' });
  // The person presses Retry: another read of every note waits too.
  store.retry();
  await sleep(300);
  await store.flush();
  assert.equal(store.getSnapshot().notes.n0.title, 'раз два');
  assert.equal(JSON.parse(inner.data.notes.get('n0') as string).title, 'раз два');
  assert.equal(store.status(), 'saved');
});

test('a save started right after a sync commit lets the commit be taken in first', async () => {
  const inner = memoryBackend();
  const log: string[] = [];
  const store = await openStoreWith(notebook(6), {
    ...inner,
    load: () => (log.push('all'), inner.load()),
    loadNotes: (ids) => (log.push('some'), inner.loadNotes(ids)),
    write: (batch) => (log.push('write'), inner.write(batch)),
  }, options);
  await store.flush();
  store.update('n3', { title: 'Набрано' });
  log.length = 0;
  const { revision, syncRevision } = await inner.readSync();
  // The store hears of the commit inside commitSync; the save starts a turn later.
  void inner.commitSync({ revision, syncRevision, nextRevision: 'sync', put: [['n1', json(page('n1', null, 1, 'Из облака'))]] });
  await null;
  await store.flush();
  await settle();
  assert.deepEqual(log, ['some', 'write']);
  assert.equal(store.getSnapshot().notes.n1.title, 'Из облака');
  assert.equal(JSON.parse(inner.data.notes.get('n3') as string).title, 'Набрано');
});

test('typing in a live page of a stored loop with a trashed one keeps the tree index to the notes', async () => {
  const loop = (id: string, parentId: string, deletedAt: number | null) => ({ ...page(id, parentId, 0), deletedAt });
  const inner = memoryBackend({
    initialized: true,
    // The loop breaks at the smaller id, the trashed page: the typed page's link is the one rewritten.
    notes: [loop('a', 'b', 5), loop('b', 'a', null), page('x', null, 1)].map((n) => [n.id, json(n)] as [string, string]),
  });
  const store = await openStoreWith({ notes: {}, selectedId: null, expanded: [] }, inner, options);
  store.update('b', { title: 'Набрано' });
  await commit(inner, { put: [['x', json(page('x', null, 1, 'Из облака'))]] });
  await settle();
  const after = store.getSnapshot();
  assert.equal(after.notes.x.title, 'Из облака');
  assert.deepEqual(tree(after), tree({ ...after, notes: { ...after.notes } }));
});

test('a loop of parents breaks at the same link whatever the order of the records', () => {
  const notes: Record<string, Note> = {};
  for (const [id, parentId] of [['a', 'c'], ['b', 'a'], ['c', 'b'], ['d', 'b'], ['e', null]] as const) notes[id] = page(id, parentId, 0);
  const orders = [Object.keys(notes), Object.keys(notes).reverse(), ['c', 'e', 'a', 'd', 'b']];
  const trees = orders.map((order) => tree({ notes: Object.fromEntries(order.map((id) => [id, notes[id]])), selectedId: null, expanded: [] }));
  for (const other of trees.slice(1)) assert.deepEqual(other, trees[0]);
});

test('other tabs take in only what a commit changed; a message of an older version reloads every note', async () => {
  const factory = new IDBFactory();
  const make = () => indexedDbBackend('tabs-take-in', factory);
  const { backend, reads } = counted(make());
  const store = await openStoreWith(notebook(6), backend, options);
  await store.flush();
  const engineTab = make();
  await commit(engineTab);
  await settle();
  reads.all = 0;
  reads.some = [];
  const before = store.getSnapshot();
  await commit(engineTab, { put: [['n2', json(page('n2', null, 2, 'Из другой вкладки'))]] });
  const until = async (ok: () => boolean) => {
    for (let i = 0; !ok(); i++) {
      if (i > 500) throw new Error('Timed out');
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
  };
  await until(() => store.getSnapshot().notes.n2.title === 'Из другой вкладки');
  assert.equal(reads.all, 0);
  assert.deepEqual(reads.some, [['n2']]);
  assert.equal(store.getSnapshot().notes.n1, before.notes.n1);

  // What an older tab announces after its own commit: a revision alone.
  const read = await engineTab.readSync();
  await engineTab.commitSync({ revision: read.revision, syncRevision: read.syncRevision, nextRevision: 'old-tab', clear: read.pending });
  const channel = new BroadcastChannel('tabs-take-in:sync');
  const raw = indexedDbBackend('tabs-take-in', factory);
  await raw.write({ revision: (await raw.readSync()).revision, nextRevision: 'old-tab-save', put: [['n4', json(page('n4', 'n1', 4, 'Старая вкладка'))]], remove: [] });
  channel.postMessage('old-tab-save');
  channel.close();
  await until(() => store.getSnapshot().notes.n4.title === 'Старая вкладка');
  assert.equal(reads.all, 1);
});

// ---- random sequences -------------------------------------------------------------------------

function random(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Side = {
  store: Store;
  inner: ReturnType<typeof memoryBackend>;
  failNext: boolean;
  /** Every read of notes fails until cleared. */
  readsFail: boolean;
  /** Runs once, as the next write starts: typing while it runs. */
  duringWrite: (() => void) | null;
  /** Called as any write starts. */
  onWrite: (() => void) | null;
  /** While set, a write is stored at once but finishes only once this resolves: a save that still runs. */
  hold: Promise<void> | null;
  journal: WriteBatch[];
  reads: { all: number; some: number };
};

/** The tree as the indexes cached for this notes record give it. */
function tree(s: Snapshot) {
  const ids = Object.keys(s.notes).sort();
  return {
    tree: [null, ...ids].map((p) => [p, children(s, p).map((n) => n.id)]),
    parents: ids.map((id) => parentOf(s, id)),
    trashed: trashed(s).map((n) => n.id),
    favorites: favorites(s).map((n) => n.id),
  };
}

/** Everything a person or the app sees of a store, with notes in a fixed order. */
function view(side: Side) {
  const { store } = side;
  const s = store.getSnapshot();
  const ids = Object.keys(s.notes).sort();
  const shown = tree(s);
  // Indexes carried over from the snapshot before are those of a record indexed afresh.
  assert.deepEqual(shown, tree({ ...s, notes: { ...s.notes } }), 'cached tree indexes');
  return {
    notes: ids.map((id) => JSON.parse(JSON.stringify(s.notes[id]))),
    selectedId: s.selectedId,
    expanded: s.expanded,
    ...shown,
    search: ['а', 'текст', 'облако', 'n1 текст'].map((q) => store.search(q).map((n) => n.id)),
    keys: ids.map((id) => store.editorKey(id)),
    status: store.status(),
    storage: store.storageState(),
    unreadable: JSON.parse(store.unreadableData()).sort(),
    journal: side.journal,
    stored: {
      notes: [...side.inner.data.notes].sort(([a], [b]) => (a < b ? -1 : 1)),
      pending: [...side.inner.data.pending].sort(),
      ui: side.inner.data.ui,
    },
  };
}

async function side(seed: Snapshot, full: boolean, now: () => number): Promise<Side> {
  const inner = memoryBackend();
  const s = { inner, failNext: false, readsFail: false, duringWrite: null, onWrite: null, hold: null, journal: [] as WriteBatch[], reads: { all: 0, some: 0 } } as Side;
  const failed = () => Promise.reject(new Error('Read failed'));
  const backend: SyncBackend = {
    ...inner,
    // Reads that fail are not counted: both stores meet the same failures and read again.
    load: () => (s.readsFail ? failed() : (s.reads.all++, inner.load())),
    loadNotes: (ids) => (s.readsFail ? failed() : (s.reads.some++, inner.loadNotes(ids))),
    write: (batch) => {
      s.onWrite?.();
      const during = s.duringWrite;
      s.duringWrite = null;
      during?.();
      const hold = s.hold;
      const written = s.failNext ? ((s.failNext = false), Promise.reject(new Error('Disk full'))) : inner.write(batch);
      return hold ? written.finally(() => hold) : written;
    },
    checkpoint: (batches) => ((s.journal = batches), true),
    // What a tab of an older version hears: that something changed, not what.
    watch: full ? (changed) => inner.watch(() => changed()) : inner.watch,
  };
  s.store = await openStoreWith(seed, backend, { ...options, now });
  return s;
}

const WORDS = ['облако', 'текст', 'дом', 'а', 'план', 'n1'];

/** One random sync commit, on the stored notes and on what the store shows. */
function syncChange(rnd: () => number, stored: Map<string, unknown>, shown: Snapshot, step: number) {
  const put: Array<[string, string]> = [];
  const remove: string[] = [];
  const ids = [...stored.keys()];
  const parse = (id: string): Note | null => {
    try {
      return JSON.parse(stored.get(id) as string);
    } catch {
      return null;
    }
  };
  const count = 1 + Math.floor(rnd() * 3);
  let moved = false;
  for (let k = 0; k < count; k++) {
    const roll = rnd();
    const id = ids[Math.floor(rnd() * ids.length)];
    const note = id ? parse(id) : null;
    if (id && !note && roll < 0.6) {
      // An unreadable record becomes a page again.
      const fixed = page(id, null, Math.floor(rnd() * 10), 'облако снова ' + step);
      put.push([id, json(fixed)]);
    } else if (roll < 0.15 || !note) {
      const parent = ids.length && rnd() < 0.5 ? ids[Math.floor(rnd() * ids.length)] : null;
      const fresh = page(`s${step}x${k}`, parent, Math.floor(rnd() * 10), 'облако ' + step);
      put.push([fresh.id, json(fresh)]);
    } else if (roll < 0.25) remove.push(id);
    else if (roll < 0.3) put.push([id, '{не заметка']);
    else {
      const next = { ...note, updatedAt: note.updatedAt + 1 };
      const what = rnd();
      if (what < 0.35) next.title = WORDS[Math.floor(rnd() * WORDS.length)] + ' ' + step;
      else if (what < 0.55) next.blocks = [{ id: 'b', type: 'text', text: 'облако ' + WORDS[Math.floor(rnd() * WORDS.length)] }];
      else if (what < 0.65) next.order = Math.floor(rnd() * 10) - 2;
      else if (what < 0.75) next.favorite = !note.favorite;
      else if (what < 0.87) next.deletedAt = note.deletedAt === null ? 5000 + step : null;
      else if (!moved) {
        // Moves that close no loop, neither in storage nor with what the store shows.
        const parent = rnd() < 0.3 ? null : ids[Math.floor(rnd() * ids.length)];
        const storedTree: Snapshot = { notes: Object.fromEntries(ids.map((x) => [x, parse(x)]).filter(([, n]) => n)), selectedId: null, expanded: [] };
        const loops = (s: Snapshot) => parent !== null && (!s.notes[parent] || isWithin(s, parent, id));
        if (parent === null || (!loops(storedTree) && !loops(shown))) {
          next.parentId = parent;
          moved = true;
        }
      }
      put.push([id, json(next)]);
    }
  }
  const unique = new Map(put);
  return { put: [...unique].filter(([id]) => !remove.includes(id)), remove: [...new Set(remove)] };
}

// Two stores, one that takes changes in and one that reloads every note, meet the same steps. A loss both
// share passes: the aimed tests above guard the defects fixed so far, the default seeds find none of them.
// SEEDS and STEPS make longer runs.
test('random sequences: after every step the store shows what a reload of every note shows', async (t) => {
  const webCrypto = globalThis.crypto;
  const original = webCrypto.randomUUID;
  let counter = 0;
  webCrypto.randomUUID = (() => `id-${counter++}`) as typeof webCrypto.randomUUID;
  t.after(() => void (webCrypto.randomUUID = original));
  const seeds = Number(process.env.SEEDS ?? 2);
  const steps = Number(process.env.STEPS ?? 80);
  const reads = { light: { all: 0, some: 0 }, full: { all: 0, some: 0 } };
  for (let seed = 1; seed <= seeds; seed++) {
    const rnd = random(seed);
    let clock = 10_000;
    const now = () => clock;
    const start = notebook(7);
    counter = 0;
    const light = await side(start, false, now);
    counter = 0;
    const full = await side(start, true, now);
    const both = [light, full];
    for (const s of both) {
      counter = 1000;
      await s.store.flush();
    }
    const log: string[] = [];
    for (let step = 0; step < steps; step++) {
      const roll = rnd();
      const shown = light.store.getSnapshot();
      const live = Object.values(shown.notes).filter((n) => n.deletedAt === null).map((n) => n.id).sort();
      const dead = Object.values(shown.notes).filter((n) => n.deletedAt !== null).map((n) => n.id).sort();
      const any = (list: string[]) => list[Math.floor(rnd() * list.length)];
      let op: (s: Side) => Promise<unknown> | unknown;
      let name: string;
      if (roll < 0.3) {
        const change = syncChange(rnd, light.inner.data.notes, shown, step);
        const twice = rnd() < 0.25 ? syncChange(rnd, light.inner.data.notes, shown, step + 0.5) : null;
        const whileSaving = rnd() < 0.3;
        const clear = rnd() < 0.7;
        const retry = rnd() < 0.15;
        name = `sync ${JSON.stringify(change)}${twice ? ' twice' : ''}${whileSaving ? ' while saving' : ''}${retry ? ' and retry' : ''}`;
        op = async (s) => {
          const commitOn = async (c: typeof change, n: number) => {
            const read = await s.inner.readSync();
            await s.inner.commitSync({
              revision: read.revision, syncRevision: read.syncRevision, nextRevision: `sync-${step}-${n}`,
              ...(clear ? { clear: read.pending } : {}), ...c,
            });
          };
          // The commit comes once the save has begun writing, at the same point in both stores: a save that
          // landed between the commit's read and its write in one store only would make the two differ. The
          // save is held from finishing until the commits are made, so they land while it runs.
          let saving: Promise<void> | null = null;
          let finish = () => {};
          if (whileSaving) {
            s.hold = new Promise<void>((resolve) => (finish = resolve));
            const begun = new Promise<void>((resolve) => (s.onWrite = resolve));
            saving = s.store.flush();
            await Promise.race([begun, saving]);
            s.onWrite = null;
          }
          await commitOn(change, 0).catch(() => {});
          if (twice) await commitOn(twice, 1).catch(() => {});
          s.hold = null;
          finish();
          // Retry pressed while the store reads or saves.
          if (retry) s.store.retry();
          await saving;
        };
      } else if (roll < 0.45 && live.length) {
        const id = any(live);
        const text = WORDS[Math.floor(rnd() * WORDS.length)];
        const blocks = rnd() < 0.5;
        name = `type ${id} ${text}`;
        op = (s) => s.store.update(id, blocks ? { blocks: [{ id: 'b', type: 'text', text: 'текст ' + text }] } : { title: text });
      } else if (roll < 0.5 && live.length) {
        const id = any(live);
        name = `type on an old version ${id}`;
        op = (s) => s.store.update(id, { title: 'поздно' }, { title: 'старое', blocks: [] });
      } else if (roll < 0.55) {
        const parent = rnd() < 0.5 ? any(live) ?? null : null;
        name = `create under ${parent}`;
        op = (s) => s.store.create(parent);
      } else if (roll < 0.62 && live.length) {
        const id = any(live);
        const parent = rnd() < 0.3 ? null : any(live);
        const before = rnd() < 0.5 ? any(live) : undefined;
        name = `move ${id} under ${parent} before ${before}`;
        op = (s) => s.store.move(id, parent, before);
      } else if (roll < 0.66 && live.length) {
        const id = any(live);
        name = `trash ${id}`;
        op = (s) => s.store.trash(id);
      } else if (roll < 0.69 && dead.length) {
        const id = any(dead);
        name = `restore ${id}`;
        op = (s) => s.store.restore(id);
      } else if (roll < 0.72 && dead.length) {
        const id = any(dead);
        name = `purge ${id}`;
        op = (s) => s.store.purge(id);
      } else if (roll < 0.74 && live.length) {
        const id = any(live);
        name = `favorite ${id}`;
        op = (s) => s.store.update(id, { favorite: !s.store.getSnapshot().notes[id].favorite });
      } else if (roll < 0.77) {
        const id = rnd() < 0.2 ? null : any(live) ?? null;
        const toggle = rnd() < 0.5 && live.length ? any(live) : null;
        name = `select ${id}, toggle ${toggle}`;
        op = (s) => {
          s.store.select(id);
          if (toggle) s.store.toggle(toggle);
        };
      } else if (roll < 0.79) {
        const copies = Object.values(shown.notes).filter((n) => n.conflictOf).map((n) => n.id).sort();
        const id = any(copies);
        name = `keep both ${id}`;
        op = (s) => id && s.store.keepBoth(id);
      } else if (roll < 0.81) {
        name = 'import';
        op = (s) => s.store.importArchive(exportArchive({ notes: { z: page('z', null, 0, 'Импорт') }, selectedId: 'z', expanded: [] }));
      } else if (roll < 0.84) {
        name = 'save fails';
        op = async (s) => {
          s.failNext = true;
          await s.store.flush();
        };
      } else if (roll < 0.87) {
        const healed = rnd() < 0.7;
        name = `retry${healed ? '' : ', reads still failing'}`;
        op = (s) => {
          if (healed) s.readsFail = false;
          s.store.retry();
        };
      } else if (roll < 0.9) {
        name = 'page closes';
        op = (s) => s.store.prepareClose();
      } else if (roll < 0.93) {
        name = 'reads fail';
        op = (s) => void (s.readsFail = true);
      } else if (roll < 0.96 && live.length) {
        const id = any(live);
        const text = WORDS[Math.floor(rnd() * WORDS.length)];
        name = `type ${id} ${text} while saving`;
        op = async (s) => {
          s.duringWrite = () => s.store.update(id, { title: text + ' в сохранении' });
          await s.store.flush();
          s.duringWrite = null;
        };
      } else {
        name = 'save';
        op = (s) => s.store.flush();
      }
      log.push(name);
      clock += 1000;
      for (const s of both) {
        counter = (step + 1) * 100_000;
        await op(s);
        await settle();
      }
      assert.deepEqual(view(light), view(full), `seed ${seed}, step ${step}:\n${log.slice(-8).join('\n')}`);
    }
    for (const s of both) {
      counter = (steps + 1) * 100_000;
      s.failNext = false;
      s.readsFail = false;
      s.store.retry();
      await settle();
      await s.store.flush();
      await settle();
    }
    assert.deepEqual(view(light), view(full), `seed ${seed}, at the end`);
    assert.equal(full.reads.some, 0);
    for (const [total, s] of [[reads.light, light], [reads.full, full]] as const) {
      total.all += s.reads.all;
      total.some += s.reads.some;
    }
    // And what a store opened afterwards reads.
    const reopened = await openStoreWith(start, light.inner, options);
    assert.deepEqual(
      Object.keys(reopened.getSnapshot().notes).sort().map((id) => JSON.parse(json(reopened.getSnapshot().notes[id]))),
      view(light).notes,
      `seed ${seed}, reopened`,
    );
  }
  assert.ok(reads.light.some > 5 * seeds && reads.light.all < reads.full.all / 2, JSON.stringify(reads));
});

test('an index carried over to changed notes is the one they get indexed afresh', async () => {
  const { carryIndex, navigationKey } = await import('../src/core/tree');
  let carried = 0;
  for (let seed = 1; seed <= 300; seed++) {
    const rnd = random(seed);
    const pick = <T>(list: T[]) => list[Math.floor(rnd() * list.length)];
    const ids = Array.from({ length: 4 + Math.floor(rnd() * 12) }, (_, i) => 't' + i);
    const parentFor = (id: string) => (rnd() < 0.3 ? null : rnd() < 0.08 ? 'missing' : rnd() < 0.05 ? id : pick(ids));
    const prev: Record<string, Note> = {};
    for (const id of ids) {
      prev[id] = { ...page(id, parentFor(id), Math.floor(rnd() * 5)), deletedAt: rnd() < 0.2 ? 1 + Math.floor(rnd() * 2) : null };
    }
    const before: Snapshot = { notes: prev, selectedId: null, expanded: [] };
    children(before, null);
    const next = { ...prev };
    for (let k = 1 + Math.floor(rnd() * 3); k > 0; k--) {
      const id = pick([...ids, 'missing', 'n' + k]);
      const roll = rnd();
      if (roll < 0.15) delete next[id];
      else if (!next[id]) next[id] = page(id, parentFor(id), Math.floor(rnd() * 5));
      else if (roll < 0.35) next[id] = { ...next[id], parentId: parentFor(id) };
      else if (roll < 0.5) next[id] = { ...next[id], deletedAt: next[id].deletedAt === null ? 1 : null };
      else if (roll < 0.6) next[id] = { ...next[id], order: Math.floor(rnd() * 5) };
      else if (roll < 0.8) next[id] = { ...next[id], blocks: [{ id: 'b', type: 'text', text: 'другой' }] };
      else next[id] = { ...next[id], title: 'другое' };
    }
    carryIndex(prev, next);
    const after: Snapshot = { notes: next, selectedId: null, expanded: [] };
    assert.deepEqual(tree(after), tree({ ...after, notes: { ...next } }), `seed ${seed}`);
    const labelled = Object.keys(next).every((id) => prev[id] && prev[id].title === next[id].title && prev[id].parentId === next[id].parentId &&
      prev[id].order === next[id].order && prev[id].deletedAt === next[id].deletedAt) && Object.keys(prev).every((id) => next[id]);
    const cyclic = Object.keys(prev).some((id) => {
      const seen = new Set<string>();
      for (let cur: string | null = id; cur !== null && prev[cur]; cur = prev[cur].parentId === cur ? null : prev[cur].parentId) {
        if (seen.has(cur)) return true;
        seen.add(cur);
      }
      return false;
    });
    // With a cycle the index is built afresh when asked.
    if (labelled && !cyclic) {
      carried++;
      assert.equal(navigationKey(next), navigationKey(prev), `seed ${seed}: the sidebar keeps its token when only text changed`);
    }
  }
  assert.ok(carried > 10);
});
