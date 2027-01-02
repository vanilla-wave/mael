// Joining packages the pages here into several packets of about `portion` bytes, made in memory with a pause
// after each, parents before their children; then one storage commit, as one packet was. Pages the replica
// holds go together in the first packet. Whatever the number of packets, own pages meet the cloud's as
// concurrent versions, and the notes, copies and ids are those of one packet. Other commits are one packet.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { memoryBackend, openStoreWith, type Note, type SyncCommit } from '../src/core';
import { SyncEngine, boundAccount } from '../src/sync/engine';
import { Replica, parsePacket, type Packet } from '../src/sync/merge';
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
function device(provider: CloudProvider, notes: Note[], portion?: number, snapshotEvery?: number, pause?: () => Promise<void>) {
  const backend = memoryBackend({ notes: notes.map((n) => [n.id, JSON.stringify(n)]), initialized: true });
  const make = () => new SyncEngine({
    backend, provider, account: 'google:1', locks: null, seed: SEED, earlier: {}, portion, quiet: 0, snapshotEvery,
    setTimer: () => ({}), clearTimer: () => {}, ...(pause ? { pause } : {}),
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

test('a second device takes in every packet of a large first connection in the commit that joins, and ends the same', async () => {
  const provider = memoryProvider();
  // Children sort before their parents in id order.
  const pages = Array.from({ length: 30 }, (_, i) => note('p' + String(i).padStart(2, '0'), 'Страница ' + i, i < 29 ? 'p' + String(i + 1).padStart(2, '0') : null, 'т'.repeat(400)));
  const x = device(provider, pages, 2000);
  await x.engine.connect();
  await settle(provider, [x]);
  const sent = (await packets(provider)).length;
  assert.ok(sent >= 10, 'in packets: ' + sent);
  const y = device(provider, [], 2000);
  const seen: Array<Record<string, Note>> = [];
  const commit = y.backend.commitSync;
  y.backend.commitSync = async (c: SyncCommit) => {
    await commit(c);
    seen.push(shown(y));
  };
  await y.engine.connect();
  for (const notes of seen) assert.deepEqual(notes, shown(x));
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

test('a disconnect after a first upload that was cut leaves nothing', async () => {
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

test('an edit typed while the packets are made travels, makes no copy, and only the pages changed are packed again', async () => {
  const provider = memoryProvider();
  const x = device(provider, xNotes);
  await x.engine.connect();
  await settle(provider, [x]);
  let pauses = 0;
  const y = device(provider, yNotes, 1, undefined, async () => {
    // After a packet or two: an edit of a page packed already, and one of a page not packed yet.
    if (++pauses === 2) await write(y, [note('c1', 'Петля 1 правка', 'c2'), note('yz', 'Корень Y правка')]);
  });
  await withIds('bbbb', () => y.engine.connect());
  await settle(provider, [x, y]);
  const titles = Object.values(shown(x)).map((n) => n.title);
  assert.ok(titles.includes('Петля 1 правка') && titles.includes('Корень Y правка'));
  assert.ok(!titles.includes('Корень Y') && !titles.includes('Петля 1'), 'no copy of the text replaced');
  assert.deepEqual(shown(x), shown(y));
  // A packet per page (a portion is one byte here), then packets of the two pages changed meanwhile alone.
  const mine = (await packets(provider)).filter((p) => p.device.startsWith('bbbb') && p.pages.some((c) => !('root' in c) || !c.note.conflictOf));
  const ids = mine.flatMap((p) => [...new Set(p.pages.map((c) => c.id))]);
  assert.deepEqual(ids.filter((id, i) => ids.indexOf(id) !== i).sort(), ['c1', 'yz'], 'packed again: ' + ids.join());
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

test('a crash, a stop or another tab at any commit of a join ends as a join that was not cut', async () => {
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

test('a page that was not valid, saved again while the packets are made, meets the cloud as a conflict', async () => {
  const provider = memoryProvider();
  const x = device(provider, [note('a', 'Remote')]);
  await withIds('aaaa', () => x.engine.connect());
  let pauses = 0;
  const y = device(provider, [{ ...note('a', 'Invalid'), title: null as unknown as string }, note('b', 'B', null, 'x'.repeat(5000)), note('c', 'C')], 3000, undefined, async () => {
    if (++pauses === 1) await write(y, [note('a', 'Repaired')]);
  });
  await withIds('bbbb', () => y.engine.connect());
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

test('a join whose commit fails leaves nothing, and one whose answer is lost is connected, as on main', async () => {
  for (const lost of [false, true]) {
    const provider = memoryProvider();
    const y = device(provider, ['a', 'b', 'c'].map((i) => note('y' + i, 'Y' + i)), 1);
    const commit = y.backend.commitSync;
    let commits = 0;
    y.backend.commitSync = async (c: SyncCommit) => {
      if (++commits > 1) return commit(c);
      if (lost) await commit(c);
      throw new Error('Storage full');
    };
    await assert.rejects(y.engine.connect(), /Storage full/);
    assert.equal(boundAccount(await y.backend.readSync()), lost ? 'google:1' : null);
    assert.deepEqual(await cloudOf(provider).names(), []);
    if (lost) y.engine.start();
    else await y.engine.connect();
    await settle(provider, [y]);
    assert.equal((await packets(provider)).length, 3, lost ? 'lost answer' : 'failed');
    const z = device(provider, []);
    await z.engine.connect();
    await settle(provider, [y, z]);
    assert.deepEqual(shown(z), shown(y));
  }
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

test('a save at every pause while the packets are made: the join ends, nothing lost, no copy', async () => {
  const provider = memoryProvider();
  let typed = 0;
  const pages = Array.from({ length: 12 }, (_, i) => note('t' + String(i).padStart(2, '0'), 'T' + i));
  const y = device(provider, pages, 1, undefined, async () => {
    // Someone types in one page all the time: a save between any two packets.
    typed++;
    await write(y, [note('t05', 'Typed ' + typed)]);
  });
  await y.engine.connect();
  await settle(provider, [y]);
  assert.ok(typed > 5, 'saves: ' + typed);
  const z = device(provider, []);
  await z.engine.connect();
  await settle(provider, [y, z]);
  assert.equal(shown(z).t05.title, JSON.parse(y.backend.data.notes.get('t05') as string).title);
  assert.equal(Object.keys(shown(z)).length, 12, 'no copy');
  assert.deepEqual(shown(z), shown(y));
});

/**
 * After every prefix of `own`, read in order by a reader that holds `before`: pages whose parent is in the
 * notebook `parents` but not there yet. A loop of parents has no order: its pages are left out.
 */
function orphans(before: readonly Packet[], own: readonly Packet[], parents: Map<string, string | null>) {
  const looped = (id: string) => {
    const seen = new Set<string>();
    for (let cur: string | null | undefined = id; cur != null && parents.has(cur); cur = parents.get(cur)) {
      if (seen.has(cur)) return cur === id || seen.has(id);
      seen.add(cur);
    }
    return false;
  };
  const reader = Replica.create('reader');
  reader.receive([...before]);
  const found: string[] = [];
  for (const p of [...own].sort((a, b) => a.seq - b.seq)) {
    reader.receive([p]);
    const notes = reader.materialize();
    for (const n of Object.values(notes)) {
      // The parent the page names as the reader holds it, a page of the notebook not there yet.
      const parent = n.parentId;
      if (parent && parents.has(parent) && !notes[parent] && !looped(n.id)) found.push(`${n.id} before ${parent} (packet ${p.seq})`);
    }
  }
  return found;
}

test('every prefix of a large first connection is a closed tree: no page comes before its parent', async () => {
  for (let seed = 1; seed <= 30; seed++) {
    const r = numbers(seed);
    const ids = Array.from({ length: 25 }, (_, i) => 'q' + String(i).padStart(2, '0'));
    // Parents anywhere in id order, some missing, a loop now and then.
    const tree = ids.map((id) => note(id, id, r.next() < 0.75 ? r.pick([...ids, 'gone']) : null, 'т'.repeat(Math.floor(r.next() * 300))));
    for (const n of tree) if (n.parentId === n.id) n.parentId = null;
    const provider = memoryProvider();
    const x = device(provider, tree, 1 + Math.floor(r.next() * 600));
    await x.engine.connect();
    await settle(provider, [x]);
    const first = await packets(provider);
    const parents = new Map<string, string | null>(tree.map((n) => [n.id, n.parentId]));
    assert.deepEqual(orphans([], first, parents), [], `seed ${seed}: first connection`);
  }
});

test('a device that joins in the middle of a first upload shows no page without its parent, and a page edited there keeps its place', async () => {
  const provider = memoryProvider();
  const create = provider.create;
  let made = 0;
  let open = false;
  provider.create = async (name, data, signal) => {
    if (!open && name.startsWith('p.') && ++made > 2) throw new CloudError('offline', 'Line cut');
    return create(name, data, signal);
  };
  const x = device(provider, [note('a1', 'Лист', 'z'), note('a2', 'Второй лист', 'z'), note('m', 'Другая'), note('z', 'Ветка')], 1);
  await x.engine.connect().catch(() => {});
  const backend = memoryBackend();
  const store = await openStoreWith({ notes: {}, selectedId: null, expanded: [] }, backend, { saveDelay: 1e9 });
  await store.flush();
  const engine = new SyncEngine({ backend, provider, account: 'google:1', locks: null, seed: {}, earlier: {}, portion: 1, quiet: 0, setTimer: () => ({}), clearTimer: () => {} });
  await engine.connect();
  await engine.sync();
  for (const n of Object.values(store.getSnapshot().notes)) assert.ok(n.parentId === null || store.getSnapshot().notes[n.parentId], `${n.id} without its parent`);
  open = true;
  for (let i = 0; i < 4; i++) {
    await x.engine.sync();
    await engine.sync();
  }
  if (store.getSnapshot().notes.a1) store.update('a1', { title: 'Лист, правка' });
  await store.flush();
  engine.edited();
  for (let i = 0; i < 4; i++) {
    await engine.sync();
    await x.engine.sync();
  }
  assert.equal(JSON.parse(x.backend.data.notes.get('a1') as string).parentId, 'z');
  assert.equal(JSON.parse(backend.data.notes.get('a1') as string).parentId, 'z');
});

test('two devices that edited the same pages offline make the same copies whatever the size of a packet', async () => {
  const ends = [];
  for (const portion of [1, 1e9]) {
    const provider = memoryProvider();
    const ids = Array.from({ length: 20 }, (_, i) => 'r' + String(i).padStart(2, '0'));
    const x = device(provider, ids.map((id) => note(id, 'Old')), portion);
    await withIds('aaaa', () => x.engine.connect());
    const w = device(provider, [], portion);
    await withIds('bbbb', () => w.engine.connect());
    await settle(provider, [x, w]);
    for (let i = 0; i < 6; i++) {
      await write(x, [note(ids[i * 3], 'X ' + i)]);
      await write(w, [note(ids[i * 3], 'W ' + i)]);
      await write(w, [note(ids[i * 3 + 1], 'W only ' + i)]);
    }
    await settle(provider, [x, w]);
    await x.engine.disconnect();
    await withIds('cccc', () => x.engine.connect());
    const z = device(provider, [], portion);
    await withIds('dddd', () => z.engine.connect());
    await settle(provider, [x, w, z]);
    assert.deepEqual(shown(x), shown(z));
    assert.deepEqual(shown(w), shown(z));
    ends.push(JSON.stringify(shown(z)).replace(/(~[A-Za-z0-9_-]+)\.\d+/g, '$1'));
  }
  // The same, up to the number of the own packet that lost in a copy's id.
  assert.equal(ends[0], ends[1]);
  assert.equal(ends[1].split('"conflictOf"').length - 1, 6);
});

test('a save while the packets are made, joining from a snapshot or not, ends as the same save made before connecting', async () => {
  for (const snapshot of [false, true]) {
    const ends: string[] = [];
    for (const during of [false, true]) {
      const provider = memoryProvider();
      const x = device(provider, xNotes, 1, snapshot ? 2 : undefined);
      await withIds('aaaa', () => x.engine.connect());
      await settle(provider, [x]);
      let pauses = 0;
      const edit = [note('s1', 'Общая Y, правка'), note('yz', 'Корень Y, правка')];
      const y = device(provider, yNotes, 1, undefined, async () => {
        if (during && ++pauses === 3) await write(y, edit);
      });
      if (!during) await write(y, edit);
      await withIds('bbbb', () => y.engine.connect());
      if (during) assert.ok(pauses >= 3, 'saved while packing');
      await settle(provider, [x, y]);
      assert.deepEqual(shown(x), shown(y));
      ends.push(JSON.stringify(shown(y)).replace(/(~[A-Za-z0-9_-]+)\.\d+/g, '$1'));
    }
    assert.equal(ends[1], ends[0], snapshot ? 'from a snapshot' : 'from packets');
  }
});

test('two moves of pages the replica holds, and a large page beside them, typed while a join packs: the moves hold', async () => {
  for (const big of [true, false]) {
    const page = (id: string, parentId: string | null, n = 10) => ({ ...note(id, id, parentId), blocks: [{ ...base.blocks[0], id: 'b-' + id, text: 'x'.repeat(n) }] });
    const notes: Record<string, Note> = { a: page('a', null), z: page('z', 'a'), u: page('u', 'z'), m: page('m', null) };
    for (let i = 0; i < 700; i++) notes['n' + i] = page('n' + i, null, 3000);
    const backend = memoryBackend();
    const store = await openStoreWith({ notes, selectedId: null, expanded: [] }, backend, { saveDelay: 1e9 });
    await store.flush();
    const provider = memoryProvider();
    const engine = new SyncEngine({ backend, provider, account: 'google:1', locks: null, seed: {}, earlier: {}, setTimer: () => ({}), clearTimer: () => {} });
    const commit = backend.commitSync;
    let once = true;
    backend.commitSync = async (c: SyncCommit) => {
      if (once) {
        // Before the first commit lands: z out of a, a under u (which is in z), and maybe a page over 1 MB.
        once = false;
        store.move('z', null);
        store.move('a', 'u');
        if (big) store.update('m', { blocks: [{ ...base.blocks[0], id: 'big', text: 'y'.repeat(1_100_000) }] });
        await store.flush();
      }
      return commit(c);
    };
    await engine.connect();
    for (let i = 0; i < 4; i++) await engine.sync();
    const parent = (id: string) => (JSON.parse(backend.data.notes.get(id) as string) as Note).parentId;
    assert.equal(engine.status().state, 'synced');
    assert.deepEqual({ z: parent('z'), a: parent('a'), u: parent('u') }, { z: null, a: 'u', u: 'z' }, big ? 'with a large page' : 'alone');
  }
});

test('a join with a page whose parent is named like a built-in property sends every page', async () => {
  for (const parentId of ['toString', '__proto__', 'constructor']) {
    const provider = memoryProvider();
    let pauses = 0;
    const x = device(provider, [note('a', 'A'), note('b', 'B'), note('c', 'C')], 1, undefined, async () => {
      // Saved while the packets are made: the pages it holds are packed again, and their parents looked up.
      if (++pauses === 2) await write(x, [{ ...note('a', 'A'), parentId }, note('b', 'B ' + parentId)]);
    });
    await x.engine.connect();
    assert.ok(pauses >= 2, 'saved while packing');
    for (let i = 0; i < 4; i++) await x.engine.sync();
    // A parent that is no page id: the page is not a valid one, named as such, and the rest goes on.
    const status = x.engine.status();
    assert.ok(status.state === 'damaged' && status.page === 'a', parentId + ': ' + JSON.stringify(status));
    const z = device(provider, []);
    await z.engine.connect();
    for (let i = 0; i < 4; i++) await z.engine.sync();
    assert.equal(shown(z).b.title, 'B ' + parentId);
  }
});

test('a page there already, moved under a new page while a join packs, goes in the first new packet with its parent', async () => {
  const provider = memoryProvider();
  let pauses = 0;
  const pages = ['p1', 'p2', 'p3', 'p4', 'p5'].map((id) => note(id, id));
  const x = device(provider, pages, 1, undefined, async () => {
    // p1 is packed already; its new parent is a new page whose id sorts last.
    if (++pauses === 2) await write(x, [note('zz', 'New parent'), note('p1', 'p1', 'zz')]);
  });
  await x.engine.connect();
  await settle(provider, [x]);
  const parents = new Map<string, string | null>([...pages.map((n) => [n.id, n.parentId] as [string, string | null]), ['zz', null], ['p1', 'zz']]);
  assert.deepEqual(orphans([], await packets(provider), parents), []);
  assert.equal(shown(x).p1.parentId, 'zz');
});

test('a stored page whose id is "__proto__" is reported and stays pending, after the first connection and after a restart', async () => {
  const provider = memoryProvider();
  const x = device(provider, [note('a', 'A'), note('b', 'B')]);
  x.backend.data.notes.set('__proto__', JSON.stringify(note('__proto__', 'Bad')));
  x.backend.data.pending.add('__proto__');
  await x.engine.connect();
  for (let i = 0; i < 3; i++) await x.engine.sync();
  const check = (when: string) => {
    assert.ok(x.backend.data.pending.has('__proto__'), when + ': still pending');
    const status = x.engine.status();
    assert.equal(status.state, 'damaged', when + ': ' + JSON.stringify(status));
    assert.equal(status.page, '__proto__');
  };
  check('after connecting');
  x.engine.stop();
  x.engine = x.make();
  x.engine.start();
  for (let i = 0; i < 3; i++) await x.engine.sync();
  check('after a restart');
  const z = device(provider, []);
  await z.engine.connect();
  for (let i = 0; i < 3; i++) await z.engine.sync();
  assert.deepEqual(Object.keys(shown(z)).sort(), ['a', 'b']);
});

test('an import into a connected notebook goes in packets of about a portion, parents first', async () => {
  for (let seed = 1; seed <= 10; seed++) {
    const r = numbers(seed);
    const provider = memoryProvider();
    const portion = 1 + Math.floor(r.next() * 600);
    const x = device(provider, [note('a', 'A')], portion);
    await x.engine.connect();
    await settle(provider, [x]);
    const before = await packets(provider);
    const ids = Array.from({ length: 25 }, (_, i) => 'q' + String(i).padStart(2, '0'));
    const tree = ids.map((id) => note(id, id, r.next() < 0.75 ? r.pick([...ids, 'a', 'gone']) : null, 'т'.repeat(Math.floor(r.next() * 300))));
    for (const n of tree) if (n.parentId === n.id) n.parentId = null;
    // One write, as an import makes: nothing touched lately, everything in portions.
    await write(x, tree);
    await settle(provider, [x]);
    const after = (await packets(provider)).filter((p) => !before.some((b) => b.device === p.device && b.seq === p.seq));
    assert.ok(after.length > 1, `seed ${seed}: in packets: ${after.length}`);
    // A packet of more than one page holds about a portion at most: the pages' stored size.
    const sizeOf = new Map(tree.map((n) => [n.id, new TextEncoder().encode(JSON.stringify(n)).length]));
    for (const p of after) if (p.pages.length > 1) assert.ok(p.pages.reduce((sum, c) => sum + (sizeOf.get(c.id) ?? 0), 0) <= portion, `seed ${seed}: packet ${p.seq} over ${portion}`);
    assert.deepEqual(new Set(after.flatMap((p) => p.pages.map((c) => c.id))), new Set(ids), `seed ${seed}: every page sent`);
    // Parents before their children: after every prefix, no page of the import without its parent.
    const parents = new Map<string, string | null>([['a', null], ...tree.map((n): [string, string | null] => [n.id, n.parentId])]);
    assert.deepEqual(orphans(before, after, parents), [], `seed ${seed}: parents first`);
  }
  // At the usual portion the same import goes in one packet: packets are about a portion, not a page each.
  const provider = memoryProvider();
  const x = device(provider, [note('a', 'A')]);
  await x.engine.connect();
  await settle(provider, [x]);
  const before = await packets(provider);
  await write(x, Array.from({ length: 25 }, (_, i) => note('q' + String(i).padStart(2, '0'), 'q' + i, null, 'т'.repeat(200))));
  await settle(provider, [x]);
  assert.equal((await packets(provider)).filter((p) => !before.some((b) => b.device === p.device && b.seq === p.seq)).length, 1);
});

test('a letter typed at every attempt of storing an import, also with a listed file that cannot be read: everything is sent, and every page stays where it was put', async () => {
  for (let seed = 1; seed <= 24; seed++) {
    const r = numbers(seed);
    const open = seed % 4 < 2;
    const provider = memoryProvider();
    // A file no device can read: every page might be held by someone, so none goes on top of its earlier version.
    if (open) await provider.create('p.unreadable0000.1.json', new TextEncoder().encode('{'));
    const ids = Array.from({ length: 25 }, (_, i) => 'q' + String(i).padStart(2, '0'));
    const tree = ids.map((id) => note(id, id, r.next() < 0.8 ? r.pick([...ids, 'a', 'gone']) : null, 'т'.repeat(Math.floor(r.next() * 300))));
    for (const n of tree) if (n.parentId === n.id) n.parentId = null;
    const typed = r.pick(ids);
    let letters = 0;
    let on = true;
    const type = async () => {
      if (!on || letters >= 3) return;
      const n = tree.find((t) => t.id === typed)!;
      await write(x, [{ ...n, blocks: [{ ...n.blocks[0], text: n.blocks[0].text + 'а'.repeat(++letters) }] }]);
    };
    const x = device(provider, [note('a', 'A')], 1 + Math.floor(r.next() * 900));
    await x.engine.connect();
    await x.engine.sync();
    // One write, as an import makes.
    await write(x, tree);
    const before = await packets(provider);
    if (r.next() < 0.5) await type();
    // A letter after every read that returns notes.
    const read = x.backend.readSync.bind(x.backend);
    x.backend.readSync = async (...args) => {
      const got = await read(...args);
      if (got.notes.length) await type();
      return got;
    };
    await x.engine.sync();
    on = false;
    for (let i = 0; i < 3; i++) await x.engine.sync();
    const after = (await packets(provider)).filter((p) => !before.some((b) => b.device === p.device && b.seq === p.seq));
    assert.ok(letters >= 1, `seed ${seed}: typed`);
    const parents = new Map<string, string | null>([['a', null] as [string, null], ...tree.map((n): [string, string | null] => [n.id, n.parentId])]);
    // A loop of parents as written has no place to keep: its pages are left out.
    const looped = (id: string) => {
      const seen = new Set<string>();
      for (let cur: string | null | undefined = id; cur != null && parents.has(cur); cur = parents.get(cur)) {
        if (seen.has(cur)) return true;
        seen.add(cur);
      }
      return false;
    };
    for (const [id, parent] of parents) if (shown(x)[id] && !looped(id)) assert.equal(shown(x)[id].parentId, parent, `seed ${seed}${open ? ', a file unread' : ''}: ${id}`);
    assert.deepEqual(x.backend.data.pending.size, 0, `seed ${seed}: everything stored`);
    // The page typed in holds its text with every letter typed, here and in what went up.
    const typedText = tree.find((t) => t.id === typed)!.blocks[0].text + 'а'.repeat(letters);
    assert.equal(shown(x)[typed].blocks[0].text, typedText, `seed ${seed}: the letters here`);
    // Sent: the last version of every page in the packets that went up is the page as it is here, the letters too.
    const sent = new Map<string, Note>();
    for (const p of [...after].sort((a, b) => a.seq - b.seq)) for (const c of p.pages) if ('note' in c) sent.set(c.id, c.note);
    for (const n of tree) {
      const here = shown(x)[n.id];
      assert.ok(sent.has(n.id), `seed ${seed}: ${n.id} sent`);
      assert.equal(sent.get(n.id)!.blocks[0].text, n.id === typed ? typedText : here.blocks[0].text, `seed ${seed}: ${n.id} as it is here`);
      if (!looped(n.id)) assert.equal(sent.get(n.id)!.parentId, here.parentId, `seed ${seed}: ${n.id} where it is here`);
    }
  }
});

/**
 * X and Y share page p. Y writes new pages under p in one write, as an import does, and an edit of p: in the
 * same write (`split` false: one packet, as on main), or as a save of its own with small portions (`split`: p
 * goes last, and the new pages under it with it, so it is one packet all the same). An upload of Y's is cut after
 * its first packet; X, which purged or moved p meanwhile, reads that much, then the rest. What X and Y end with,
 * and Y's packets.
 */
async function sharedLast(split: boolean, how: 'purge' | 'move') {
  return withIds('dddd', async () => {
    const provider = memoryProvider();
    const x = device(provider, [note('p', 'P'), note('q', 'Q')]);
    await withIds('aaaa', () => x.engine.connect());
    await settle(provider, [x]);
    const y = device(provider, [], split ? 600 : 1e9);
    await withIds('bbbb', () => y.engine.connect());
    await settle(provider, [x, y]);
    const kids = Array.from({ length: 12 }, (_, i) => note('n' + String(i).padStart(2, '0'), 'Новая ' + i, i < 3 ? 'p' : 'n00', 'т'.repeat(200)));
    const edit = note('p', 'P, правка Y');
    if (split) {
      await write(y, kids);
      await write(y, [edit]);
    } else await write(y, [...kids, edit]);
    if (how === 'purge') await write(x, [], ['p']);
    else await write(x, [note('p', 'P', 'q')]);
    const create = provider.create;
    let made = 0;
    provider.create = async (name, data, signal) => {
      if (name.startsWith('p.bbbb') && ++made > 1) throw new CloudError('offline', 'Line cut');
      return create(name, data, signal);
    };
    await y.engine.sync();
    await x.engine.sync();
    provider.create = create;
    await settle(provider, [x, y]);
    // A copy is named after the own packet that lost: its number is taken out inside the notes as well.
    const plain = (d: Device) => JSON.parse(JSON.stringify(shown(d)).replace(/~([A-Za-z0-9_-]+)\.\d+/g, '~$1'));
    return { x: plain(x), y: plain(y), own: (await packets(provider)).filter((p) => p.device.startsWith('bbbb') && p.pages.some((c) => c.id === 'p')) };
  });
}

test('a page the cloud holds, typed in after new pages were written under it, goes in one packet with them and ends where one packet puts it, when another device purged or moved it meanwhile', async () => {
  for (const how of ['purge', 'move'] as const) {
    const once = await sharedLast(false, how);
    const apart = await sharedLast(true, how);
    assert.deepEqual(once.x, once.y, how);
    assert.deepEqual(apart.x, apart.y, how);
    assert.deepEqual(apart.x, once.x, how);
    assert.deepEqual(apart.own.map((p) => p.pages.map((c) => c.id).sort()), [[...Array.from({ length: 12 }, (_, i) => 'n' + String(i).padStart(2, '0')), 'p']], how);
  }
});

// An outcome test: where the pages end. It holds without this PR's rules for the last packet as well.
test('random histories of paired moves of pages the replica holds, with new pages and saves beside them: every move holds, here and there', async () => {
  for (let seed = 1; seed <= 40; seed++) {
    const r = numbers(seed);
    const provider = memoryProvider();
    const ids = Array.from({ length: 12 }, (_, i) => 'q' + String(i).padStart(2, '0'));
    // Parents among the pages made before: a tree.
    const cur = new Map(ids.map((id, i) => [id, note(id, id, i && r.next() < 0.7 ? r.pick(ids.slice(0, i)) : null, 'т'.repeat(Math.floor(r.next() * 300)))]));
    const y = device(provider, [...cur.values()], 300 + Math.floor(r.next() * 1500));
    const x = device(provider, []);
    await y.engine.connect();
    await x.engine.connect();
    await settle(provider, [x, y]);
    const put = async (id: string, change: Partial<Note>) => {
      cur.set(id, { ...cur.get(id)!, ...change });
      await write(y, [cur.get(id)!]);
    };
    const moved: string[] = [];
    for (let k = 0, pairs = 1 + Math.floor(r.next() * 3); k < pairs; k++) {
      // A page and one under it swap places, in two writes: the inner one out, the outer one under it.
      const inner = r.pick(ids.filter((id) => cur.get(id)!.parentId !== null && ids.includes(cur.get(id)!.parentId!)));
      if (!inner) break;
      const outer = cur.get(inner)!.parentId!;
      await put(inner, { parentId: cur.get(outer)!.parentId });
      await put(outer, { parentId: inner });
      moved.push(inner, outer);
    }
    if (r.next() < 0.5) {
      const fresh = Array.from({ length: 6 }, (_, i) => note('n' + i, 'Новая ' + i, r.pick(ids), 'т'.repeat(200)));
      for (const n of fresh) cur.set(n.id, n);
      await write(y, fresh);
    }
    for (let i = 0, saves = Math.floor(r.next() * 40); i < saves; i++) {
      const id = r.pick(ids);
      await put(id, { title: cur.get(id)!.title + '.' });
    }
    for (let i = 0, saves = 1 + Math.floor(r.next() * 3); i < saves && moved.length; i++) {
      const id = r.pick(moved);
      await put(id, { title: cur.get(id)!.title + '!' });
    }
    const parents = Object.fromEntries([...cur].map(([id, n]) => [id, n.parentId]));
    await settle(provider, [y, x]);
    const of = (d: Device) => Object.fromEntries(Object.entries(shown(d)).map(([id, n]) => [id, n.parentId]));
    assert.deepEqual(of(y), parents, `seed ${seed}: here`);
    assert.deepEqual(of(x), parents, `seed ${seed}: there`);
  }
});

// Where the page ends is an outcome that holds without this PR's rules too; that it shows only with its parent is the closure.
test('a new page under a page another device made, then typing in that page: a device catching up in batches shows the new page only with its parent, and an edit there keeps it where it was put', async () => {
  const provider = memoryProvider();
  const open = (d: Device) => openStoreWith({ notes: {}, selectedId: null, expanded: [] }, d.backend, { saveDelay: 1e6 });
  const z = device(provider, []);
  await z.engine.connect();
  const seen = await open(z);
  const x = device(provider, []);
  await x.engine.connect();
  const sx = await open(x);
  // More packets before the parent's than one batch reads: a device catching up reads the parent late.
  for (let i = 0; i < 104; i++) {
    sx.update(sx.create(null), { title: 'Страница ' + i });
    await sx.flush();
    await x.engine.sync();
  }
  const parent = sx.create(null);
  sx.update(parent, { title: 'Родитель' });
  await sx.flush();
  await x.engine.sync();
  const y = device(provider, []);
  await y.engine.connect();
  await settle(provider, [x, y]);
  const sy = await open(y);
  const kid = sy.create(null);
  sy.update(kid, { title: 'Новая' });
  sy.move(kid, parent);
  await sy.flush();
  // More saves in the parent than the log holds: the new page's write leaves it, the parent counts as touched lately.
  for (let i = 0; i < 33; i++) {
    sy.update(parent, { title: 'Родитель ' + i });
    await sy.flush();
  }
  await y.engine.sync();
  // Z catches up and edits the new page as soon as it shows: it goes in one packet with the parent's change, which
  // waits for the packet that made the parent.
  let edited = false;
  for (let i = 0; i < 4 && !edited; i++) {
    await z.engine.sync();
    if (seen.getSnapshot().notes[kid]) {
      assert.ok(seen.getSnapshot().notes[parent], 'shown with its parent');
      seen.update(kid, { title: 'Новая, правка Z' });
      edited = true;
    }
  }
  await z.engine.sync();
  await seen.flush();
  assert.ok(edited);
  await settle(provider, [x, y, z]);
  for (const d of [x, y, z]) assert.equal(shown(d)[kid].parentId, parent);
});
