// The cloud files module alone, against a cloud and devices that are plain clocks: random packets,
// snapshots and losses; listings that lag behind, show removed files for a while, or are cut short by a
// removal; reads that fail. Search lags one way at a time: a removed file stays listed until it is
// gone for good, and a file just made may be missing from a full listing. The law: once nothing is due and nothing is open on any device, a newcomer
// driven only by the module holds every packet any device holds. No merge, no storage, no engine.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  done, emptyFiles, endPull, facts, nextListing, nextReads, packetName, pulled, snapshotName, startPull, wrote,
  type CloudFiles, type Feed, type Result,
} from '../src/sync/cloud-files';
import type { Clock, Packet, SyncSnapshot } from '../src/sync/merge';
import type { CloudFile } from '../src/sync/provider';

function random(seed: number) {
  let x = seed >>> 0 || 1;
  return () => ((x = (Math.imul(x ^ (x >>> 15), 0x2c1b3c6d) + 0x9e3779b9) >>> 0) / 2 ** 32);
}

type Content = { packet: Packet } | { snapshot: SyncSnapshot };
type Cloud = {
  files: Map<string, { name: string; content: Content }>;
  /** Every change in order: the feed. */
  log: Array<{ file: CloudFile; removed?: true }>;
  /** Removed but still listed by search, until it is gone for good. */
  ghosts: Map<string, CloudFile>;
  /** Made, and not listed by search yet. */
  fresh: Set<string>;
  next: number;
};
type Device = { id: string; files: CloudFiles; clock: Clock; waiting: Packet[]; outbox: Packet[]; away: boolean };

const packet = (device: string, seq: number): Packet => ({ format: 1, kind: 'packet', device, seq, pages: [] } as unknown as Packet);
const snapshot = (clock: Clock): SyncSnapshot => ({ format: 1, kind: 'snapshot', clock: { ...clock }, pages: [] } as unknown as SyncSnapshot);

let lagging = false;
function create(cloud: Cloud, name: string, content: Content): CloudFile {
  const file = { id: 'f' + cloud.next++, name, size: 1 };
  cloud.files.set(file.id, { name, content });
  cloud.log.push({ file });
  if (lagging) cloud.fresh.add(file.id);
  return file;
}
function remove(cloud: Cloud, id: string, linger: boolean) {
  const f = cloud.files.get(id);
  if (!f) return;
  cloud.files.delete(id);
  cloud.log.push({ file: { id, name: f.name, size: 1 }, removed: true });
  if (linger) cloud.ghosts.set(id, { id, name: f.name, size: 1 });
}

/** One drain of the feed. A full listing may still show ghosts and may be cut short by a removal. */
function drain(cloud: Cloud, from: string | null, rnd: () => number): Feed {
  if (from === null) {
    const start = cloud.log.length;
    const files = [...cloud.files].filter(([id]) => !cloud.fresh.has(id)).map(([id, f]) => ({ id, name: f.name, size: 1 }));
    files.push(...cloud.ghosts.values());
    // Something goes while the listing runs.
    if (rnd() < 0.1 && cloud.files.size) remove(cloud, [...cloud.files.keys()][Math.floor(rnd() * cloud.files.size)], false);
    const removed = cloud.log.slice(start).filter((e) => e.removed).map((e) => e.file.id);
    return { start: true, files, removed, cursor: String(cloud.log.length) };
  }
  const events = cloud.log.slice(Number(from));
  return {
    start: false, cursor: String(cloud.log.length),
    files: events.filter((e) => !e.removed && cloud.files.has(e.file.id)).map((e) => e.file),
    removed: events.filter((e) => e.removed).map((e) => e.file.id),
  };
}

/** A device's replica as a clock: packets apply in order; a snapshot raises the clock. */
function apply(d: Device, packets: Packet[], takes: SyncSnapshot[]) {
  for (const t of takes) for (const [k, s] of Object.entries(t.clock)) d.clock[k] = Math.max(d.clock[k] ?? 0, s);
  const waiting = new Map([...d.waiting, ...packets].map((p) => [p.device + '.' + p.seq, p]));
  for (let progress = true; progress;) {
    progress = false;
    for (const [key, p] of waiting) {
      if (p.seq <= (d.clock[p.device] ?? 0)) waiting.delete(key);
      else if (p.seq === (d.clock[p.device] ?? 0) + 1) {
        d.clock[p.device] = p.seq;
        waiting.delete(key);
        progress = true;
      }
    }
  }
  d.waiting = [...waiting.values()];
}

const holdingOf = (d: Device) => ({ clock: { ...d.clock }, waiting: d.waiting, outbox: d.outbox.map((p) => p.device + '.' + p.seq) });

function readFile(cloud: Cloud, id: string, rnd: () => number): Result {
  const f = cloud.files.get(id);
  if (!f) return 'gone';
  if (rnd() < 0.08) return 'failed';
  return f.content;
}

/** One exchange of a device, as the engine runs it: list, read, store, upload, maybe pay. */
function exchange(cloud: Cloud, d: Device, now: number, rnd: () => number, joining = false) {
  const feeds: Feed[] = [];
  for (let next = nextListing(d.files, feeds, now, joining); next; next = nextListing(d.files, feeds, now, joining)) feeds.push(drain(cloud, next.from, rnd));
  const pull = startPull(d.files, feeds, holdingOf(d), { joining, limit: joining ? Infinity : 50 });
  for (let reads = nextReads(pull); reads.length; reads = nextReads(pull)) for (const r of reads) done(pull, r, readFile(cloud, r.id, rnd));
  const got = pulled(pull);
  if (got.base) apply(d, [], [got.base]);
  apply(d, got.packets, got.takes);
  d.files = endPull(pull, holdingOf(d), now);
  // Upload: a lost answer leaves the packet in the outbox, to go up again.
  for (const p of [...d.outbox]) {
    create(cloud, packetName(p.device, p.seq), { packet: p });
    if (rnd() < 0.9) d.outbox.splice(d.outbox.indexOf(p), 1);
  }
  const f = facts(d.files, holdingOf(d), now);
  if (f.owes || rnd() < 0.05) {
    const file = create(cloud, snapshotName(f.owes, d.clock, d.id), { snapshot: snapshot(d.clock) });
    d.files = wrote(d.files, file, { ...d.clock });
  }
}

function edit(d: Device) {
  const seq = (d.clock[d.id] ?? 0) + 1;
  d.clock[d.id] = seq;
  d.outbox.push(packet(d.id, seq));
}

const quiet = (d: Device, now: number) => {
  const f = facts(d.files, holdingOf(d), now);
  return !f.open && !f.file && f.dueIn === null && !d.outbox.length && !d.waiting.length;
};

function simulate(seed: number) {
  const rnd = random(seed);
  const cloud: Cloud = { files: new Map(), log: [], ghosts: new Map(), fresh: new Set(), next: 1 };
  lagging = false;
  const devices: Device[] = ['A', 'B', 'C'].slice(0, 2 + Math.floor(rnd() * 2)).map((id) => ({ id, files: emptyFiles(), clock: {}, waiting: [], outbox: [], away: false }));
  let now = 1e12;
  for (const d of devices) exchange(cloud, d, now, rnd, true);
  for (let step = 0; step < 60; step++) {
    now += Math.floor(rnd() * 3 * 3600_000);
    const d = devices[Math.floor(rnd() * devices.length)];
    const r = rnd();
    if (r < 0.35) edit(d);
    else if (r < 0.45) d.away = !d.away;
    else if (r < 0.5) for (const id of [...cloud.files.keys()]) remove(cloud, id, rnd() < 0.5);
    else if (r < 0.58 && cloud.files.size) remove(cloud, [...cloud.files.keys()][Math.floor(rnd() * cloud.files.size)], rnd() < 0.5);
    else if (r < 0.66) {
      // Search catches up, a file at a time.
      for (const id of cloud.ghosts.keys()) if (rnd() < 0.5) cloud.ghosts.delete(id);
      for (const id of cloud.fresh) if (rnd() < 0.5) cloud.fresh.delete(id);
    }
    lagging = rnd() < 0.3;
    if (!d.away) exchange(cloud, d, now, rnd);
  }
  // Quiet: everyone back, search catches up, nothing deleted any more.
  for (const d of devices) d.away = false;
  cloud.ghosts.clear();
  cloud.fresh.clear();
  lagging = false;
  for (let round = 0; ; round++) {
    assert.ok(round < 60, `seed ${seed}: devices go quiet`);
    now += 5 * 3600_000;
    for (const d of devices) exchange(cloud, d, now, () => 0.5);
    if (devices.every((d) => quiet(d, now))) break;
  }
  const newcomer: Device = { id: 'N', files: emptyFiles(), clock: {}, waiting: [], outbox: [], away: false };
  exchange(cloud, newcomer, now, () => 0.5, true);
  for (let round = 0; round < 20 && !quiet(newcomer, now); round++) exchange(cloud, newcomer, (now += 5 * 3600_000), () => 0.5);
  for (const d of devices) {
    for (const [k, s] of Object.entries(d.clock)) assert.ok((newcomer.clock[k] ?? 0) >= s, `seed ${seed}: the newcomer holds ${k}.${s} that ${d.id} holds`);
  }
}

test('the cloud files rules: once every device is quiet, a newcomer holds everything any device holds', () => {
  const runs = Number(process.env.FILES_RUNS ?? 400);
  for (let seed = 1; seed <= runs; seed++) simulate(seed);
});

test('the files state keeps no entry for applied packets: 10,000 packets later it is small', () => {
  const cloud: Cloud = { files: new Map(), log: [], ghosts: new Map(), fresh: new Set(), next: 1 };
  lagging = false;
  const rnd = () => 0.5;
  const [a, b]: Device[] = ['A', 'B'].map((id) => ({ id, files: emptyFiles(), clock: {}, waiting: [], outbox: [], away: false }));
  let now = 1e12;
  for (let i = 0; i < 10_000; i++) {
    const d = i % 2 ? a : b;
    edit(d);
    if (i % 50 === 49) for (const x of [a, b]) exchange(cloud, x, (now += 60_000), rnd);
  }
  for (let i = 0; i < 300; i++) for (const x of [a, b]) exchange(cloud, x, (now += 60_000), rnd);
  for (const x of [a, b]) {
    assert.deepEqual(x.clock, { A: 5000, B: 5000 });
    assert.ok(JSON.stringify(x.files).length < 2000, `${JSON.stringify(x.files).length} bytes`);
  }
});
