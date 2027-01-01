// Sync on a large notebook: what an exchange reads and writes is counted, on every backend (memory,
// IndexedDB through fake-indexeddb, SQLite through Node's engine). An ordinary edit costs the same among a
// few pages as among many; the pages' records are read only to rebuild the merge state, once a run.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { IDBKeyRange, indexedDB } from 'fake-indexeddb';
import { memoryBackend, newId, openStoreWith, type Note, type Store, type SyncBackend, type SyncRead } from '../src/core';
import { indexedDbBackend } from '../src/core/storage';
import { BINDING, SyncEngine, boundAccount } from '../src/sync/engine';
import { Replica } from '../src/sync/merge';
import { complete, type Packet, type SyncSnapshot } from '../src/sync/merge-format';
import { CloudError, memoryProvider, type CloudProvider } from '../src/sync/provider';
import { notes as seedNotes } from './sync-seed';

const shim = path.join(__dirname, 'support', 'expo-sqlite.mjs');
registerHooks({
  resolve: (specifier, context, next) =>
    specifier === 'expo-sqlite' ? { url: pathToFileURL(shim).href, shortCircuit: true } : next(specifier, context),
});
let sqliteBackend: typeof import('../src/core/storage.native')['sqliteBackend'];
const directory = mkdtempSync(path.join(tmpdir(), 'mael-large-'));
before(async () => {
  ({ sqliteBackend } = await import('../src/core/storage.native'));
  (await import(shim)).control.directory = directory;
});
after(() => rmSync(directory, { recursive: true, force: true }));

let run = 0;
const kits: Record<string, (name: string) => SyncBackend> = {
  memory: () => memoryBackend(),
  IndexedDB: (name) => indexedDbBackend(`large-${run}-${name}`, indexedDB, IDBKeyRange),
  SQLite: (name) => sqliteBackend(`large-${run}-${name}.db`),
};

const page = (i: number): Note => ({ ...seedNotes(1).weekly, id: 'n' + i, title: 'Страница ' + i, parentId: i % 10 ? 'n' + (i - (i % 10)) : null, order: i });
const notebook = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`n${i}`, page(i)]));

type Count = { reads: number; records: number; pages: number; keys: number; notes: number; bytes: number; commits: number; written: number; writtenNotes: number; writtenBytes: number };
const zero = (): Count => ({ reads: 0, records: 0, pages: 0, keys: 0, notes: 0, bytes: 0, commits: 0, written: 0, writtenNotes: 0, writtenBytes: 0 });
const sizeOf = (read: SyncRead) => [...read.records, ...read.notes].reduce((n, [k, v]) => n + k.length + String(v).length, 0) + read.keys.join('').length;

/** The backend, counting what goes through it. */
function counted(inner: SyncBackend) {
  let count = zero();
  const backend: SyncBackend = {
    ...inner,
    async readSync(ids, query) {
      const read = await inner.readSync(ids, query);
      count.reads++;
      count.records += read.records.length;
      count.pages += read.records.filter(([key]) => key.startsWith('page:')).length;
      count.keys += read.keys.length;
      count.notes += read.notes.length;
      count.bytes += sizeOf(read);
      return read;
    },
    async commitSync(commit) {
      await inner.commitSync(commit);
      count.commits++;
      count.written += (commit.putRecords?.length ?? 0) + (commit.removeRecords?.length ?? 0);
      count.writtenNotes += (commit.put?.length ?? 0) + (commit.remove?.length ?? 0);
      count.writtenBytes += [...(commit.putRecords ?? []), ...(commit.put ?? [])].reduce((n, [k, v]) => n + k.length + v.length, 0);
    },
  };
  return { backend, take: () => [count, (count = zero())][0] };
}

async function device(kit: (name: string) => SyncBackend, name: string, cloud: CloudProvider, notes: Record<string, Note>) {
  const raw = kit(name);
  const store: Store = await openStoreWith({ notes, selectedId: null, expanded: [] }, raw, { saveDelay: 1e9 });
  await store.flush();
  const { backend, take } = counted(raw);
  const engine = (made = backend) => new SyncEngine({
    backend: made, provider: cloud, account: 'google:1', locks: null, quiet: 0, random: () => 0.5, setTimer: () => ({}), clearTimer: () => {},
  });
  return { raw, backend, store, take, engine: engine(), another: () => engine() };
}

/** Resolves once the next read through `backend` has answered. */
const answered = (backend: SyncBackend) => new Promise<void>((resolve) => {
  const read = backend.readSync;
  backend.readSync = async (ids, query) => {
    backend.readSync = read;
    const r = await read(ids, query);
    resolve();
    return r;
  };
});

async function edit(store: Store, engine: SyncEngine, id: string, title: string) {
  store.update(id, { title });
  await store.flush();
  engine.edited();
}

const inCloud = async (cloud: CloudProvider, text: string) => {
  const found: string[] = [];
  for (let cursor: string | null = null, more = true; more;) {
    const page = await cloud.changes(cursor);
    for (const f of page.files) found.push(new TextDecoder().decode(await cloud.read(f.id)));
    [cursor, more] = [page.cursor, page.more];
  }
  return found.some((t) => t.includes(text));
};

for (const [name, kit] of Object.entries(kits)) {
  describe(name, () => {
    before(() => void run++);

    test('an ordinary edit reads and writes as much among 300 pages as among 20, and no page record', async () => {
      const costs: Count[] = [];
      for (const n of [20, 300]) {
        const cloud = memoryProvider({ pageSize: 100 });
        const a = await device(kit, `edit-${n}`, cloud, notebook(n));
        await a.engine.connect();
        await a.engine.sync();
        await edit(a.store, a.engine, 'n5', 'Правка среди ' + n);
        a.take();
        await a.engine.sync();
        costs.push(a.take());
        assert.ok(await inCloud(cloud, 'Правка среди ' + n), 'the edit is in the cloud');
        assert.equal(a.engine.status().state, 'synced');
      }
      const [few, many] = costs;
      assert.equal(many.pages, 0, 'no page record read');
      assert.deepEqual({ ...many, bytes: 0, writtenBytes: 0 }, { ...few, bytes: 0, writtenBytes: 0 }, 'as many reads, records, keys and notes');
      // The state names the cursor and the clock, which may be a few characters longer.
      assert.ok(many.bytes <= few.bytes + 64 && many.writtenBytes <= few.writtenBytes + 64, JSON.stringify(costs));
    });

    test('a commit made stale by typing goes again without reading the pages, and keeps both edits', async () => {
      const cloud = memoryProvider({ pageSize: 100 });
      const a = await device(kit, 'stale', cloud, notebook(50));
      await a.engine.connect();
      await a.engine.sync();
      await edit(a.store, a.engine, 'n3', 'Первая правка');
      // The person types again while the exchange is about to commit.
      const commit = a.backend.commitSync;
      let typed = false;
      a.backend.commitSync = async (c) => {
        if (!typed) {
          typed = true;
          a.store.update('n4', { title: 'Набрано во время обмена' });
          await a.store.flush();
        }
        return commit(c);
      };
      a.take();
      await a.engine.sync();
      a.backend.commitSync = commit;
      await a.engine.sync();
      const count = a.take();
      assert.ok(typed);
      assert.equal(count.pages, 0, 'the merge state went back in memory');
      assert.ok(await inCloud(cloud, 'Первая правка'));
      assert.ok(await inCloud(cloud, 'Набрано во время обмена'));
      assert.equal(a.engine.status().state, 'synced');
      // What the replica in memory became is what storage holds: a second device and a restarted engine agree.
      const b = await device(kit, 'stale-b', cloud, {});
      await b.engine.connect();
      const restarted = a.another();
      restarted.start();
      await restarted.sync();
      await b.engine.sync();
      const notes = async (d: { raw: SyncBackend }) => Object.fromEntries((await d.raw.readSync('all')).notes.filter(([id]) => id.startsWith('n')));
      assert.deepEqual(await notes(b), await notes(a));
      assert.equal(JSON.parse((await notes(a)).n4 as string).title, 'Набрано во время обмена');
      restarted.stop();
    });

    test('the pages are read once a run: to rebuild after a restart, or after another engine committed', async () => {
      const cloud = memoryProvider({ pageSize: 100 });
      const a = await device(kit, 'once', cloud, notebook(40));
      await a.engine.connect();
      a.engine.stop();
      const engine = a.another();
      engine.start();
      a.take();
      await engine.sync();
      assert.equal(a.take().pages, 40, 'the first exchange after a start rebuilds, once');
      await edit(a.store, engine, 'n1', 'Снова');
      await engine.sync();
      await engine.sync();
      assert.equal(a.take().pages, 0, 'later ones do not');
      const other = a.another();
      other.start();
      await edit(a.store, other, 'n2', 'Из другой вкладки');
      await other.sync();
      other.stop();
      a.take();
      await engine.sync();
      assert.ok(a.take().pages > 0, 'another engine committed: this one rebuilds');
      engine.stop();
    });

    test('learning the binding, and a look, read the state alone, however many pages are unsent', async () => {
      const cloud = memoryProvider({ pageSize: 100 });
      const a = await device(kit, 'binding', cloud, notebook(200));
      a.take();
      assert.equal(boundAccount(await a.backend.readSync([], BINDING)), null);
      assert.equal(a.take().reads, 1);
      let looked = answered(a.backend);
      a.engine.start();
      await looked;
      await new Promise((r) => setTimeout(r, 0));
      const count = a.take();
      assert.ok(count.reads >= 1, 'the look read storage');
      assert.equal(count.notes, 0, 'no note read');
      assert.equal(count.records, 0, 'nothing connected: no record');
      assert.equal(a.engine.status().state, 'off');
      a.engine.stop();
      // Connected, with a record for every page: a restarted engine's look reads none of them.
      await a.engine.connect();
      a.engine.stop();
      for (let i = 0; i < 20; i++) await edit(a.store, a.engine, 'n' + i, 'Не отправлено ' + i);
      a.take();
      assert.equal(boundAccount(await a.backend.readSync([], BINDING)), 'google:1');
      const restarted = a.another();
      looked = answered(a.backend);
      restarted.start();
      await looked;
      await new Promise((r) => setTimeout(r, 0));
      restarted.stop();
      const connected = a.take();
      assert.ok(connected.reads >= 2, 'the look read storage');
      assert.equal(connected.pages, 0, 'no page record read');
      assert.equal(connected.notes, 0, 'no note read');
    });

    test('a throw after the edit went into the merge state, before the commit, loses nothing', async () => {
      const cloud = memoryProvider({ pageSize: 100 });
      const a = await device(kit, 'throw', cloud, notebook(5));
      await a.engine.connect();
      await a.engine.sync();
      await edit(a.store, a.engine, 'n2', 'Правка до сбоя');
      const receive = Replica.prototype.receive;
      Replica.prototype.receive = function () {
        Replica.prototype.receive = receive;
        throw new Error('boom');
      };
      try {
        await a.engine.sync();
      } finally {
        Replica.prototype.receive = receive;
      }
      assert.deepEqual((await a.raw.readSync([], BINDING)).pending, ['n2'], 'still pending');
      await a.engine.sync();
      assert.ok(await inCloud(cloud, 'Правка до сбоя'), 'the edit went up');
      assert.equal(a.engine.status().state, 'synced');
      a.engine.stop();
    });

    test('a packet stored earlier and gone before the upload holds back the packets made on it', async () => {
      const cloud = memoryProvider({ pageSize: 100 });
      const a = await device(kit, 'gap', cloud, notebook(5));
      const create = cloud.create;
      // Offline at the first connection: its packet stays in the outbox.
      cloud.create = async () => {
        throw new CloudError('offline', 'offline');
      };
      await a.engine.connect();
      cloud.create = create;
      await edit(a.store, a.engine, 'n1', 'Правка после');
      // Another tab disconnects right after this exchange committed the packet of the edit.
      const other = a.another();
      const commit = a.backend.commitSync;
      let armed = true;
      a.backend.commitSync = async (c) => {
        await commit(c);
        if (armed && c.putRecords?.some(([key]) => key.startsWith('out:'))) {
          armed = false;
          await other.disconnect();
        }
      };
      await a.engine.sync();
      a.backend.commitSync = commit;
      assert.ok(!armed);
      // No packet went up without the ones before it: a new device finds no hole.
      const listed = (await cloud.changes(null)).files.map((f) => f.name).filter((n) => n.startsWith('p.'));
      const seqs = listed.map((n) => Number(n.split('.')[2])).sort((x, y) => x - y);
      assert.deepEqual(seqs, seqs.map((_, i) => i + 1), JSON.stringify(listed));
      const b = await device(kit, 'gap-b', cloud, {});
      await b.engine.connect();
      for (let i = 0; i < 3; i++) await b.engine.sync();
      assert.equal(b.engine.status().state, 'synced');
      a.engine.stop();
    });
  });
}

test('a disconnect removes every record, pages included, and a connect what an interrupted one left', async () => {
  for (const [name, kit] of Object.entries(kits)) {
    run++;
    const cloud = memoryProvider({ pageSize: 100 });
    const a = await device(kit, 'disconnect', cloud, notebook(30));
    await a.engine.connect();
    await a.engine.disconnect();
    assert.deepEqual((await a.raw.readSync()).records, [], name);
    // Leftovers without a state, as an interrupted disconnect of an older version could leave.
    const read = await a.raw.readSync();
    await a.raw.commitSync({ revision: read.revision, syncRevision: read.syncRevision, nextRevision: newId(), putRecords: [['page:old', '[]'], ['out:x.1', '{}']] });
    await a.engine.connect();
    const keys = (await a.raw.readSync()).records.map(([key]) => key);
    assert.ok(!keys.includes('page:old') && !keys.includes('out:x.1'), name);
    assert.equal(a.engine.status().state, 'synced', name);
    await a.engine.disconnect();
  }
});

test('storage returns exactly the records a query names, on every backend', async () => {
  for (const [name, kit] of Object.entries(kits)) {
    run++;
    const backend = kit('query');
    const read = await backend.readSync();
    const keys = ['state', 'page:a', 'page:b', 'page:', 'pagf', 'pag', 'out:x.1', 'out:x.2', 'page:\uffff', 'page:😀', 'z'];
    await backend.commitSync({ revision: read.revision, syncRevision: read.syncRevision, nextRevision: newId(), putRecords: keys.map((k) => [k, 'v' + k]) });
    const ask = async (records?: string[], only?: string[]) => {
      const r = await backend.readSync([], { records, keys: only, pendingNotes: false });
      return { records: r.records.map(([k, v]) => k + '=' + v).sort(), keys: [...r.keys].sort() };
    };
    const values = (...list: string[]) => list.map((k) => k + '=v' + k).sort();
    assert.deepEqual(await ask(['state']), { records: values('state'), keys: [] }, name);
    assert.deepEqual(await ask(['page:*']), { records: values('page:a', 'page:b', 'page:', 'page:\uffff', 'page:😀'), keys: [] }, name);
    assert.deepEqual(await ask([], ['out:*']), { records: [], keys: ['out:x.1', 'out:x.2'] }, name);
    assert.deepEqual(await ask(['nothing', 'out:x.2'], ['*']), { records: values('out:x.2'), keys: [...keys].sort() }, name);
    assert.deepEqual((await ask()).records, values(...keys), name);
    // More than a part (200) of a range: read on past its end, and stop at the range's end.
    const many = Array.from({ length: 405 }, (_, i) => 'page:m' + String(i).padStart(3, '0'));
    const now = await backend.readSync();
    await backend.commitSync({ revision: now.revision, syncRevision: now.syncRevision, nextRevision: newId(), putRecords: many.map((k) => [k, 'v' + k]) });
    assert.deepEqual(await ask(['page:m*']), { records: values(...many), keys: [] }, name);
    assert.deepEqual((await ask([], ['page:*'])).keys, ['page:a', 'page:b', 'page:', 'page:\uffff', 'page:😀', ...many].sort(), name);
    assert.deepEqual((await ask([], ['*'])).keys, [...keys, ...many].sort(), name);
  }
});

test('a rebuild pauses between slices in a page that is seen, and not in a hidden one', async () => {
  const g = globalThis as { performance?: unknown; document?: unknown };
  const real = Object.getOwnPropertyDescriptor(globalThis, 'performance')!;
  const cloud = memoryProvider({ pageSize: 100 });
  const a = await device(kits.memory, 'hidden', cloud, notebook(30));
  await a.engine.connect();
  a.engine.stop();
  const pauses: Record<string, number> = {};
  try {
    // Every look at the clock is 20 ms on: each step is a slice of its own.
    let t = 0;
    Object.defineProperty(globalThis, 'performance', { value: { now: () => (t += 20) }, configurable: true, writable: true });
    for (const visibilityState of ['visible', 'hidden']) {
      g.document = { visibilityState };
      pauses[visibilityState] = 0;
      const engine = new SyncEngine({
        backend: a.backend, provider: cloud, account: 'google:1', locks: null, quiet: 0, random: () => 0.5,
        setTimer: () => ({}), clearTimer: () => {}, pause: async () => void pauses[visibilityState]++,
      });
      engine.start();
      await engine.sync();
      engine.stop();
    }
  } finally {
    Object.defineProperty(globalThis, 'performance', real);
    delete g.document;
  }
  assert.ok(pauses.visible >= 30, JSON.stringify(pauses));
  assert.equal(pauses.hidden, 0);
});

test('building the replica a step at a time gives what building it at once does', () => {
  const a = Replica.create('deva');
  const first = a.commit(notebook(60)).packet!;
  const b = Replica.create('devb');
  b.receive([first, a.commit({ n1: { ...page(1), title: 'Правка', parentId: 'n2' }, n2: { ...page(2), parentId: 'n1' } }).packet!]);
  const saved = b.save();
  assert.equal(saved.snapshot.pages.length, 60);
  assert.equal(saved.waiting.length, 0);
  const steps = Replica.restoring(saved);
  let count = 0;
  while (!steps.next().done) count++;
  assert.ok(count >= saved.snapshot.pages.length, 'at least a step per page');
  assert.deepEqual(complete(Replica.restoring(saved)).save(), Replica.restore(saved).save());
  assert.deepEqual(Replica.restore(saved).materialize(), b.materialize());
});

test('undo() after random commits, receives and takeIns gives the replica a fresh rebuild gives, now and after more', () => {
  let seed = 11;
  const next = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32);
  const others = ['x', 'y'].map((d) => Replica.create('dev' + d));
  const mine = Replica.create('devme');
  const start = mine.commit(notebook(30)).packet!;
  for (const o of others) o.receive([start]);
  const pending: Packet[] = [];
  const pick = () => 'n' + Math.floor(next() * 30);
  // Other devices move and retitle pages, some concurrently, into a loop of parents now and then.
  const elsewhere = () => {
    for (const o of others) {
      const id = pick();
      const note = o.note(id);
      if (!note) continue;
      const parent = next() < 0.5 ? null : pick();
      const p = o.commit({ [id]: { ...note, title: note.title + '+', parentId: parent === id ? null : parent } }).packet;
      if (p) pending.push(p);
    }
  };
  // What an exchange does to the replica: own edits, a snapshot of another device now and then, packets.
  const exchange = (r: Replica, packets: Packet[], snapshot: SyncSnapshot | null, id: string, gone: boolean, round: number) => {
    const mine = r.commit({ [id]: gone ? null : { ...(r.note(id) ?? page(0)), id, title: 'Здесь ' + round } });
    const took = snapshot ? r.takeIn(snapshot) : null;
    return [mine, took, r.receive(packets)];
  };
  let undone = 0;
  for (let round = 0; round < 80; round++) {
    elsewhere();
    // Storage as a rebuild reads it: the records of the pages and the state, through JSON.
    const stored = JSON.parse(JSON.stringify(mine.save())) as ReturnType<Replica['save']>;
    const undo = mine.checkpoint();
    const packets = pending.splice(0, Math.floor(next() * (pending.length + 1))).reverse();
    const snapshot = next() < 0.2 ? others[Math.floor(next() * 2)].snapshot() : null;
    exchange(mine, packets, snapshot, pick(), next() < 0.15, round);
    if (next() < 0.5) {
      undo.undo();
      undone++;
      const fresh = Replica.restore(stored);
      assert.deepEqual(mine.save(), fresh.save(), `round ${round}`);
      assert.deepEqual(mine.materialize(), fresh.materialize(), `round ${round}`);
      assert.deepEqual(mine.waiting(), fresh.waiting(), `round ${round}`);
      // And both go on alike: the exchange again, on each.
      const again = [...packets];
      const [id, gone] = [pick(), next() < 0.15];
      const a = exchange(mine, again, snapshot, id, gone, round);
      const b = exchange(fresh, again, snapshot, id, gone, round);
      assert.deepEqual([a, mine.save(), mine.materialize()], [b, fresh.save(), fresh.materialize()], `round ${round}, after`);
    } else undo.keep();
  }
  assert.ok(undone > 20);
});
