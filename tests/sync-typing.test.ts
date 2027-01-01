// Connecting and storing get through while a person types. A commit holds the revision of the whole notebook, and
// on a slow device reading every note takes longer than the gap between two saves: here a save comes with every
// read of more than a few notes. A repeated attempt reads only the notes written since, packs only those again,
// and the stretch that must stay free of saves is a small read. Nothing typed is lost, and the copies are those
// of a commit that was not repeated.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { IDBKeyRange, indexedDB } from 'fake-indexeddb';
import { StaleWrite, memoryBackend, type Note, type SyncBackend, type SyncCommit, type SyncRead } from '../src/core';
import { indexedDbBackend } from '../src/core/storage';
import { SyncEngine } from '../src/sync/engine';
import { memoryProvider, type CloudProvider } from '../src/sync/provider';
import { notes as seedNotes } from './sync-seed';

const base = seedNotes(1).weekly;
const note = (id: string, title: string, text = title, parentId: string | null = null): Note => ({
  ...base, id, title, parentId, order: 0, deletedAt: null, blocks: [{ ...base.blocks[0], id: 'b-' + id, text }],
});
const pages = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => note(prefix + String(i).padStart(3, '0'), 'Страница ' + i));

/** Device ids from a counter while `run` runs: runs that make the same choices make the same ids. */
async function withIds<T>(prefix: string, run: () => Promise<T>): Promise<T> {
  const { randomUUID } = globalThis.crypto;
  let n = 0;
  Object.defineProperty(globalThis.crypto, 'randomUUID', {
    value: () => `${prefix}${String(n++).padStart(7, '0')}-0000-4000-8000-000000000000`, configurable: true, writable: true,
  });
  try {
    return await run();
  } finally {
    Object.defineProperty(globalThis.crypto, 'randomUUID', { value: randomUUID, configurable: true, writable: true });
  }
}

type Device = ReturnType<typeof device>;
function device(
  provider: CloudProvider, notes: Note[], backend: SyncBackend = memoryBackend({ notes: notes.map((n) => [n.id, JSON.stringify(n)]), initialized: true }),
  more: { portion?: number; pause?: () => Promise<void>; snapshotEvery?: number } = {},
) {
  const engine = new SyncEngine({ backend, provider, account: 'google:1', locks: null, seed: {}, earlier: {}, quiet: 0, setTimer: () => ({}), clearTimer: () => {}, ...more });
  // Commits refused because storage moved under them.
  const stale = { count: 0 };
  const commit = backend.commitSync.bind(backend);
  backend.commitSync = async (c: SyncCommit) => {
    try {
      await commit(c);
    } catch (e) {
      if (e instanceof StaleWrite) stale.count++;
      throw e;
    }
  };
  return { backend, engine, stale };
}

const save = async (backend: SyncBackend, put: Note[]) =>
  backend.write({ put: put.map((n) => [n.id, JSON.stringify(n)]), remove: [], revision: (await backend.load()).revision, nextRevision: 'r' + Math.random().toString(36).slice(2) });

/**
 * Someone types in `id`: a letter saved after each sync read `when` picks, by default every read of more than
 * ten notes, the reads a slow device cannot finish between two saves. `also` runs with each save.
 */
function typing(d: Device, id: string, when = (read: SyncRead) => read.notes.length > 10, also?: () => Promise<void>) {
  const state = { letters: 0, on: true };
  const read = d.backend.readSync.bind(d.backend);
  d.backend.readSync = async (...args) => {
    const got = await read(...args);
    if (state.on && when(got)) {
      state.letters++;
      await save(d.backend, [note(id, 'Печатаю', 'а'.repeat(state.letters))]);
      await also?.();
    }
    return got;
  };
  return state;
}

/** The notes of a device, with the number of the packet a copy is named after taken out. */
async function shown(d: Device): Promise<Record<string, Note>> {
  const out: Record<string, Note> = {};
  for (const [id, raw] of (await d.backend.load()).notes) out[id.replace(/~([A-Za-z0-9_-]+)\.\d+/g, '~$1')] = JSON.parse(raw as string) as Note;
  return out;
}

const copies = (notes: Record<string, Note>) => Object.values(notes).filter((n) => n.conflictOf).length;

/** The names of the files in the cloud. */
async function names(provider: CloudProvider) {
  const out: string[] = [];
  for (let cursor: string | null = null; ;) {
    const page = await provider.changes(cursor);
    out.push(...page.files.map((f) => f.name));
    cursor = page.cursor;
    if (!page.more) return out;
  }
}

/** Exchanges until every device shows "synced" and a whole round adds nothing to the cloud. */
async function settle(provider: CloudProvider, devices: Device[], rounds = 50) {
  for (let i = 0, before = -1; i < rounds; i++) {
    for (const d of devices) await d.engine.sync();
    const now = (await names(provider)).length;
    if (now === before && devices.every((d) => d.engine.status().state === 'synced')) return;
    before = now;
  }
  assert.fail('never settled: ' + devices.map((d) => d.engine.status().state).join(', '));
}

/** A new device joins and takes in everything: what the cloud holds. */
async function cloudOf(provider: CloudProvider) {
  const z = device(provider, []);
  await z.engine.connect();
  await settle(provider, [z]);
  return shown(z);
}

test('connecting while someone types gets through at the second attempt, reads only what was written since, and loses nothing', async () => {
  const provider = memoryProvider();
  const y = device(provider, pages('p', 300));
  const typed = typing(y, 'p007');
  await y.engine.connect();
  typed.on = false;
  assert.equal(y.stale.count, 1, 'one stale attempt');
  // A letter came with the read of every note; the read of the second attempt was a small one.
  assert.equal(typed.letters, 1);
  await settle(provider, [y]);
  const here = await shown(y);
  assert.equal(here.p007.blocks[0].text, 'а'.repeat(typed.letters));
  const cloud = await cloudOf(provider);
  assert.deepEqual(cloud, here);
  assert.equal(copies(cloud), 0);
});

test('an import stored while someone types gets through at the second attempt and loses nothing', async () => {
  const provider = memoryProvider();
  const y = device(provider, pages('p', 20));
  await y.engine.connect();
  await settle(provider, [y]);
  // One write of 300 pages, as an import makes, then a save in a page there before.
  await save(y.backend, pages('i', 300));
  const typed = typing(y, 'p003');
  await y.engine.sync();
  typed.on = false;
  assert.equal(y.stale.count, 1, 'one stale attempt');
  assert.equal(typed.letters, 1);
  await settle(provider, [y]);
  const here = await shown(y);
  assert.equal(Object.keys(here).length, 320);
  assert.equal(here.p003.blocks[0].text, 'а'.repeat(typed.letters));
  const cloud = await cloudOf(provider);
  assert.deepEqual(cloud, here);
  assert.equal(copies(cloud), 0);
});

test('typing in a page an import just added, with many pages under it, while the import is stored: through by the third attempt', async () => {
  const provider = memoryProvider();
  let on = false;
  let letters = 0;
  const type = async () => {
    if (on) await save(y.backend, [note('i000', 'Импорт', 'а'.repeat(++letters))]);
  };
  // Packets of a few pages, a save at every pause between them; the page typed in holds more than a packet under it.
  const y = device(provider, pages('p', 20), undefined, { portion: 2000, pause: type });
  await y.engine.connect();
  await settle(provider, [y]);
  const imported = [note('i000', 'Импорт'), ...pages('i', 120).slice(1).map((n) => ({ ...n, parentId: 'i000', blocks: [{ ...n.blocks[0], text: 'т'.repeat(200) }] }))];
  await save(y.backend, imported);
  typing(y, 'i000');
  on = true;
  y.stale.count = 0;
  await y.engine.sync();
  on = false;
  assert.ok(y.stale.count <= 2, 'stale attempts: ' + y.stale.count);
  await settle(provider, [y]);
  const here = await shown(y);
  assert.equal(Object.keys(here).length, 140);
  assert.equal(here.i000.blocks[0].text.length > 0, true);
  assert.deepEqual(await cloudOf(provider), here);
  assert.equal(copies(here), 0);
});

/**
 * A page whose title and text differ from the cloud's: connected or exchanged with a letter typed in it at each of
 * the first three attempts (`live`), or with those letters typed before. `before`: a letter saved before it starts, so
 * that the page counts as touched lately from the first attempt on. `import`: an import beside it. `cloud`: how
 * the ids of the device in the cloud begin, before or after this one's: which version of the page wins.
 */
async function repeated(mode: 'join' | 'store', live: boolean, before: boolean, imported: boolean, cloud: string, snapshot = false) {
  return withIds('cccc', async () => {
    const provider = memoryProvider();
    // With `snapshot`, X writes one after its first packet, and Y joins from it.
    const x = device(provider, [note('s', 'Заголовок X', 'Текст X'), ...pages('x', 12)], undefined, snapshot ? { snapshotEvery: 1 } : {});
    await withIds(cloud, () => x.engine.connect());
    await settle(provider, [x]);
    const y = device(provider, mode === 'join' ? [note('s', 'Заголовок Y', 'Текст Y'), ...pages('y', 12)] : []);
    if (mode === 'store') {
      await withIds('bbbb', () => y.engine.connect());
      await settle(provider, [x, y]);
      // Both edit the page offline: title and text; X's goes up first.
      await save(x.backend, [note('s', 'Заголовок X2', 'Текст X2')]);
      await settle(provider, [x]);
      // With an import, in the same write: the page goes with the imported ones, not with those touched lately.
      await save(y.backend, [note('s', 'Заголовок Y', 'Текст Y'), ...(imported ? pages('i', 20) : [])]);
    } else if (imported) await save(y.backend, pages('i', 20));
    const text = (n: number) => 'Текст Y' + 'а'.repeat(n);
    const letters = 3;
    let n = 0;
    if (before) await save(y.backend, [note('s', 'Заголовок Y', text(++n))]);
    if (live) {
      const read = y.backend.readSync.bind(y.backend);
      y.backend.readSync = async (...args) => {
        const got = await read(...args);
        // A letter after every read that returns notes, at the first attempts.
        if (got.notes.length && n < letters + (before ? 1 : 0)) await save(y.backend, [note('s', 'Заголовок Y', text(++n))]);
        return got;
      };
    } else {
      // The same letters, typed before it starts.
      await save(y.backend, [note('s', 'Заголовок Y', text(n + letters))]);
    }
    if (snapshot) assert.ok((await names(provider)).some((n) => n.startsWith('s.')), 'a snapshot to join from');
    await withIds('bbbb', () => (mode === 'join' ? y.engine.connect() : y.engine.sync()));
    await settle(provider, [x, y]);
    return { x: await shown(x), y: await shown(y), stale: y.stale.count };
  });
}

for (const [before, cloud] of [[false, 'aaaa'], [false, 'eeee'], [true, 'eeee']] as const) {
  test(`join from a snapshot: a letter typed at each attempt in a page that differs from the cloud makes the copies of no repetition (${before ? 'typed before too' : 'not typed before'}, the cloud's version ${cloud === 'aaaa' ? 'loses' : 'wins'})`, async () => {
    const again = await repeated('join', true, before, false, cloud, true);
    const once = await repeated('join', false, before, false, cloud, true);
    assert.ok(again.stale >= 2, 'stale attempts: ' + again.stale);
    assert.deepEqual(again.y, again.x);
    assert.deepEqual(again.y, once.y);
    assert.ok(copies(once.y) >= 1, 'the texts meet as a conflict');
  });
}

for (const mode of ['join', 'store'] as const) {
  for (const [before, imported, cloud] of [[false, false, 'aaaa'], [false, false, 'eeee'], [true, false, 'aaaa'], [true, false, 'eeee'], [false, true, 'eeee'], [true, true, 'eeee']] as const) {
    {
      test(`${mode}: a letter typed at each attempt in a page that differs from the cloud makes the copies of no repetition (${before ? 'typed before too' : 'not typed before'}, ${imported ? 'with' : 'without'} an import, the cloud's version ${cloud === 'aaaa' ? 'loses' : 'wins'})`, async () => {
        const again = await repeated(mode, true, before, imported, cloud);
        const once = await repeated(mode, false, before, imported, cloud);
        assert.ok(again.stale >= 2, 'stale attempts: ' + again.stale);
        assert.equal(once.stale, 0);
        assert.deepEqual(again.y, again.x);
        assert.deepEqual(once.y, once.x);
        assert.deepEqual(again.y, once.y);
        assert.ok(copies(once.y) >= 1, 'the texts meet as a conflict');
      });
    }
  }
}

for (const before of [false, true]) {
  test(`connecting while someone types in a page with pages under it, a save at every pause of the packing, gets through by the third attempt (${before ? 'typed before too' : 'not typed before'})`, async () => {
    const provider = memoryProvider();
    const tree = [
      note('top', 'Страница', 'Текст'), note('k1', 'Под ней 1', 'т'.repeat(300), 'top'), note('k2', 'Под ней 2', 'т'.repeat(300), 'top'),
      note('k3', 'Ещё ниже', 'т'.repeat(300), 'k1'), ...pages('p', 30).map((n) => ({ ...n, blocks: [{ ...n.blocks[0], text: 'т'.repeat(300) }] })),
    ];
    let letters = 0;
    let on = true;
    const type = async () => {
      if (on) await save(y.backend, [note('top', 'Страница', 'Текст' + 'а'.repeat(++letters))]);
    };
    // Packets of a few pages: packing takes long, and a save comes at every pause.
    const y = device(provider, tree, undefined, { portion: 3000, pause: type });
    if (before) await type();
    await y.engine.connect();
    on = false;
    assert.ok(y.stale.count <= 2, 'stale attempts: ' + y.stale.count);
    await settle(provider, [y]);
    const here = await shown(y);
    assert.equal(here.top.blocks[0].text, 'Текст' + 'а'.repeat(letters));
    assert.deepEqual([here.k1.parentId, here.k2.parentId, here.k3.parentId], ['top', 'top', 'k1']);
    assert.deepEqual(await cloudOf(provider), here);
  });
}

test('a copy one attempt of connecting made, which the text typed since makes needless, is not stored', async () => {
  const provider = memoryProvider();
  const x = device(provider, [note('s', 'Заголовок', 'Текст X'), ...pages('x', 12)]);
  await x.engine.connect();
  await settle(provider, [x]);
  const y = device(provider, [note('s', 'Заголовок', 'Текст Y'), ...pages('y', 12)]);
  // Touched lately: the page goes in the last packet, and meets X's text there.
  await save(y.backend, [note('s', 'Заголовок', 'Текст Y.')]);
  let typed = false;
  const read = y.backend.readSync.bind(y.backend);
  y.backend.readSync = async (...args) => {
    const got = await read(...args);
    // The first attempt meets a conflict; the text typed after its read is X's.
    if (got.notes.length && !typed) {
      typed = true;
      await save(y.backend, [note('s', 'Заголовок', 'Текст X')]);
    }
    return got;
  };
  await y.engine.connect();
  assert.ok(y.stale.count >= 1);
  await settle(provider, [x, y]);
  const here = await shown(y);
  assert.equal(copies(here), 0, 'no copy: ' + Object.keys(here).filter((id) => id.includes('~')).join());
  assert.deepEqual(await shown(x), here);
});

test('a sync commit of another tab between two attempts of connecting: the note it changed is read again, not taken from before', async () => {
  const provider = memoryProvider();
  const y = device(provider, pages('p', 40));
  let done = false;
  const typed = typing(y, 'p001', undefined, async () => {
    if (done) return;
    done = true;
    // Another tab's sync commit puts a note and clears its mark, without a mark of its own.
    const read = await y.backend.readSync([], { pendingNotes: false, records: [] });
    await y.backend.commitSync({
      revision: read.revision, syncRevision: read.syncRevision, nextRevision: 'r' + Math.random().toString(36).slice(2),
      put: [['p020', JSON.stringify(note('p020', 'Из другой вкладки'))]], clear: ['p020'],
    });
  });
  await y.engine.connect();
  typed.on = false;
  await settle(provider, [y]);
  const here = await shown(y);
  assert.equal(here.p020.title, 'Из другой вкладки');
  assert.deepEqual(await cloudOf(provider), here);
});

test('an older tab writes beside a newer one between two attempts: its write leaves a gap in the log, and its text travels', async () => {
  const name = 'typing-old-tab';
  const backend = indexedDbBackend(name, indexedDB, IDBKeyRange);
  await backend.write({ put: pages('p', 40).map((n) => [n.id, JSON.stringify(n)]), remove: [], nextRevision: 'r0', initialize: true });
  const provider = memoryProvider();
  const y = device(provider, [], backend);
  let done = false;
  const typed = typing(y, 'p001', undefined, async () => {
    if (done) return;
    done = true;
    // What a version before the log writes: the note, a mark, one more local write, a new revision, no log entry.
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const r = indexedDB.open(name);
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
    });
    const tx = db.transaction(['notes', 'meta', 'pending'], 'readwrite');
    tx.objectStore('notes').put(JSON.stringify(note('p030', 'Из старой вкладки')), 'p030');
    tx.objectStore('pending').put(true, 'p030');
    const count = tx.objectStore('meta').get('localWrites');
    count.onsuccess = () => tx.objectStore('meta').put((count.result ?? 0) + 1, 'localWrites');
    tx.objectStore('meta').put('old-tab-revision', 'revision');
    await new Promise((resolve, reject) => {
      tx.oncomplete = resolve;
      tx.onabort = () => reject(tx.error);
    });
    db.close();
  });
  await y.engine.connect();
  typed.on = false;
  await settle(provider, [y]);
  const here = await shown(y);
  assert.equal(here.p030.title, 'Из старой вкладки');
  assert.equal(here.p001.blocks[0].text, 'а'.repeat(typed.letters));
  assert.deepEqual(await cloudOf(provider), here);
});
