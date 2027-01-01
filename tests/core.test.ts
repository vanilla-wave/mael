import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  ancestors,
  children,
  memoryBackend,
  openStoreWith,
  trashed,
  type Backend,
  type Note,
  type Snapshot,
  type Store,
} from '../src/core/index';

let clock = 1000;
const now = () => ++clock;

function note(id: string, parentId: string | null, order: number, extra: Partial<Note> = {}): Note {
  return {
    id,
    parentId,
    title: id,
    icon: '',
    cover: '',
    blocks: [],
    favorite: false,
    deletedAt: null,
    createdAt: 1,
    updatedAt: 1,
    order,
    ...extra,
  };
}

function seed(): Snapshot {
  const notes = [note('a', null, 0), note('a1', 'a', 0), note('a2', 'a', 1), note('a1x', 'a1', 0), note('b', null, 1)];
  return { notes: Object.fromEntries(notes.map((n) => [n.id, n])), selectedId: 'a', expanded: ['a'] };
}

const ids = (list: Note[]) => list.map((n) => n.id);

function open(backend: Backend = memoryBackend(), s: Snapshot = seed()): Promise<Store> {
  return openStoreWith(s, backend, { saveDelay: 5, retryDelay: 10, maxRetryDelay: 20, now });
}

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

describe('tree helpers', () => {
  test('children are live and ordered; ancestors go root first', async () => {
    const s = await open();
    const snap = s.getSnapshot();
    assert.deepEqual(ids(children(snap, null)), ['a', 'b']);
    assert.deepEqual(ids(children(snap, 'a')), ['a1', 'a2']);
    assert.deepEqual(ids(ancestors(snap, 'a1x')), ['a', 'a1']);
    assert.deepEqual(ancestors(snap, 'a'), []);
    assert.equal(children(snap, 'a'), children(snap, 'a'), 'cached per snapshot');
  });

  test('orphans and cycles in data become roots instead of disappearing or looping', async () => {
    const s = await open(memoryBackend(), {
      notes: {
        o: note('o', 'missing', 0),
        x: note('x', 'y', 1),
        y: note('y', 'x', 2),
      },
      selectedId: null,
      expanded: [],
    });
    const snap = s.getSnapshot();
    const roots = ids(children(snap, null));
    assert.ok(roots.includes('o'));
    assert.equal(roots.filter((id) => id === 'x' || id === 'y').length, 1);
    assert.ok(ancestors(snap, 'x').length <= 1 && ancestors(snap, 'y').length <= 1);
  });
});

describe('editing', () => {
  test('create adds a blank selected note at the end of its parent and expands the parent', async () => {
    const s = await open();
    const id = s.create('b');
    assert.equal(typeof id, 'string');
    const snap = s.getSnapshot();
    const n = snap.notes[id];
    assert.equal(n.parentId, 'b');
    assert.equal(n.icon, '');
    assert.equal(n.cover, '');
    assert.equal(n.title, '');
    assert.deepEqual(n.blocks, []);
    assert.equal(snap.selectedId, id);
    assert.ok(snap.expanded.includes('b'));
    const root = s.create(null);
    assert.deepEqual(ids(children(s.getSnapshot(), null)), ['a', 'b', root]);
    const bad = s.create('nope');
    assert.equal(s.getSnapshot().notes[bad].parentId, null);
  });

  test('update patches allowed fields, keeps snapshot identity when nothing changes', async () => {
    const s = await open();
    let calls = 0;
    const off = s.subscribe(() => calls++);
    const before = s.getSnapshot();
    s.update('a', { title: 'a' });
    assert.equal(s.getSnapshot(), before);
    s.update('a', { title: 'Hello', blocks: [{ id: 'k', type: 'todo', text: 'x', checked: true }], favorite: true });
    const after = s.getSnapshot();
    assert.notEqual(after, before);
    assert.equal(after.notes.a.title, 'Hello');
    assert.equal(after.notes.a.favorite, true);
    assert.equal(after.notes.a.blocks[0].checked, true);
    assert.equal(after.notes.b, before.notes.b, 'untouched notes keep identity');
    assert.deepEqual(ids(children(after, 'a')), ['a1', 'a2']);
    s.update('a', { parentId: 'b', deletedAt: 5 } as never);
    assert.equal(s.getSnapshot().notes.a.parentId, null);
    assert.equal(s.getSnapshot().notes.a.deletedAt, null);
    assert.ok(calls >= 1);
    off();
    const n = calls;
    s.update('a', { title: 'again' });
    assert.equal(calls, n, 'unsubscribed');
  });

  test('select and toggle', async () => {
    const s = await open();
    s.select('b');
    assert.equal(s.getSnapshot().selectedId, 'b');
    s.select('missing');
    assert.equal(s.getSnapshot().selectedId, 'b');
    s.toggle('a');
    assert.deepEqual(s.getSnapshot().expanded, []);
    s.toggle('a');
    assert.deepEqual(s.getSnapshot().expanded, ['a']);
  });

  test('move reorders, reparents, and refuses cycles', async () => {
    const s = await open();
    s.move('a2', 'a', 'a1');
    assert.deepEqual(ids(children(s.getSnapshot(), 'a')), ['a2', 'a1']);
    s.move('b', 'a', 'a1');
    assert.deepEqual(ids(children(s.getSnapshot(), 'a')), ['a2', 'b', 'a1']);
    s.move('b', null);
    assert.deepEqual(ids(children(s.getSnapshot(), null)), ['a', 'b']);
    const snap = s.getSnapshot();
    s.move('a', 'a1x');
    s.move('a', 'a');
    s.move('a1', 'a1x');
    assert.equal(s.getSnapshot(), snap, 'cycles refused');
    s.move('a1x', null, 'a');
    assert.deepEqual(ids(children(s.getSnapshot(), null)), ['a1x', 'a', 'b']);
    assert.deepEqual(ancestors(s.getSnapshot(), 'a1x'), []);
  });

  test('move keeps order stable over many inserts at the same spot', async () => {
    const s = await open();
    for (let i = 0; i < 80; i++) {
      const id = s.create(null);
      s.move(id, null, 'b');
    }
    const roots = children(s.getSnapshot(), null);
    assert.equal(roots.length, 82);
    assert.equal(roots[0].id, 'a');
    assert.equal(roots[81].id, 'b');
    const orders = roots.map((n) => n.order);
    assert.ok(orders.every((o, i) => i === 0 || o > orders[i - 1]));
  });

  test('trash, restore and purge act on subtrees', async () => {
    const backend = memoryBackend();
    const s = await open(backend);
    s.select('a1x');
    s.trash('a1');
    let snap = s.getSnapshot();
    assert.notEqual(snap.notes.a1.deletedAt, null);
    assert.equal(snap.notes.a1x.deletedAt, snap.notes.a1.deletedAt);
    assert.deepEqual(ids(children(snap, 'a')), ['a2']);
    assert.equal(snap.selectedId, 'a');
    assert.deepEqual(ids(trashed(snap)), ['a1']);
    assert.deepEqual(s.search('a1x'), []);

    s.restore('a1');
    snap = s.getSnapshot();
    assert.equal(snap.notes.a1x.deletedAt, null);
    assert.deepEqual(ids(children(snap, 'a')), ['a1', 'a2']);

    s.trash('a1');
    s.trash('a');
    s.restore('a1');
    snap = s.getSnapshot();
    assert.equal(snap.notes.a1.parentId, null, 'parent still trashed: restored to root');
    assert.equal(snap.notes.a1x.deletedAt, null);
    assert.deepEqual(ids(children(snap, null)), ['b', 'a1']);

    s.purge('b');
    assert.ok(s.getSnapshot().notes.b, 'purge ignores live notes');
    s.purge('a');
    snap = s.getSnapshot();
    assert.equal(snap.notes.a, undefined);
    assert.equal(snap.notes.a2, undefined);
    assert.ok(snap.notes.a1x);
    await s.flush();
    assert.equal(backend.data.notes.has('a'), false);
    assert.equal(backend.data.notes.has('a2'), false);
    assert.equal(backend.data.notes.has('a1'), true);
  });

  test('search matches title and text, case-insensitive, all words', async () => {
    const s = await open();
    s.update('a', { title: 'Ёлка и праздник' });
    s.update('b', { blocks: [{ id: '1', type: 'text', text: 'Купить ЕЛКУ к празднику' }] });
    assert.deepEqual(ids(s.search('елк')), ['a', 'b']);
    assert.deepEqual(ids(s.search('купить елку')), ['b']);
    assert.deepEqual(s.search('   '), []);
    assert.deepEqual(s.search('zzz'), []);
  });
});

describe('persistence', () => {
  test('seeds an empty backend once, then reloads stored data instead of the seed', async () => {
    const backend = memoryBackend();
    const s = await open(backend);
    assert.equal(s.status(), 'saving');
    await s.flush();
    assert.equal(s.status(), 'saved');
    assert.equal(backend.data.initialized, true);
    assert.equal(backend.data.notes.size, 5);

    s.update('a', { title: 'Changed' });
    s.select('b');
    await s.flush();
    const again = await open(backend, { notes: {}, selectedId: null, expanded: [] });
    const snap = again.getSnapshot();
    assert.equal(snap.notes.a.title, 'Changed');
    assert.equal(snap.selectedId, 'b');
    assert.deepEqual(snap.expanded, ['a']);

    s.trash('a');
    s.purge('a');
    s.purge('b');
    s.trash('b');
    s.purge('b');
    await s.flush();
    const empty = await open(backend);
    assert.deepEqual(Object.keys(empty.getSnapshot().notes), [], 'deleted everything: no reseed');
  });

  test('writes only changed notes, coalescing fast edits', async () => {
    const backend = memoryBackend();
    const s = await open(backend);
    await s.flush();
    backend.writes.length = 0;
    for (let i = 0; i < 50; i++) s.update('a2', { blocks: [{ id: 'x', type: 'text', text: 'x'.repeat(i + 1) }] });
    await s.flush();
    assert.equal(backend.writes.length, 1);
    assert.deepEqual(
      backend.writes[0].put.map(([id]) => id),
      ['a2'],
    );
    assert.equal(JSON.parse(backend.data.notes.get('a2') as string).blocks[0].text.length, 50);
  });

  test('saves automatically after the delay', async () => {
    const backend = memoryBackend();
    const s = await open(backend);
    await s.flush();
    s.update('a', { icon: '🌲' });
    assert.equal(s.status(), 'saving');
    await tick(40);
    assert.equal(s.status(), 'saved');
    assert.equal(JSON.parse(backend.data.notes.get('a') as string).icon, '🌲');
  });

  test('failed writes keep changes, report error, and recover on retry', async () => {
    const backend = memoryBackend();
    let fail = true;
    const flaky: Backend = {
      load: () => backend.load(),
      write: (b) => (fail ? Promise.reject(new Error('disk full')) : backend.write(b)),
    };
    const s = await openStoreWith(seed(), flaky, { saveDelay: 5, retryDelay: 60000, maxRetryDelay: 60000, now });
    const statuses: string[] = [];
    s.subscribe(() => statuses.push(s.status()));
    s.update('a', { title: 'Keep me' });
    await s.flush();
    assert.equal(s.status(), 'error');
    assert.ok(statuses.includes('error'));
    s.update('b', { title: 'Me too' });
    assert.equal(s.status(), 'error');
    fail = false;
    s.retry();
    await s.flush();
    assert.equal(s.status(), 'saved');
    assert.equal(JSON.parse(backend.data.notes.get('a') as string).title, 'Keep me');
    assert.equal(JSON.parse(backend.data.notes.get('b') as string).title, 'Me too');
    assert.equal(backend.data.initialized, true);
  });

  test('retries failed writes automatically', async () => {
    const backend = memoryBackend();
    let failures = 2;
    const flaky: Backend = {
      load: () => backend.load(),
      write: (b) => (failures-- > 0 ? Promise.reject(new Error('busy')) : backend.write(b)),
    };
    const s = await openStoreWith(seed(), flaky, { saveDelay: 1, retryDelay: 5, maxRetryDelay: 10, now });
    // Each retry is timed after the failure before it: on a busy machine a fixed wait can end first.
    await new Promise<void>((resolve, reject) => {
      const limit = setTimeout(() => reject(new Error(`still ${s.status()}`)), 2000);
      const check = () => s.status() === 'saved' && (clearTimeout(limit), off(), resolve());
      const off = s.subscribe(check);
      check();
    });
    assert.equal(failures, -1, 'saved on the third write');
    assert.equal(backend.data.notes.size, 5);
  });

  test('a failed load writes nothing, keeps edits in memory, and merges them once storage reads', async () => {
    const stored = memoryBackend({
      initialized: true,
      notes: [['real', JSON.stringify(note('real', null, 0, { title: 'Real data' }))]],
    });
    let broken = true;
    const backend: Backend = {
      load: () => (broken ? Promise.reject(new Error('locked')) : stored.load()),
      write: (b) => stored.write(b),
    };
    const s = await openStoreWith(seed(), backend, { saveDelay: 1, retryDelay: 60000, maxRetryDelay: 60000, now });
    assert.equal(s.status(), 'error');
    assert.ok(s.getSnapshot().notes.a, 'seed shown meanwhile');
    const id = s.create(null);
    s.update(id, { title: 'Written while broken' });
    await s.flush();
    assert.equal(stored.writes.length, 0);
    broken = false;
    s.retry();
    await s.flush();
    assert.equal(s.status(), 'saved');
    const snap = s.getSnapshot();
    assert.equal(snap.notes.real.title, 'Real data');
    assert.equal(snap.notes[id].title, 'Written while broken');
    assert.equal(snap.notes.a, undefined, 'seed not written over existing data');
    assert.deepEqual(
      stored.writes.flatMap((w) => w.put.map(([k]) => k)),
      [id],
    );
  });

  test('unreadable records are kept untouched and block seeding', async () => {
    const backend = memoryBackend({
      notes: [
        ['broken', '{not json'],
        ['ok', JSON.stringify({ ...note('ok', null, 0), future: { keep: 1 } })],
      ],
    });
    const s = await openStoreWith(seed(), backend, { saveDelay: 1, now });
    const snap = s.getSnapshot();
    assert.deepEqual(Object.keys(snap.notes), ['ok']);
    s.update('ok', { title: 'edited' });
    s.create(null);
    await s.flush();
    assert.equal(backend.data.notes.get('broken'), '{not json');
    const ok = JSON.parse(backend.data.notes.get('ok') as string);
    assert.equal(ok.title, 'edited');
    assert.deepEqual(ok.future, { keep: 1 }, 'unknown fields survive a rewrite');
    assert.equal(backend.data.initialized, false);
    for (const w of backend.writes) assert.ok(!w.put.some(([k]) => k === 'broken') && !w.remove.includes('broken'));
  });

  test('openStore-style failures never reject', async () => {
    const dead: Backend = {
      load: () => Promise.reject(new Error('no storage')),
      write: () => Promise.reject(new Error('no storage')),
    };
    const s = await openStoreWith(seed(), dead, { retryDelay: 60000, maxRetryDelay: 60000, now });
    assert.equal(s.status(), 'error');
    s.update('a', { title: 'x' });
    assert.equal(s.getSnapshot().notes.a.title, 'x');
    await s.flush();
  });
});

describe('performance', () => {
  test('typing into one of 5000 notes stays fast', async () => {
    const notes: Record<string, Note> = {};
    for (let i = 0; i < 5000; i++) {
      const id = 'n' + i;
      notes[id] = note(id, i < 50 ? null : 'n' + (i % 50), i);
    }
    const s = await open(memoryBackend(), { notes, selectedId: null, expanded: [] });
    children(s.getSnapshot(), null);
    const start = performance.now();
    for (let i = 0; i < 300; i++) {
      s.update('n77', { blocks: [{ id: 'b', type: 'text', text: 'x'.repeat(i) }] });
      children(s.getSnapshot(), 'n27');
    }
    const ms = performance.now() - start;
    assert.ok(ms < 1500, `300 edits took ${ms.toFixed(0)}ms`);
    await s.flush();
  });
});

describe('recovery and tree boundaries', () => {
  test('retry preserves both versions of an edited seed and remaps its children and UI', async () => {
    const db = memoryBackend({
      initialized: true,
      notes: [['a', JSON.stringify(note('a', null, 0, { title: 'Saved work' }))], ['b', '{broken']],
      ui: JSON.stringify({ selectedId: 'a', expanded: [] }),
    });
    let locked = true;
    const store = await openStoreWith(seed(), {
      load: async () => {
        if (locked) throw new Error('locked');
        return db.load();
      },
      write: db.write,
    }, { retryDelay: 60000 });
    store.update('a', { title: 'Offline work' });
    store.update('b', { title: 'Other draft' });
    const child = store.create('a');
    store.select('a');
    locked = false;
    store.retry();
    await store.flush();
    assert.equal(store.status(), 'saved');
    const snap = (await open(db)).getSnapshot();
    assert.equal(snap.notes.a.title, 'Saved work');
    assert.equal(db.data.notes.get('b'), '{broken');
    const draft = Object.values(snap.notes).find(n => n.title === 'Offline work')!;
    assert.ok(draft);
    assert.equal(snap.notes[child].parentId, draft.id);
    assert.equal(snap.selectedId, draft.id);
    assert.deepEqual(snap.expanded, [draft.id]);
    assert.ok(Object.values(snap.notes).some(n => n.title === 'Other draft'));
  });

  test('dropping before itself does not reorder a note', async () => {
    const s = await open();
    const before = s.getSnapshot();
    s.move('a1', 'a', 'a1');
    assert.equal(s.getSnapshot(), before);
  });

  test('separate trash actions remain separate across a restart with a fixed clock', async () => {
    const db = memoryBackend();
    const first = await openStoreWith(seed(), db, { now: () => 42 });
    first.trash('a1');
    await first.flush();
    const next = await openStoreWith(seed(), db, { now: () => 42 });
    next.trash('a');
    next.restore('a');
    assert.deepEqual(ids(trashed(next.getSnapshot())), ['a1']);
    assert.deepEqual(ids(children(next.getSnapshot(), 'a')), ['a2']);
  });

  test('live notes under a stale trashed parent remain visible and survive purge', async () => {
    const data = seed();
    data.notes.a.deletedAt = 42;
    const s = await open(memoryBackend(), data);
    assert.ok(ids(children(s.getSnapshot(), null)).includes('a1'));
    s.purge('a');
    assert.ok(s.getSnapshot().notes.a1);
    assert.ok(s.getSnapshot().notes.a1x);
  });
});

test('a failed initialization retry cannot overwrite a second launch or its purges', async () => {
  const db = memoryBackend();
  let fail = true;
  const stale = await openStoreWith(seed(), {
    load: db.load,
    write: async (batch) => {
      if (fail) throw new Error('disk busy');
      await db.write(batch);
    },
  }, { retryDelay: 60000 });
  stale.update('a', { title: 'Draft' });
  await stale.flush();
  assert.equal(stale.status(), 'error');
  const winner = await open(db);
  winner.update('a', { title: 'Published locally' });
  winner.trash('b');
  winner.purge('b');
  await winner.flush();
  fail = false;
  stale.retry();
  await stale.flush();
  const notes = (await open(db)).getSnapshot().notes;
  assert.equal(notes.a.title, 'Published locally');
  assert.ok(Object.values(notes).some(n => n.title === 'Draft'));
  assert.equal(notes.b, undefined);
  assert.equal(Object.keys(notes).length, 5);
});

test('a last flush retries a failed read before writing a pending edit', async () => {
  const db = memoryBackend();
  let fail = true;
  const s = await openStoreWith(seed(), {
    load: async () => {
      if (fail) throw new Error('busy');
      return db.load();
    },
    write: db.write,
  }, { retryDelay: 60000 });
  s.update('a', { title: 'Last edit' });
  fail = false;
  await s.flush();
  assert.equal(s.status(), 'saved');
  assert.equal((await open(db)).getSnapshot().notes.a.title, 'Last edit');
});

test('opposite moves in stale tabs cannot persist a parent cycle', async () => {
  const db = memoryBackend();
  const first = await open(db);
  await first.flush();
  const second = await open(db);
  first.move('a', 'b');
  second.move('b', 'a');
  await first.flush();
  await second.flush();
  const { notes } = (await open(db)).getSnapshot();
  assert.equal(notes.a.parentId, 'b');
  assert.equal(notes.b.parentId, null);
});
