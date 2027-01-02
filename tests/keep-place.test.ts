// A repair of the tree is shown, never written: a page whose parent is not here yet, or is in the trash, is
// shown at the root and keeps its parentId, so it is back under that parent once the parent is. What a person
// did is written, nothing else.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { memoryBackend, newId, openStoreWith, children, parentOf, trashed, type Note, type Snapshot, type Store } from '../src/core';
import { exportArchive, parseArchive } from '../src/core/archive';
import { recoverEdits } from '../src/core/recovery';
import { sidebarItems } from '../src/ui/tree';
import { moveWithUndo } from '../src/ui/drop';
import { SyncEngine } from '../src/sync/engine';
import { memoryProvider, type CloudProvider } from '../src/sync/provider';
import { until } from './support/until';

const page = (id: string, parentId: string | null, order: number, extra: Partial<Note> = {}): Note => ({
  id, parentId, title: id, icon: '', cover: '', blocks: [{ id: 'b', type: 'text', text: 'текст ' + id }],
  favorite: false, deletedAt: null, createdAt: 1, updatedAt: 1, order, ...extra,
});
const json = (note: Note) => JSON.stringify(note);
const has = (notes: object, id: string) => Object.prototype.hasOwnProperty.call(notes, id);
const roots = (s: Snapshot) => children(s, null).map((n) => n.id);

/** A store on these notes, and a sync commit that puts some, taken in by the store. */
async function open(notes: Note[]) {
  const backend = memoryBackend({ notes: notes.map((n) => [n.id, json(n)]), initialized: true, revision: 'r0' });
  const store = await openStoreWith({ notes: {}, selectedId: null, expanded: [] }, backend, { saveDelay: 1e9, retryDelay: 1e9 });
  const arrive = async (...put: Note[]) => {
    const read = await backend.readSync();
    await backend.commitSync({ revision: read.revision, syncRevision: read.syncRevision, nextRevision: newId(), put: put.map((n) => [n.id, json(n)]), clear: [] });
    const shown = (n: Note) => {
      const note = store.getSnapshot().notes[n.id];
      return !!note && note.parentId === n.parentId && note.order === n.order && note.deletedAt === n.deletedAt;
    };
    await until('the store takes in the commit', () => put.every(shown));
  };
  const stored = (id: string) => JSON.parse(backend.data.notes.get(id) as string) as Note;
  return { backend, store, arrive, stored };
}

/** Every live page is reached from the root, once. */
function reachable(s: Snapshot) {
  const seen: string[] = [];
  const walk = (parent: string | null) => {
    for (const n of children(s, parent)) {
      assert.ok(!seen.includes(n.id), 'a page is shown once');
      seen.push(n.id);
      walk(n.id);
    }
  };
  walk(null);
  assert.deepEqual(seen.sort(), Object.values(s.notes).filter((n) => n.deletedAt === null).map((n) => n.id).sort());
}

test('an edit of a page whose parent is not here, unsaved while a sync commit comes, keeps the parent', async () => {
  const { store, arrive, stored } = await open([page('q', null, 0), page('k', 'late', 1), page('k1', 'k', 0)]);
  assert.deepEqual(roots(store.getSnapshot()), ['q', 'k'], 'shown at the root');
  store.update('k', { title: 'Набрано' });
  await arrive(page('other', null, 5));
  await store.flush();
  assert.equal(stored('k').title, 'Набрано');
  assert.equal(stored('k').parentId, 'late', 'the place is kept');
  await arrive(page('late', 'q', 0));
  assert.equal(parentOf(store.getSnapshot(), 'k'), 'late', 'back under its parent once it is here');
  reachable(store.getSnapshot());
});

test('an edit of a live page under a parent in the trash keeps the parent: restored, it is back under it; purged, it stays', async () => {
  for (const then of ['restore', 'purge'] as const) {
    const { store, arrive, stored } = await open([page('p', null, 0, { deletedAt: 5 }), page('k', 'p', 0), page('q', null, 1)]);
    assert.deepEqual(roots(store.getSnapshot()), ['k', 'q'], 'shown at the root');
    store.update('k', { favorite: true });
    await arrive(page('other', null, 5));
    await store.flush();
    assert.equal(stored('k').parentId, 'p');
    if (then === 'restore') {
      store.restore('p');
      assert.equal(parentOf(store.getSnapshot(), 'k'), 'p');
    } else {
      // A purge detaches the children of what it deletes, on purpose: the page is not taken along.
      store.purge('p');
      await store.flush();
      assert.equal(stored('k').parentId, null);
      assert.equal(stored('k').deletedAt, null);
      assert.ok(roots(store.getSnapshot()).includes('k'));
    }
    reachable(store.getSnapshot());
  }
});

test('a loop a local move closes is still cut, in what is written', async () => {
  const { store, arrive, stored } = await open([page('a', null, 0), page('b', null, 1)]);
  store.move('a', 'b');
  await arrive(page('b', 'a', 1));
  await store.flush();
  assert.equal(stored('a').parentId, null, 'the local move goes');
  assert.equal(stored('b').parentId, 'a');
  reachable(store.getSnapshot());
});

test('the close journal replays an edit of a page whose parent is not here with that parent', () => {
  const before = page('k', 'late', 1);
  const edited = { ...before, title: 'Набрано' };
  const batch = recoverEdits(
    [{ revision: 'r0', nextRevision: 'r1', put: [['k', json(edited)]], remove: [], previous: [['k', json(before)]] }],
    { revision: 'r0', initialized: true, notes: [['k', json(before)]], ui: null },
  );
  assert.deepEqual(batch.put.map(([id, raw]) => [id, JSON.parse(raw).parentId, JSON.parse(raw).title]), [['k', 'late', 'Набрано']]);
});

test('restored from the trash, a page whose parent is not here keeps it; one whose parent is in the trash goes to the root', async () => {
  const { store, stored } = await open([
    page('k', 'late', 3, { deletedAt: 5 }), page('p', null, 0, { deletedAt: 6 }), page('m', 'p', 0, { deletedAt: 7 }), page('q', null, 1),
  ]);
  store.restore('k');
  store.restore('m');
  await store.flush();
  assert.equal(stored('k').parentId, 'late');
  assert.equal(stored('k').order, 3, 'and its order there');
  assert.equal(stored('m').parentId, null, 'as before: the person brought it back at the root');
  assert.deepEqual(roots(store.getSnapshot()).sort(), ['k', 'm', 'q']);
});

test('a move with no room between the neighbours renumbers the pages at the root, not one only shown there', async () => {
  const { store, stored } = await open([page('a', null, 1), page('k', 'late', 1, { createdAt: 2 }), page('z', null, 2)]);
  assert.deepEqual(roots(store.getSnapshot()), ['a', 'k', 'z']);
  store.move('z', null, 'k');
  await store.flush();
  assert.deepEqual([stored('a').order, stored('z').order], [0, 1]);
  assert.deepEqual([stored('k').parentId, stored('k').order], ['late', 1], 'its place under its parent');
});

test('Undo of a move gives a page shown at the root the parent it had, not here or in the trash', async () => {
  for (const away of ['not here', 'in the trash'] as const) {
    const { store, stored } = await open([
      page('q', null, 0), page('k', 'p', 1), page('z', null, 2), ...away === 'in the trash' ? [page('p', null, 3, { deletedAt: 5 })] : [],
    ]);
    const shown = roots(store.getSnapshot());
    let undo: (() => void) | undefined;
    const ui = { store, attempt: (run: () => void) => run(), toast: (_: string, action?: { run: () => void }) => { undo = action?.run; } };
    moveWithUndo(ui, 'k', { parentId: 'q' });
    assert.equal(store.getSnapshot().notes.k.parentId, 'q');
    undo!();
    await store.flush();
    assert.equal(stored('k').parentId, 'p', away);
    assert.deepEqual(roots(store.getSnapshot()), shown, away + ': where it was shown');
  }
});

test('a page whose parent never comes can be found, moved, trashed, restored, exported, imported and purged', async () => {
  const { store, stored } = await open([page('q', null, 0), page('k', 'gone', 1), page('k1', 'k', 0)]);
  const s = () => store.getSnapshot();
  assert.ok(sidebarItems(s()).some((item) => item.kind === 'row' && item.id === 'k'), 'in the sidebar');
  assert.deepEqual(store.search('текст k1').map((n) => n.id), ['k1']);
  assert.deepEqual(store.search('текст k').map((n) => n.id).sort(), ['k', 'k1']);
  const made = store.create('k');
  assert.equal(parentOf(s(), made), 'k', 'a page made under it');
  const archive = parseArchive(exportArchive(s()));
  assert.equal(archive.notes.k.parentId, null, 'an archive holds no dangling parent');
  assert.equal(store.importArchive(exportArchive(s())), 4);
  reachable(s());
  store.trash('k');
  assert.deepEqual(trashed(s()).map((n) => n.id), ['k']);
  store.restore('k');
  assert.deepEqual([s().notes.k1.deletedAt, s().notes[made].deletedAt, parentOf(s(), 'k')], [null, null, null]);
  store.move('k', 'q');
  assert.equal(parentOf(s(), 'k'), 'q', 'a move is the person’s: written');
  store.trash('k');
  store.purge('k');
  await store.flush();
  assert.ok(!has(s().notes, 'k') && !has(s().notes, 'k1') && !has(s().notes, made));
  assert.equal(stored('q').parentId, null);
  reachable(s());
});

test('a parent that arrives trashed, or under the page itself: nothing vanishes, nothing hangs', async () => {
  const { store, arrive } = await open([page('k', 'late', 1), page('k1', 'k', 0), page('q', null, 0)]);
  store.update('k', { title: 'Набрано' });
  await arrive(page('late', null, 2, { deletedAt: 5 }));
  assert.ok(roots(store.getSnapshot()).includes('k'));
  assert.deepEqual(trashed(store.getSnapshot()).map((n) => n.id), ['late']);
  reachable(store.getSnapshot());
  await arrive(page('late', 'k1', 2));
  reachable(store.getSnapshot());
  await store.flush();
  reachable(store.getSnapshot());
});

// Catching up in batches of 50 files, a device shows a page whose parent is in a later batch. The person types
// in it before that batch is stored: on every device it must end under its parent.
let clock = 1e12;
type Device = { backend: ReturnType<typeof memoryBackend>; engine: SyncEngine; store: Store };
async function device(provider: CloudProvider): Promise<Device> {
  const backend = memoryBackend({ notes: [], initialized: true });
  const engine = new SyncEngine({
    backend, provider, account: 'google:1', locks: null, seed: {}, earlier: {}, quiet: 0,
    now: () => (clock += 10), setTimer: () => ({}), clearTimer: () => {},
  });
  await engine.connect();
  const store = await openStoreWith({ notes: {}, selectedId: null, expanded: [] }, backend, { saveDelay: 1e9, now: () => (clock += 10) });
  return { backend, engine, store };
}
/** One exchange, taken in by the store, without saving what the person typed meanwhile. */
async function exchange(d: Device) {
  clock += 5000;
  await d.engine.sync();
  await until('the store shows what sync stored', () => [...d.backend.data.notes.keys()].every((id) => has(d.store.getSnapshot().notes, id)));
}
async function make(d: Device, title: string, parent: string | null = null) {
  const id = d.store.create(parent);
  d.store.update(id, { title });
  await d.store.flush();
  await exchange(d);
  return id;
}
async function settle(provider: CloudProvider, devices: Device[]) {
  const files = async () => {
    let n = 0;
    for (let cursor: string | null = null; ;) {
      const got = await provider.changes(cursor);
      n += got.files.length;
      cursor = got.cursor;
      if (!got.more) return n;
    }
  };
  for (let round = 0, was = -1; ; round++) {
    assert.ok(round < 30, 'the devices settle');
    for (const d of devices) {
      await d.store.flush();
      await exchange(d);
    }
    const n = await files();
    if (n === was && devices.every((d) => d.engine.status().state === 'synced' && !d.backend.data.pending.size)) return;
    was = n;
  }
}

test('catching up, a device types in a page whose parent comes in a later batch: it ends under its parent everywhere', async () => {
  const provider = memoryProvider();
  const z = await device(provider);
  const x = await device(provider);
  await make(x, 'Q');
  await exchange(z);
  for (let i = 0; i < 103; i++) await make(x, 'Страница ' + i);
  const parent = await make(x, 'Родитель');
  const y = await device(provider);
  await settle(provider, [x, y]);
  const kid = await make(y, 'Дочерняя', parent);
  let typed = false;
  for (let i = 0; i < 12 && !typed; i++) {
    await exchange(z);
    const notes = z.store.getSnapshot().notes;
    if (!has(notes, kid)) continue;
    assert.ok(!has(notes, parent), 'the child came first');
    assert.ok(roots(z.store.getSnapshot()).includes(kid), 'shown at the root');
    z.store.update(kid, { title: 'Набрано на Z' });
    typed = true;
    await exchange(z);
  }
  assert.ok(typed, 'Z showed the child before its parent');
  await settle(provider, [x, y, z]);
  for (const d of [x, y, z]) {
    const note = JSON.parse(d.backend.data.notes.get(kid) as string) as Note;
    assert.deepEqual([note.parentId, note.title], [parent, 'Набрано на Z']);
    assert.equal(parentOf(d.store.getSnapshot(), kid), parent);
  }
});
