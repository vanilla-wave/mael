// Measures sync on a large notebook in Node, over the SQLite backend (Node's engine behind the
// expo-sqlite shim of the tests) and a cloud kept in memory. Run by hand: npx tsx --expose-gc scripts/sync-load.mts
// Prints, per step: storage reads and writes with the records and bytes they carry, time in storage,
// in the cloud and in total, the longest block of the event loop, and the heap at its peak.
import { mkdtempSync, rmSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import { openStoreWith, type Note, type Store, type SyncBackend } from '../src/core';
import * as engine from '../src/sync/engine';
const { SyncEngine } = engine;
// What the app reads at launch to learn the binding (everything, in versions before the narrower read).
const BINDING = (engine as { BINDING?: Parameters<SyncBackend['readSync']>[1] }).BINDING;
import { Replica } from '../src/sync/merge';
import { complete, decodingUtf8, encodePacket, encodeSnapshot, parseSnapshot, type SyncSnapshot } from '../src/sync/merge-format';
import { memoryProvider, type CloudProvider } from '../src/sync/provider';
// @ts-expect-error A plain module without types.
import { largeNotebook } from './large-notebook.mjs';

const shim = path.join(import.meta.dirname, '..', 'tests', 'support', 'expo-sqlite.mjs');
registerHooks({
  resolve: (specifier, context, next) =>
    specifier === 'expo-sqlite' ? { url: pathToFileURL(shim).href, shortCircuit: true } : next(specifier, context),
});
const directory = mkdtempSync(path.join(tmpdir(), 'mael-load-'));
const { control } = await import(shim);
control.directory = directory;
const { sqliteBackend } = await import('../src/core/storage.native');

const PAGES = Number(process.env.PAGES ?? 10_000);
const size = (x: unknown) => (typeof x === 'string' ? x.length : x instanceof Uint8Array ? x.length : JSON.stringify(x ?? '').length);

type Count = {
  reads: number; readRecords: number; readNotes: number; readBytes: number; readMs: number;
  commits: number; putRecords: number; putNotes: number; writeBytes: number; commitMs: number;
  cloudCalls: number; cloudBytesIn: number; cloudBytesOut: number; cloudMs: number;
};
const zero = (): Count => ({
  reads: 0, readRecords: 0, readNotes: 0, readBytes: 0, readMs: 0, commits: 0, putRecords: 0, putNotes: 0, writeBytes: 0, commitMs: 0,
  cloudCalls: 0, cloudBytesIn: 0, cloudBytesOut: 0, cloudMs: 0,
});
let count = zero();

// Storage and the cloud answer in a later task, as real ones do: the longest block is then the longest
// stretch of work between two answers. (The shim's SQLite and the memory cloud answer at once.)
const later = () => new Promise<void>((resolve) => setImmediate(resolve));

/** The backend, counting what the engine reads and writes through it. */
function counted(inner: SyncBackend): SyncBackend {
  return {
    ...inner,
    async readSync(ids, query) {
      const t = performance.now();
      const read = await inner.readSync(ids, query);
      await later();
      count.readMs += performance.now() - t;
      count.reads++;
      count.readRecords += read.records.length + (read.keys?.length ?? 0);
      count.readNotes += read.notes.length;
      // Characters (UTF-16 code units), not UTF-8 bytes; keys read without values included.
      count.readBytes += read.records.reduce((n, [k, v]) => n + k.length + v.length, 0) + read.notes.reduce((n, [k, v]) => n + k.length + size(v), 0) +
        (read.keys ?? []).reduce((n, k) => n + k.length, 0);
      return read;
    },
    async commitSync(commit) {
      const t = performance.now();
      try {
        await inner.commitSync(commit);
        await later();
      } finally {
        count.commitMs += performance.now() - t;
        count.commits++;
        count.putRecords += (commit.putRecords?.length ?? 0) + (commit.removeRecords?.length ?? 0);
        count.putNotes += (commit.put?.length ?? 0) + (commit.remove?.length ?? 0);
        count.writeBytes += (commit.putRecords ?? []).reduce((n, [k, v]) => n + k.length + v.length, 0) + (commit.put ?? []).reduce((n, [k, v]) => n + k.length + v.length, 0);
      }
    },
  };
}

function timedCloud(inner: CloudProvider): CloudProvider {
  const time = async <T>(run: () => Promise<T>, out = 0): Promise<T> => {
    const t = performance.now();
    try {
      const answer = await run();
      await later();
      if (answer instanceof Uint8Array) count.cloudBytesIn += answer.length;
      return answer;
    } finally {
      count.cloudMs += performance.now() - t;
      count.cloudCalls++;
      count.cloudBytesOut += out;
    }
  };
  return {
    changes: (c, s) => time(() => inner.changes(c, s)),
    read: (id, s) => time(() => inner.read(id, s)),
    create: (name, data, s) => time(() => inner.create(name, data, s), data.length),
    remove: (id, s) => time(() => inner.remove(id, s)),
  };
}

const rows: Record<string, Record<string, string | number>> = {};
const kb = (n: number) => Math.round(n / 1024);
const mb = (n: number) => (n / 1048576).toFixed(1);

/** Runs `step` and records what it cost. */
async function measure(name: string, step: () => Promise<unknown>) {
  (globalThis as { gc?: () => void }).gc?.();
  count = zero();
  // The longest time the event loop could not run a timer: the longest block.
  let longest = 0;
  let last = performance.now();
  const beat = setInterval(() => {
    const at = performance.now();
    longest = Math.max(longest, at - last);
    last = at;
  }, 1);
  let peak = process.memoryUsage().heapUsed;
  const base = peak;
  const sampler = setInterval(() => (peak = Math.max(peak, process.memoryUsage().heapUsed)), 5);
  const t = performance.now();
  await step();
  const ms = performance.now() - t;
  clearInterval(beat);
  longest = Math.max(longest, performance.now() - last);
  clearInterval(sampler);
  peak = Math.max(peak, process.memoryUsage().heapUsed);
  rows[name] = {
    'ms': Math.round(ms),
    'longest block ms': Math.round(longest),
    'reads': count.reads,
    'records read': count.readRecords,
    'notes read': count.readNotes,
    'K chars read': kb(count.readBytes),
    'read ms': Math.round(count.readMs),
    'commits': count.commits,
    'records written': count.putRecords,
    'notes written': count.putNotes,
    'K chars written': kb(count.writeBytes),
    'commit ms': Math.round(count.commitMs),
    'cloud calls': count.cloudCalls,
    'cloud KB in': kb(count.cloudBytesIn),
    'cloud KB out': kb(count.cloudBytesOut),
    'heap peak MB': mb(peak),
    'heap growth MB': mb(peak - base),
  };
  console.error(name, rows[name]);
}

const cloud = memoryProvider({ pageSize: 100 });
const provider = timedCloud(cloud);
let clock = 1_800_000_000_000;

async function device(file: string, notes: Record<string, Note>, seed?: Record<string, Note>) {
  const raw = sqliteBackend(file);
  const backend = counted(raw);
  const store: Store = await openStoreWith({ notes, selectedId: null, expanded: [] }, raw, { saveDelay: 1e9 });
  await store.flush();
  const engine = new SyncEngine({
    backend, provider, account: 'google:load', locks: null, now: () => clock, quiet: 0, random: () => 0.5,
    setTimer: () => ({}), clearTimer: () => {}, ...(seed ? { seed } : {}),
  });
  return { raw, backend, store, engine };
}
type Device = Awaited<ReturnType<typeof device>>;

/** Exchanges until nothing is left to read. Its own check reads all of storage, outside the counts but inside the times. */
async function drain(d: Device) {
  for (let i = 0; i < 200; i++) {
    await d.engine.sync();
    const state = JSON.parse((await d.raw.readSync()).records.find(([k]) => k === 'state')![1]);
    if (!Object.values(state.files).some((f) => !(f as { failed?: string }).failed)) return i + 1;
  }
  throw new Error('Still reading after 200 exchanges');
}

const notebook: Record<string, Note> = largeNotebook(PAGES);
const ids = Object.keys(notebook);
const bytes = Object.values(notebook).reduce((n, note) => n + JSON.stringify(note).length, 0);
console.error(`${PAGES} pages, ${mb(bytes)} M characters of notes (${mb(Object.values(notebook).reduce((n, note) => n + Buffer.byteLength(JSON.stringify(note)), 0))} MB as UTF-8)`);

try {
  const a = await device('a.db', notebook);
  // A store opened here would reload after every sync commit that changes notes, as a second tab does:
  // opening is measured on a copy, whose store nobody syncs.
  const opened = await device('open.db', notebook);
  await measure('open store, not connected', async () => {
    const s = await openStoreWith({ notes: {}, selectedId: null, expanded: [] }, opened.raw, { saveDelay: 1e9 });
    s.getSnapshot();
  });
  await measure('first connection (sends everything)', () => a.engine.connect());
  await measure('launch: which account', async () => {
    // What the app's connection asks storage at launch before the engine starts: the binding.
    await a.backend.readSync([], BINDING);
  });

  const edit = async (d: Device, id: string, title: string) => {
    d.store.update(id, { title });
    await d.store.flush();
    d.engine.edited();
  };
  clock += 60_000;
  await edit(a, ids[ids.length >> 1], 'Правка один');
  await measure('one edit: its exchange', () => a.engine.sync());
  clock += 60_000;
  await edit(a, ids[(ids.length >> 1) + 1], 'Правка два');
  await measure('one more edit: its exchange', () => a.engine.sync());

  let exchanges = 0;
  const b = await device('b.db', {});
  await measure('second device joins (connect)', () => b.engine.connect());
  // Joining takes in everything: the exchange after it (counted) finds nothing left.
  await measure('second device takes in the rest', async () => (exchanges = await drain(b)));
  rows['second device takes in the rest']['exchanges'] = exchanges;
  clock += 60_000;
  await measure('second device: one exchange, nothing new', () => b.engine.sync());

  // Another device makes 1000 small edits, each its own packet, while this one is away.
  const records = (await a.raw.readSync()).records;
  const state = JSON.parse(records.find(([k]) => k === 'state')![1]);
  const pages = records.filter(([k]) => k.startsWith('page:')).map(([k, v]) => [k.slice(5), JSON.parse(v)]);
  const other = Replica.restore({ device: 'loadother', next: 1, snapshot: { format: 1, kind: 'snapshot', clock: state.clock, pages } as SyncSnapshot, waiting: [] });
  for (let i = 0; i < 1000; i++) {
    const id = ids[(i * 7) % ids.length];
    const note = other.note(id)!;
    const packet = other.commit({ [id]: { ...note, title: note.title + ' · ' + i, updatedAt: clock + i } }).packet!;
    await cloud.create(`p.${packet.device}.${packet.seq}.json`, new TextEncoder().encode(encodePacket(packet)));
  }
  clock += 60_000;
  await measure('1000 small packets arrive', async () => (exchanges = await drain(a)));
  rows['1000 small packets arrive']['exchanges'] = exchanges;

  // A file goes missing: the debt is settled by a recovery snapshot, which the other device takes in.
  const files = await cloud.changes(null);
  let listing = files;
  while (listing.more) listing = await cloud.changes(listing.cursor);
  const first = [...files.files].find((f) => f.name.startsWith('p.') && f.name.endsWith('.1.json'))!;
  await cloud.remove(first.id);
  clock += 60_000;
  await measure('recovery snapshot written', async () => {
    await a.engine.sync();
    clock += 120_000;
    await a.engine.sync();
  });
  clock += 60_000;
  await measure('recovery snapshot and 1000 packets taken in', async () => (exchanges = await drain(b)));
  rows['recovery snapshot and 1000 packets taken in']['exchanges'] = exchanges;

  // A snapshot stays one whole file: what writing and reading one costs, and a device that joins from it.
  const saved = (await a.raw.readSync()).records;
  const at = JSON.parse(saved.find(([k]) => k === 'state')![1]);
  const replica = Replica.restore({ device: at.device, next: 1, waiting: [], snapshot: {
    format: 1, kind: 'snapshot', clock: at.clock, pages: saved.filter(([k]) => k.startsWith('page:')).map(([k, v]) => [k.slice(5), JSON.parse(v)]),
  } as SyncSnapshot });
  let snapshotBytes = new Uint8Array();
  await measure('snapshot: write one (encode)', async () => {
    snapshotBytes = new TextEncoder().encode(encodeSnapshot(replica.snapshot()));
  });
  rows['snapshot: write one (encode)']['snapshot MB'] = mb(snapshotBytes.length);
  await measure('snapshot: read one (decode, check, build)', async () => {
    const parsed = parseSnapshot(complete(decodingUtf8(snapshotBytes))!);
    if (!parsed.ok) throw new Error('snapshot');
    Replica.fromSnapshot('loadreader', parsed.value);
  });
  const names = [];
  for (let cursor: string | null = null; ;) {
    const page = await cloud.changes(cursor);
    names.push(...page.files.map((f) => f.name));
    cursor = page.cursor;
    if (!page.more) break;
  }
  if (!names.some((n) => n.startsWith('s.'))) {
    const total = Object.values(at.clock as Record<string, number>).reduce((x, y) => x + y, 0);
    await cloud.create(`s.${total}.${at.device}.json`, snapshotBytes);
  }
  const c = await device('c.db', {});
  await measure('third device joins from a snapshot (connect)', () => c.engine.connect());
  await measure('third device takes in the rest', async () => (exchanges = await drain(c)));
  rows['third device takes in the rest']['exchanges'] = exchanges;

  await opened.engine.connect();
  await measure('open store, connected', async () => {
    const s = await openStoreWith({ notes: {}, selectedId: null, expanded: [] }, opened.raw, { saveDelay: 1e9 });
    s.getSnapshot();
  });

  console.table(rows);
  console.log(JSON.stringify({ pages: PAGES, notesMB: Number(mb(bytes)), maxRssMB: Number(mb(process.resourceUsage().maxRSS * 1024)), rows }));
} finally {
  rmSync(directory, { recursive: true, force: true });
}
