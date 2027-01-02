// Cleanup of the cloud folder, with the real engine over one memory cloud, a fake clock and fake timers. After
// every step: every packet cleanup removed is covered by a recovery snapshot still in the cloud (unless the person
// deleted files). At the end: every device holds the same notes, every packet ever uploaded reached every device,
// and a brand-new device that joins gets every note.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { memoryBackend, openStoreWith, type Store } from '../src/core';
import { SyncEngine, type SyncOptions } from '../src/sync/engine';
import { Replica, encodeSnapshot, parsePacket } from '../src/sync/merge';
import { CloudError, memoryProvider, type CloudChanges, type CloudProvider } from '../src/sync/provider';
import { notes as seedNotes } from './sync-seed';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const REST = HOUR;
const ABOVE = 30;
const ticks = async (n = 60) => {
  for (let i = 0; i < n; i++) await new Promise<void>((resolve) => setImmediate(resolve));
};
type Clock = Record<string, number>;
const clockOf = (text: string) => (JSON.parse(text) as { clock: Clock }).clock;
const PACKET = /^p\.([^.]+)\.(\d+)\.json$/;

type Device = {
  name: string;
  backend: ReturnType<typeof memoryBackend>;
  store: Store;
  engine: SyncEngine;
  /** Every request fails as offline. */
  away: boolean;
  /** Every request from the n-th on never answers: the app is closed there. */
  closeAt: number;
  calls: number;
  options: Partial<SyncOptions>;
  /** What cleanupReport() said after each step, when it changed. */
  whys: string[];
};

function world() {
  const clock = { now: 1e12 };
  const timers = new Map<object, { run: () => void; at: number; device: Device }>();
  // The cloud's own clock, which dates files and changes; `skew` puts the devices' clocks off it.
  const server = { skew: 0, ticks: true };
  const inner = memoryProvider({ pageSize: 50, now: () => clock.now - server.skew });
  /** When the cloud last changed: in a quiet hour a file of no known kind comes, so that its time runs on. */
  let changed = 0;
  /** The cloud as it is: id → name and text. */
  const cloud = new Map<string, { name: string; text: string }>();
  /** Every packet name uploaded. */
  const ever = new Set<string>();
  /** What cleanup removed, and whether the person deleted a snapshot since. */
  const removed: Array<{ name: string; text: string; by: string; at: number }> = [];
  let person = false;
  const problems: string[] = [];
  /** Recovery snapshots written, by device and time; reads of recovery snapshots, by device. */
  const recWrites: Array<{ by: string; at: number }> = [];
  const recReads = new Map<string, number>();
  /** Reads of snapshots, by device, time and length. */
  const snapReads: Array<{ by: string; at: number; size: number; bytes: number; name: string }> = [];
  /** Hooks a test sets: what a read of an id gives; what happens after a removal. */
  const hooks: {
    read?: (d: Device, id: string, data: Uint8Array) => Uint8Array;
    removed?: (d: Device) => Promise<void>;
    /** Before a file is created: throws to fail it. */
    create?: (d: Device, name: string) => void;
    /** What a page of changes gives, and what happens after it. */
    changes?: (d: Device, cursor: string | null, page: CloudChanges) => Promise<CloudChanges>;
  } = {};
  /** Full listings begun, by device. */
  const lists = new Map<string, number>();
  /** Removals nothing needs to cover: an R that never read back, removed by its maker. */
  const excused = new Set<string>();
  const devices: Device[] = [];

  const providerFor = (d: Device): CloudProvider => {
    const call = async <T>(run: () => Promise<T>): Promise<T> => {
      if (d.closeAt && ++d.calls >= d.closeAt) return new Promise<T>(() => {});
      if (d.away) throw new CloudError('offline', 'Away');
      return run();
    };
    return {
      changes: (cursor, signal) => call(async () => {
        if (cursor === null) lists.set(d.name, (lists.get(d.name) ?? 0) + 1);
        const page = await inner.changes(cursor, signal);
        return hooks.changes ? hooks.changes(d, cursor, page) : page;
      }),
      read: (id, signal) => call(async () => {
        if (cloud.get(id)?.name.startsWith('r.')) recReads.set(d.name, (recReads.get(d.name) ?? 0) + 1);
        if (/^[sr]\./.test(cloud.get(id)?.name ?? '')) snapReads.push({ by: d.name, at: clock.now, size: cloud.get(id)!.text.length, bytes: new TextEncoder().encode(cloud.get(id)!.text).length, name: cloud.get(id)!.name });
        const data = await inner.read(id, signal);
        return hooks.read ? hooks.read(d, id, data) : data;
      }),
      create: (name, data, signal) => call(async () => {
        hooks.create?.(d, name);
        const file = await inner.create(name, data, signal);
        changed = clock.now - server.skew;
        const text = new TextDecoder().decode(data);
        cloud.set(file.id, { name, text });
        if (name.startsWith('p.')) ever.add(name);
        if (name.startsWith('r.')) recWrites.push({ by: d.name, at: clock.now });
        return file;
      }),
      remove: (id, signal) => call(async () => {
        await inner.remove(id, signal);
        changed = clock.now - server.skew;
        const f = cloud.get(id);
        if (f) {
          cloud.delete(id);
          removed.push({ ...f, by: d.name, at: clock.now });
        }
        await hooks.removed?.(d);
      }),
    };
  };

  const engineFor = (d: Device) => new SyncEngine({
    backend: d.backend, provider: providerFor(d), account: 'google:1', locks: null, editDelay: 3000, interval: 10 * MIN,
    snapshotEvery: 1e9, quiet: MIN, now: () => clock.now, cleanup: { above: ABOVE, rest: REST, most: 2000 },
    // Cleanup runs only where a listing judges a debt; here one answers from the first exchange on.
    judgeByListing: true, linger: 0,
    setTimer: (run, ms) => {
      const t = {};
      timers.set(t, { run, at: clock.now + ms, device: d });
      return t;
    },
    clearTimer: (t) => void timers.delete(t as object),
    pause: () => new Promise<void>((resolve) => setImmediate(resolve)),
    ...d.options,
  });

  async function device(name: string, options: Partial<SyncOptions> = {}, empty = false): Promise<Device> {
    const backend = memoryBackend();
    const store = await openStoreWith({ notes: empty ? {} : seedNotes(clock.now), selectedId: null, expanded: [] }, backend, { saveDelay: 1e9 });
    await store.flush();
    const d: Device = { name, backend, store, engine: null as never, away: false, closeAt: 0, calls: 0, options, whys: [] };
    d.engine = engineFor(d);
    devices.push(d);
    return d;
  }

  /** The app starts again on the same storage: a new engine, the old one's timers gone. */
  function reopen(d: Device) {
    d.engine.stop();
    for (const [t, v] of timers) if (v.device === d) timers.delete(t);
    d.closeAt = 0;
    d.calls = 0;
    d.engine = engineFor(d);
    d.engine.start();
  }

  function check(when: string) {
    if (person) return;
    const recs = [...cloud.values()].filter((f) => f.name.startsWith('r.')).map((f) => clockOf(f.text));
    for (const r of removed) {
      if (excused.has(r.name)) continue;
      const m = PACKET.exec(r.name);
      if (m && !recs.some((c) => (c[m[1]] ?? 0) >= Number(m[2]))) problems.push(`${when}: ${r.name} removed by ${r.by}, no recovery snapshot covers it`);
      if (!m && /^[sr]\./.test(r.name) && !recs.some((c) => Object.entries(clockOf(r.text)).every(([k, v]) => (c[k] ?? 0) >= v))) {
        problems.push(`${when}: ${r.name} removed by ${r.by}, nothing covers it`);
      }
    }
  }

  /** Time goes by `ms`, in steps of `by`: timers that are due fire, and the engines run. */
  async function pass(ms: number, by = 1000, each?: (t: number) => Promise<void>) {
    for (let t = 0; t < ms; t += by) {
      await each?.(t);
      clock.now += by;
      if (server.ticks && clock.now - server.skew - changed >= HOUR) {
        changed = clock.now - server.skew;
        await inner.create('tick.json', new Uint8Array(1));
      }
      for (const [timer, { run, at }] of [...timers]) if (at <= clock.now && timers.has(timer)) {
        timers.delete(timer);
        run();
      }
      await ticks();
      check(`+${Math.round(t / 1000)} s`);
      for (const d of devices) {
        const why = d.engine.cleanupReport().why;
        if (d.whys[d.whys.length - 1] !== why) d.whys.push(why);
      }
    }
  }

  /** Time goes by a minute at a time until `done` holds, two days at most. */
  async function passUntil(what: string, done: () => boolean) {
    for (let t = 0; !done(); t += MIN) {
      if (t > 2 * DAY) assert.fail(`never: ${what}`);
      await pass(MIN, MIN);
    }
  }

  async function edit(d: Device, n = 1) {
    for (let i = 0; i < n; i++) {
      const notes = d.store.getSnapshot().notes;
      const ids = Object.keys(notes).filter((id) => !notes[id].deletedAt);
      if (i % 7 === 0) d.store.create(null);
      else d.store.update(ids[(i * 13 + d.name.length) % ids.length], { title: `${d.name} ${clock.now} ${i}` });
      await d.store.flush();
      d.engine.edited();
    }
  }

  /** Each of `typists` makes a packet: an edit, then the exchange after it. */
  async function history(typists: Device[], packets: number) {
    for (let i = 0; i < packets; i++) {
      await edit(typists[i % typists.length]);
      await pass(4000, 4000);
    }
  }

  const notes = (d: Device) => JSON.stringify([...d.backend.data.notes].sort(([a], [b]) => (a < b ? -1 : 1)));
  const stateOf = (d: Device) => JSON.parse(d.backend.data.records.get('state') ?? 'null') as { clock: Clock } | null;

  /** Everyone back, a few quiet intervals, then the end checks and a brand-new device. */
  async function end(label: string) {
    assert.deepEqual(problems, [], label);
    for (const d of devices) d.away = false;
    for (let i = 0; i < 8; i++) {
      await pass(10 * MIN + 1, 10 * MIN + 1);
      for (const d of devices) await d.engine.sync();
    }
    assert.deepEqual(problems, [], label);
    for (const d of devices) assert.equal(notes(d), notes(devices[0]), `${label}: ${d.name} holds the same notes`);
    for (const name of ever) {
      const [, dev, seq] = PACKET.exec(name)!;
      for (const d of devices) assert.ok((stateOf(d)?.clock[dev] ?? 0) >= Number(seq), `${label}: ${name} reached ${d.name}`);
    }
    const fresh = await device('fresh', { cleanup: false }, true);
    devices.pop();
    await fresh.engine.connect();
    fresh.engine.stop();
    assert.equal(notes(fresh), notes(devices[0]), `${label}: a new device gets every note`);
  }

  const names = () => [...cloud.values()].map((f) => f.name);
  /** The person puts a file in the trash. */
  const trash = (id: string) => inner.trash(id);
  return { server, passUntil, excused, clock, cloud, ever, removed, problems, recWrites, recReads, snapReads, hooks, lists, trash, devices, device, reopen, pass, edit, history, end, names, notes, set person(v: boolean) { person = v; } };
}

type World = ReturnType<typeof world>;

/** A and B connected, B and C making history until A is to begin a round. */
async function three(w: World, options: { a?: Partial<SyncOptions>; b?: Partial<SyncOptions>; c?: Partial<SyncOptions> } = {}) {
  const a = await w.device('A', options.a);
  const b = await w.device('B', options.b ?? { cleanup: false });
  const c = await w.device('C', options.c ?? { cleanup: false });
  for (const d of [a, b, c]) {
    await d.engine.connect();
    await w.pass(1000);
  }
  return { a, b, c };
}

test('cleanup: R rests, then what it covers goes; R, the newest packet of every id and what came after R stay', async () => {
  const w = world();
  // B writes a housekeeping snapshot every 10 packets.
  const { a, b, c } = await three(w, { b: { cleanup: false, snapshotEvery: 10 } });
  assert.equal(a.engine.cleanupReport().why, 'few');
  await w.history([b, c], ABOVE + 5);
  await w.pass(10 * MIN, 10 * MIN);
  assert.equal(a.engine.cleanupReport().why, 'resting', 'R written, resting');
  // While R rests: packets and a snapshot R does not cover.
  await w.history([b, c], 15);
  const after = w.names().filter((n) => n.startsWith('s.')).sort((x, y) => Number(y.split('.')[1]) - Number(x.split('.')[1]))[0];
  const before = w.cloud.size;
  await w.pass(REST - 30 * MIN, 10 * MIN);
  assert.equal(w.removed.length, 0, 'nothing removed while R rests');
  await w.pass(30 * MIN, 10 * MIN);
  assert.ok(w.removed.length > 0, 'removals once R has rested');
  // Snapshots a few a go: the round ends a rest or two later.
  await w.passUntil('the round ends', () => a.whys.includes('done'));
  assert.ok(w.removed.length >= ABOVE, `${w.removed.length} files removed`);
  assert.ok(w.cloud.size < before);
  // The newest packet of every device id is still there.
  for (const d of [a, b, c]) {
    const id = (JSON.parse(d.backend.data.records.get('state')!) as { device: string }).device;
    const top = Math.max(...[...w.ever].filter((n) => n.startsWith(`p.${id}.`)).map((n) => Number(PACKET.exec(n)![2])), 0);
    if (top) assert.ok(w.names().includes(`p.${id}.${top}.json`), `the newest packet of ${d.name} stays`);
  }
  assert.ok(w.names().some((n) => n.startsWith('r.')), 'R stays');
  assert.ok(w.removed.some((r) => r.name.startsWith('s.')), 'snapshots R covers go');
  assert.ok(w.names().includes(after), `${after}, written after R, stays`);
  await w.end('one round');
});

test('cleanup: an R wrong by one page deletes nothing, and never goes up', async () => {
  const w = world();
  const { a, b, c } = await three(w);
  const snapshot = Replica.prototype.snapshot;
  // The fault: A's snapshot for R leaves out one page.
  let faulty = false;
  Replica.prototype.snapshot = function (this: Replica) {
    const s = snapshot.call(this);
    return faulty && this.device === (JSON.parse(a.backend.data.records.get('state')!) as { device: string }).device ? { ...s, pages: s.pages.slice(1) } : s;
  };
  try {
    faulty = true;
    await w.history([b, c], ABOVE + 5);
    await w.pass(REST + 30 * MIN, 10 * MIN);
    faulty = false;
  } finally {
    Replica.prototype.snapshot = snapshot;
  }
  assert.ok(a.whys.includes('refused') && !a.whys.includes('resting'), a.whys.join(' '));
  assert.equal(w.removed.length, 0);
  assert.equal(w.recWrites.length, 0, 'no R went up');
  await w.end('R wrong');
});

test('cleanup: an R that reads back otherwise is removed at once, and nothing else goes', async () => {
  const w = world();
  const { a, b, c } = await three(w);
  w.hooks.read = (d, id, data) => {
    const name = w.cloud.get(id)?.name ?? '';
    if (d !== a || !name.startsWith('r.')) return data;
    w.excused.add(name);
    return data.slice(0, data.length - 1);
  };
  await w.history([b, c], ABOVE + 5);
  await w.pass(REST + 30 * MIN, 10 * MIN);
  w.hooks.read = undefined;
  // Every try a rest apart makes an R that does not read back, and removes it: nothing else goes.
  assert.ok(w.removed.length > 0 && w.removed.every((r) => r.name.startsWith('r.') && r.by === 'A'), w.removed.map((r) => r.name).join(' '));
  await w.end('R read back otherwise');
});

for (const expired of [false, true]) {
  test(`cleanup: a phone away for months with unsent edits${expired ? ', its cursor expired' : ''}`, async () => {
    const w = world();
    const { a, b, c } = await three(w);
    c.away = true;
    // Edits on the phone, on versions whose packets go while it is away.
    await w.edit(c, 5);
    await w.history([a, b], ABOVE * 3);
    for (let day = 0; day < 90; day++) {
      await w.history([a, b], 2);
      await w.pass(DAY, 2 * HOUR);
    }
    assert.ok(w.removed.some((r) => r.name.startsWith('p.')), 'packets went meanwhile');
    if (expired) {
      const inner = c.engine as unknown as { cloud: CloudProvider };
      const changes = inner.cloud.changes;
      let once = true;
      inner.cloud.changes = (cursor, signal) => (cursor !== null && once ? ((once = false), Promise.reject(new CloudError('cursor', 'Expired'))) : changes(cursor, signal));
    }
    c.away = false;
    c.engine.wake();
    await w.pass(30 * MIN, 30_000);
    await w.end('phone back');
    // Its edits are everywhere.
    const titles = (d: Device) => Object.values(d.store.getSnapshot().notes).map((n) => n.title);
    for (const d of [a, b]) assert.ok(titles(d).some((t) => t.startsWith('C ')), `the phone's edits reached ${d.name}`);
  });
}

test('cleanup: two cleaners at once never remove each other\'s R', async () => {
  const w = world();
  const { a, b, c } = await three(w, { b: {} });
  await w.history([c], ABOVE + 5);
  await w.pass(REST + 30 * MIN, 10 * MIN);
  assert.ok(a.whys.includes('done') && b.whys.includes('done'), `${a.whys} / ${b.whys}`);
  assert.ok(w.names().some((n) => n.startsWith('r.')), 'an R stays');
  await w.end('two cleaners');
});

test('cleanup: the person deletes files, R among them, in the middle of the removals', async () => {
  const w = world();
  const { a, b, c } = await three(w);
  await w.history([b, c], ABOVE + 5);
  let n = 0;
  w.hooks.removed = async () => {
    if (++n !== 5) return;
    w.person = true;
    // Through the cloud itself, as the person does in Drive: R and every third file.
    const ids = [...w.cloud.keys()].filter((id, i) => w.cloud.get(id)!.name.startsWith('r.') || i % 3 === 0);
    const provider = a.engine as unknown as { cloud: CloudProvider };
    for (const id of ids) await provider.cloud.remove(id);
  };
  await w.pass(REST + 30 * MIN, 10 * MIN);
  w.hooks.removed = undefined;
  assert.ok(n > 5, `${n} removals`);
  await w.end('person deletes');
});

test('cleanup: R deleted by the person while it rests ends the round with nothing removed', async () => {
  const w = world();
  const { a, b, c } = await three(w);
  await w.history([b, c], ABOVE + 5);
  await w.passUntil('R rests', () => a.whys.includes('resting'));
  w.person = true;
  const provider = a.engine as unknown as { cloud: CloudProvider };
  for (const [id, f] of w.cloud) if (f.name.startsWith('r.')) await provider.cloud.remove(id);
  const before = w.removed.length;
  await w.pass(REST + 30 * MIN, 10 * MIN);
  assert.ok(a.whys.includes('gone'), a.whys.join(' '));
  assert.equal(w.removed.filter((r) => r.by === 'A').length - before, 0, 'nothing removed');
  await w.end('R deleted while it rests');
});

test('cleanup: the app closed at every step of a round, and opened again', async () => {
  // How many requests an uninterrupted round makes, from its first one on.
  const count = async (closeAt: number) => {
    const w = world();
    const { a, b, c } = await three(w);
    await w.history([b, c], ABOVE + 5);
    const start = a.calls;
    if (closeAt) a.closeAt = start + closeAt;
    else a.closeAt = 1e9;
    await w.pass(REST + 30 * MIN, 10 * MIN);
    const calls = a.calls - start;
    if (closeAt) {
      w.reopen(a);
      await w.pass(REST * 2 + 30 * MIN, 10 * MIN);
      await w.end(`closed at request ${closeAt}`);
    }
    return calls;
  };
  const all = await count(0);
  assert.ok(all > 10, `${all} requests in a round`);
  for (let k = 1; k <= all; k++) await count(k);
});

test('cleanup: an app without cleanup beside one that cleans', async () => {
  const w = world();
  const { b, c } = await three(w, { c: { cleanup: false } });
  await w.history([b, c], ABOVE * 2);
  await w.pass(REST + 30 * MIN, 10 * MIN);
  assert.ok(w.removed.length > 0);
  await w.history([b, c], 10);
  await w.end('an app without cleanup');
});

const stateOf = (d: Device) => JSON.parse(d.backend.data.records.get('state')!) as { device: string; clean: { id: string } | null; rejected: string[] };
const removedBy = (w: World, d: Device) => w.removed.filter((r) => r.by === d.name);
const providerOf = (d: Device) => (d.engine as unknown as { cloud: CloudProvider }).cloud;
/** The goes of a device's removals: a go is one exchange, and the clock stands still in it here. */
const goesOf = (w: World, d: Device) => [...Map.groupBy(removedBy(w, d), (r) => r.at).values()];

test('cleanup: a round costs the others no recovery snapshot while two people type through it', async () => {
  const w = world();
  const { a, b, c } = await three(w);
  await w.history([b, c], ABOVE * 3);
  const typing = async (t: number) => {
    if (t % 10_000 === 0) await w.edit(b);
    if (t % 13_000 === 0) await w.edit(c);
  };
  // B and C type every 10 and 13 s all through the round, and a removal takes 20 s.
  w.hooks.removed = async (d) => {
    if (d === a) await w.pass(20_000, 1000, typing);
  };
  await w.passUntil('R rests', () => a.whys.includes('resting'));
  await w.pass(REST - 10 * MIN, 10 * MIN);
  const from = w.clock.now;
  const writes = w.recWrites.length;
  await w.pass(90 * MIN, 1000, typing);
  w.hooks.removed = undefined;
  assert.ok(removedBy(w, a).length > ABOVE, `${removedBy(w, a).length} removed`);
  const during = w.recWrites.slice(writes).filter((x) => x.at >= from && x.by !== 'A');
  if (process.env.CLEANUP_REPORT) console.log(JSON.stringify({ removed: removedBy(w, a).length, written: during.map((x) => x.by), reads: Object.fromEntries(w.recReads) }));
  assert.deepEqual(during, [], 'the others judge the removals by a listing');
  await w.end('typing through a round');
});

test('cleanup: an edit on the cleaner stops the go, and the next quiet exchange goes on', async () => {
  const w = world();
  const { a, b, c } = await three(w);
  await w.history([b, c], ABOVE + 5);
  let edited = 0;
  w.hooks.removed = async (d) => {
    if (d !== a || removedBy(w, a).length !== 3) return;
    await w.edit(a);
    edited = w.clock.now;
  };
  await w.passUntil('the edit', () => edited > 0);
  w.hooks.removed = undefined;
  assert.equal(removedBy(w, a).length, 3, 'the go stopped at once');
  assert.equal(goesOf(w, a).length, 1);
  await w.pass(30 * MIN, MIN);
  assert.ok(removedBy(w, a).length > 3, 'the rest went');
  assert.ok(removedBy(w, a).every((r) => r.at <= edited || r.at - edited < 20 * MIN), 'at the next quiet exchange, not a rest later');
  await w.end('an edit stops the go');
});

test('cleanup: a note another tab writes stops the go', async () => {
  const w = world();
  const { a, b, c } = await three(w);
  await w.history([b, c], ABOVE + 5);
  let told = false;
  w.hooks.removed = async (d) => {
    if (d !== a || told) return;
    told = true;
    // The other tab saves; this tab hears of it through start() only.
    await a.backend.write({ put: [['other-tab', JSON.stringify({ ...Object.values(seedNotes(w.clock.now))[0], id: 'other-tab', parentId: null })]], remove: [] });
    a.engine.start();
  };
  await w.passUntil('the note', () => told);
  w.hooks.removed = undefined;
  assert.equal(removedBy(w, a).length, 1, 'the go stopped');
  await w.end('another tab');
});

test('cleanup: a backlog larger than a go goes in several goes under one R, snapshots too', async () => {
  const w = world();
  const { a, b, c } = await three(w, { a: { cleanup: { above: ABOVE, rest: REST, most: 10 } }, b: { cleanup: false, snapshotEvery: 10 } });
  await w.history([b, c], ABOVE * 3);
  await w.passUntil('R rests', () => a.whys.includes('resting'));
  const r = stateOf(a).clean!.id;
  const clock = clockOf(w.cloud.get(r)!.text);
  await w.passUntil('the round ends', () => a.whys.includes('done'));
  assert.ok(removedBy(w, a).length > 30, `${removedBy(w, a).length} removed in goes of 10`);
  assert.ok(goesOf(w, a).every((g) => g.length <= 10), goesOf(w, a).map((g) => g.length).join(' '));
  assert.ok(removedBy(w, a).some((x) => x.name.startsWith('s.')), 'snapshots went too');
  // Of what R covers, only the newest packet of each device id is left.
  const left = w.names().filter((n) => PACKET.test(n) && Number(PACKET.exec(n)![2]) <= (clock[PACKET.exec(n)![1]] ?? 0));
  assert.equal(left.length, new Set(left.map((n) => PACKET.exec(n)![1])).size, left.join(' '));
  await w.end('backlog');
});

test('cleanup: a page here that cannot be sent does not hold a round back', async () => {
  const w = world();
  const { a, b, c } = await three(w);
  await a.backend.write({ put: [['broken', JSON.stringify({ id: 'broken', title: 7 })]], remove: [] });
  a.engine.edited();
  await w.history([b, c], ABOVE + 5);
  await w.pass(REST + 30 * MIN, 10 * MIN);
  assert.deepEqual(stateOf(a).rejected, ['broken']);
  assert.ok(removedBy(w, a).length > 0, a.whys.join(' '));
});

test('cleanup: a note saved while R is proved is no refusal', async () => {
  const w = world();
  const { a, b, c } = await three(w);
  await w.history([b, c], ABOVE + 5);
  const read = a.backend.readSync.bind(a.backend);
  let saves = 0;
  a.backend.readSync = async (ids, query) => {
    if (ids === 'all' && query?.pendingNotes === false && saves < 1) {
      saves++;
      a.store.update(Object.keys(a.store.getSnapshot().notes)[0], { title: 'meanwhile' });
      await a.store.flush();
    }
    return read(ids, query);
  };
  await w.pass(REST + 30 * MIN, 10 * MIN);
  assert.equal(saves, 1);
  assert.ok(!a.whys.includes('refused') && a.whys.includes('done'), a.whys.join(' '));
  await w.end('a save during the proof');
});

test('cleanup: every housekeeping snapshot is read, once; one R does not cover stays, whatever its name', async () => {
  const w = world();
  const { a, b, c } = await three(w, { b: { cleanup: false, snapshotEvery: 4 } });
  await w.history([b, c], ABOVE + 5);
  await w.passUntil('R rests', () => a.whys.includes('resting'));
  const r = w.cloud.get(stateOf(a).clean!.id)!;
  const clock = clockOf(r.text);
  const maker = stateOf(b).device;
  const covered = [...w.cloud.values()].flatMap((f) => {
    const m = PACKET.exec(f.name);
    const p = m && Number(m[2]) <= (clock[m[1]] ?? 0) ? parsePacket(f.text) : null;
    return p?.ok ? [p.value] : [];
  });
  // Another install under B's id: what R covers but B's last packets, and one packet nobody else has. Its name
  // counts as many packets as R or fewer, and is the newest of B's: the first a go reads.
  const other = Replica.create('y'.repeat(32)).commit({ only: { ...Object.values(seedNotes(w.clock.now))[0], id: 'only', parentId: null } }).packet!;
  let name = '';
  let fork: Replica;
  for (let drop = 1; ; drop++) {
    fork = Replica.create(maker);
    fork.receive([...covered.filter((p) => p.device !== maker || p.seq <= clock[maker] - drop), other]);
    name = `s.${Object.values(fork.applied()).reduce((x, y) => x + y, 0)}.${maker}.json`;
    if (!w.names().includes(name)) break;
  }
  await providerOf(b).create(name, new TextEncoder().encode(encodeSnapshot(fork.snapshot())));
  await w.passUntil('the round ends', () => a.whys.includes('done'));
  assert.ok(removedBy(w, a).some((x) => x.name.startsWith('s.') && x.name.endsWith(`.${maker}.json`)), 'snapshots of B R covers go');
  assert.ok(w.names().includes(name), `${name} stays`);
  assert.equal(w.snapReads.filter((x) => x.by === 'A' && x.name === name).length, 1, 'read once in the round');
  const under = w.names().filter((n) => n.startsWith('s.') && n !== name && Number(n.split('.')[1]) <= Number(r.name.split('.')[1]));
  assert.deepEqual(under, [], 'every other snapshot R covers went');
  assert.deepEqual(w.problems, []);
});

test('cleanup: a second file under R\'s name with other bytes keeps every file of its maker', async () => {
  const w = world();
  const { a, b, c } = await three(w);
  await w.history([a, b, c], ABOVE + 6);
  await w.passUntil('R rests', () => a.whys.includes('resting'));
  const { id, device } = { id: stateOf(a).clean!.id, device: stateOf(a).device };
  const r = w.cloud.get(id)!;
  const copy = JSON.parse(r.text) as { pages: unknown[] };
  copy.pages.reverse();
  await (b.engine as unknown as { cloud: CloudProvider }).cloud.create(r.name, new TextEncoder().encode(JSON.stringify(copy)));
  await w.pass(REST, 10 * MIN);
  assert.ok(removedBy(w, a).length > 0, 'the others\' packets go');
  assert.ok(!w.removed.some((x) => x.name.includes(`.${device}.`)), 'nothing of A goes');
});

test('cleanup: the newest packet R covers of a device stays, though a newer one is listed', async () => {
  const w = world();
  const { a, b, c } = await three(w);
  await w.history([b, c], ABOVE + 5);
  await w.passUntil('R rests', () => a.whys.includes('resting'));
  const clock = clockOf(w.cloud.get(stateOf(a).clean!.id)!.text);
  const dev = stateOf(b).device;
  await w.history([b], 2);
  await w.pass(REST, 10 * MIN);
  assert.ok(removedBy(w, a).some((x) => x.name.startsWith(`p.${dev}.`)));
  assert.ok(w.names().includes(`p.${dev}.${clock[dev]}.json`), 'the newest packet R covers stays');
  await w.end('newest covered');
});

test('cleanup: a go reads snapshots for no more than R\'s length twice; the rest are read in later goes', async () => {
  const w = world();
  // B writes a housekeeping snapshot every 4 packets: ten of them under R, each about as long as R.
  const { a, b, c } = await three(w, { b: { cleanup: false, snapshotEvery: 4 } });
  await w.history([b, c], ABOVE + 10);
  await w.passUntil('R rests', () => a.whys.includes('resting'));
  const r = w.cloud.get(stateOf(a).clean!.id)!;
  const rest = w.snapReads.length;
  const under = w.names().filter((n) => n.startsWith('s.') && Number(n.split('.')[1]) <= Number(r.name.split('.')[1])).length;
  assert.ok(under >= 6, `${under} snapshots under R`);
  await w.passUntil('the round ends', () => a.whys.includes('done'));
  // A go is one exchange, and the clock stands still in it here: reads of R itself left aside.
  const reads = w.snapReads.slice(rest).filter((x) => x.by === 'A' && x.name !== r.name);
  const goes = [...Map.groupBy(reads, (x) => x.at).values()];
  assert.ok(goes.length >= 3, `${goes.length} goes`);
  // The bytes downloaded: no more than R's length twice, or the one snapshot a go always reads.
  for (const go of goes) {
    const bytes = go.reduce((n, x) => n + x.bytes, 0);
    assert.ok(bytes <= Math.max(2 * r.text.length, ...go.map((x) => x.bytes)), `${bytes} bytes read in a go, R ${r.text.length}`);
  }
  assert.equal(w.names().filter((n) => n.startsWith('s.') && Number(n.split('.')[1]) <= Number(r.name.split('.')[1])).length, 0, 'every snapshot R covers went');
  await w.end('snapshots a few a go');
});

test('cleanup: a note storage shows that R does not hold refuses R', async () => {
  const w = world();
  const { a, b, c } = await three(w);
  await w.history([b, c], ABOVE - 1);
  // Storage holds a title the replica never took in, with nothing pending: R would not give it back.
  const [id, raw] = [...a.backend.data.notes].find(([, n]) => typeof n === 'string' && !JSON.parse(n).deletedAt)!;
  a.backend.data.notes.set(id, JSON.stringify({ ...JSON.parse(raw as string), title: 'only in storage' }));
  await w.history([b, c], 6);
  await w.pass(REST + 30 * MIN, 10 * MIN);
  assert.ok(a.whys.includes('refused') && !a.whys.includes('resting'), a.whys.join(' '));
  assert.equal(w.recWrites.filter((x) => x.by === 'A').length, 0, 'no R went up');
  assert.equal(w.removed.length, 0);
});

for (const how of ['ahead', 'back'] as const) {
  test(`cleanup: R rests a day of the cloud's time, a device's clock set ${how} by days or not`, async () => {
    const w = world();
    const { a, b, c } = await three(w);
    await w.history([b, c], ABOVE + 5);
    await w.passUntil('R rests', () => a.whys.includes('resting'));
    // The devices' clocks go two rests off the cloud's; their timers are set again.
    w.server.skew = (how === 'ahead' ? 1 : -1) * 2 * REST;
    w.clock.now += w.server.skew;
    for (const d of [a, b, c]) w.reopen(d);
    await w.pass(REST / 2, 10 * MIN);
    assert.equal(w.removed.length, 0, 'half a rest of the cloud: nothing goes');
    await w.pass(REST, 10 * MIN);
    assert.ok(removedBy(w, a).length > 0, 'a rest of the cloud: it goes');
    await w.end(`clock ${how}`);
  });
}

test('cleanup: R the full listing does not show yet waits, and looks again an hour later', async () => {
  const w = world();
  const { a, b, c } = await three(w);
  await w.history([b, c], ABOVE + 5);
  await w.passUntil('R rests', () => a.whys.includes('resting'));
  const r = stateOf(a).clean!.id;
  let hide = true;
  w.hooks.changes = async (d, cursor, page) => (d === a && hide && cursor === null ? { ...page, files: page.files.filter((f) => f.id !== r) } : page);
  const lists = w.lists.get('A') ?? 0;
  await w.pass(REST + 2 * HOUR, 10 * MIN);
  assert.ok(a.whys.includes('unlisted'), a.whys.join(' '));
  assert.equal(w.removed.length, 0, 'nothing goes while R is not listed');
  // A look an hour, besides the hourly check of the listing: every exchange would be eighteen.
  assert.ok((w.lists.get('A') ?? 0) - lists <= 8, `${(w.lists.get('A') ?? 0) - lists} full listings in three hours`);
  hide = false;
  w.hooks.changes = undefined;
  await w.pass(2 * HOUR, 10 * MIN);
  assert.ok(removedBy(w, a).length > 0, 'listed, it goes on');
  await w.end('R not listed');
});

test('cleanup: R that reads otherwise after its rest, though as long, ends the round', async () => {
  const w = world();
  const { a, b, c } = await three(w);
  await w.history([b, c], ABOVE + 5);
  await w.passUntil('R rests', () => a.whys.includes('resting'));
  const r = stateOf(a).clean!.id;
  w.hooks.read = (d, id, data) => {
    if (d !== a || id !== r) return data;
    const changed = data.slice();
    changed[changed.length - 2] = changed[changed.length - 2] === 0x5d ? 0x7d : 0x5d;
    return changed;
  };
  await w.pass(REST + 30 * MIN, 10 * MIN);
  w.hooks.read = undefined;
  assert.ok(a.whys.includes('gone'), a.whys.join(' '));
  assert.equal(w.removed.length, 0);
});

test('cleanup: a round with a debt open here does not begin its removals', async () => {
  const w = world();
  const { a, b, c } = await three(w);
  await w.history([b, c], ABOVE + 5);
  await w.passUntil('R rests', () => a.whys.includes('resting'));
  // The rest is over; the person has just deleted a file, and A's exchange finds it: a debt here, quiet a minute.
  w.clock.now += REST;
  w.person = true;
  const [id] = [...w.cloud].find(([, f]) => f.name.startsWith('p.'))!;
  await providerOf(b).remove(id);
  let early = 0;
  w.hooks.removed = async (d) => {
    if (d === a && (stateOf(a) as { debt?: unknown }).debt) early++;
  };
  let opened = false;
  for (let t = 0; t < 20 && !opened; t++) {
    await w.pass(MIN, MIN);
    opened = !!(stateOf(a) as { debt?: unknown }).debt;
  }
  assert.ok(opened, 'a debt is open');
  assert.equal(early, 0, 'no removal while the debt is open');
  await w.pass(30 * MIN, MIN);
  w.hooks.removed = undefined;
  assert.ok(removedBy(w, a).length > 0, 'the debt settled, the go comes');
});

test('cleanup: an R whose clock claims one packet more than it holds refuses', async () => {
  const w = world();
  const { a, b, c } = await three(w);
  const snapshot = Replica.prototype.snapshot;
  const device = stateOf(a).device;
  Replica.prototype.snapshot = function (this: Replica) {
    const s = snapshot.call(this);
    if (this.device !== device) return s;
    const [d] = Object.keys(s.clock).filter((k) => k !== device);
    return d ? { ...s, clock: { ...s.clock, [d]: s.clock[d] + 1 } } : s;
  };
  try {
    await w.history([b, c], ABOVE + 5);
    await w.pass(REST + 30 * MIN, 10 * MIN);
  } finally {
    Replica.prototype.snapshot = snapshot;
  }
  assert.ok(a.whys.includes('refused') && !a.whys.includes('resting'), a.whys.join(' '));
  assert.equal(w.recWrites.filter((x) => x.by === 'A').length, 0, 'no R went up');
  assert.equal(w.removed.length, 0);
});

test('cleanup: the app closed in a go goes on when opened again', async () => {
  const w = world();
  const { a, b, c } = await three(w);
  await w.history([b, c], ABOVE + 5);
  await w.passUntil('R rests', () => a.whys.includes('resting'));
  a.closeAt = 1e9;
  w.hooks.removed = async (d) => {
    if (d === a && removedBy(w, a).length === 3) a.closeAt = a.calls + 1;
  };
  await w.passUntil('three removals', () => removedBy(w, a).length === 3);
  await w.pass(MIN, MIN);
  w.hooks.removed = undefined;
  assert.equal(removedBy(w, a).length, 3);
  const closed = w.clock.now;
  w.reopen(a);
  await w.pass(30 * MIN, MIN);
  assert.ok(removedBy(w, a).length > 3, 'the rest went');
  assert.ok(removedBy(w, a).slice(3).every((r) => r.at - closed < 30 * MIN), 'soon after it opened again');
  await w.end('closed in a go');
});

test('cleanup: the next round waits a rest after the last, whatever was written since', async () => {
  const w = world();
  const { a, b, c } = await three(w);
  await w.history([b, c], ABOVE + 5);
  await w.passUntil('the round ends', () => a.whys.includes('done'));
  const ended = w.clock.now;
  const round = () => (stateOf(a).clean as { name: string } | null)?.name ?? null;
  assert.equal(round(), null);
  // The debts the removals opened are settled first; the packets after them are beyond every recovery snapshot.
  await w.pass(15 * MIN, MIN);
  await w.history([b, c], ABOVE + 5);
  for (let t = w.clock.now; t < ended + REST - 5 * MIN; t = w.clock.now) {
    await w.pass(MIN, MIN);
    assert.equal(round(), null, 'no round before a rest');
  }
  await w.pass(30 * MIN, 10 * MIN);
  assert.ok(round(), 'a round a rest later');
  await w.end('a rest between rounds');
});

test('cleanup: a packet deleted while the listing runs is not the newest kept', async () => {
  const w = world();
  const { a, b, c } = await three(w);
  await w.history([b, c], ABOVE + 5);
  await w.passUntil('R rests', () => a.whys.includes('resting'));
  const clock = clockOf(w.cloud.get(stateOf(a).clean!.id)!.text);
  const dev = stateOf(b).device;
  const newest = [...w.cloud].find(([, f]) => f.name === `p.${dev}.${clock[dev]}.json`)![0];
  // An exchange just before the rest ends takes any check of the listing that is due: the first full listing after
  // the rest is the go's.
  w.clock.now += REST - 12 * MIN;
  await w.pass(10 * MIN, 10 * MIN);
  // The person deletes B's newest packet R covers once a page of the go's listing showed it: the feed after the
  // listing reports it removed.
  let done = false;
  w.hooks.changes = async (d, _cursor, page) => {
    if (d !== a || done || !page.files.some((f) => f.id === newest)) return page;
    done = true;
    w.person = true;
    await providerOf(b).remove(newest);
    return page;
  };
  await w.pass(20 * MIN, MIN);
  w.hooks.changes = undefined;
  assert.ok(done && removedBy(w, a).length > 0, `${done} ${a.whys.join(' ')}`);
  assert.ok(w.names().some((n) => n.startsWith(`p.${dev}.`) && Number(PACKET.exec(n)![2]) <= clock[dev]), 'a packet R covers of B is left');
});

test('cleanup: R in the trash ends the round, nothing removed', async () => {
  const w = world();
  const { a, b, c } = await three(w);
  await w.history([b, c], ABOVE + 5);
  await w.passUntil('R rests', () => a.whys.includes('resting'));
  w.trash(stateOf(a).clean!.id);
  await w.pass(REST + 30 * MIN, 10 * MIN);
  assert.ok(a.whys.includes('gone'), a.whys.join(' '));
  assert.equal(w.removed.length, 0);
});

test('cleanup: R deleted or trashed in the middle of a go stops it before the snapshots', async () => {
  for (const how of ['deleted', 'trashed'] as const) {
    const w = world();
    const { a, b, c } = await three(w, { b: { cleanup: false, snapshotEvery: 10 } });
    await w.history([b, c], ABOVE + 5);
    await w.passUntil('R rests', () => a.whys.includes('resting'));
    const r = stateOf(a).clean!.id;
    let gone = 0;
    w.hooks.removed = async (d) => {
      if (d !== a || gone || removedBy(w, a).length !== 5) return;
      w.person = true;
      if (how === 'trashed') w.trash(r);
      else await providerOf(b).remove(r);
      gone = w.clock.now;
    };
    await w.pass(REST, 10 * MIN);
    w.hooks.removed = undefined;
    assert.ok(gone, how);
    // The next go, a rest later, finds R gone.
    await w.pass(REST + 30 * MIN, 10 * MIN);
    assert.ok(!removedBy(w, a).some((x) => x.name.startsWith('s.') || x.name.startsWith('r.')), `${how}: no snapshot went after R`);
    assert.ok(a.whys.includes('gone'), `${how}: ${a.whys.join(' ')}`);
  }
});

test('cleanup: R deleted in the middle of a long go stops it within 200 removals', async () => {
  const w = world();
  const { a, b, c } = await three(w, { a: { cleanup: { above: 260, rest: REST, most: 2000 } } });
  await w.history([b, c], 270);
  await w.passUntil('R rests', () => a.whys.includes('resting'));
  const r = stateOf(a).clean!.id;
  let at = 0;
  w.hooks.removed = async (d) => {
    if (d !== a || at) return;
    w.person = true;
    await providerOf(b).remove(r);
    at = removedBy(w, a).length;
  };
  await w.pass(REST, 10 * MIN);
  w.hooks.removed = undefined;
  const after = removedBy(w, a).length - at;
  assert.ok(after > 0 && after < 200, `${after} removed after R went`);
});

for (const call of ['sync', 'wake'] as const) {
  test(`cleanup: ${call}() stops a go at once`, async () => {
    const w = world();
    const { a, b, c } = await three(w);
    await w.history([b, c], ABOVE + 5);
    await w.passUntil('R rests', () => a.whys.includes('resting'));
    let asked: Promise<void> | null = null;
    w.hooks.removed = async (d) => {
      if (d !== a || asked || removedBy(w, a).length !== 2) return;
      asked = Promise.resolve(a.engine[call]());
    };
    await w.passUntil('asked', () => !!asked);
    w.hooks.removed = undefined;
    // The exchange asked for runs: sync() resolves with it, wake() has it at once.
    await asked;
    await w.pass(1000, 1000);
    assert.equal(removedBy(w, a).length, 2, 'the go stopped, and the exchange asked for removes nothing');
    await w.pass(30 * MIN, MIN);
    assert.ok(removedBy(w, a).length > 2, 'a quiet exchange goes on');
    await w.end(`${call}() in a go`);
  });
}

test('cleanup: R that cannot go up for the line is tried again an hour later', async () => {
  const w = world();
  const { a, b, c } = await three(w);
  let tries = 0;
  w.hooks.create = (d, name) => {
    if (d !== a || !name.startsWith('r.')) return;
    tries++;
    if (tries === 1) throw new CloudError('offline', 'Down');
  };
  await w.history([b, c], ABOVE + 5);
  await w.passUntil('the first try', () => tries === 1);
  await w.pass(50 * MIN, MIN);
  assert.equal(tries, 1, 'no try within the hour');
  await w.pass(30 * MIN, MIN);
  assert.equal(tries, 2, 'one an hour later');
  w.hooks.create = undefined;
  await w.end('R after the line failed');
});

test('cleanup: off by default, and off without judgeByListing, which the report names', async () => {
  for (const [options, because] of [[{ cleanup: undefined }, undefined], [{ cleanup: true, judgeByListing: false }, 'judgeByListing'], [{ cleanup: { above: ABOVE }, judgeByListing: false }, 'judgeByListing']] as const) {
    const w = world();
    const { a, b, c } = await three(w, { a: options });
    await w.history([b, c], ABOVE + 5);
    await w.pass(REST + 30 * MIN, 10 * MIN);
    assert.deepEqual(a.engine.cleanupReport(), { why: 'off', removed: 0, ...(because ? { because } : {}) }, JSON.stringify(options));
    assert.equal(w.removed.length, 0);
    assert.ok(!w.recWrites.some((x) => x.by === 'A'), 'no R');
    const state = JSON.parse(a.backend.data.records.get('state')!) as Record<string, unknown>;
    assert.ok(!('clean' in state) && !('cleanAt' in state), 'nothing of cleanup in the state');
  }
});

test('cleanup: no round before a listing answers for a debt', async () => {
  const w = world();
  // A listing answers once the memory of removals ran three days, in the engine's own time.
  const { a, b, c } = await three(w, { a: { linger: 72 * HOUR } });
  await w.history([b, c], ABOVE + 5);
  for (let i = 0; i < 12; i++) await w.pass(4 * HOUR, 10 * MIN);
  assert.equal(w.recWrites.filter((x) => x.by === 'A').length, 0, 'no R in two days');
  assert.ok(a.whys.includes('later'), a.whys.join(' '));
  for (let i = 0; i < 12; i++) await w.pass(4 * HOUR, 10 * MIN);
  assert.ok(w.recWrites.some((x) => x.by === 'A') && w.removed.length > 0, a.whys.join(' '));
  await w.end('a listing answers first');
});

test('cleanup: a removal that fails stops the go; an hour later it goes on', async () => {
  const w = world();
  const { a, b, c } = await three(w);
  await w.history([b, c], ABOVE + 5);
  await w.passUntil('R rests', () => a.whys.includes('resting'));
  const remove = providerOf(a).remove;
  let failed = 0;
  providerOf(a).remove = async (id, signal) => {
    if (!failed && removedBy(w, a).length === 2) {
      failed = w.clock.now;
      throw new CloudError('other', 'Forbidden');
    }
    return remove(id, signal);
  };
  await w.passUntil('the failure', () => failed > 0);
  await w.pass(50 * MIN, MIN);
  assert.equal(removedBy(w, a).length, 2, 'nothing more within the hour');
  await w.pass(30 * MIN, MIN);
  assert.ok(removedBy(w, a).length > 2, 'an hour later it goes on');
  await w.end('a removal fails');
});

test('cleanup: sync() while a go lists resolves without a removal; a quiet exchange goes on', async () => {
  const w = world();
  const { a, b, c } = await three(w);
  await w.history([b, c], ABOVE + 5);
  await w.passUntil('R rests', () => a.whys.includes('resting'));
  // Just before the rest ends, an exchange takes any check of the listing that is due.
  w.clock.now += REST - 12 * MIN;
  await w.pass(10 * MIN, 10 * MIN);
  let asked: Promise<void> | null = null;
  w.hooks.changes = async (d, cursor, page) => {
    if (d === a && cursor === null && !asked) asked = a.engine.sync();
    return page;
  };
  await w.passUntil('asked', () => !!asked);
  w.hooks.changes = undefined;
  await asked;
  assert.equal(removedBy(w, a).length, 0, 'sync() waited for no removal');
  await w.pass(30 * MIN, MIN);
  assert.ok(removedBy(w, a).length > 0, 'a quiet exchange goes on');
  await w.end('sync() while a go lists');
});

test('cleanup: R removed while the memory began anew ends the round: it is read by id, not looked for every hour', async () => {
  const w = world();
  const { a, b, c } = await three(w);
  await w.history([b, c], ABOVE + 5);
  await w.passUntil('R rests', () => a.whys.includes('resting'));
  const r = stateOf(a).clean!.id;
  // A is away; the person deletes R; every cursor A had has expired when it comes back: its memory begins anew,
  // without R.
  const old = new Set<string>();
  let collecting = true;
  w.hooks.changes = async (d, cursor, page) => {
    if (d === a && cursor !== null && old.has(cursor)) throw new CloudError('cursor', 'Expired');
    if (d === a && collecting) old.add(page.cursor);
    return page;
  };
  await w.pass(10 * MIN, 10 * MIN);
  collecting = false;
  a.away = true;
  w.person = true;
  await providerOf(b).remove(r);
  await w.pass(HOUR, 10 * MIN);
  const expired = old.size;
  a.away = false;
  const before = w.lists.get('A') ?? 0;
  await w.pass(2 * HOUR, 10 * MIN);
  w.hooks.changes = undefined;
  assert.ok(expired > 0 && (w.lists.get('A') ?? 0) > before, 'listed anew after the cursor expired');
  assert.ok(a.whys.includes('gone'), a.whys.join(' '));
  assert.notEqual(stateOf(a).clean?.id, r, 'the round of that R ended');
  await w.end('R gone beyond the memory');
});

test('cleanup: a listed file left to read holds a go back', async () => {
  const w = world();
  const { a, b, c } = await three(w);
  await w.history([b, c], ABOVE + 5);
  await w.passUntil('R rests', () => a.whys.includes('resting'));
  // More files than one exchange reads come at once, as the rest ends.
  w.clock.now += REST + MIN;
  for (let i = 0; i < 120; i++) {
    await w.edit(b);
    await b.engine.sync();
  }
  let early = 0;
  w.hooks.removed = async (d) => {
    const left = Object.values((JSON.parse(a.backend.data.records.get('state')!) as { files: Record<string, { failed?: string }> }).files).some((x) => !x.failed);
    if (d === a && left) early++;
  };
  await w.pass(30 * MIN, MIN);
  w.hooks.removed = undefined;
  assert.ok(removedBy(w, a).length > 0, a.whys.join(' '));
  assert.equal(early, 0, 'no removal while a listed file waits to be read');
});

test('cleanup: a packet not uploaded yet holds a round back', async () => {
  const w = world();
  const { a, b, c } = await three(w);
  await w.history([b, c], ABOVE + 5);
  await w.passUntil('R rests', () => a.whys.includes('resting'));
  w.clock.now += REST - 5 * MIN;
  // A's own packet cannot go up for a while: it waits in the outbox.
  let down = true;
  w.hooks.create = (d, name) => {
    if (d === a && name.startsWith('p.') && down) throw new CloudError('full', 'Full');
  };
  await w.edit(a);
  let early = 0;
  w.hooks.removed = async (d) => {
    if (d === a && [...a.backend.data.records.keys()].some((k) => k.startsWith('out:'))) early++;
  };
  await w.pass(30 * MIN, MIN);
  assert.equal(removedBy(w, a).length, 0, 'nothing while the packet waits');
  down = false;
  await w.pass(30 * MIN, MIN);
  w.hooks.removed = undefined;
  w.hooks.create = undefined;
  assert.equal(early, 0);
  assert.ok(removedBy(w, a).length > 0, 'once it is up');
  await w.end('an outbox first');
});

test('cleanup: R is read back once in a round, however many goes it takes', async () => {
  const w = world();
  const { a, b, c } = await three(w, { a: { cleanup: { above: ABOVE, rest: REST, most: 10 } } });
  await w.history([b, c], ABOVE * 3);
  await w.passUntil('R rests', () => a.whys.includes('resting'));
  const r = stateOf(a).clean!.id;
  const reads = () => w.snapReads.filter((x) => x.by === 'A' && x.name === w.cloud.get(r)?.name).length;
  const before = reads();
  await w.passUntil('the round ends', () => a.whys.includes('done'));
  assert.ok(goesOf(w, a).length >= 3, `${goesOf(w, a).length} goes`);
  assert.equal(reads() - before, 1);
});

test('cleanup: a copy under one name that cannot be read counts as differing: its maker keeps every file', async () => {
  const w = world();
  const { a, b, c } = await three(w);
  await w.history([b, c], ABOVE + 5);
  await w.passUntil('R rests', () => a.whys.includes('resting'));
  // A retry duplicate of one of B's early packets; reading one copy fails on A.
  const dev = stateOf(b).device;
  const [id, first] = [...w.cloud].find(([, f]) => f.name === `p.${dev}.2.json`)!;
  const copy = await providerOf(b).create(first.name, new TextEncoder().encode(first.text));
  w.hooks.read = (d, at, data) => {
    if (d === a && at === copy.id) throw new CloudError('other', 'Forbidden for this file');
    return data;
  };
  await w.pass(REST, 10 * MIN);
  w.hooks.read = undefined;
  assert.ok(removedBy(w, a).length > 0, 'the others go');
  assert.ok(!removedBy(w, a).some((x) => x.name.includes(`.${dev}.`)), 'nothing of B');
  assert.ok(w.cloud.has(id));
});

test('cleanup: a page the replica holds and storage does not show refuses R', async () => {
  const w = world();
  const { a, b, c } = await three(w);
  await w.history([b, c], ABOVE - 1);
  // Storage lost a note the replica holds, with nothing pending.
  const [id] = [...a.backend.data.notes].find(([, n]) => typeof n === 'string' && !JSON.parse(n).deletedAt)!;
  a.backend.data.notes.delete(id);
  await w.history([b, c], 6);
  await w.pass(REST + 30 * MIN, 10 * MIN);
  assert.ok(a.whys.includes('refused') && !a.whys.includes('resting'), a.whys.join(' '));
  assert.equal(w.recWrites.filter((x) => x.by === 'A').length, 0, 'no R went up');
});

test('cleanup: R the cloud is too full for is tried again a rest later, not in an hour', async () => {
  const w = world();
  const { a, b, c } = await three(w, { a: { cleanup: { above: ABOVE, rest: 3 * HOUR, most: 2000 } } });
  let tries = 0;
  w.hooks.create = (d, name) => {
    if (d !== a || !name.startsWith('r.')) return;
    if (++tries === 1) throw new CloudError('full', 'Full');
  };
  await w.history([b, c], ABOVE + 5);
  await w.passUntil('the first try', () => tries === 1);
  await w.pass(2 * HOUR, 10 * MIN);
  assert.equal(tries, 1, 'no try within two hours');
  await w.pass(2 * HOUR, 10 * MIN);
  assert.equal(tries, 2, 'one a rest later');
  w.hooks.create = undefined;
});

for (const what of ['listing', 'read of R', 'feed in the go'] as const) {
  test(`cleanup: a ${what} that fails waits an hour`, async () => {
    const w = world();
    const { a, b, c } = await three(w, { b: { cleanup: false, snapshotEvery: 10 } });
    await w.history([b, c], ABOVE + 5);
    await w.passUntil('R rests', () => a.whys.includes('resting'));
    const r = stateOf(a).clean!.id;
    w.clock.now += REST - 12 * MIN;
    await w.pass(10 * MIN, 10 * MIN);
    let failed = 0;
    let lists = 0;
    w.hooks.changes = async (d, cursor, page) => {
      if (d !== a) return page;
      if (cursor === null) lists++;
      if (what === 'listing' && cursor === null && !failed) failed = w.clock.now;
      if (what === 'feed in the go' && cursor !== null && removedBy(w, a).length && !failed) failed = w.clock.now;
      if (failed === w.clock.now && (what === 'listing' || what === 'feed in the go')) throw new CloudError('offline', 'Down');
      return page;
    };
    w.hooks.read = (d, id, data) => {
      if (d === a && id === r && what === 'read of R' && !failed) {
        failed = w.clock.now;
        throw new CloudError('offline', 'Down');
      }
      return data;
    };
    await w.passUntil('the failure', () => failed > 0);
    const at = lists;
    const removed = removedBy(w, a).length;
    await w.pass(50 * MIN, 10 * MIN);
    assert.equal(removedBy(w, a).length, removed, 'nothing more within the hour');
    assert.ok(lists - at <= 1, `${lists - at} listings within the hour`);
    w.hooks.changes = undefined;
    w.hooks.read = undefined;
    await w.pass(30 * MIN, 10 * MIN);
    assert.ok(removedBy(w, a).length > removed, 'an hour later it goes on');
  });
}

test('cleanup: a go reads no snapshot whose name counts more packets than R, nor any while the packets fill it', async () => {
  const w = world();
  const { a, b, c } = await three(w, { a: { cleanup: { above: ABOVE, rest: REST, most: 10 } }, b: { cleanup: false, snapshotEvery: 5 } });
  await w.history([b, c], ABOVE * 3);
  await w.passUntil('R rests', () => a.whys.includes('resting'));
  const r = w.cloud.get(stateOf(a).clean!.id)!;
  const total = Number(r.name.split('.')[1]);
  // Snapshots written after R count more packets than it covers.
  await w.history([b, c], 20);
  assert.ok(w.names().some((n) => n.startsWith('s.') && Number(n.split('.')[1]) > total));
  const from = w.snapReads.length;
  await w.passUntil('the round ends', () => a.whys.includes('done'));
  const reads = w.snapReads.slice(from).filter((x) => x.by === 'A' && x.name.startsWith('s.'));
  assert.ok(reads.length > 0);
  assert.ok(!reads.some((x) => Number(x.name.split('.')[1]) > total), 'none above R');
  // A go that removed ten packets read no snapshot.
  for (const go of goesOf(w, a)) if (go.length === 10 && go.every((x) => x.name.startsWith('p.'))) {
    assert.ok(!reads.some((x) => x.at === go[0].at), 'no snapshot read in a go the packets fill');
  }
});

test('cleanup: a pause after a round on a clock set ahead ends when the clock is right again', async () => {
  const w = world();
  const { a, b, c } = await three(w);
  await w.history([b, c], ABOVE + 5);
  await w.passUntil('R rests', () => a.whys.includes('resting'));
  // A's clock goes a week ahead of the cloud's while R rests and its round ends; then right again.
  w.clock.now += 7 * DAY;
  w.server.skew += 7 * DAY;
  for (const d of [a, b, c]) w.reopen(d);
  await w.passUntil('the round ends', () => a.whys.includes('done'));
  const ended = w.clock.now - w.server.skew;
  w.clock.now -= 7 * DAY;
  w.server.skew -= 7 * DAY;
  for (const d of [a, b, c]) w.reopen(d);
  const rs = w.recWrites.filter((x) => x.by === 'A').length;
  await w.history([b, c], ABOVE + 5);
  await w.pass(3 * REST, 10 * MIN);
  assert.ok(w.recWrites.filter((x) => x.by === 'A').length > rs, 'a new round within hours of the cloud, not a week later');
  assert.ok(w.clock.now - ended < 7 * DAY);
});

test('cleanup: an edit cuts off the reads of a go before its removals', async () => {
  const w = world();
  const { a, b, c } = await three(w, { b: { cleanup: false, snapshotEvery: 4 } });
  await w.history([b, c], ABOVE + 5);
  await w.passUntil('R rests', () => a.whys.includes('resting'));
  let edited = false;
  let after = 0;
  w.hooks.read = (d, id, data) => {
    if (d !== a || !w.cloud.get(id)?.name.startsWith('s.')) return data;
    if (edited) after++;
    else {
      edited = true;
      a.engine.edited();
    }
    return data;
  };
  await w.passUntil('an edit', () => edited);
  w.hooks.read = undefined;
  assert.equal(after, 0, 'no snapshot read after the edit');
  assert.equal(removedBy(w, a).length, 0, 'no removal in that go');
  await w.pass(30 * MIN, MIN);
  assert.ok(removedBy(w, a).length > 0, 'a quiet exchange goes on');
});
