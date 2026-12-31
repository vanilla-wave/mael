// The cloud files module alone, against a cloud and devices that are plain clocks: random packets,
// snapshots and losses; reads that fail. Search lags one way at a time, for less than an hour: a removed
// file stays listed until it is gone for good, and a file just made may be missing from a full listing.
// Files go while a listing runs and at every point between the listing and the feed, cursors expire, and
// a pull is cut short at any read: a snapshot ends the snapshot reads, a packet ends all reads, what was
// read is stored and nothing is paid; a new device that cannot read a snapshot does not join. Devices join on the way, and some leave for good with their packets only in the cloud.
// A device that pays a loss after a clean full listing holds what the newest snapshot of every maker
// listed there holds. The law: once nothing is due and nothing is open on any device, a newcomer driven
// only by the module holds every packet any device still here holds. No merge, no storage, no engine.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  cut, done, emptyFiles, endPull, facts, nextListing, nextReads, packetName, pulled, snapshotName, startPull, wrote,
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
  /** Removed but still listed by search, until then. */
  ghosts: Map<string, { file: CloudFile; until: number }>;
  /** Made, and not listed by search until then. */
  fresh: Map<string, number>;
  now: number;
  next: number;
};
type Device = { id: string; files: CloudFiles; clock: Clock; waiting: Packet[]; outbox: Packet[]; away: boolean; gone?: boolean };

const packet = (device: string, seq: number): Packet => ({ format: 1, kind: 'packet', device, seq, pages: [] } as unknown as Packet);
const snapshot = (clock: Clock): SyncSnapshot => ({ format: 1, kind: 'snapshot', clock: { ...clock }, pages: [] } as unknown as SyncSnapshot);

/** How often a read fails: FILES_FAIL=0.4 makes failures common. */
const FAIL = Number(process.env.FILES_FAIL ?? 0.08);
/** How often writing a snapshot fails: FILES_UPFAIL=0.5 makes recovery snapshots come late. */
const UPFAIL = Number(process.env.FILES_UPFAIL ?? 0.1);
/** How often a new file stays out of search for a while: FILES_LAG=0.8 makes it common. */
const LAG = Number(process.env.FILES_LAG ?? 0.3);
let lagging = false;
let lag = () => 0;
function create(cloud: Cloud, name: string, content: Content): CloudFile {
  const file = { id: 'f' + cloud.next++, name, size: 1 };
  cloud.files.set(file.id, { name, content });
  cloud.log.push({ file });
  if (lagging) cloud.fresh.set(file.id, cloud.now + lag());
  return file;
}
function remove(cloud: Cloud, id: string, linger: boolean) {
  const f = cloud.files.get(id);
  if (!f) return;
  cloud.files.delete(id);
  cloud.log.push({ file: { id, name: f.name, size: 1 }, removed: true });
  if (linger) cloud.ghosts.set(id, { file: { id, name: f.name, size: 1 }, until: cloud.now + lag() });
}

/** One drain of the feed. A full listing may still show ghosts and may be cut short by a removal. */
function drain(cloud: Cloud, from: string | null, rnd: () => number): Feed {
  if (from === null) {
    const start = cloud.log.length;
    const files = [...cloud.files].filter(([id]) => !((cloud.fresh.get(id) ?? 0) > cloud.now)).map(([id, f]) => ({ id, name: f.name, size: 1 }));
    for (const g of cloud.ghosts.values()) if (g.until > cloud.now) files.push(g.file);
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
  if (rnd() < FAIL) return 'failed';
  return f.content;
}

/** One exchange of a device, as the engine runs it: list, read, store, upload, maybe pay. */
function exchange(cloud: Cloud, d: Device, now: number, rnd: () => number, joining = false) {
  cloud.now = now;
  const feeds: Feed[] = [];
  for (let next = nextListing(d.files, feeds, now, joining); next; next = nextListing(d.files, feeds, now, joining)) {
    feeds.push(next.from !== null && rnd() < 0.03 ? { start: false, files: [], removed: [], cursor: '', expired: true } : drain(cloud, next.from, rnd));
    // Something goes between this drain and the next.
    if (rnd() < 0.1 && cloud.files.size) remove(cloud, [...cloud.files.keys()][Math.floor(rnd() * cloud.files.size)], rnd() < 0.5);
  }
  const pull = startPull(d.files, feeds, holdingOf(d), { joining, limit: joining ? Infinity : 50, began: now });
  reading: for (let reads = nextReads(pull); reads.length; reads = nextReads(pull)) {
    for (const r of reads) {
      // The connection goes: the pull is stored as far as it got; a new device that cannot read a snapshot
      // does not join.
      if (rnd() < 0.03) {
        if (joining && r.why !== 'packet') return;
        cut(pull, r);
        if (r.why === 'packet') break reading;
        continue reading;
      }
      done(pull, r, readFile(cloud, r.id, rnd));
    }
  }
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
  // What is paid holds all the cloud still has: the newest snapshot of every maker the listing showed.
  if (f.pay && pull.clean) {
    const seen = new Set<string>();
    const desc = (a: string, b: string) => (a < b ? 1 : a > b ? -1 : 0);
    const order = Object.entries(pull.snaps).sort(([a, x], [b, y]) => Number(y.name.split('.')[1]) - Number(x.name.split('.')[1]) || desc(x.name, y.name) || desc(a, b));
    for (const [, snap] of order) {
      const maker = snap.name.split('.')[2];
      if (seen.has(maker) || snap.broken) continue;
      seen.add(maker);
      if (snap.failed) continue;
      assert.ok(snap.clock && Object.entries(snap.clock).every(([k, n]) => (d.clock[k] ?? 0) >= n), `seed ${current}: ${d.id} pays without what ${snap.name} holds`);
    }
  }
  // Writing a snapshot can fail: an owed one goes up at a later exchange.
  if ((f.pay && rnd() >= UPFAIL) || (!f.owes && rnd() < 0.05)) {
    const file = create(cloud, snapshotName(f.pay, d.clock, d.id), { snapshot: snapshot(d.clock) });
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

const misses: string[] = [];
let current = 0;
/** `dense`: exchanges seconds apart while search lags 20 to 60 s, as on a busy day. */
function simulate(seed: number, dense = false) {
  current = seed;
  const rnd = random(seed);
  const cloud: Cloud = { files: new Map(), log: [], ghosts: new Map(), fresh: new Map(), next: 1, now: 1e12 };
  lagging = false;
  lag = dense ? () => 20_000 + Math.floor(rnd() * 40_000) : () => Math.floor(rnd() * 55 * 60_000);
  const devices: Device[] = ['A', 'B', 'C'].slice(0, 2 + Math.floor(rnd() * 2)).map((id) => ({ id, files: emptyFiles(), clock: {}, waiting: [], outbox: [], away: false }));
  let joined = 0;
  let now = 1e12;
  for (const d of devices) exchange(cloud, d, now, rnd, true);
  for (let step = 0; step < 60; step++) {
    // Exchanges minutes apart, while search still lags, and hours apart.
    const pace = rnd();
    now += Math.floor(rnd() * (dense ? (pace < 0.8 ? 40_000 : 3 * 3600_000) : pace < 0.3 ? 5 * 60_000 : pace < 0.6 ? 20 * 60_000 : 3 * 3600_000));
    cloud.now = now;
    const live = devices.filter((x) => !x.gone);
    const d = live[Math.floor(rnd() * live.length)];
    const r = rnd();
    if (r < 0.35) edit(d);
    else if (r < 0.43) d.away = !d.away;
    else if (r < 0.45 && live.length > 1) {
      // It leaves for good, often just after a snapshot of its own: what it made lives on in the cloud only.
      if (rnd() < 0.5) {
        lagging = rnd() < 0.5;
        const file = create(cloud, snapshotName(false, d.clock, d.id), { snapshot: snapshot(d.clock) });
        d.files = wrote(d.files, file, { ...d.clock });
      }
      d.gone = true;
      continue;
    } else if (r < 0.47 && joined < 3) {
      const id = 'J' + joined++;
      const j: Device = { id, files: emptyFiles(), clock: {}, waiting: [], outbox: [], away: false };
      devices.push(j);
      exchange(cloud, j, now, rnd, true);
      continue;
    }
    else if (r < 0.5) for (const id of [...cloud.files.keys()]) remove(cloud, id, rnd() < 0.5);
    else if (r < 0.58 && cloud.files.size) remove(cloud, [...cloud.files.keys()][Math.floor(rnd() * cloud.files.size)], rnd() < 0.5);
    else if (r < 0.62) {
      // The newest snapshot goes.
      const newest = [...cloud.files].filter(([, f]) => 'snapshot' in f.content).sort(([, x], [, y]) => Number(y.name.split('.')[1]) - Number(x.name.split('.')[1]))[0];
      if (newest) remove(cloud, newest[0], rnd() < 0.5);
    }
    lagging = rnd() < LAG;
    if (!d.away) exchange(cloud, d, now, rnd);
  }
  // Quiet: everyone still here is back, search catches up, nothing deleted any more.
  const present = devices.filter((d) => !d.gone);
  for (const d of present) d.away = false;
  lagging = false;
  for (let round = 0; ; round++) {
    if (round >= 60) {
      // Only a packet of a device gone for good, that no device and no file holds any more, keeps them busy.
      for (const d of present.filter((x) => !quiet(x, now))) {
        const missing = facts(d.files, holdingOf(d), now).file;
        const m = missing && /^p\.(\w+)\.(\d+)\.json$/.exec(missing);
        assert.ok(m, `seed ${seed}: ${d.id} goes quiet`);
        const [, k, n] = m;
        const held = present.some((x) => (x.clock[k] ?? 0) >= Number(n)) || [...cloud.files.values()].some((f) =>
          'snapshot' in f.content ? (f.content.snapshot.clock[k] ?? 0) >= Number(n) : f.name === missing);
        assert.ok(!held, `seed ${seed}: ${d.id} waits for ${missing}, which is still to be had`);
      }
      return;
    }
    now += 5 * 3600_000;
    // Quiet: a whole round in which nothing changed in the cloud, and nothing is due or open anywhere.
    const before = cloud.log.length;
    for (const d of present) exchange(cloud, d, now, () => 0.5);
    if (cloud.log.length === before && present.every((d) => quiet(d, now))) break;
  }
  // The cloud as a newcomer finds it.
  const before = new Map(cloud.files);
  const newcomer: Device = { id: 'N', files: emptyFiles(), clock: {}, waiting: [], outbox: [], away: false };
  exchange(cloud, newcomer, now, () => 0.5, true);
  for (let round = 0; round < 20 && !quiet(newcomer, now); round++) exchange(cloud, newcomer, (now += 5 * 3600_000), () => 0.5);
  // And every device still here holds what a newcomer gets, but for the stated limit: what only ordinary
  // snapshots of devices gone for good hold, their packets deleted. A device here gets what the newest of them
  // holds at its next clean full listing when that snapshot's name says it covers more than the device holds;
  // the rest only when it pays a loss of its own, as a newcomer may.
  const sum = (c: Clock) => Object.values(c).reduce((a, b) => a + b, 0);
  const snaps = [...before.entries()].filter(([, f]) => 'snapshot' in f.content)
    .sort(([a, x], [b, y]) => Number(y.name.split('.')[1]) - Number(x.name.split('.')[1]) || (x.name < y.name ? 1 : x.name > y.name ? -1 : 0) || (a < b ? 1 : -1));
  const clockOf = (f: { content: Content }) => ('snapshot' in f.content ? f.content.snapshot.clock : {});
  const goneMaker = (name: string) => name.startsWith('s.') && !!devices.find((x) => x.id === name.split('.')[2])?.gone;
  const newest = snaps[0]?.[1];
  const lacks = (d: Device, of: Clock) => Object.entries(of).filter(([k, n]) => (d.clock[k] ?? 0) < n);
  for (const d of present) {
    const missing = lacks(d, newcomer.clock);
    if (!missing.length) continue;
    const limit = missing.every(([k, n]) => ![...before.values()].some((f) => f.name === packetName(k, n)) &&
      snaps.every(([, f]) => goneMaker(f.name) || (clockOf(f)[k] ?? 0) < n) && snaps.some(([, f]) => (clockOf(f)[k] ?? 0) >= n));
    assert.ok(limit, `seed ${seed}: ${d.id} lacks ${missing.map(([k, n]) => k + '.' + n)}, which a newcomer gets`);
    if (newest && goneMaker(newest.name) && Number(newest.name.split('.')[1]) > sum(d.clock) && lacks(d, clockOf(newest)).length) {
      // Its name says the newest covers more: the next clean full listing takes it in.
      d.files = { ...d.files, suspect: true, relistAt: now };
      exchange(cloud, d, now, () => 0.5);
      assert.deepEqual(lacks(d, clockOf(newest)), [], `seed ${seed}: ${d.id} still lacks what the newest snapshot holds after a full listing`);
    }
    misses.push(`seed ${seed}: ${d.id}`);
  }
  for (const d of present) {
    for (const [k, s] of Object.entries(d.clock)) assert.ok((newcomer.clock[k] ?? 0) >= s, `seed ${seed}: the newcomer holds ${k}.${s} that ${d.id} holds`);
  }
}

test('the cloud files rules: once every device is quiet, a newcomer holds everything any device holds', () => {
  const runs = Number(process.env.FILES_RUNS ?? 400);
  const first = Number(process.env.FILES_FIRST ?? 1);
  misses.length = 0;
  for (let seed = first; seed < first + runs; seed++) simulate(seed);
  console.log('the stated limit, a device here lacking what only ordinary snapshots of gone devices hold:', misses.length, 'of', runs, 'runs');
});

test('the cloud files rules on a busy day: exchanges seconds apart while search lags seconds', () => {
  const runs = Number(process.env.FILES_RUNS ?? 400);
  const first = Number(process.env.FILES_FIRST ?? 1);
  misses.length = 0;
  for (let seed = first; seed < first + runs; seed++) simulate(seed, true);
  console.log('the stated limit, a device here lacking what only ordinary snapshots of gone devices hold:', misses.length, 'of', runs, 'runs');
});

test('the files state keeps no entry for applied packets nor for old snapshots: 10,000 packets and 20 losses later it is small', () => {
  const cloud: Cloud = { files: new Map(), log: [], ghosts: new Map(), fresh: new Map(), next: 1, now: 1e12 };
  lagging = false;
  const rnd = () => 0.5;
  const [a, b]: Device[] = ['A', 'B'].map((id) => ({ id, files: emptyFiles(), clock: {}, waiting: [], outbox: [], away: false }));
  let now = 1e12;
  for (let i = 0; i < 10_000; i++) {
    const d = i % 2 ? a : b;
    edit(d);
    if (i % 50 === 49) for (const x of [a, b]) exchange(cloud, x, (now += 60_000), rnd);
    // Every 500 packets the packets are deleted: each loss is paid in a recovery snapshot.
    if (i % 500 === 499) for (const [id, f] of [...cloud.files]) if (f.name.startsWith('p.')) remove(cloud, id, false);
  }
  for (let i = 0; i < 300; i++) for (const x of [a, b]) exchange(cloud, x, (now += 60_000), rnd);
  for (const x of [a, b]) {
    assert.deepEqual(x.clock, { A: 5000, B: 5000 });
    assert.ok(JSON.stringify(x.files).length < 2000, `${JSON.stringify(x.files).length} bytes`);
  }
  assert.ok([...cloud.files.values()].filter((f) => f.name.startsWith('r.')).length >= 10, 'losses were paid');
});
