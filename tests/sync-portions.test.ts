// A large local commit travels in portions: joining, and any large edit, package the pages a portion of
// about `portion` bytes per storage commit and per packet; readers take packets in batches limited by bytes.
// Whatever the number of portions, own pages meet the cloud's as concurrent versions, and every state in
// between is a true one.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { memoryBackend, type Note, type SyncCommit } from '../src/core';
import { SyncEngine, boundAccount } from '../src/sync/engine';
import { parsePacket, type Packet } from '../src/sync/merge';
import { memoryProvider, type CloudProvider } from '../src/sync/provider';
import { notes as seedNotes } from './sync-seed';

const base = seedNotes(1).weekly;
const note = (id: string, title: string, parentId: string | null = null, text = ''): Note => ({
  ...base, id, title, parentId, order: 0, deletedAt: null,
  blocks: [{ ...base.blocks[0], id: 'b-' + id, text: text || title }],
});
/** Pages shipped to every device, for the example pages of these tests. */
const SEED: Record<string, Note> = { e1: note('e1', 'Пример 1'), e2: note('e2', 'Пример 2'), e3: note('e3', 'Пример 3') };

/** Device ids from a counter while `run` runs: joins that make the same choices make the same ids. */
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
function device(provider: CloudProvider, notes: Note[], portion?: number, snapshotEvery?: number) {
  const backend = memoryBackend({ notes: notes.map((n) => [n.id, JSON.stringify(n)]), initialized: true });
  const make = () => new SyncEngine({
    backend, provider, account: 'google:1', locks: null, seed: SEED, earlier: {}, portion, quiet: 0, snapshotEvery,
    setTimer: () => ({}), clearTimer: () => {},
  });
  return { backend, engine: make(), make };
}

/** The notes of a device, with the number of the packet a copy is named after taken out. */
function shown(d: Device): Record<string, Note> {
  const out: Record<string, Note> = {};
  for (const [id, raw] of d.backend.data.notes) out[id.replace(/~([A-Za-z0-9_-]+)\.\d+/g, '~$1')] = JSON.parse(raw as string) as Note;
  return out;
}

/** Cloud files by name, and the packets among them. */
function cloudOf(provider: CloudProvider) {
  const names = async () => {
    const out: string[] = [];
    for (let cursor: string | null = null; ;) {
      const page = await provider.changes(cursor);
      out.push(...page.files.map((f) => f.name));
      cursor = page.cursor;
      if (!page.more) return out;
    }
  };
  return { names };
}

/** Exchanges until every device shows "synced" and a whole round adds nothing to the cloud. */
async function settle(provider: CloudProvider, devices: Device[], rounds = 400) {
  const { names } = cloudOf(provider);
  for (let i = 0, before = -1; i < rounds; i++) {
    for (const d of devices) await d.engine.sync();
    const now = (await names()).length;
    if (now === before && devices.every((d) => d.engine.status().state === 'synced')) return;
    before = now;
  }
  assert.fail('never settled: ' + devices.map((d) => d.engine.status().state).join(', '));
}

/** The packets in the cloud, parsed. */
async function packets(provider: CloudProvider): Promise<Packet[]> {
  const out: Packet[] = [];
  for (let cursor: string | null = null; ;) {
    const page = await provider.changes(cursor);
    for (const f of page.files) {
      const parsed = parsePacket(new TextDecoder().decode(await provider.read(f.id)));
      if (f.name.startsWith('p.') && parsed.ok) out.push(parsed.value);
    }
    cursor = page.cursor;
    if (!page.more) return out;
  }
}

// X, in the cloud first, and Y, which joins: the same ids with other texts, example pages kept, edited and
// purged, a tree whose parents sort after their children, a page of X moved under a page of Y's that comes
// in a later portion, and a loop of parents.
const xNotes = [
  note('s1', 'Общая X'), note('s2', 'Вторая X'), note('s3', 'Третья'), note('s4', 'Четвёртая X', 's1'),
  SEED.e1, SEED.e2, SEED.e3,
];
const yNotes = [
  note('s1', 'Общая Y'), note('s2', 'Вторая X'), note('s3', 'Третья', 'yz'), note('s4', 'Четвёртая Y', 'ya'),
  { ...SEED.e1, title: 'Пример 1 от Y' }, SEED.e3,
  note('ya', 'Лист', 'yb'), note('yb', 'Ветка', 'yz'), note('yz', 'Корень Y', null, 'x'.repeat(3000)),
  note('c1', 'Петля 1', 'c2'), note('c2', 'Петля 2', 'c1'),
];

async function joinWith(portion: number | undefined, snapshot = false) {
  const provider = memoryProvider();
  // With a snapshot: X writes one after its first packets, and Y joins from it.
  const x = device(provider, xNotes, 1, snapshot ? 2 : undefined);
  await withIds('aaaa', () => x.engine.connect());
  await settle(provider, [x]);
  const y = device(provider, yNotes, portion);
  // Y purged e2 before connecting: a deletion pending, and no note.
  y.backend.data.pending.add('e2');
  await withIds('bbbb', () => y.engine.connect());
  await settle(provider, [x, y]);
  return { provider, x, y };
}

test('joining with portions of one page, of some pages and of all gives the same notes, copies and ids', async () => {
  for (const snapshot of [false, true]) await sameEnd(snapshot);
});

async function sameEnd(snapshot: boolean) {
  const results = [];
  for (const portion of [1, 1500, 1e9]) {
    const { provider, x, y } = await joinWith(portion, snapshot);
    if (snapshot) assert.ok((await cloudOf(provider).names()).some((n) => n.startsWith('s.')), 'a snapshot to join from');
    const own = (await packets(provider)).filter((p) => p.device.startsWith('bbbb'));
    results.push({ portion, x: shown(x), y: shown(y), own });
  }
  const [one, some, all] = results;
  // Packets of Y's own pages: one per page, a few, one.
  const sizes = results.map((r) => r.own.filter((p) => p.pages.some((c) => !('root' in c) || !c.note.conflictOf)).length);
  assert.ok(sizes[0] > sizes[1] && sizes[1] > sizes[2] && sizes[2] === 1, 'portions: ' + sizes.join(', '));
  assert.ok(one.own.every((p) => p.pages.filter((c) => !('root' in c)).length <= 1), 'a page per portion');
  for (const r of results) assert.deepEqual(r.x, r.y, `both devices end alike (portion ${r.portion})`);
  assert.deepEqual(some.y, all.y, 'some pages per portion');
  assert.deepEqual(one.y, all.y, 'one page per portion');
  // What the merge makes of them: a copy for each text that lost, both texts kept.
  const copies = Object.values(all.y).filter((n) => n.conflictOf).map((n) => n.conflictOf).sort();
  assert.deepEqual(copies, ['e1', 's1', 's4'].filter((id) => copies.includes(id)).sort());
  assert.ok(copies.includes('s1') && copies.includes('s4'), 'copies: ' + copies.join(', '));
  const titles = Object.values(all.y).map((n) => n.title);
  for (const t of ['Общая X', 'Общая Y', 'Четвёртая X', 'Четвёртая Y', 'Пример 1 от Y']) assert.ok(titles.includes(t), t);
  assert.equal(all.y.e2, undefined, 'the purge of an example page holds');
  assert.equal(all.y.s3.parentId, 'yz', 'moved under a page of a later portion');
  assert.equal(all.y.ya.parentId, 'yb');
}

test('a second device that reads the first portions alone answers with nothing, and ends the same', async () => {
  const provider = memoryProvider();
  // Children sort before their parents: the first portions hold pages whose parents come later.
  const pages = Array.from({ length: 30 }, (_, i) => note('p' + String(i).padStart(2, '0'), 'Страница ' + i, i < 29 ? 'p' + String(i + 1).padStart(2, '0') : null, 'т'.repeat(400)));
  const x = device(provider, pages, 2000);
  await x.engine.connect();
  await settle(provider, [x]);
  const sent = (await packets(provider)).length;
  assert.ok(sent >= 10, 'in portions: ' + sent);
  const y = device(provider, [], 2000);
  const reads: number[] = [];
  const read = provider.read;
  provider.read = async (id, s) => {
    const bytes = await read(id, s);
    reads.push(bytes.length);
    return bytes;
  };
  const commits: number[] = [];
  const commit = y.backend.commitSync;
  y.backend.commitSync = async (c: SyncCommit) => {
    await commit(c);
    commits.push(reads.length);
  };
  await y.engine.connect();
  let partial = 0;
  for (let i = 0; i < 100 && y.engine.status().state !== 'synced'; i++) {
    const notes = shown(y);
    const orphans = Object.values(notes).filter((n) => n.parentId !== null && !notes[n.parentId]);
    if (orphans.length) partial++;
    // Nothing of its own: no pending write, no packet of Y in the cloud.
    assert.deepEqual([...y.backend.data.pending], []);
    assert.notEqual(y.engine.status().state, 'synced');
    await y.engine.sync();
  }
  assert.ok(partial > 2, 'it went through states with parents missing');
  assert.equal((await packets(provider)).length, sent, 'no packet of the reader');
  assert.deepEqual(shown(y), shown(x));
  for (const n of Object.values(shown(y))) assert.ok(n.parentId === null || shown(y)[n.parentId], 'every parent there');
  // Each commit took in about four portions of packets: at most one packet beyond them.
  for (let i = 1, at = 0; i < commits.length; i++) {
    const batch = reads.slice(at, commits[i]);
    at = commits[i];
    if (batch.length > 1) assert.ok(batch.slice(0, -1).reduce((a, b) => a + b, 0) < 4 * 2000, 'batch: ' + batch.join(' '));
  }
});

test('a page larger than a portion goes in a packet of its own', async () => {
  const provider = memoryProvider();
  const pages = [note('a', 'A'), note('b', 'B', null, 'б'.repeat(5000)), note('c', 'C'), note('d', 'D')];
  const x = device(provider, pages, 4000);
  await x.engine.connect();
  await settle(provider, [x]);
  const own = (await packets(provider)).map((p) => p.pages.map((c) => c.id).join(''));
  assert.deepEqual(own.sort(), ['a', 'b', 'cd']);
});

test('a crash between two portions leaves a true state: bound, not synced, and a restart goes on', async () => {
  for (const stop of [1, 2, 4, 7]) {
    const { y: whole } = await joinWith(1);
    const provider = memoryProvider();
    const x = device(provider, xNotes, 1);
    await withIds('aaaa', () => x.engine.connect());
    await settle(provider, [x]);
    const y = device(provider, yNotes, 1);
    y.backend.data.pending.add('e2');
    const commit = y.backend.commitSync;
    let commits = 0;
    y.backend.commitSync = async (c: SyncCommit) => {
      if (++commits > stop) throw new Error('crash');
      await commit(c);
    };
    await withIds('bbbb', () => y.engine.connect()).catch(() => {});
    y.backend.commitSync = commit;
    const read = await y.backend.readSync([], {});
    assert.equal(boundAccount(read), 'google:1', 'bound');
    assert.notEqual(y.engine.status().state, 'synced');
    // What the cloud held is not in storage yet: the notes are still Y's own.
    assert.equal(JSON.parse(y.backend.data.notes.get('s1') as string).title, 'Общая Y');
    // A restart finds the state as stored and goes on.
    y.engine.stop();
    y.engine = y.make();
    y.engine.start();
    await settle(provider, [x, y]);
    assert.deepEqual(shown(y), shown(whole), `the same end after a crash after commit ${stop}`);
    assert.deepEqual(shown(x), shown(y));
  }
});

test('a disconnect between two portions leaves nothing', async () => {
  const provider = memoryProvider();
  const y = device(provider, yNotes, 1);
  const commit = y.backend.commitSync;
  let commits = 0;
  y.backend.commitSync = async (c: SyncCommit) => {
    if (++commits > 3) throw new Error('crash');
    await commit(c);
  };
  await y.engine.connect().catch(() => {});
  y.backend.commitSync = commit;
  assert.equal(await y.engine.disconnect(), true);
  const read = await y.backend.readSync([], {});
  assert.deepEqual(read.records, []);
  assert.equal(y.engine.status().state, 'off');
});

test('an edit typed while portions are made travels, and makes no copy', async () => {
  const provider = memoryProvider();
  const x = device(provider, xNotes);
  await x.engine.connect();
  await settle(provider, [x]);
  const y = device(provider, yNotes, 1);
  const commit = y.backend.commitSync;
  let commits = 0;
  y.backend.commitSync = async (c: SyncCommit) => {
    await commit(c);
    // After a portion or two: an edit of a page packaged already, and one of a page not packaged yet.
    if (++commits === 3) {
      for (const n of [note('c1', 'Петля 1 правка', 'c2'), note('yz', 'Корень Y правка')]) {
        await y.backend.write({ put: [[n.id, JSON.stringify(n)]], remove: [], revision: (await y.backend.load()).revision });
      }
    }
  };
  await y.engine.connect();
  y.backend.commitSync = commit;
  await settle(provider, [x, y]);
  const titles = Object.values(shown(x)).map((n) => n.title);
  assert.ok(titles.includes('Петля 1 правка') && titles.includes('Корень Y правка'));
  assert.ok(!titles.includes('Корень Y') && !titles.includes('Петля 1'), 'no copy of the text replaced');
  assert.deepEqual(shown(x), shown(y));
});

test('a notebook joined again after a disconnect sends every page, not only those marked', async () => {
  const provider = memoryProvider();
  const x = device(provider, xNotes, 1);
  await x.engine.connect();
  await settle(provider, [x]);
  assert.equal(await x.engine.disconnect(), true);
  // Another cloud: nothing there, and nothing here is marked unsent.
  const other = memoryProvider();
  assert.deepEqual([...x.backend.data.pending], []);
  x.engine = new SyncEngine({ backend: x.backend, provider: other, account: 'google:1', locks: null, seed: SEED, earlier: {}, portion: 1, setTimer: () => ({}), clearTimer: () => {} });
  await x.engine.connect();
  await settle(other, [x]);
  const y = device(other, []);
  await y.engine.connect();
  await settle(other, [x, y]);
  assert.deepEqual(Object.keys(shown(y)).sort(), Object.keys(shown(x)).sort());
  assert.equal(Object.keys(shown(y)).length, xNotes.length);
});

test('the same pages sent again under a new id after a disconnect cut the first upload meet as equal, with no copy', async () => {
  const provider = memoryProvider();
  const x = device(provider, xNotes, 1);
  const create = provider.create;
  let uploads = 0;
  provider.create = async (name, data, s) => {
    if (name.startsWith('p.') && ++uploads > 3) throw new Error('cut');
    return create(name, data, s);
  };
  await x.engine.connect();
  provider.create = create;
  assert.equal(await x.engine.disconnect(), true);
  await x.engine.connect();
  const y = device(provider, []);
  await y.engine.connect();
  await settle(provider, [x, y]);
  assert.deepEqual(Object.values(shown(y)).filter((n) => n.conflictOf), []);
  assert.deepEqual(shown(x), shown(y));
});

test('an interrupted first upload goes on after a restart, each packet sent once', async () => {
  const provider = memoryProvider();
  const pages = Array.from({ length: 20 }, (_, i) => note('q' + String(i).padStart(2, '0'), 'Страница ' + i, null, 'ж'.repeat(300)));
  const x = device(provider, pages, 1);
  const create = provider.create;
  const sent: string[] = [];
  let cut = true;
  provider.create = async (name, data, s) => {
    if (cut && sent.length >= 8) throw new Error('cut');
    sent.push(name);
    return create(name, data, s);
  };
  await x.engine.connect();
  assert.equal(sent.length, 8);
  cut = false;
  x.engine.stop();
  x.engine = x.make();
  x.engine.start();
  await settle(provider, [x]);
  assert.equal(sent.length, 20);
  assert.equal(new Set(sent).size, sent.length, 'nothing sent twice');
});

test('a second device joins while the first is still sending, and the count before connecting holds', async () => {
  const provider = memoryProvider();
  const pages = Array.from({ length: 20 }, (_, i) => note('r' + String(i).padStart(2, '0'), 'Страница ' + i, i ? 'r00' : null));
  const x = device(provider, pages, 1);
  const create = provider.create;
  let open = false;
  let uploads = 0;
  provider.create = async (name, data, s) => {
    if (!open && name.startsWith('p.') && ++uploads > 6) throw new Error('not yet');
    return create(name, data, s);
  };
  await x.engine.connect();
  const y = device(provider, [note('own', 'Своя')], 1);
  // The count before connecting is what the cloud holds now, in many packets.
  assert.deepEqual(await y.engine.preview(), { here: 1, cloud: 6 });
  await y.engine.connect();
  open = true;
  await settle(provider, [x, y]);
  assert.deepEqual(shown(x), shown(y));
  assert.equal(Object.keys(shown(y)).length, 21);
  assert.equal(y.engine.status().unsent, 0);
});

test('a join again after a disconnect, cut between portions, never shows "synced" before every page is sent', async () => {
  const provider = memoryProvider();
  const x = device(provider, xNotes, 1);
  await x.engine.connect();
  await settle(provider, [x]);
  assert.equal(await x.engine.disconnect(), true);
  assert.deepEqual([...x.backend.data.pending], []);
  const commit = x.backend.commitSync;
  let commits = 0;
  x.backend.commitSync = async (c: SyncCommit) => {
    // The binding alone: no packet stored yet.
    if (++commits > 1) throw new Error('crash');
    await commit(c);
  };
  await x.engine.connect().catch(() => {});
  x.backend.commitSync = commit;
  // Nothing marked unsent, and pages not packaged yet: still working after a restart's first look.
  x.engine.stop();
  x.engine = x.make();
  x.engine.start();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(x.engine.status().state, 'working');
  assert.ok(x.engine.status().unsent > 0);
  await settle(provider, [x]);
  const y = device(provider, []);
  await y.engine.connect();
  await settle(provider, [x, y]);
  assert.deepEqual(shown(x), shown(y));
});
