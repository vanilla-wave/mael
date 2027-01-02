// Connecting gets through while a person types. The commit of a join holds the revision of the whole notebook;
// a repeated attempt now reads only the notes written since the attempt before, and works out again what it
// writes only for the pages the packet on top or the cloud's part touched, now or at the attempt before. Its
// result does not change: the same saves at the same points give the same packets, notes and records as a join
// that reads every note at every attempt, as main does (a read whose `since` is dropped is one).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { StaleWrite, memoryBackend, type Note, type SyncCommit, type SyncRead } from '../src/core';
import { SyncEngine } from '../src/sync/engine';
import { Replica } from '../src/sync/merge';
import { wireVersion } from '../src/sync/merge-format';
import { memoryProvider, type CloudProvider } from '../src/sync/provider';
import { notes as seedNotes } from './sync-seed';

const base = seedNotes(1).weekly;
const note = (id: string, title: string, parentId: string | null = null, text = title): Note => ({
  ...base, id, title, parentId, order: 0, deletedAt: null, blocks: [{ ...base.blocks[0], id: 'b-' + id, text }],
});
/** Pages shipped to every device, for the example pages of these tests. */
const SEED: Record<string, Note> = { e1: note('e1', 'Пример 1'), e2: note('e2', 'Пример 2', 'e1') };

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

type Backend = ReturnType<typeof memoryBackend>;
type Device = ReturnType<typeof device>;
function device(provider: CloudProvider, notes: Array<Note | [string, unknown]>, portion?: number, pause?: () => Promise<void>) {
  const backend = memoryBackend({ notes: notes.map((n) => (Array.isArray(n) ? n : [n.id, JSON.stringify(n)])), initialized: true });
  const engine = new SyncEngine({
    backend, provider, account: 'google:1', locks: null, seed: SEED, earlier: {}, portion, quiet: 0, now: () => 1e12,
    setTimer: () => ({}), clearTimer: () => {}, ...(pause ? { pause } : {}),
  });
  return { backend, engine };
}

let revisions = 0;
const save = (backend: Backend, put: Array<Note | [string, unknown]>, remove: string[] = []) =>
  backend.write({ put: put.map((n) => (Array.isArray(n) ? n : [n.id, JSON.stringify(n)])) as Array<[string, string]>, remove, nextRevision: 'w' + ++revisions });
const stored = (backend: Backend, id: string) => {
  const raw = backend.data.notes.get(id);
  return raw === undefined ? undefined : (JSON.parse(raw as string) as Note);
};

/** The files in the cloud, by name, with their bytes. */
async function files(provider: CloudProvider) {
  const out: Array<[string, string]> = [];
  for (let cursor: string | null = null; ;) {
    const page = await provider.changes(cursor);
    for (const f of page.files) out.push([f.name, new TextDecoder().decode(await provider.read(f.id))]);
    cursor = page.cursor;
    if (!page.more) return out.sort(([a], [b]) => (a < b ? -1 : 1));
  }
}

/** Exchanges until every device shows "synced" and a whole round adds nothing to the cloud. */
async function settle(provider: CloudProvider, devices: Device[]) {
  for (let i = 0, before = -1; i < 50; i++) {
    for (const d of devices) await d.engine.sync();
    const now = (await files(provider)).length;
    if (now === before && devices.every((d) => d.engine.status().state === 'synced')) return;
    before = now;
  }
  assert.fail('never settled: ' + devices.map((d) => d.engine.status().state).join(', '));
}

/**
 * What the join stored is what the merge shows: every page's record as the replica holds it, and every note
 * as it shows it, but those that are not valid pages (they stay as stored, and pending).
 */
function asTheMergeShows(d: Device) {
  const replica = d.engine['replica'] as Replica;
  const state = JSON.parse(d.backend.data.records.get('state')!) as { rejected: string[] };
  const pages = new Map(replica.snapshot().pages);
  const records = new Map([...d.backend.data.records].filter(([key]) => key.startsWith('page:')).map(([key, value]) => [key.slice(5), value]));
  assert.deepEqual([...records.keys()].sort(), [...pages.keys()].sort(), 'a record for every page');
  for (const [id, versions] of pages) assert.equal(records.get(id), JSON.stringify(versions.map(wireVersion)), 'the record of ' + id);
  for (const id of new Set([...d.backend.data.notes.keys(), ...pages.keys()])) {
    if (state.rejected.includes(id) || d.backend.data.pending.has(id)) continue;
    assert.deepEqual(stored(d.backend, id), replica.note(id), 'the note of ' + id);
  }
}

type Scene = {
  /** The notes of a device that connected first. */
  cloud: Note[];
  here: Array<Note | [string, unknown]>;
  /** Saves made before each commit of the join, the first one included: each makes it stale. */
  saves: Array<(backend: Backend) => Promise<unknown>>;
  portion?: number;
  purged?: string[];
};

/**
 * Joins `scene.here` with the saves of the scene; with `log` false, every read of the join ignores its
 * `since`, as a read of main's join does. Returns what the join stored, what went up, and its reads.
 */
async function join(scene: Scene, log = true) {
  const provider = memoryProvider();
  const x = device(provider, scene.cloud);
  await withIds('aaaa', () => x.engine.connect());
  await settle(provider, [x]);
  const y = device(provider, scene.here, scene.portion);
  for (const id of scene.purged ?? []) y.backend.data.pending.add(id);
  const reads: Array<{ all: boolean; since: boolean; notes: number }> = [];
  const read = y.backend.readSync.bind(y.backend);
  y.backend.readSync = async (ids, query) => {
    const got = await read(ids, log || !query ? query : { ...query, since: undefined });
    if (!y.backend.data.records.has('state') && query?.keys?.[0] === '*') reads.push({ all: ids === 'all', since: !!query.since, notes: got.notes.length });
    return got;
  };
  let commits = 0;
  let stale = 0;
  const commit = y.backend.commitSync.bind(y.backend);
  y.backend.commitSync = async (c: SyncCommit) => {
    // A sync commit a save makes for another tab is no commit of the join.
    if (c.nextRevision.startsWith('elsewhere')) return commit(c);
    if (!y.backend.data.records.has('state')) await scene.saves[commits++]?.(y.backend);
    try {
      await commit(c);
    } catch (e) {
      if (e instanceof StaleWrite) stale++;
      throw e;
    }
  };
  await withIds('bbbb', () => y.engine.connect());
  asTheMergeShows(y);
  const data = y.backend.data;
  return {
    y, stale, reads,
    result: { notes: [...data.notes].sort(), records: [...data.records].sort(), pending: [...data.pending].sort(), files: await files(provider) },
  };
}

/** The scene joined with the log and as main does: the same result. */
async function sameAsMain(scene: Scene) {
  const main = await join(scene, false);
  const here = await join(scene, true);
  assert.deepEqual(here.result, main.result, 'the same notes, records, pending ids and cloud files as main');
  assert.equal(here.stale, main.stale);
  return here;
}

/** A letter typed at the end of a page. */
const letter = (id: string, text: string) => (b: Backend) => {
  const c = stored(b, id)!;
  return save(b, [{ ...c, blocks: [{ ...c.blocks[0], text: c.blocks[0].text + text }] }]);
};

test('connecting while someone types: a repeated attempt reads only the notes written since, works out only the pages it touches, and gets through at the second', async () => {
  const provider = memoryProvider();
  const x = device(provider, [note('s1', 'Общая X'), note('x1', 'Только X')]);
  await x.engine.connect();
  await settle(provider, [x]);
  const here = Array.from({ length: 300 }, (_, i) => note('p' + String(i).padStart(3, '0'), 'Страница ' + i, i ? 'p000' : null));
  const y = device(provider, [...here, note('s1', 'Общая Y')]);
  // A slow device: a letter is saved after every read of more than ten notes.
  const reads: number[] = [];
  let letters = 0;
  const read = y.backend.readSync.bind(y.backend);
  y.backend.readSync = async (...args) => {
    const got: SyncRead = await read(...args);
    if (!y.backend.data.records.has('state')) reads.push(got.notes.length);
    if (got.notes.length > 10 && !y.backend.data.records.has('state')) await save(y.backend, [note('p001', 'Печатаю', 'p000', 'а'.repeat(++letters))]);
    return got;
  };
  let stale = 0;
  const commit = y.backend.commitSync.bind(y.backend);
  y.backend.commitSync = async (c: SyncCommit) => {
    try {
      await commit(c);
    } catch (e) {
      if (e instanceof StaleWrite) stale++;
      throw e;
    }
  };
  // What the second attempt works out again: the pages it touches, not every page.
  const worked = { note: 0, record: 0 };
  const { note: noteOf, record: recordOf } = Replica.prototype;
  Replica.prototype.note = function (this: Replica, ...args) {
    if (stale) worked.note++;
    return noteOf.apply(this, args);
  };
  Replica.prototype.record = function (this: Replica, ...args) {
    if (stale) worked.record++;
    return recordOf.apply(this, args);
  };
  try {
    await y.engine.connect();
  } finally {
    Object.assign(Replica.prototype, { note: noteOf, record: recordOf });
  }
  assert.equal(stale, 1, 'one stale attempt');
  assert.ok(worked.note <= 10 && worked.record <= 10, 'of 303 pages the second attempt worked out ' + JSON.stringify(worked));
  assert.equal(letters, 1);
  assert.deepEqual(reads.slice(-1), [1], 'the second attempt read the page typed in alone');
  assert.equal(stored(y.backend, 'p001')?.blocks[0].text, 'а');
  assert.equal(y.backend.data.pending.size, 0);
  await settle(provider, [x, y]);
  assert.equal(stored(x.backend, 'p001')?.blocks[0].text, 'а', 'what was typed went up');
  assert.equal(x.backend.data.notes.size, 303, 'every page, and a copy of the page both had');
});

test('a gap in the log between two attempts (a write of many pages): the attempt reads every note, as main does', async () => {
  const many = Array.from({ length: 70 }, (_, i) => note('i' + String(i).padStart(2, '0'), 'Импорт ' + i, i ? 'i00' : 'y1'));
  const here = await sameAsMain({
    cloud: [note('s1', 'Общая X')],
    here: [note('y1', 'Своя'), note('y2', 'Вторая', 'y1'), note('s1', 'Общая Y')],
    saves: [letter('y2', 'а'), (b) => save(b, many), letter('y2', 'б')],
  });
  assert.deepEqual(here.reads.map((r) => (r.all ? 'all' : r.since ? 'since' : 'some')), ['all', 'since', 'since', 'all', 'since'], 'after the gap, every note');
  assert.equal(here.stale, 3);
});

test('a copy the cloud made at the attempt before and not at this one is not stored', async () => {
  // The titles differ: the first attempt makes a copy of the title. Its text typed in meanwhile, the page differs in
  // both: the second makes a copy of the whole page instead.
  const here = await sameAsMain({
    cloud: [note('s1', 'Общая X', null, 'общий текст')],
    here: [note('s1', 'Общая Y', null, 'общий текст'), note('y1', 'Своя')],
    saves: [letter('s1', ' и свой')],
  });
  const copies = [...here.y.backend.data.notes.keys()].filter((id) => id.includes('~'));
  assert.equal(copies.length, 1, 'copies: ' + copies.join(', '));
  assert.ok(!copies[0].endsWith('~title'), copies[0]);
  assert.ok([...here.y.backend.data.records.keys()].every((key) => !key.endsWith('~title')), 'no record of it either');
});

test('a loop the cloud closes only at a later attempt is cut at a page packed at the first, and the cut is stored', async () => {
  // The cloud holds z under c, which it does not know; here c is under m. A move of m under z, saved during the
  // first attempt, closes m → z → c → m once the cloud's part is received: it is cut at c, the smallest id.
  const here = await sameAsMain({
    cloud: [note('z', 'Из облака', 'c')],
    here: [note('m', 'Корень'), note('c', 'Лист', 'm')],
    saves: [(b) => save(b, [note('m', 'Корень', 'z')])],
  });
  assert.equal(stored(here.y.backend, 'c')?.parentId, null, 'the cut is stored');
});

test('a loop that the packet on top closes is cut at a page that was not saved again, and the cut is stored', async () => {
  // a is under b; a save during the first attempt moves b under a: the loop is cut at a.
  const here = await sameAsMain({
    cloud: [note('x', 'Из облака')],
    here: [note('b', 'Ветка'), note('a', 'Лист', 'b')],
    saves: [(b) => save(b, [note('b', 'Ветка', 'a')])],
  });
  assert.equal(stored(here.y.backend, 'a')?.parentId, null, 'the cut is stored');
  assert.equal(stored(here.y.backend, 'b')?.parentId, 'a');
});

test('a page saved as no valid page after the first attempt wrote its cut stays as saved, and pending', async () => {
  // c1 and c2 are a loop: the first attempt cuts it at c1 and would store that. Then c1 is saved as no valid page.
  const broken = JSON.stringify({ id: 'c1', title: 7 });
  const here = await sameAsMain({
    cloud: [note('x', 'Из облака')],
    here: [note('c1', 'Петля 1', 'c2'), note('c2', 'Петля 2', 'c1')],
    saves: [(b) => save(b, [['c1', broken]])],
  });
  assert.equal(here.y.backend.data.notes.get('c1'), broken, 'as saved');
  assert.ok(here.y.backend.data.pending.has('c1'));
  assert.deepEqual(JSON.parse(here.y.backend.data.records.get('state')!).rejected, ['c1'], 'reported');
});

test('a page removed between two attempts with its mark cleared by a sync commit elsewhere is stored again, as main does', async () => {
  // Another tab connects, which clears the pending deletion of a, and disconnects: a gap in the log. The page the
  // first attempt packed is still in the replica and in the packet that goes up.
  const here = await sameAsMain({
    cloud: [note('x', 'Из облака')],
    here: [note('a', 'Своя'), note('y', 'Другая')],
    saves: [async (b) => {
      await save(b, [], ['a']);
      const r = await b.readSync([], {});
      await b.commitSync({ revision: r.revision, syncRevision: r.syncRevision, nextRevision: 'elsewhere' + revisions, clear: ['a'] });
    }],
  });
  assert.equal(stored(here.y.backend, 'a')?.title, 'Своя');
});

test('a page written back as it was packed, after a gap had it removed elsewhere, is stored as main stores it', async () => {
  // a is stored as JSON with spaces: a write of it is seen. The first attempt packs it; another tab's sync commit
  // removes it and clears its mark, so the second attempt, after the gap, would write it back; a save puts back
  // the same bytes before the third. Main writes nothing for a then, and neither does this.
  const raw = JSON.stringify(note('a', 'Своя'), null, 1);
  const here = await sameAsMain({
    cloud: [note('x', 'Из облака')],
    here: [['a', raw], note('y', 'Другая')],
    saves: [
      async (b) => {
        await save(b, [], ['a']);
        const r = await b.readSync([], {});
        await b.commitSync({ revision: r.revision, syncRevision: r.syncRevision, nextRevision: 'elsewhere' + revisions, clear: ['a'] });
      },
      (b) => save(b, [['a', raw]]),
    ],
  });
  assert.equal(here.stale, 2);
  assert.equal(here.y.backend.data.notes.get('a'), raw, 'as saved');
});

/** A small seeded random generator. */
function random(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), s | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const IDS = ['a', 'b', 'c', 'd', 'f', 'g', 'h', 'k', 'm', 'n'];

/** A notebook of the ids above, some shared with the cloud's texts, some example pages, a loop sometimes. */
function notebook(r: () => number, who: string): Note[] {
  const pick = <T>(l: T[]) => l[Math.floor(r() * l.length)];
  const out: Note[] = [];
  for (const id of IDS) if (r() < 0.6) out.push(note(id, r() < 0.3 ? 'Общая ' + id : who + ' ' + id, r() < 0.5 ? pick([...IDS, 'e1']) : null, r() < 0.3 ? 'общий' : who + 'ж'.repeat(Math.floor(r() * 300))));
  for (const n of out) if (n.parentId === n.id || (r() < 0.7 && !out.some((m) => m.id === n.parentId))) n.parentId = null;
  if (r() < 0.6) out.push({ ...SEED.e1, title: r() < 0.5 ? SEED.e1.title : who + ' пример' });
  return out;
}

/** A save a person makes: a letter, a title, a move, a trash, a purge, new pages, no valid page. */
function saving(r: () => number, who: string, n: { next: number }) {
  return async (b: Backend) => {
    const live = [...b.data.notes.keys()].filter((id) => !id.includes('~') && typeof (JSON.parse(b.data.notes.get(id) as string) as Note).title === 'string').sort();
    const pick = <T>(l: T[]) => l[Math.floor(r() * l.length)];
    const id = pick(live);
    const c = id && stored(b, id);
    const q = r();
    if (!c || q < 0.15) {
      const k = 1 + Math.floor(r() * 4);
      const made = Array.from({ length: k }, (_, i) => note('i' + n.next++, who + ' новая', i ? 'i' + (n.next - 2) : r() < 0.5 ? id ?? null : null));
      return save(b, made);
    }
    if (q < 0.5) return save(b, [{ ...c, blocks: [{ ...c.blocks[0], text: c.blocks[0].text + 'а' }] }]);
    if (q < 0.6) return save(b, [{ ...c, title: who + ' ' + n.next++ }]);
    if (q < 0.75) return save(b, [{ ...c, parentId: pick([null, ...live].filter((p) => p !== id)) }]);
    if (q < 0.85) return save(b, [{ ...c, deletedAt: c.deletedAt ? null : 5 }]);
    if (q < 0.93) return save(b, [], [id]);
    return save(b, [[id, JSON.stringify({ id, broken: n.next++ })]]);
  };
}

/** A scene of its own from `seed`, made anew for each run: the saves draw from generators of their own. */
function randomScene(seed: number): Scene {
  const r = random(seed);
  const cloud = notebook(r, 'X');
  const here = notebook(r, 'Y');
  const n = { next: 0 };
  const saves = Array.from({ length: 1 + Math.floor(r() * 6) }, (_, at) => {
    // Sometimes many pages at once between two attempts: a gap in the log.
    if (r() < 0.15) return (b: Backend) => save(b, Array.from({ length: 70 }, (_, i) => note('g' + at + '.' + i, 'Импорт', i ? 'g' + at + '.0' : null)));
    const one = saving(random(seed * 31 + at), 'Y', n);
    const k = 1 + Math.floor(r() * 3);
    return async (b: Backend) => {
      for (let i = 0; i < k; i++) await one(b);
    };
  });
  return { cloud, here, saves, portion: [1, 400, undefined][Math.floor(r() * 3)], purged: r() < 0.3 ? ['e2'] : [] };
}

test('random saves at every attempt of a join, with copies, loops, pages not valid and gaps: the result of main', async () => {
  let repeated = 0;
  for (let seed = 1; seed <= 60; seed++) {
    const main = await join(randomScene(seed), false);
    const mine = await join(randomScene(seed), true);
    assert.deepEqual(mine.result, main.result, 'seed ' + seed);
    if (mine.stale) repeated++;
  }
  assert.ok(repeated >= 50, 'repeated attempts: ' + repeated);
});
