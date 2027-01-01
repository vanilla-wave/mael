// Pages the replica does not hold yet (joining, an import) travel in portions of about `portion` bytes, a
// storage commit and a packet each; the pages it holds go together in the first. What the cloud holds is
// received in one commit, with the last portion. Whatever the number of portions, own pages meet the cloud's
// as concurrent versions, and every state in between is a true one.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { memoryBackend, openStoreWith, type Note, type SyncCommit } from '../src/core';
import { SyncEngine, boundAccount } from '../src/sync/engine';
import { parsePacket, type Packet } from '../src/sync/merge';
import { CloudError, memoryProvider, type CloudProvider } from '../src/sync/provider';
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

test('a second device takes in every portion in the commit that joins, as one packet, and ends the same', async () => {
  const provider = memoryProvider();
  // Children sort before their parents: the first portions hold pages whose parents come later.
  const pages = Array.from({ length: 30 }, (_, i) => note('p' + String(i).padStart(2, '0'), 'Страница ' + i, i < 29 ? 'p' + String(i + 1).padStart(2, '0') : null, 'т'.repeat(400)));
  const x = device(provider, pages, 2000);
  await x.engine.connect();
  await settle(provider, [x]);
  const sent = (await packets(provider)).length;
  assert.ok(sent >= 10, 'in portions: ' + sent);
  const y = device(provider, [], 2000);
  const seen: Array<Record<string, Note>> = [];
  const commit = y.backend.commitSync;
  y.backend.commitSync = async (c: SyncCommit) => {
    await commit(c);
    seen.push(shown(y));
  };
  await y.engine.connect();
  // The binding, then one commit with every packet: no state with a parent missing.
  assert.deepEqual(seen[0], {});
  for (const notes of seen.slice(1)) assert.deepEqual(notes, shown(x));
  await settle(provider, [x, y]);
  assert.equal((await packets(provider)).length, sent, 'no packet of the reader');
  assert.deepEqual(shown(y), shown(x));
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

/** A small generator of the same numbers for the same seed. */
function numbers(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return { next, pick: <T>(xs: readonly T[]) => xs[Math.floor(next() * xs.length)] };
}

const write = async (d: Device, put: Note[], remove: string[] = []) =>
  d.backend.write({ put: put.map((n) => [n.id, JSON.stringify(n)]), remove, revision: (await d.backend.load()).revision });
const local = (d: Device) => new Map([...d.backend.data.notes].map(([id, raw]) => [id, JSON.parse(raw as string) as Note]));

/**
 * One world: X and Y share a notebook, maybe with a loop of parents their concurrent moves closed and the merge
 * cut; then X makes one large local write of moves, trash and restores, new titles, purges and new pages.
 * Every portion commit but the last is checked as it goes: it writes no page but its own, and none of them
 * in another place or trash state than storage holds.
 */
async function world(seed: number, portion: number) {
  const r = numbers(seed);
  const provider = memoryProvider();
  const ids = Array.from({ length: 10 }, (_, i) => 'p' + i);
  const start: Note[] = ids.map((id, i) => ({ ...note(id, 'T' + id), parentId: i && r.next() < 0.7 ? r.pick(ids.slice(0, i)) : null, deletedAt: r.next() < 0.15 ? 1 : null }));
  const x = device(provider, start, portion);
  await withIds('aaaa', () => x.engine.connect());
  await settle(provider, [x]);
  const y = device(provider, [], undefined);
  await withIds('bbbb', () => y.engine.connect());
  await settle(provider, [x, y]);
  if (r.next() < 0.6) {
    // Concurrent moves that close a loop: X puts p under q, Y q under p.
    const [p, q] = [r.pick(ids), r.pick(ids)];
    if (p !== q) {
      await write(x, [{ ...local(x).get(p)!, parentId: q }]);
      await write(y, [{ ...local(y).get(q)!, parentId: p }]);
      await x.engine.sync();
      await y.engine.sync();
      await settle(provider, [x, y]);
    }
  }
  // The large write, on the tree as X shows it: no move makes a loop there.
  const notes = local(x);
  const under = (id: string, top: string) => {
    for (let cur: string | null = id, n = 0; cur !== null && n < 50; cur = notes.get(cur)?.parentId ?? null, n++) if (cur === top) return true;
    return false;
  };
  const removed: string[] = [];
  for (let i = 0; i < 8; i++) {
    const live = [...notes.keys()];
    const id = r.pick(live);
    const n = notes.get(id)!;
    const op = r.next();
    if (op < 0.4) {
      const to = r.next() < 0.25 ? null : r.pick(live);
      if (to === null || (to !== id && !under(to, id))) notes.set(id, { ...n, parentId: to });
    } else if (op < 0.55) notes.set(id, { ...n, deletedAt: n.deletedAt === null ? 2 : null });
    else if (op < 0.75) notes.set(id, { ...n, title: n.title + '+' });
    else if (op < 0.85 && !live.some((c) => notes.get(c)!.parentId === id)) {
      notes.delete(id);
      removed.push(id);
    } else {
      const made = 'n' + i;
      notes.set(made, note(made, 'New ' + made, r.next() < 0.5 ? r.pick(live) : null));
    }
  }
  const before = local(x);
  const changed = [...notes.values()].filter((n) => JSON.stringify(n) !== JSON.stringify(before.get(n.id)));
  await write(x, changed, removed.filter((id) => before.has(id)));
  const commits: Array<{ c: SyncCommit; held: Map<string, Note> }> = [];
  const commit = x.backend.commitSync;
  x.backend.commitSync = async (c: SyncCommit) => {
    if (c.clear?.length) commits.push({ c, held: local(x) });
    await commit(c);
  };
  await x.engine.sync();
  x.backend.commitSync = commit;
  for (const { c, held } of commits.slice(0, -1)) {
    const own = new Set(c.clear);
    for (const [id, raw] of c.put ?? []) {
      assert.ok(own.has(id), `seed ${seed}: a portion wrote ${id}, not its own`);
      const n = JSON.parse(raw) as Note;
      assert.equal(n.parentId, held.get(id)?.parentId, `seed ${seed}: ${id} in another place`);
      assert.equal(n.deletedAt, held.get(id)?.deletedAt, `seed ${seed}: ${id} in another trash state`);
    }
    for (const id of c.remove ?? []) assert.ok(own.has(id) && !held.has(id), `seed ${seed}: a portion removed ${id}`);
  }
  await settle(provider, [x, y]);
  assert.deepEqual(shown(x), shown(y), `seed ${seed}: both end alike`);
  return { notes: shown(x), portions: commits.length };
}

test('a large local write of moves, trash, purges and new pages ends as one commit would, and no portion shows another tree', async () => {
  let split = 0;
  for (let seed = 1; seed <= 60; seed++) {
    const one = await world(seed, 1e9);
    const many = await world(seed, 1);
    assert.deepEqual(many.notes, one.notes, `seed ${seed}: portions and one commit end alike`);
    if (many.portions > 1) split++;
  }
  assert.ok(split > 30, 'most writes went in several portions: ' + split);
});

/**
 * A cloud whose snapshot holds pages no packet has any more, and packets after it; Y joins with pages of its
 * own, a portion each, cut after commit `cut` by `how`; then exchanges go on. What Y, a new device and the
 * cloud end with.
 */
async function cutJoin(cut: number, how: 'crash' | 'stop' | 'tab') {
  const provider = memoryProvider();
  const x = device(provider, [1, 2, 3, 4, 5].map((i) => note('x' + i, 'X' + i)), 1, 3);
  await x.engine.connect();
  await settle(provider, [x]);
  await write(x, [note('x1', 'X1 later')]);
  await x.engine.sync();
  x.engine.stop();
  // The packets the snapshot covers are gone: only the snapshot holds x2..x5.
  for (const f of (await provider.changes(null)).files) if (f.name.startsWith('p.') && Number(f.name.split('.')[2]) <= 5) await provider.remove(f.id);
  const y = device(provider, ['a', 'b', 'c'].map((i) => note('y' + i, 'Y' + i)), 1);
  const commit = y.backend.commitSync;
  let commits = 0;
  let tab: SyncEngine | null = null;
  y.backend.commitSync = async (c: SyncCommit) => {
    if (how === 'crash' && commits === cut) throw new Error('Crash');
    await commit(c);
    if (++commits !== cut) return;
    if (how === 'stop') y.engine.stop();
    // Another tab hears of the commit and goes on from storage.
    if (how === 'tab') (tab = y.make()).start();
  };
  await y.engine.connect().catch(() => {});
  y.backend.commitSync = commit;
  const ended = commits;
  if (how !== 'tab' || !tab) {
    y.engine.stop();
    y.engine = y.make();
    y.engine.start();
  } else y.engine = tab;
  await settle(provider, [y]);
  const z = device(provider, []);
  await z.engine.connect();
  await settle(provider, [y, z]);
  // A packet sent again after a crash that lost the mark of its upload is a harmless second file.
  const kinds = [...new Set(await cloudOf(provider).names())].map((n) => n[0]).sort().join('');
  return { ended, y: shown(y), z: shown(z), kinds, state: y.engine.status().state };
}

test('a join cut at any commit, by a crash, a stop or another tab, ends as a join that was not cut', async () => {
  const whole = await cutJoin(Infinity, 'crash');
  assert.deepEqual(Object.keys(whole.y).sort(), ['x1', 'x2', 'x3', 'x4', 'x5', 'ya', 'yb', 'yc']);
  assert.equal(whole.y.x1.title, 'X1 later');
  assert.ok(whole.kinds.includes('r'), 'what only the snapshot held is owed: a recovery snapshot');
  for (const how of ['crash', 'stop', 'tab'] as const) {
    for (let cut = 1; cut < whole.ended; cut++) {
      const r = await cutJoin(cut, how);
      assert.deepEqual(r.y, whole.y, `${how} after ${cut}: Y`);
      assert.deepEqual(r.z, whole.y, `${how} after ${cut}: a new device`);
      assert.equal(r.kinds, whole.kinds, `${how} after ${cut}: the cloud`);
      assert.equal(r.state, 'synced');
    }
  }
});

test('a page that was not valid, saved again between portions, goes before the cloud is received', async () => {
  const provider = memoryProvider();
  const x = device(provider, [note('a', 'Remote')]);
  await withIds('aaaa', () => x.engine.connect());
  const y = device(provider, [{ ...note('a', 'Invalid'), title: null as unknown as string }, note('b', 'B', null, 'x'.repeat(5000)), note('c', 'C')], 3000);
  const commit = y.backend.commitSync;
  let commits = 0;
  y.backend.commitSync = async (c: SyncCommit) => {
    await commit(c);
    if (++commits === 2) await write(y, [note('a', 'Repaired')]);
  };
  await withIds('bbbb', () => y.engine.connect());
  y.backend.commitSync = commit;
  await settle(provider, [x, y]);
  // Concurrent with the cloud's version, as if it had been valid from the start: both texts stay.
  assert.deepEqual(Object.values(shown(y)).map((n) => n.title).sort(), ['B', 'C', 'Remote', 'Repaired']);
  assert.deepEqual(shown(x), shown(y));
});

test('an upload stops once another tab connected the notebook to another account', async () => {
  const provider = memoryProvider();
  const other = memoryProvider();
  const x = device(provider, Array.from({ length: 6 }, (_, i) => note('a' + i, 'T' + i)), 1);
  const tab = new SyncEngine({ backend: x.backend, provider: other, account: 'google:2', locks: null, quiet: 0, setTimer: () => ({}), clearTimer: () => {} });
  const create = provider.create;
  let made = 0;
  provider.create = async (name, data, signal) => {
    const f = await create(name, data, signal);
    if (++made === 1) {
      await tab.disconnect();
      await tab.connect();
      // The announcement of that tab's commit.
      x.engine.start();
    }
    return f;
  };
  await x.engine.connect();
  provider.create = create;
  assert.equal(made, 1, 'nothing more went to the old account');
  assert.equal(boundAccount(await x.backend.readSync()), 'google:2');
});

test("the app's own move, new title and trash, with large edits beside them: nothing lost, no copy", async () => {
  const provider = memoryProvider();
  const backend = memoryBackend();
  const page = (id: string, parentId: string | null) => ({ ...note(id, id, parentId), blocks: [{ ...base.blocks[0], id: 'b-' + id, text: 'x'.repeat(10) }] });
  const store = await openStoreWith({ notes: Object.fromEntries([page('c', null), page('p', 'c'), ...Array.from({ length: 12 }, (_, i) => page('m' + i, null))].map((n) => [n.id, n])), selectedId: null, expanded: [] }, backend, { saveDelay: 1e9 });
  await store.flush();
  const engine = new SyncEngine({ backend, provider, account: 'google:1', locks: null, seed: {}, earlier: {}, portion: 250_000, setTimer: () => ({}), clearTimer: () => {} });
  await engine.connect();
  await engine.sync();
  store.move('p', null);
  store.update('p', { title: 'Новый заголовок' });
  store.move('c', 'p');
  store.trash('c');
  for (let i = 0; i < 12; i++) store.update('m' + i, { blocks: [{ ...base.blocks[0], id: 'bb' + i, text: 'y'.repeat(100_000) }] });
  await store.flush();
  for (let i = 0; i < 4; i++) await engine.sync();
  const get = (id: string) => JSON.parse(backend.data.notes.get(id) as string) as Note;
  assert.equal(get('p').title, 'Новый заголовок');
  assert.equal(get('p').parentId, null);
  assert.equal(get('c').parentId, 'p');
  assert.ok(get('c').deletedAt);
  assert.equal([...backend.data.notes.values()].filter((r) => (r as string).includes('Новый заголовок')).length, 1, 'no copy');
  assert.equal(engine.status().state, 'synced');
});

test('a parent and its child swapped beside a large import go in one packet: both devices keep the swap', async () => {
  const provider = memoryProvider();
  const page = (id: string, parentId: string | null, n = 10) => ({ ...note(id, id, parentId), blocks: [{ ...base.blocks[0], id: 'b-' + id, text: 'x'.repeat(n) }] });
  const x = device(provider, [page('a', null), page('z', 'a')], 250_000);
  await x.engine.connect();
  await x.engine.sync();
  await write(x, [page('a', 'z'), page('z', null), ...Array.from({ length: 12 }, (_, i) => page('m' + i, null, 100_000))]);
  await settle(provider, [x]);
  const y = device(provider, []);
  await y.engine.connect();
  await settle(provider, [x, y]);
  for (const d of [x, y]) {
    assert.equal(shown(d).a.parentId, 'z');
    assert.equal(shown(d).z.parentId, null);
  }
});

test('connecting again with pages edited on one side since makes no copy, nor does a new device', async () => {
  const provider = memoryProvider();
  const ids = Array.from({ length: 120 }, (_, i) => 'n' + String(i).padStart(3, '0'));
  const x = device(provider, ids.map((id) => note(id, 'Old', null, 'text '.repeat(200))), 4000);
  await x.engine.connect();
  await settle(provider, [x]);
  // Thirty pages edited later, each exchange its own packet.
  for (let i = 0; i < 30; i++) {
    await write(x, [note(ids[i * 4], 'New ' + i, null, 'text '.repeat(200))]);
    await x.engine.sync();
  }
  await x.engine.disconnect();
  await x.engine.connect();
  await settle(provider, [x]);
  const copies = (d: Device) => Object.values(shown(d)).filter((n) => n.conflictOf).length;
  assert.equal(copies(x), 0, 'connected again');
  assert.equal(Object.keys(shown(x)).length, 120);
  const z = device(provider, []);
  await z.engine.connect();
  await settle(provider, [x, z]);
  assert.equal(copies(z), 0, 'a new device');
  assert.deepEqual(shown(z), shown(x));
});

test('a commit that fails between portions leaves the notebook connected: connect() resolves, and sync goes on', async () => {
  const provider = memoryProvider();
  const y = device(provider, ['a', 'b', 'c'].map((i) => note('y' + i, 'Y' + i)), 1);
  const commit = y.backend.commitSync;
  let commits = 0;
  y.backend.commitSync = async (c: SyncCommit) => {
    if (++commits === 3) throw new Error('Storage full');
    await commit(c);
  };
  await y.engine.connect();
  y.backend.commitSync = commit;
  assert.equal(boundAccount(await y.backend.readSync()), 'google:1');
  assert.notEqual(y.engine.status().state, 'synced');
  await settle(provider, [y]);
  assert.equal((await packets(provider)).length, 3);
});

test('a backup restored while its original was joining, whose reads fail at first, goes on under a new id: no edit lost', async () => {
  const provider = memoryProvider();
  const pages = [note('a', 'Original'), note('b', 'B')];
  const x = device(provider, pages, 1);
  const y = device(provider, pages, 1);
  const commit = x.backend.commitSync;
  let commits = 0;
  x.backend.commitSync = async (c: SyncCommit) => {
    await commit(c);
    // The backup: storage as it is right after the binding.
    if (++commits === 1) Object.assign(y.backend.data, structuredClone(x.backend.data));
  };
  await x.engine.connect();
  x.engine.stop();
  await write(y, [note('a', 'Edited after restore')]);
  const read = provider.read;
  let misses = 0;
  provider.read = async (id, signal) => {
    if (++misses <= 2) throw new CloudError('offline', 'Offline');
    return read(id, signal);
  };
  y.engine.start();
  await y.engine.sync();
  provider.read = read;
  const z = device(provider, []);
  await z.engine.connect();
  await settle(provider, [y, z]);
  for (const d of [y, z]) assert.deepEqual(Object.values(shown(d)).map((n) => n.title).sort(), ['B', 'Edited after restore', 'Original']);
  const names = (await packets(provider)).map((p) => p.device + '.' + p.seq);
  assert.equal(new Set(names).size, names.length, 'no packet number used twice');
});

test('a join cut after its first portion reads the snapshot it listed, though the listing after the restart leaves it out', async () => {
  const provider = memoryProvider();
  const x = device(provider, [note('a', 'Only in the snapshot')], 1, 1);
  await x.engine.connect();
  x.engine.stop();
  for (const f of (await provider.changes(null)).files) if (f.name.startsWith('p.')) await provider.remove(f.id);
  const y = device(provider, [note('t', 'T'), note('u', 'U')], 1);
  const commit = y.backend.commitSync;
  let commits = 0;
  y.backend.commitSync = async (c: SyncCommit) => {
    await commit(c);
    if (++commits === 2) y.engine.stop();
  };
  const changes = provider.changes;
  let lists = 0;
  // A listing may lag: the second one does not show the snapshot.
  provider.changes = async (cursor, signal) => {
    const page = await changes(cursor, signal);
    return cursor === null && ++lists === 2 ? { ...page, files: page.files.filter((f) => !f.name.startsWith('s.')) } : page;
  };
  await y.engine.connect();
  y.backend.commitSync = commit;
  y.engine = y.make();
  y.engine.start();
  await settle(provider, [y]);
  provider.changes = changes;
  assert.deepEqual(Object.keys(shown(y)).sort(), ['a', 't', 'u']);
});

test('an upload stops when another tab connects another account while storage is read before a packet', async () => {
  const provider = memoryProvider();
  const other = memoryProvider();
  const x = device(provider, Array.from({ length: 6 }, (_, i) => note('n' + i, 'N' + i)), 1);
  const tab = new SyncEngine({ backend: x.backend, provider: other, account: 'google:2', locks: null, quiet: 0, setTimer: () => ({}), clearTimer: () => {} });
  const readSync = x.backend.readSync;
  let switched = false;
  x.backend.readSync = async (ids, query) => {
    const read = await readSync(ids, query);
    // The read has its answer; before it arrives, the other tab connects another account and says so.
    if (!switched && query?.records?.includes('state') && (await cloudOf(provider).names()).length === 0 && query.pendingNotes === false && !query.keys) {
      switched = true;
      await tab.disconnect();
      await tab.connect();
      x.engine.start();
    }
    return read;
  };
  await x.engine.connect();
  x.backend.readSync = readSync;
  assert.ok(switched);
  assert.deepEqual(await cloudOf(provider).names(), [], 'nothing went to the old account');
});
