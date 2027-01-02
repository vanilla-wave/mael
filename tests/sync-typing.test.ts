// Connecting and storing get through while a person types. A commit holds the revision of the whole notebook, and
// on a slow device reading every note takes longer than the gap between two saves: here a save comes with every
// read of more than a few notes. A repeated attempt reads only the notes written since, packs only those again,
// and the stretch that must stay free of saves is a small read. Nothing typed is lost, and the copies are those
// of a commit that was not repeated.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { IDBKeyRange, indexedDB } from 'fake-indexeddb';
import { StaleWrite, memoryBackend, openStoreWith, type Note, type SyncBackend, type SyncCommit, type SyncRead } from '../src/core';
import { indexedDbBackend } from '../src/core/storage';
import { SyncEngine } from '../src/sync/engine';
import { memoryProvider, type CloudProvider } from '../src/sync/provider';
import { notes as seedNotes } from './sync-seed';

const base = seedNotes(1).weekly;
const note = (id: string, title: string, text = title, parentId: string | null = null): Note => ({
  ...base, id, title, parentId, order: 0, deletedAt: null, blocks: [{ ...base.blocks[0], id: 'b-' + id, text }],
});
const pages = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => note(prefix + String(i).padStart(3, '0'), 'Страница ' + i));

/**
 * Saves at most this many times during the packing: pauses come after each packet and by time as well, so a save
 * at every one would make a slow machine type faster than the log of recent writes holds.
 */
const PAUSED = 8;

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
  assert.equal((await y.backend.readSync([], { pendingNotes: false })).pending.length, 0, 'stored by this exchange');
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
    if (on && letters < PAUSED) await save(y.backend, [note('i000', 'Импорт', 'а'.repeat(++letters))]);
  };
  // Packets of a few pages, a save at each of the first pauses between them; the page typed in holds more than a packet under it.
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
  // Stored by this exchange: the letters typed after its last read are all that is left.
  assert.deepEqual((await y.backend.readSync([], { pendingNotes: false })).pending.filter((id) => id !== 'i000'), [], 'stored by this exchange');
  await settle(provider, [y]);
  const here = await shown(y);
  assert.equal(Object.keys(here).length, 140);
  // The last letter typed is what is stored and sent, not the text an earlier attempt packed.
  assert.equal(here.i000.blocks[0].text, 'а'.repeat(letters));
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
  test(`connecting while someone types in a page with pages under it, a save at each of the first pauses of the packing, gets through by the third attempt (${before ? 'typed before too' : 'not typed before'})`, async () => {
    const provider = memoryProvider();
    const tree = [
      note('top', 'Страница', 'Текст'), note('k1', 'Под ней 1', 'т'.repeat(300), 'top'), note('k2', 'Под ней 2', 'т'.repeat(300), 'top'),
      note('k3', 'Ещё ниже', 'т'.repeat(300), 'k1'), ...pages('p', 30).map((n) => ({ ...n, blocks: [{ ...n.blocks[0], text: 'т'.repeat(300) }] })),
    ];
    let letters = 0;
    let on = true;
    const type = async () => {
      if (on && letters < PAUSED) await save(y.backend, [note('top', 'Страница', 'Текст' + 'а'.repeat(++letters))]);
    };
    // Packets of a few pages: packing takes long, and a save comes at each of the first pauses.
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

for (const archiveFirst of [true, false]) {
  // An outcome test: where the pages end. It holds without this PR's rules for the last packet as well.
  test(`two moves through the store, then more saves in one of them than the log holds: the moves hold, here and in the cloud (${archiveFirst ? 'the outer page made first' : 'the inner page made first'})`, async () => {
    await withIds('dddd', async () => {
      const provider = memoryProvider();
      const backend = memoryBackend();
      const store = await openStoreWith({ notes: {}, selectedId: null, expanded: [] }, backend, { saveDelay: 1e6, retryDelay: 1e6 });
      // Ids grow in the order pages are made: which of the two sorts first.
      const [archive, project] = archiveFirst ? [store.create(null), store.create(null)] : [store.create(null), store.create(null)].reverse();
      store.update(archive, { title: 'Архив' });
      store.update(project, { title: 'Проект' });
      store.move(project, archive);
      await store.flush();
      const y = device(provider, [], backend);
      await y.engine.connect();
      await settle(provider, [y]);
      // Project out of Archive, Archive into Project, then typing in Project: the moves leave the log of recent writes.
      store.move(project, null);
      await store.flush();
      store.move(archive, project);
      await store.flush();
      for (let i = 1; i <= 34; i++) {
        store.update(project, { title: 'Проект ' + 'а'.repeat(i) });
        await store.flush();
      }
      await y.engine.sync();
      const here = await shown(y);
      assert.equal(here[archive].parentId, project);
      assert.equal(here[project].parentId, null);
      assert.deepEqual(await cloudOf(provider), here);
    });
  });
}

test('an import typed in while it is stored, beside a packet of another device, goes in portions and gets through', async () => {
  const provider = memoryProvider();
  let on = false;
  let letters = 0;
  const type = async () => {
    if (on && letters < PAUSED) await save(y.backend, [note('i000', 'Импорт', 'а'.repeat(++letters))]);
  };
  const x = device(provider, [note('x0', 'X')]);
  const y = device(provider, pages('p', 20), undefined, { portion: 6000, pause: type });
  await x.engine.connect();
  await y.engine.connect();
  await settle(provider, [x, y]);
  // A packet of another device that this exchange reads: it stays listed until it is stored.
  await save(x.backend, [note('x0', 'X2')]);
  await x.engine.sync();
  const before = new Set(await names(provider));
  const imported = [note('i000', 'Импорт'), ...pages('i', 120).slice(1).map((n) => ({ ...n, parentId: 'i000', blocks: [{ ...n.blocks[0], text: 'т'.repeat(200) }] }))];
  await save(y.backend, imported);
  typing(y, 'i000');
  on = true;
  y.stale.count = 0;
  await y.engine.sync();
  on = false;
  assert.ok(y.stale.count <= 2, 'stale attempts: ' + y.stale.count);
  assert.equal((await y.backend.readSync([], { pendingNotes: false })).pending.length, 0, 'the exchange stored the import');
  const made = (await names(provider)).filter((name) => !before.has(name) && name.startsWith('p.'));
  assert.ok(made.length > 3, 'packets: ' + made.length);
  await settle(provider, [x, y]);
  const here = await shown(y);
  assert.equal(here.x0.title, 'X2');
  assert.deepEqual(await cloudOf(provider), here);
  assert.equal(copies(here), 0);
});

test('connecting to a cloud that holds a packet it read, a new page typed in while the packets are made goes on top of its earlier version', async () => {
  const provider = memoryProvider();
  const x = device(provider, [note('x0', 'X')]);
  await x.engine.connect();
  await settle(provider, [x]);
  let letters = 0;
  let on = true;
  const type = async () => {
    if (on && letters < PAUSED) await save(y.backend, [note('k000', 'Страница', 'а'.repeat(++letters))]);
  };
  // A packet that was read stays listed until it is stored: it counts as read, so no reader can hold the new page,
  // and the join does not pack everything again for it.
  const y = device(provider, pages('k', 40).map((n) => ({ ...n, blocks: [{ ...n.blocks[0], text: 'т'.repeat(300) }] })), undefined, { portion: 3000, pause: type });
  const before = new Set(await names(provider));
  await y.engine.connect();
  on = false;
  const made = await madeSince(provider, before);
  assert.equal(made.filter((p) => p.ids.includes('k000')).length, 2, JSON.stringify(made.map((p) => p.ids.length)));
  await settle(provider, [x, y]);
  const here = await shown(y);
  assert.equal(here.k000.blocks[0].text, 'а'.repeat(letters));
  assert.equal(here.x0.title, 'X');
  assert.deepEqual(await cloudOf(provider), here);
  assert.equal(copies(here), 0);
});

test('typing that outruns every commit of an import ends exchanges; from the second in a row the next waits, longer each time, at most half a minute', async () => {
  const provider = memoryProvider();
  let t = 1e12;
  const timers: Array<{ run: () => void; at: number }> = [];
  const backend = memoryBackend({ notes: pages('p', 2).map((n) => [n.id, JSON.stringify(n)]), initialized: true });
  const engine = new SyncEngine({
    backend, provider, account: 'google:1', locks: null, seed: {}, earlier: {}, quiet: 0, now: () => t, random: () => 0,
    setTimer: (run: () => void, ms: number) => {
      const x = { run, at: t + ms };
      timers.push(x);
      return x;
    },
    clearTimer: (x: unknown) => void timers.splice(timers.indexOf(x as (typeof timers)[number]) >>> 0, 1),
  });
  await engine.connect();
  await engine.sync();
  // One write of 300 new pages, as an import makes; then more saves during each commit than the log holds.
  await save(backend, pages('i', 300));
  let on = true;
  const commit = backend.commitSync.bind(backend);
  backend.commitSync = async (c: SyncCommit) => {
    if (on && c.clear?.length) for (let i = 1; i <= 33; i++) await save(backend, [note('p000', 'Печатаю', 'а'.repeat(i))]);
    return commit(c);
  };
  const waits: number[] = [];
  for (let i = 0; i < 7; i++) {
    await engine.sync();
    waits.push(Math.min(...timers.map((x) => x.at)) - t);
  }
  on = false;
  // The wait after a failure, with no jitter: one second, doubling, at most half a minute.
  assert.deepEqual(waits, [0, 1000, 2000, 4000, 8000, 16000, 30000]);
  await engine.sync();
  assert.equal((await backend.readSync([], { pendingNotes: false })).pending.length, 0, 'stored once the typing stops');
  assert.equal(engine.status().state, 'synced');
});

test('a page of an import typed in only while its packets are made: the text typed last is what is stored and sent', async () => {
  const provider = memoryProvider();
  let on = false;
  let letters = 0;
  const type = async () => {
    if (on && letters < PAUSED) await save(y.backend, [note('i000', 'Импорт', 'а'.repeat(++letters))]);
  };
  // Packets of a few pages, a save at each of the first pauses between them, none before the first read: the page
  // goes in an earlier packet at the first attempt and on top of it in the last at the next one.
  const y = device(provider, pages('p', 20), undefined, { portion: 2000, pause: type });
  await y.engine.connect();
  await settle(provider, [y]);
  await save(y.backend, [note('i000', 'Импорт'), ...pages('i', 60).slice(1).map((n) => ({ ...n, blocks: [{ ...n.blocks[0], text: 'т'.repeat(200) }] }))]);
  on = true;
  y.stale.count = 0;
  await y.engine.sync();
  on = false;
  assert.equal(y.stale.count, 1, 'one stale attempt');
  assert.equal((await y.backend.readSync([], { pendingNotes: false })).pending.length, 0, 'stored by this exchange');
  const here = await shown(y);
  assert.equal(here.i000.blocks[0].text, 'а'.repeat(letters));
  // Sent as well: a device that reads the cloud now has the text typed last.
  assert.equal((await cloudOf(provider)).i000.blocks[0].text, 'а'.repeat(letters), 'sent');
  // What was stored is what a restart builds on: the page's record holds the version that went last.
  y.engine.stop();
  const again = device(provider, [], y.backend);
  again.engine.start();
  await save(y.backend, [note('i000', 'Импорт', 'а'.repeat(letters) + 'б')]);
  await settle(provider, [again]);
  assert.equal((await shown(again)).i000.blocks[0].text, 'а'.repeat(letters) + 'б');
  assert.deepEqual(await cloudOf(provider), await shown(again));
  assert.equal(copies(await shown(again)), 0);
});

/** The pages of the packets this device made since `before`, packet by packet, in order. */
async function madeSince(provider: CloudProvider, before: Set<string>) {
  const out: Array<{ seq: number; ids: string[] }> = [];
  for (let cursor: string | null = null; ;) {
    const page = await provider.changes(cursor);
    for (const f of page.files) {
      if (!f.name.startsWith('p.') || before.has(f.name)) continue;
      const p = JSON.parse(new TextDecoder().decode(await provider.read(f.id)));
      out.push({ seq: p.seq, ids: p.pages.map((c: { id: string }) => c.id) });
    }
    cursor = page.cursor;
    if (!page.more) return out.sort((a, b) => a.seq - b.seq);
  }
}

test('pages the replica holds go together in the last packet of a commit, whatever the portion', async () => {
  const provider = memoryProvider();
  const y = device(provider, pages('p', 12), undefined, { portion: 1 });
  await y.engine.connect();
  await settle(provider, [y]);
  // Pages it holds, changed in one write, beside new pages in another, too many to count as touched lately.
  await save(y.backend, pages('p', 12).map((n) => ({ ...n, title: n.title + ' 2' })));
  await save(y.backend, pages('n', 9));
  const before = new Set(await names(provider));
  await y.engine.sync();
  const made = await madeSince(provider, before);
  const held = made.filter((p) => p.ids.some((id) => id.startsWith('p')));
  assert.equal(held.length, 1, 'one packet: ' + JSON.stringify(made));
  assert.deepEqual(held[0].ids.filter((id) => id.startsWith('p')).sort(), pages('p', 12).map((n) => n.id));
  assert.ok(made.length > 1, 'packets before it: ' + JSON.stringify(made));
  assert.equal(held[0].seq, made[made.length - 1].seq, 'the last');
});

test('a page packed in an earlier packet that another device may hold, typed in meanwhile, ends the exchange and is packed once', async () => {
  const provider = memoryProvider();
  let on = false;
  let letters = 0;
  const type = async () => {
    if (on && letters < PAUSED) await save(y.backend, [note('i000', 'Импорт', 'а'.repeat(++letters))]);
  };
  const y = device(provider, pages('p', 5), undefined, { portion: 2000, pause: type });
  await y.engine.connect();
  await settle(provider, [y]);
  // A listed file nobody can read: it may hold any page, so none goes on top of its earlier version.
  await provider.create('p.unreadable0000.1.json', new TextEncoder().encode('{'));
  await save(y.backend, [note('i000', 'Импорт'), ...pages('i', 60).slice(1).map((n) => ({ ...n, blocks: [{ ...n.blocks[0], text: 'т'.repeat(200) }] }))]);
  const before = new Set(await names(provider));
  on = true;
  await y.engine.sync();
  on = false;
  assert.ok(letters > 0);
  assert.ok((await y.backend.readSync([], { pendingNotes: false })).pending.includes('i000'), 'the exchange ended with the page unsent');
  for (let i = 0; i < 3; i++) await y.engine.sync();
  const made = await madeSince(provider, before);
  assert.equal(made.filter((p) => p.ids.includes('i000')).length, 1, 'packed once: ' + JSON.stringify(made.map((p) => p.ids.length)));
  assert.equal((await shown(y)).i000.blocks[0].text, 'а'.repeat(letters));
});

for (const count of [8, 9]) {
  test(`a write of ${count} new pages ${count <= 8 ? 'counts as touched lately: typed in, they are packed once' : 'does not count as touched lately: a page typed in goes on top of its earlier version'}`, async () => {
    const provider = memoryProvider();
    const y = device(provider, pages('p', 3));
    await y.engine.connect();
    await settle(provider, [y]);
    await save(y.backend, pages('n', count));
    // A save after the first read of the commit: the next attempt makes the last packet again.
    typing(y, 'n000', (read) => read.notes.length >= count);
    const before = new Set(await names(provider));
    await y.engine.sync();
    const made = await madeSince(provider, before);
    assert.equal(made.filter((p) => p.ids.includes('n000')).length, count <= 8 ? 1 : 2, JSON.stringify(made));
  });
}

test('a page touched lately goes last with every new page under it', async () => {
  const provider = memoryProvider();
  const y = device(provider, [note('top', 'Страница')], undefined, { portion: 1 });
  await y.engine.connect();
  await settle(provider, [y]);
  // New pages under it in a write of many, as an import makes, then a save of the page itself.
  await save(y.backend, [...pages('k', 12).map((n, i) => ({ ...n, parentId: i < 4 ? 'top' : 'k000' })), ...pages('m', 3)]);
  await save(y.backend, [note('top', 'Страница', 'Текст')]);
  const before = new Set(await names(provider));
  await y.engine.sync();
  const made = await madeSince(provider, before);
  const last = made[made.length - 1];
  assert.ok(last.ids.includes('top'), JSON.stringify(made));
  assert.deepEqual(last.ids.filter((id) => id.startsWith('k')).sort(), pages('k', 12).map((n) => n.id));
  assert.ok(made.length > 1, 'the other new pages go before: ' + JSON.stringify(made));
});

/**
 * A page here and in the cloud, the notebook disconnected; here it goes to the trash and, while the reconnect is
 * committed, is purged (or only goes to the trash then). Meanwhile the cloud holds the same text, a newer one from
 * another device, or an older one (this device changed it while disconnected). `copy`: the page is a conflict copy.
 * What each device ends with: the page as here (or undefined), and whether a page with the other device's text is there.
 */
async function reconnectWhile(what: 'purge' | 'trash', cloud: 'same' | 'newer' | 'older', copy: boolean) {
  const provider = memoryProvider();
  const stores: Array<Awaited<ReturnType<typeof openStoreWith>>> = [];
  const make = async () => {
    const backend = memoryBackend();
    stores.push(await openStoreWith({ notes: {}, selectedId: null, expanded: [] }, backend, { saveDelay: 1e6 }));
    return device(provider, [], backend);
  };
  const y = await make();
  const x = await make();
  const [here, there] = stores;
  let id = here.create(null);
  here.update(id, { title: 'Страница' });
  await here.flush();
  await y.engine.connect();
  await x.engine.connect();
  await settle(provider, [y, x]);
  if (copy) {
    // Both change the title before they exchange: a copy is made.
    here.update(id, { title: 'Здесь' });
    there.update(id, { title: 'Там' });
    await Promise.all([here.flush(), there.flush()]);
    await settle(provider, [y, x]);
    id = Object.values(here.getSnapshot().notes).find((n) => n.conflictOf === id)!.id;
  }
  await y.engine.disconnect();
  if (cloud === 'newer') {
    there.update(id, { title: 'Новее, оттуда' });
    await there.flush();
    await settle(provider, [x]);
  }
  if (cloud === 'older') {
    here.update(id, { title: 'Новее, здесь' });
    await here.flush();
  }
  if (what === 'purge') {
    here.trash(id);
    await here.flush();
  }
  // After the first attempt read storage: that attempt is stale, and the next makes the last packet again.
  const commit = y.backend.commitSync.bind(y.backend);
  let first = true;
  y.backend.commitSync = async (c: SyncCommit) => {
    if (first) {
      first = false;
      if (what === 'purge') here.purge(id);
      else here.trash(id);
      await here.flush();
    }
    return commit(c);
  };
  await y.engine.connect();
  await settle(provider, [y, x]);
  await Promise.all([here.flush(), there.flush()]);
  const end = (s: (typeof stores)[number]) => ({
    page: s.getSnapshot().notes[id] ? { deleted: s.getSnapshot().notes[id].deletedAt !== null } : undefined,
    newer: Object.values(s.getSnapshot().notes).some((n) => n.title === 'Новее, оттуда' && n.deletedAt === null),
  });
  return { here: end(here), there: end(there), pending: (await y.backend.readSync([], { pendingNotes: false })).pending };
}

for (const copy of [false, true]) {
  for (const cloud of ['same', 'newer', 'older'] as const) {
    test(`${copy ? 'a conflict copy' : 'a page'} purged while a reconnect is committed, the cloud holding ${cloud === 'same' ? 'the same text' : cloud === 'newer' ? 'a newer text from another device' : 'an older text'}: as on main`, async () => {
      // As on main: the purge names this device's own version only, so an edit made elsewhere that it did not see
      // comes back as a page.
      const end = { page: undefined, newer: cloud === 'newer' };
      assert.deepEqual(await reconnectWhile('purge', cloud, copy), { here: end, there: end, pending: [] });
    });
    test(`${copy ? 'a conflict copy' : 'a page'} moved to the trash while a reconnect is committed, the cloud holding ${cloud === 'same' ? 'the same text' : cloud === 'newer' ? 'a newer text from another device' : 'an older text'}: as on main`, async () => {
      const end = { page: { deleted: true }, newer: cloud === 'newer' };
      assert.deepEqual(await reconnectWhile('trash', cloud, copy), { here: end, there: end, pending: [] });
    });
  }
}

test('a page with many pages under it purged while a reconnect is committed stays purged with them, as on main', async () => {
  const provider = memoryProvider();
  const backend = memoryBackend();
  const here = await openStoreWith({ notes: {}, selectedId: null, expanded: [] }, backend, { saveDelay: 1e6 });
  const top = here.create(null);
  here.update(top, { title: 'Ветка' });
  const under = Array.from({ length: 9 }, (_, i) => {
    const id = here.create(top);
    here.update(id, { title: 'Под ней ' + i });
    return id;
  });
  await here.flush();
  const y = device(provider, [], backend);
  const x = device(provider, []);
  await y.engine.connect();
  await x.engine.connect();
  await settle(provider, [y, x]);
  await y.engine.disconnect();
  // Writes of ten pages each: none counts as touched lately, so the pages go in the packets before the last.
  here.trash(top);
  await here.flush();
  const commit = backend.commitSync.bind(backend);
  let first = true;
  backend.commitSync = async (c: SyncCommit) => {
    if (first) {
      first = false;
      here.purge(top);
      await here.flush();
    }
    return commit(c);
  };
  await y.engine.connect();
  await settle(provider, [y, x]);
  for (const id of [top, ...under]) {
    assert.equal(here.getSnapshot().notes[id], undefined, 'here: ' + id);
    assert.equal((await shown(x))[id], undefined, 'there: ' + id);
  }
});

test('joining where receiving the cloud makes a copy, the packets made after it go on with the numbers after the copy', async () => {
  const provider = memoryProvider();
  // The cloud holds k000 as well: saved lately here, it goes in the last packet, after the copy.
  const x = device(provider, [note('s', 'Заголовок X', 'Текст X'), note('k000', 'Страница', 'Печатаю')]);
  await x.engine.connect();
  await settle(provider, [x]);
  // The same page with another title and text: the cloud's and this one's make a copy when the cloud is received.
  const y = device(provider, [note('s', 'Заголовок Y', 'Текст Y'), ...pages('k', 5)]);
  await save(y.backend, [note('k000', 'Страница', 'Печатаю')]);
  const before = new Set(await names(provider));
  await y.engine.connect();
  const made = (await names(provider)).filter((n) => !before.has(n) && n.startsWith('p.'));
  const seqs = made.map((n) => Number(n.split('.')[2])).sort((a, b) => a - b);
  assert.deepEqual(seqs, seqs.map((_, i) => i + 1), 'one number each, from 1: ' + made.join(' '));
  const order = await madeSince(provider, before);
  const copyAt = order.find((p) => p.ids.some((id) => id.includes('~')))?.seq ?? 0;
  const lastAt = order.find((p) => p.ids.includes('k000'))?.seq ?? 0;
  assert.ok(copyAt > 0 && lastAt > copyAt, 'the last packet after the copy: ' + JSON.stringify(order));
  await settle(provider, [x, y]);
  const here = await shown(y);
  assert.equal(copies(here), 1);
  assert.equal(here.k000.blocks[0].text, 'Печатаю');
  assert.deepEqual(await cloudOf(provider), here);
});

test('a commit that fails once packets of it stand drops the replica, and the next exchange stores and sends everything', async () => {
  const provider = memoryProvider();
  const y = device(provider, pages('p', 3), undefined, { portion: 2000 });
  await y.engine.connect();
  await settle(provider, [y]);
  // An import: its packets stand from the first attempt on; then the commit fails, not as a stale one.
  await save(y.backend, pages('i', 40).map((n) => ({ ...n, blocks: [{ ...n.blocks[0], text: 'т'.repeat(200) }] })));
  const commit = y.backend.commitSync.bind(y.backend);
  let failed = false;
  y.backend.commitSync = async (c: SyncCommit) => {
    if (!failed && c.clear?.length) {
      failed = true;
      throw new Error('Disk full');
    }
    return commit(c);
  };
  await y.engine.sync().catch(() => {});
  assert.ok(failed);
  await settle(provider, [y]);
  const here = await shown(y);
  assert.equal(Object.keys(here).length, 43);
  assert.deepEqual(await cloudOf(provider), here);
  const made = (await names(provider)).filter((n) => n.startsWith('p.'));
  assert.equal(new Set(made).size, made.length, 'no packet twice');
});

test('joining beside a listed file that cannot be read, a new page typed in while the packets are made is packed once', async () => {
  const provider = memoryProvider();
  // It may hold any page: none goes on top of its earlier version, and the join packs everything again instead.
  await provider.create('p.unreadable0000.1.json', new TextEncoder().encode('{'));
  let letters = 0;
  let on = true;
  const type = async () => {
    if (on && letters < PAUSED) await save(y.backend, [note('k000', 'Страница', 'а'.repeat(++letters))]);
  };
  const y = device(provider, pages('k', 40).map((n) => ({ ...n, blocks: [{ ...n.blocks[0], text: 'т'.repeat(300) }] })), undefined, { portion: 3000, pause: type });
  const before = new Set(await names(provider));
  await y.engine.connect();
  on = false;
  const made = await madeSince(provider, before);
  assert.equal(made.filter((p) => p.ids.includes('k000')).length, 1, JSON.stringify(made.map((p) => p.ids.length)));
  assert.equal((await shown(y)).k000.blocks[0].text, 'а'.repeat(letters));
});

test('connecting a notebook whose top page was just edited sends it in packets of about a portion', async () => {
  const provider = memoryProvider();
  const portion = 3000;
  const tree = [note('top', 'Блокнот'), ...pages('k', 40).map((n, i) => ({ ...n, parentId: i < 5 ? 'top' : 'k00' + (i % 5), blocks: [{ ...n.blocks[0], text: 'т'.repeat(300) }] }))];
  const y = device(provider, tree, undefined, { portion });
  // The top page counts as touched lately; no other device can hold it, so it goes with everything under it into
  // the packets of about a portion, not into the last set.
  await save(y.backend, [note('top', 'Мой блокнот')]);
  const before = new Set(await names(provider));
  await y.engine.connect();
  const made = await madeSince(provider, before);
  assert.ok(made.length > 5, 'packets: ' + made.length);
  const sizeOf = new Map(tree.map((n) => [n.id, new TextEncoder().encode(JSON.stringify(n)).length]));
  for (const p of made) if (p.ids.length > 1) assert.ok(p.ids.reduce((sum, id) => sum + (sizeOf.get(id) ?? 0), 0) <= portion, 'packet ' + p.seq);
  await settle(provider, [y]);
  assert.equal((await shown(y)).top.title, 'Мой блокнот');
  assert.deepEqual(await cloudOf(provider), await shown(y));
});

test('reconnecting with pages the cloud holds typed in lately, over a portion together, while someone types in another: through, as on main', async () => {
  const provider = memoryProvider();
  const x = device(provider, [note('edit', 'T'), note('largeA', 'A'), note('largeB', 'B')]);
  await x.engine.connect();
  await settle(provider, [x]);
  // A save at the first pause after each read: a pause inside the last set, made again at every attempt, would
  // meet one every time.
  let armed = false;
  let letters = 0;
  const y = device(provider, [], undefined, {
    pause: async () => {
      if (!armed) return;
      armed = false;
      await save(y.backend, [note('edit', 'T', 't'.repeat(++letters))]);
    },
  });
  await y.engine.connect();
  await settle(provider, [x, y]);
  await y.engine.disconnect();
  await save(y.backend, [note('largeA', 'A', 'a'.repeat(540_000))]);
  await save(y.backend, [note('largeB', 'B', 'b'.repeat(540_000))]);
  await save(y.backend, [note('edit', 'T', 'hello')]);
  const read = y.backend.readSync.bind(y.backend);
  y.backend.readSync = async (...args) => {
    const got = await read(...args);
    if (got.notes.length) armed = true;
    return got;
  };
  await y.engine.connect();
  assert.ok(y.stale.count <= 1, 'stale attempts: ' + y.stale.count);
  await settle(provider, [x, y]);
  const here = await shown(y);
  // The text typed here lives on, as the page or, where the cloud's version wins the place, as its copy.
  for (const text of ['a'.repeat(540_000), 'b'.repeat(540_000)]) assert.ok(Object.values(here).some((n) => n.blocks[0].text === text));
  assert.deepEqual(await cloudOf(provider), here);
});

// The ids decide which of the two pages a loop would be cut at: both orders.
for (const reconnect of ['ffff', '0000']) for (const pageIds of ['02', '20']) {
  test(`a page the cloud holds and a new page under it, swapped while a reconnect is committed: as on main, nothing moved back by a loop (this device's ids ${reconnect === 'ffff' ? 'after' : 'before'} the cloud's, the page under ${pageIds === '02' ? 'after' : 'before'} the other)`, async () => {
    const provider = memoryProvider();
    const make = async () => {
      const backend = memoryBackend();
      const store = await openStoreWith({ notes: {}, selectedId: null, expanded: [] }, backend, { saveDelay: 1e6 });
      return { ...device(provider, [], backend), store };
    };
    const y = await make();
    const x = await make();
    const b = await withIds(pageIds[0].repeat(4), async () => y.store.create(null));
    y.store.update(b, { title: 'B' });
    await y.store.flush();
    await withIds('1111', async () => {
      await y.engine.connect();
      await x.engine.connect();
    });
    await settle(provider, [y, x]);
    await y.engine.disconnect();
    // A new page under B, and B typed in; while the reconnect is committed, A to the top and B under A.
    const a = await withIds(pageIds[1].repeat(4), async () => y.store.create(b));
    y.store.update(a, { title: 'A' });
    await y.store.flush();
    y.store.update(b, { title: 'B, правка' });
    await y.store.flush();
    const commit = y.backend.commitSync.bind(y.backend);
    let first = true;
    y.backend.commitSync = async (c: SyncCommit) => {
      if (first) {
        first = false;
        y.store.move(a, null);
        await y.store.flush();
        y.store.move(b, a);
        await y.store.flush();
      }
      return commit(c);
    };
    await withIds(reconnect, () => y.engine.connect());
    await settle(provider, [y, x]);
    await Promise.all([y.store.flush(), x.store.flush()]);
    // A goes to the top; B goes under A where this device's version of B ranks after the cloud's. Where it ranks
    // before, the cloud's version keeps B's place, as on main. Both devices show the same.
    for (const s of [y.store, x.store]) assert.deepEqual([s.getSnapshot().notes[a].parentId, s.getSnapshot().notes[b].parentId], [null, reconnect === 'ffff' ? a : null]);
  });
}

test('a branch over a portion purged while a reconnect is repeated goes in packets of about a portion, and ends as on main', async () => {
  const provider = memoryProvider();
  const portion = 3000;
  const backend = memoryBackend();
  const store = await openStoreWith({ notes: {}, selectedId: null, expanded: [] }, backend, { saveDelay: 1e6 });
  const top = store.create(null);
  store.update(top, { title: 'Ветка' });
  const under = Array.from({ length: 20 }, (_, i) => {
    const id = store.create(top);
    store.update(id, { title: 'Под ней ' + i, blocks: [{ id: 'b', type: 'text', text: 'т'.repeat(300) }] } as Partial<Note>);
    return id;
  });
  await store.flush();
  const y = device(provider, [], backend, { portion });
  await y.engine.connect();
  await settle(provider, [y]);
  await y.engine.disconnect();
  // A listed file nobody can read: the pages may be held elsewhere, so the repeated attempt packs everything again.
  await provider.create('p.unreadable0000.1.json', new TextEncoder().encode('{'));
  store.trash(top);
  await store.flush();
  const commit = backend.commitSync.bind(backend);
  let first = true;
  backend.commitSync = async (c: SyncCommit) => {
    if (first) {
      first = false;
      store.purge(top);
      await store.flush();
    }
    return commit(c);
  };
  const before = new Set(await names(provider));
  await y.engine.connect();
  const made = await madeSince(provider, before);
  const sizes = new Map<string, number>();
  for (let cursor: string | null = null; ;) {
    const page = await provider.changes(cursor);
    for (const f of page.files) {
      if (before.has(f.name) || !f.name.startsWith('p.')) continue;
      const p = JSON.parse(new TextDecoder().decode(await provider.read(f.id)));
      sizes.set(String(p.seq), p.pages.reduce((sum: number, c: { note?: unknown }) => sum + (c.note ? JSON.stringify(c.note).length : 0), 0));
    }
    cursor = page.cursor;
    if (!page.more) break;
  }
  // The own versions first, then the purge on top: in packets of about a portion (a packet of copies receiving the
  // cloud made is the cloud's doing).
  for (const p of made) if (p.ids.length > 1 && !p.ids[0].includes('~')) assert.ok(sizes.get(String(p.seq))! <= 2 * portion, `packet ${p.seq}: ${sizes.get(String(p.seq))} bytes`);
  assert.ok(made.length > 3, 'packets: ' + made.length);
  for (let i = 0; i < 3; i++) await y.engine.sync();
  await store.flush();
  // As on main: the pages are purged here; the cloud's versions, which the purge did not see, come back as copies.
  for (const id of [top, ...under]) assert.equal(store.getSnapshot().notes[id], undefined);
  assert.equal(Object.values(store.getSnapshot().notes).filter((n) => n.conflictOf && n.deletedAt === null).length, 21);
});

test('a page purged while a reconnect is committed, with more saves meanwhile than the log holds, stays purged, as on main', async () => {
  const provider = memoryProvider();
  const backend = memoryBackend();
  const store = await openStoreWith({ notes: {}, selectedId: null, expanded: [] }, backend, { saveDelay: 1e6 });
  const id = store.create(null);
  store.update(id, { title: 'Страница' });
  const other = store.create(null);
  store.update(other, { title: 'Другая' });
  await store.flush();
  const y = device(provider, [], backend);
  await y.engine.connect();
  await settle(provider, [y]);
  await y.engine.disconnect();
  store.trash(id);
  await store.flush();
  // The next attempt finds a gap in the log and reads everything again: the page as the first attempt showed it is kept.
  const commit = backend.commitSync.bind(backend);
  let first = true;
  backend.commitSync = async (c: SyncCommit) => {
    if (first) {
      first = false;
      store.purge(id);
      await store.flush();
      for (let i = 0; i < 33; i++) {
        store.update(other, { title: 'Другая ' + i });
        await store.flush();
      }
    }
    return commit(c);
  };
  await y.engine.connect();
  await settle(provider, [y]);
  assert.equal(store.getSnapshot().notes[id], undefined, 'here');
  assert.equal((await cloudOf(provider))[id], undefined, 'in the cloud');
});
