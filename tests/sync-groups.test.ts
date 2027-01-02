// A commit that goes out in several packets is one group: every packet but the last says that more follow,
// in its content and in its name. A reader takes a group in whole, in one receive, once every packet of it and
// all it is made on are there, and never shows or stores a part of it. A group whose last packet is not listed
// is not there yet: not read, no hole, no status.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { memoryBackend, openStoreWith, type Note } from '../src/core';
import { SyncEngine } from '../src/sync/engine';
import { Replica, encodePacket, encodeSnapshot, parsePacket, type Packet } from '../src/sync/merge';
import { CloudError, memoryProvider, type CloudFile, type CloudProvider } from '../src/sync/provider';
import { notes as seedNotes } from './sync-seed';
import { until } from './support/until';

const base = seedNotes(1).weekly;
const note = (id: string, title: string, parentId: string | null = null, text = ''): Note => ({
  ...base, id, title, parentId, order: 0, deletedAt: null,
  blocks: [{ ...base.blocks[0], id: 'b-' + id, text: text || title }],
});

/** Device ids from a counter while `run` runs. */
async function withIds<T>(prefix: string, run: () => Promise<T>): Promise<T> {
  const { randomUUID } = globalThis.crypto;
  let n = 0;
  Object.defineProperty(globalThis.crypto, 'randomUUID', {
    value: () => `${prefix}${String(n++).padStart(4, '0')}-0000-4000-8000-000000000000`, configurable: true, writable: true,
  });
  try {
    return await run();
  } finally {
    Object.defineProperty(globalThis.crypto, 'randomUUID', { value: randomUUID, configurable: true, writable: true });
  }
}

/** A cloud that tells which files are read and listed from the start, and the names of its files. */
function counted(inner: CloudProvider = memoryProvider()) {
  const names = new Map<string, string>();
  const reads: string[] = [];
  let listings = 0;
  const provider: CloudProvider = {
    changes: async (cursor, signal) => {
      if (cursor === null) listings++;
      const page = await inner.changes(cursor, signal);
      for (const f of page.files) names.set(f.id, f.name);
      return page;
    },
    read: (id, signal) => {
      reads.push(names.get(id) ?? id);
      return inner.read(id, signal);
    },
    create: async (name, data, signal) => {
      const file = await inner.create(name, data, signal);
      names.set(file.id, name);
      return file;
    },
    remove: (id, signal) => inner.remove(id, signal),
  };
  return { provider, inner, reads, listings: () => listings };
}

const clock = { now: 1_000_000 };

type Device = ReturnType<typeof device>;
function device(provider: CloudProvider, notes: Note[], portion?: number, more: object = {}) {
  const backend = memoryBackend({ notes: notes.map((n) => [n.id, JSON.stringify(n)]), initialized: true });
  const make = () => new SyncEngine({
    backend, provider, account: 'google:1', locks: null, seed: {}, earlier: {}, portion, quiet: 0, now: () => clock.now,
    setTimer: () => ({}), clearTimer: () => {}, ...more,
  });
  return { backend, engine: make(), make };
}

const shown = (d: Device): Record<string, Note> =>
  Object.fromEntries([...d.backend.data.notes].map(([id, raw]) => [id, JSON.parse(raw as string) as Note]));
const state = (d: Device) => JSON.parse(d.backend.data.records.get('state')!);
const stateRecord = (y: Device) => y.backend.data.records.get('state')!;
const waitingRecords = (d: Device) => [...d.backend.data.records.keys()].filter((key) => key.startsWith('in:')).sort((a, b) => Number(a.split('.')[1]) - Number(b.split('.')[1]));

async function files(provider: CloudProvider): Promise<CloudFile[]> {
  const out: CloudFile[] = [];
  for (let cursor: string | null = null; ;) {
    const page = await provider.changes(cursor);
    out.push(...page.files);
    cursor = page.cursor;
    if (!page.more) return out;
  }
}

async function settle(provider: CloudProvider, devices: Device[], rounds = 40) {
  for (let i = 0, before = -1; i < rounds; i++) {
    for (const d of devices) await d.engine.sync();
    const now = (await files(provider)).length;
    if (now === before && devices.every((d) => d.engine.status().state === 'synced')) return;
    before = now;
  }
  assert.fail('never settled: ' + devices.map((d) => d.engine.status().state).join(', '));
}

const pages = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => note(prefix + String(i).padStart(2, '0'), prefix + ' ' + i));

test('a packet says in its content and its name that more of its group follow; a file whose name says otherwise is damaged', async () => {
  const bytes = (p: object) => JSON.stringify({ format: 1, kind: 'packet', device: 'X', seq: 1, pages: [], ...p });
  assert.equal(parsePacket(bytes({ more: true })).ok, true);
  assert.equal((parsePacket(bytes({})) as { value: Packet }).value.more, undefined);
  for (const more of [false, 1, 'yes', null]) assert.equal(parsePacket(bytes({ more })).ok, false, String(more));

  const c = counted();
  const maker = Replica.create('X');
  const { packets } = complete(maker.committing({ a: note('a', 'A'), b: note('b', 'B') }, {}, {}, { bytes: 1, size: () => 1 }));
  assert.deepEqual(packets.map((p) => p.more), [true, undefined]);
  // The first packet under the name of a last one.
  await c.inner.create('p.X.1.json', new TextEncoder().encode(encodePacket(packets[0])));
  await c.inner.create('p.X.2.json', new TextEncoder().encode(encodePacket(packets[1])));
  const y = device(c.provider, []);
  await y.engine.connect();
  await y.engine.sync();
  assert.equal(y.engine.status().state, 'damaged');
  assert.equal(y.engine.status().file, 'p.X.1.json');
  assert.deepEqual(shown(y), {}, 'nothing of the group');
});

function complete<T>(steps: Generator<unknown, T>): T {
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
  }
}

test('a reader applies a group whole, in any order, and nothing of it while any packet is missing', () => {
  const maker = Replica.create('M');
  const notes = Object.fromEntries(['a', 'b', 'c', 'd', 'e'].map((id, i) => [id, note(id, id.toUpperCase(), i ? 'a' : null)]));
  const { packets } = complete(maker.committing(notes, {}, {}, { bytes: 1, size: () => 1 }));
  assert.equal(packets.length, 5);
  // A later packet of the group made on an earlier one, as a repeated commit may make it.
  const last = packets[4];
  packets[4] = { ...last, more: true };
  packets.push({ format: 1, kind: 'packet', device: 'M', seq: 6, pages: [{ id: 'a', base: { M: packets.find((p) => p.pages.some((c) => c.id === 'a'))!.seq }, fields: ['title'], note: note('a', 'A, later') }] });
  const whole = Replica.create('R');
  whole.receive(packets);
  assert.equal(whole.note('a')?.title, 'A, later');
  for (let mask = 1; mask < 2 ** packets.length - 1; mask++) {
    const some = packets.filter((_, i) => mask & (1 << i));
    const reader = Replica.create('R');
    const got = reader.receive([...some].reverse());
    assert.deepEqual(got.delta.put, [], 'packets ' + some.map((p) => p.seq).join());
    assert.deepEqual(reader.materialize(), {});
    // The rest, in another call: the whole group then.
    reader.receive(packets.filter((p) => !some.includes(p)));
    assert.deepEqual(reader.materialize(), whole.materialize());
  }
});

test('a group waits for what any of its packets is made on, not only for its packets: no part shows before', () => {
  const other = Replica.create('N');
  const n1 = other.commit({ z: note('z', 'Parent') }).packet!;
  const maker = Replica.create('M');
  maker.receive([n1]);
  // The first packet, a new page under z, is made on nothing; the second, z renamed, on N's packet.
  const { packets } = complete(maker.committing({ a: note('a', 'A', 'z'), z: note('z', 'Parent, renamed') }, {}, {}, { bytes: 1, size: () => 1 }));
  assert.deepEqual(packets.map((p) => p.pages.map((c) => c.id).join()), ['a', 'z']);
  const reader = Replica.create('R');
  reader.receive(packets);
  assert.deepEqual(reader.materialize(), {}, 'nothing of the group while N\'s packet is missing');
  assert.equal(reader.waiting().length, 2);
  reader.receive([n1]);
  assert.deepEqual(reader.materialize(), maker.materialize());
});

test('a commit cut into packets makes the same notes as one packet, and only the numbers differ', () => {
  const start = Replica.create('M');
  start.commit({ a: note('a', 'A'), b: note('b', 'B', 'a') });
  const notes = { a: note('a', 'A', 'b'), b: note('b', 'B'), c: note('c', 'C', 'a'), d: note('d', 'D', 'c') };
  const one = Replica.restore(start.save());
  const cut = Replica.restore(start.save());
  const r1 = complete(one.committing(notes));
  const r2 = complete(cut.committing(notes, {}, {}, { bytes: 1, size: () => 1 }));
  assert.equal(r1.packets.length, 1);
  assert.equal(r2.packets.length, 4);
  assert.deepEqual(cut.materialize(), one.materialize());
  assert.deepEqual(r2.delta.put, r1.delta.put);
  assert.deepEqual(r2.packets.flatMap((p) => p.pages), r1.packets[0].pages);
});

// Case 3 of the reason for groups, on joining: a device that reconnects sends its pages in several packets; a
// reader that holds some of them met a loop no device ever had, cut it, and the cut travelled as a move.
test('a reader between the packets of a reconnecting device never cuts a loop that was on no device', async () => {
  for (let held = 1; held <= 3; held++) {
    const provider = memoryProvider();
    const x = device(provider, ['a', 'b', 'c', 'q'].map((id) => note(id, id)));
    const y = device(provider, [], 1);
    const d = device(provider, []);
    await withIds('aaaa', () => x.engine.connect());
    await withIds('cccc', () => y.engine.connect());
    await withIds('ffff', () => d.engine.connect());
    await settle(provider, [x, y, d]);
    await y.engine.disconnect();
    const open = (dev: Device) => openStoreWith({ notes: {}, selectedId: null, expanded: [] }, dev.backend, { saveDelay: 1e6 });
    const sy = await open(y);
    sy.move('b', 'a');
    sy.update('c', { title: 'C, later' });
    await sy.flush();
    const sx = await open(x);
    sx.move('c', 'b');
    await sx.flush();
    await settle(provider, [x, d]);
    const sd = await open(d);
    sd.move('a', 'c');
    await sd.flush();
    await settle(provider, [x, d]);
    // Y reconnects; its upload stops after `held` packets, and D reads them, then moves b.
    const create = provider.create;
    let made = 0;
    let resume = () => {};
    const paused = new Promise<void>((r) => (resume = r));
    let holding = () => {};
    const held_ = new Promise<void>((r) => (holding = r));
    provider.create = async (name, data, signal) => {
      if (name.startsWith('p.bbbb') && ++made > held) {
        holding();
        await paused;
      }
      return create(name, data, signal);
    };
    const reconnect = withIds('bbbb', () => y.engine.connect());
    await held_;
    await d.engine.sync();
    sd.move('b', 'q');
    await sd.flush();
    await d.engine.sync();
    resume();
    await reconnect;
    provider.create = create;
    await settle(provider, [x, y, d]);
    for (const dev of [x, y, d]) assert.equal(shown(dev).a.parentId, 'c', `held ${held}`);
    assert.deepEqual(shown(x), shown(y));
    assert.deepEqual(shown(x), shown(d));
  }
});

test('an upload cut in the middle of a group is not there yet: no read, no relisting, no status, and it goes on after a restart', async () => {
  const c = counted();
  const y = device(c.provider, [note('own', 'Своя')]);
  await y.engine.connect();
  await settle(c.provider, [y]);
  const create = c.provider.create;
  let uploads = 0;
  c.provider.create = async (name, data, signal) => {
    if (name.startsWith('p.') && ++uploads > 3) throw new CloudError('offline', 'Line cut');
    return create(name, data, signal);
  };
  const x = device(c.provider, pages('x', 6), 1);
  await x.engine.connect();
  const parts = (await files(c.provider)).map((f) => f.name).filter((n) => n.endsWith('.more.json'));
  assert.equal(parts.length, 3, 'three packets of the group up');
  const [reads, listings] = [c.reads.length, c.listings()];
  for (let i = 0; i < 4; i++) {
    await y.engine.sync();
    assert.equal(y.engine.status().state, 'synced', 'as if the files were not there');
  }
  assert.deepEqual(c.reads.slice(reads), [], 'nothing of the group read');
  assert.equal(c.listings(), listings, 'nothing listed again');
  assert.deepEqual(Object.keys(shown(y)), ['own']);
  assert.deepEqual(state(y).waiting, []);
  // X goes on after a restart; Y then takes in the whole group.
  c.provider.create = create;
  x.engine.stop();
  x.engine = x.make();
  x.engine.start();
  await settle(c.provider, [x, y]);
  assert.deepEqual(shown(y), shown(x));
  assert.equal(Object.keys(shown(y)).length, 7);
});

test('a group of more packets than a batch is read and taken in by one exchange', async () => {
  const c = counted();
  const y = device(c.provider, []);
  await y.engine.connect();
  const x = device(c.provider, pages('x', 60), 1);
  await x.engine.connect();
  await settle(c.provider, [x]);
  assert.equal((await files(c.provider)).filter((f) => f.name.startsWith('p.')).length, 60);
  await y.engine.sync();
  assert.equal(Object.keys(shown(y)).length, 60);
  assert.deepEqual(state(y).waiting, []);
});

test('a part that does not read: the others are kept, waiting, with their bytes out of the state, and only it is read again', async () => {
  const c = counted();
  const y = device(c.provider, []);
  await y.engine.connect();
  const x = device(c.provider, pages('x', 4), 1);
  await x.engine.connect();
  const broken = (await files(c.provider)).find((f) => f.name.startsWith('p.') && f.name.includes('.2.'))!;
  const read = c.inner.read;
  let fixed = false;
  c.inner.read = async (id, signal) => (id === broken.id && !fixed ? new TextEncoder().encode('{"broken"') : read(id, signal));
  const at = c.reads.length;
  await y.engine.sync();
  assert.equal(y.engine.status().state, 'damaged');
  assert.equal(y.engine.status().file, broken.name);
  const id = broken.name.split('.')[1];
  assert.deepEqual(state(y).waiting.map((w: { seq: number }) => w.seq), [1, 3, 4], 'the others wait');
  assert.deepEqual(waitingRecords(y), [1, 3, 4].map((n) => `in:${id}.${n}`), 'each with its record');
  assert.ok(!('pages' in state(y).waiting[0]), 'no bytes in the state');
  assert.deepEqual(shown(y), {});
  // Listed again later: only the part that failed.
  const before = c.reads.length;
  for (let i = 0; i < 3; i++) {
    clock.now += 5 * 3600_000;
    await y.engine.sync();
  }
  const again = c.reads.slice(before).filter((n) => n.startsWith('p.'));
  assert.ok(again.length >= 1 && again.every((n) => n === broken.name), 'read again: ' + again.join());
  assert.ok(c.reads.slice(at, before).filter((n) => n.startsWith('p.')).length <= 4, 'each part read once at first');
  fixed = true;
  for (let i = 0; i < 3; i++) {
    clock.now += 5 * 3600_000;
    await y.engine.sync();
  }
  assert.deepEqual(shown(y), shown(x));
  assert.equal(y.engine.status().state, 'synced');
  assert.deepEqual(state(y).waiting, []);
  assert.deepEqual(waitingRecords(y), [], 'the records go with the entries');
});

test('a group with its first, middle or last file gone is skipped by a device that takes in a snapshot covering it', async () => {
  for (const gone of ['first', 'middle', 'last'] as const) {
    const c = counted();
    const x = device(c.provider, pages('x', 5), 1, { snapshotEvery: 1 });
    await x.engine.connect();
    await settle(c.provider, [x]);
    const all = await files(c.provider);
    const own = all.filter((f) => f.name.startsWith('p.')).sort((a, b) => Number(a.name.split('.')[2]) - Number(b.name.split('.')[2]));
    assert.equal(own.length, 5);
    assert.ok(all.some((f) => f.name.startsWith('s.5.')), 'a snapshot of the group');
    const file = gone === 'first' ? own[0] : gone === 'middle' ? own[2] : own[4];
    await c.inner.remove(file.id);
    const at = c.reads.length;
    const z = device(c.provider, []);
    await z.engine.connect();
    for (let i = 0; i < 3; i++) await z.engine.sync();
    assert.equal(z.engine.status().state, 'synced', gone);
    assert.deepEqual(shown(z), shown(x), gone);
    assert.deepEqual(c.reads.slice(at).filter((n) => n.startsWith('p.')), [], gone + ': no packet of the group read');
    assert.deepEqual(state(z).files, {}, gone);
    assert.deepEqual(state(z).waiting, [], gone);
  }
});

test('the last packet of a group deleted before anyone read it: the maker\'s recovery snapshot brings the group; without the maker readers stay as they are', async () => {
  for (const maker of [true, false]) {
    const c = counted();
    const y = device(c.provider, [note('own', 'Своя')]);
    await y.engine.connect();
    await settle(c.provider, [y]);
    const x = device(c.provider, pages('x', 4), 1);
    await x.engine.connect();
    const own = (await files(c.provider)).filter((f) => f.name.startsWith('p.') && !f.name.includes('.more.') && state(x).device === f.name.split('.')[1]);
    assert.equal(own.length, 1, 'the last packet of the group');
    await c.inner.remove(own[0].id);
    for (let i = 0; i < 6; i++) {
      clock.now += 3600_000;
      if (maker) await x.engine.sync();
      await y.engine.sync();
    }
    if (maker) {
      await settle(c.provider, [x, y]);
      assert.deepEqual(shown(y), shown(x));
      assert.ok((await files(c.provider)).some((f) => f.name.startsWith('r.')), 'a recovery snapshot');
    } else {
      assert.deepEqual(Object.keys(shown(y)), ['own'], 'nothing of the group');
      assert.equal(y.engine.status().state, 'synced');
      // And it stays so, with no request for the group.
      const at = c.reads.length;
      for (let i = 0; i < 4; i++) {
        clock.now += 5 * 3600_000;
        await y.engine.sync();
      }
      assert.deepEqual(c.reads.slice(at), []);
      assert.equal(y.engine.status().state, 'synced');
    }
  }
});

test('every name shows the device and the number: a restored backup sees its numbers taken by a part of a group', async () => {
  const c = counted();
  const x = device(c.provider, pages('x', 3), 1);
  await withIds('aaaa', () => x.engine.connect());
  const w = device(c.provider, []);
  await withIds('bbbb', () => w.engine.connect());
  await settle(c.provider, [x, w]);
  const id = state(x).device;
  const names = async () => (await files(c.provider)).map((f) => f.name).filter((n) => n.startsWith(`p.${id}.`)).sort();
  assert.deepEqual(await names(), [`p.${id}.1.more.json`, `p.${id}.2.more.json`, `p.${id}.3.json`]);
  const backup = { records: new Map(x.backend.data.records), notes: new Map(x.backend.data.notes) };
  // Both edit one title; X's exchange stores its edit and the copy it makes in one transaction: one group, of
  // which only the first part goes up.
  await write(w, [note('x00', 'W')]);
  await w.engine.sync();
  await write(x, [note('x00', 'X')]);
  const create = c.provider.create;
  let uploads = 0;
  c.provider.create = async (name, data, signal) => {
    if (name.startsWith(`p.${id}.`) && ++uploads > 1) throw new CloudError('offline', 'Line cut');
    return create(name, data, signal);
  };
  await x.engine.sync();
  c.provider.create = create;
  assert.deepEqual((await names()).slice(3), [`p.${id}.4.more.json`]);
  // X is gone; its backup comes back.
  const copy = device(c.provider, []);
  for (const [k, v] of backup.records) copy.backend.data.records.set(k, v);
  for (const [k, v] of backup.notes) copy.backend.data.notes.set(k, v);
  copy.engine.start();
  await copy.engine.sync();
  assert.notEqual(state(copy).device, id, 'a new id: its numbers are taken');
});

const write = async (d: Device, put: Note[]) =>
  d.backend.write({ put: put.map((n) => [n.id, JSON.stringify(n)]), remove: [], revision: (await d.backend.load()).revision });

test('everything a device stores in one transaction is one group: a join, the pages saved during it, and its copies', async () => {
  const c = counted();
  const x = device(c.provider, [note('s1', 'Общая X')]);
  await withIds('aaaa', () => x.engine.connect());
  let pauses = 0;
  const y = device(c.provider, [note('s1', 'Общая Y'), ...pages('y', 4)], 1, {
    // A save while the packets are made: the join's commit is stale, and the pages saved go on top.
    pause: async () => {
      if (++pauses === 2) await write(y, [note('y00', 'Saved meanwhile'), note('new', 'New meanwhile')]);
    },
  });
  await withIds('bbbb', () => y.engine.connect());
  assert.ok(pauses >= 2);
  const id = state(y).device;
  const own = (await files(c.provider)).map((f) => f.name).filter((n) => n.startsWith(`p.${id}.`))
    .sort((a, b) => Number(a.split('.')[2]) - Number(b.split('.')[2]));
  const packets = await Promise.all(own.map(async (name) => {
    const f = (await files(c.provider)).find((g) => g.name === name)!;
    const parsed = parsePacket(new TextDecoder().decode(await c.inner.read(f.id)));
    assert.ok(parsed.ok, name);
    return parsed.value;
  }));
  assert.ok(own.length >= 7, 'five pages, two saved on top, a copy: ' + own.join());
  // The copy of the shared page, made on receiving X's version, closes the group: no other device made it yet.
  assert.ok(packets[packets.length - 1].pages.some((c) => 'root' in c && c.note.conflictOf === 's1'), 'the copy in the group');
  assert.deepEqual(own.map((n) => n.endsWith('.more.json')), own.map((_, i) => i < own.length - 1), own.join());
  await settle(c.provider, [x, y]);
  assert.deepEqual(shown(x), shown(y));
  assert.equal(shown(x).y00.title, 'Saved meanwhile');
});

test('a middle packet of a group deleted before a reader listed it: the reader names it missing, and stays so without the maker', async () => {
  const c = counted();
  const y = device(c.provider, [note('own', 'Своя')]);
  await y.engine.connect();
  await settle(c.provider, [y]);
  const x = device(c.provider, pages('x', 3), 1);
  await x.engine.connect();
  const id = state(x).device;
  // A group of three, and one more packet of X after it.
  await write(x, [note('x00', 'Later')]);
  await x.engine.sync();
  const middle = (await files(c.provider)).find((f) => f.name === `p.${id}.2.more.json`)!;
  await c.inner.remove(middle.id);
  for (let i = 0; i < 4; i++) {
    clock.now += 3600_000;
    await y.engine.sync();
  }
  assert.deepEqual(Object.keys(shown(y)), ['own']);
  assert.equal(y.engine.status().state, 'damaged');
  // Its name is not listed any more: the plain one, with its number.
  assert.equal(y.engine.status().file, `p.${id}.2.json`);
});

test('a packet made on a group whose last packet is gone for good names that packet missing, not "working" for ever', async () => {
  const c = counted();
  const f = Replica.create('F');
  const { packets } = complete(f.committing({ a: note('a', 'A'), b: note('b', 'B') }, {}, {}, { bytes: 1, size: () => 1 }));
  const m = Replica.create('M');
  m.receive(packets);
  const edit = m.commit({ a: note('a', 'A, edited') }).packet!;
  // F's first packet and M's edit reach the cloud; F's last packet never does.
  await c.inner.create('p.F.1.more.json', new TextEncoder().encode(encodePacket(packets[0])));
  await c.inner.create('p.M.1.json', new TextEncoder().encode(encodePacket(edit)));
  const y = device(c.provider, []);
  await y.engine.connect();
  for (let i = 0; i < 3; i++) {
    clock.now += 5 * 3600_000;
    await y.engine.sync();
  }
  assert.deepEqual(shown(y), {});
  assert.equal(y.engine.status().state, 'damaged');
  assert.equal(y.engine.status().file, 'p.F.2.json');
});

const upload = (c: ReturnType<typeof counted>, name: string, p: Packet) => c.inner.create(name, new TextEncoder().encode(encodePacket(p)));

test('a later group of a device that is not all listed is no hole for what is needed before it', async () => {
  const c = counted();
  const y = device(c.provider, []);
  await y.engine.connect();
  const x = Replica.create('X');
  const plain = Array.from({ length: 51 }, (_, i) => x.commit({ ['x' + i]: note('x' + i, 'X ' + i) }).packet!);
  const m = Replica.create('M');
  m.receive(plain);
  const edit = m.commit({ x50: note('x50', 'X 50, edited') }).packet!;
  const { packets: later } = complete(x.committing({ u: note('u', 'U'), v: note('v', 'V') }, {}, {}, { bytes: 1, size: () => 1 }));
  for (const p of plain) await upload(c, `p.X.${p.seq}.json`, p);
  await upload(c, `p.X.${later[0].seq}.more.json`, later[0]);
  await upload(c, 'p.M.1.json', edit);
  const listings = c.listings();
  // A batch: M's edit and the first of X's packets; the rest of what the edit needs is listed, then a group not all up.
  await y.engine.sync();
  assert.equal(y.engine.status().file, undefined, 'nothing missing');
  assert.ok(!state(y).suspect, 'no relisting due');
  await y.engine.sync();
  assert.equal(y.engine.status().state, 'synced');
  assert.equal(c.listings(), listings, 'nothing listed again');
  assert.equal(shown(y).x50.title, 'X 50, edited');
  assert.equal(shown(y).u, undefined);
});

test('a part of a group that timed out is on its way, under its own name, not missing', async () => {
  const c = counted();
  const y = device(c.provider, []);
  await y.engine.connect();
  const x = Replica.create('X');
  const { packets } = complete(x.committing({ a: note('a', 'A'), b: note('b', 'B'), c: note('c', 'C') }, {}, {}, { bytes: 1, size: () => 1 }));
  const m = Replica.create('M');
  m.receive(packets);
  const edit = m.commit({ a: note('a', 'A, edited') }).packet!;
  const ups: CloudFile[] = [];
  for (const p of packets) ups.push(await upload(c, `p.X.${p.seq}${p.more ? '.more' : ''}.json`, p));
  await upload(c, 'p.M.1.json', edit);
  const read = c.provider.read;
  let once = true;
  c.provider.read = (id, signal) => {
    if (id === ups[1].id && once) {
      once = false;
      return Promise.reject(new CloudError('offline', 'Timed out'));
    }
    return read(id, signal);
  };
  await y.engine.sync();
  assert.equal(y.engine.status().file, undefined, 'nothing missing');
  assert.deepEqual(shown(y), {});
  for (let i = 0; i < 2; i++) {
    clock.now += 3600_000;
    await y.engine.sync();
  }
  assert.equal(y.engine.status().state, 'synced');
  assert.equal(shown(y).a.title, 'A, edited');
});

test('a group goes in the batches where its one packet would, as one: the same copies whatever the number of packets', async () => {
  for (const bytes of [1e9, 1]) {
    const c = counted();
    const r = device(c.provider, []);
    await r.engine.connect();
    const z = Replica.create('Z');
    const b = Replica.create('B');
    const { packets } = complete(z.committing(Object.fromEntries([...pages('x', 50), note('p', 'Z')].map((n) => [n.id, n])), {}, {}, { bytes, size: () => 1 }));
    assert.equal(packets.length, bytes === 1 ? 51 : 1);
    for (const p of packets) await upload(c, `p.Z.${p.seq}${p.more ? '.more' : ''}.json`, p);
    // Another device's edits of the same page: the first batch holds Z's commit and 49 of them, whatever the
    // number of Z's packets, so the copies are those of B49 and of B50.
    for (let i = 1; i <= 50; i++) await upload(c, `p.B.${i}.json`, b.commit({ p: note('p', 'B' + i) }).packet!);
    await settle(c.provider, [r]);
    const copies = Object.values(shown(r)).filter((n) => n.conflictOf).map((n) => n.title).sort();
    assert.deepEqual(copies, ['B49', 'B50'], `${packets.length} packets`);
  }
});

test('a part that does not read, with a snapshot that covers its group: the snapshot fills it', async () => {
  const c = counted();
  const y = device(c.provider, []);
  await y.engine.connect();
  const f = Replica.create('F');
  const { packets } = complete(f.committing(Object.fromEntries(pages('x', 3).map((n) => [n.id, n])), {}, {}, { bytes: 1, size: () => 1 }));
  const ups: CloudFile[] = [];
  for (const p of packets) ups.push(await upload(c, `p.F.${p.seq}${p.more ? '.more' : ''}.json`, p));
  await c.inner.create('s.3.F.json', new TextEncoder().encode(encodeSnapshot(f.snapshot())));
  const read = c.provider.read;
  c.provider.read = (id, signal) => (id === ups[1].id ? Promise.resolve(new TextEncoder().encode('{"broken"')) : read(id, signal));
  for (let i = 0; i < 2; i++) {
    clock.now += 5 * 3600_000;
    await y.engine.sync();
  }
  assert.deepEqual(Object.keys(shown(y)).sort(), ['x00', 'x01', 'x02']);
  assert.equal(y.engine.status().state, 'synced');
});

test('the packets after a missing one of a group wait, each in a record of its own; the missing one is named, and the group goes in once it is there', async () => {
  const c = counted();
  const y = device(c.provider, []);
  await y.engine.connect();
  const f = Replica.create('F');
  const { packets } = complete(f.committing(Object.fromEntries(pages('x', 6).map((n) => [n.id, n])), {}, {}, { bytes: 1, size: () => 1 }));
  for (const p of packets) if (p.seq !== 2) await upload(c, `p.F.${p.seq}${p.more ? '.more' : ''}.json`, p);
  await y.engine.sync();
  assert.deepEqual(state(y).waiting.map((w: { seq: number }) => w.seq), [3, 4, 5, 6]);
  assert.deepEqual(waitingRecords(y), ['in:F.3', 'in:F.4', 'in:F.5', 'in:F.6']);
  assert.ok(stateRecord(y).length < 2000, 'the state holds no bytes of them: ' + stateRecord(y).length);
  assert.deepEqual(shown(y), {});
  assert.equal(y.engine.status().state, 'damaged');
  assert.equal(y.engine.status().file, 'p.F.2.json');
  await upload(c, 'p.F.2.more.json', packets[1]);
  for (let i = 0; i < 2; i++) {
    clock.now += 5 * 3600_000;
    await y.engine.sync();
  }
  assert.equal(Object.keys(shown(y)).length, 6);
  assert.deepEqual(state(y).waiting, []);
  assert.deepEqual(waitingRecords(y), []);
  assert.equal(y.engine.status().state, 'synced');
});

test('parts that timed out, then the last packet of their group gone, with a packet made on it: that last packet is named missing', async () => {
  const c = counted();
  const y = device(c.provider, []);
  await y.engine.connect();
  const f = Replica.create('F');
  const { packets } = complete(f.committing(Object.fromEntries(pages('x', 3).map((n) => [n.id, n])), {}, {}, { bytes: 1, size: () => 1 }));
  const m = Replica.create('M');
  m.receive(packets);
  const ups: CloudFile[] = [];
  for (const p of packets) ups.push(await upload(c, `p.F.${p.seq}${p.more ? '.more' : ''}.json`, p));
  await upload(c, 'p.M.1.json', m.commit({ x00: note('x00', 'Edited') }).packet!);
  const read = c.provider.read;
  // None of the group reads: M's edit waits for it.
  c.provider.read = (id, signal) => (ups.some((f) => f.id === id) ? Promise.reject(new CloudError('offline', 'Timed out')) : read(id, signal));
  await y.engine.sync();
  c.provider.read = read;
  await c.inner.remove(ups[2].id);
  for (let i = 0; i < 3; i++) {
    clock.now += 5 * 3600_000;
    await y.engine.sync();
  }
  assert.deepEqual(shown(y), {});
  assert.equal(y.engine.status().state, 'damaged');
  assert.equal(y.engine.status().file, 'p.F.3.json');
});

test('a copied profile uploads a packet made on its old unsent group after the whole group', async () => {
  const c = counted();
  const x = device(c.provider, pages('x', 2), 1, { place: 'old' });
  const create = c.provider.create;
  c.provider.create = () => Promise.reject(new CloudError('offline', 'Line cut'));
  await withIds('ffff', () => x.engine.connect());
  x.engine.stop();
  const k = device(c.provider, [], 1, { place: 'copy' });
  Object.assign(k.backend.data, structuredClone({ ...x.backend.data }));
  await write(k, [note('x00', 'Edited on the copy')]);
  const uploads: string[] = [];
  // The upload stops before the old group's last packet.
  c.provider.create = (name, data, signal) => {
    uploads.push(name);
    return name.startsWith('p.ffff') && name.endsWith('.2.json') ? Promise.reject(new CloudError('offline', 'Line cut')) : create(name, data, signal);
  };
  await withIds('aaaa', async () => {
    k.engine.start();
    await k.engine.sync();
  });
  assert.ok(uploads.some((n) => n.startsWith('p.ffff') && n.endsWith('.1.more.json')), uploads.join());
  assert.ok(!uploads.some((n) => n.startsWith('p.aaaa')), 'nothing made on the group before its end: ' + uploads.join());
  const y = device(c.provider, []);
  await y.engine.connect();
  assert.equal(y.engine.status().state, 'synced');
  assert.deepEqual(state(y).waiting, []);
});

test('a long read of a group keeps what it read as it goes: cut off, the same engine or a restart reads only the rest, even with a part gone meanwhile', async () => {
  for (const again of ['restart', 'same engine'] as const) {
    const c = counted();
    // A small portion: what was read is stored after about every packet.
    const y = device(c.provider, [], 1);
    await y.engine.connect();
    const f = Replica.create('F');
    const { packets } = complete(f.committing(Object.fromEntries(pages('x', 10).map((n) => [n.id, n])), {}, {}, { bytes: 1, size: () => 1 }));
    const ups: CloudFile[] = [];
    for (const p of packets) ups.push(await upload(c, `p.F.${p.seq}${p.more ? '.more' : ''}.json`, p));
    const read = c.provider.read;
    // The seventh part never answers: the app goes to the background and is closed there.
    let asked = false;
    c.provider.read = (id, signal) => (id === ups[6].id ? ((asked = true), new Promise(() => {})) : read(id, signal));
    const running = y.engine.sync();
    await until('the seventh part asked for', () => asked);
    y.engine.stop();
    await running;
    assert.deepEqual(state(y).waiting.map((w: { seq: number }) => w.seq), [1, 2, 3, 4, 5, 6], again);
    assert.deepEqual(waitingRecords(y), [1, 2, 3, 4, 5, 6].map((n) => `in:F.${n}`), again);
    assert.deepEqual(shown(y), {});
    c.provider.read = read;
    // A part already kept is deleted from the cloud meanwhile: the kept one is what there is.
    await c.inner.remove(ups[0].id);
    if (again === 'restart') y.engine = y.make();
    y.engine.start();
    const at = c.reads.length;
    await y.engine.sync();
    assert.deepEqual(c.reads.slice(at).filter((n) => n.startsWith('p.')), ups.slice(6).map((u) => u.name), again);
    assert.equal(Object.keys(shown(y)).length, 10, again);
    assert.deepEqual(waitingRecords(y), [], again);
    assert.equal(y.engine.status().state, 'synced', again);
  }
});

test('a waiting packet without its record, a record without its entry, or a state with whole packets: read again, never a crash', async () => {
  for (const damage of ['entry', 'record', 'whole'] as const) {
    const c = counted();
    const y = device(c.provider, []);
    await y.engine.connect();
    const f = Replica.create('F');
    const { packets } = complete(f.committing(Object.fromEntries(pages('x', 4).map((n) => [n.id, n])), {}, {}, { bytes: 1, size: () => 1 }));
    const m = Replica.create('M');
    m.receive(packets);
    // M's edit is the last thing that waits: nothing after it names it.
    const edit = m.commit({ x00: note('x00', 'Edited') }).packet!;
    for (const p of packets) if (p.seq !== 2) await upload(c, `p.F.${p.seq}${p.more ? '.more' : ''}.json`, p);
    await upload(c, 'p.M.1.json', edit);
    await y.engine.sync();
    assert.deepEqual(waitingRecords(y).sort(), ['in:F.3', 'in:F.4', 'in:M.1'], damage);
    const records = y.backend.data.records;
    const s = state(y);
    if (damage === 'entry') records.delete('in:M.1');
    if (damage === 'record') records.set('state', JSON.stringify({ ...s, waiting: s.waiting.filter((w: { device: string }) => w.device !== 'M') }));
    if (damage === 'whole') {
      records.set('state', JSON.stringify({ ...s, waiting: [...packets.filter((p) => p.seq > 2), edit] }));
      for (const key of waitingRecords(y)) records.delete(key);
      // A full listing that lags would not show M's edit: the whole packets are taken over, not read again.
      const changes = c.provider.changes;
      c.provider.changes = async (cursor, signal) => {
        const page = await changes(cursor, signal);
        return cursor === null ? { ...page, files: page.files.filter((f) => f.name !== 'p.M.1.json') } : page;
      };
    }
    await upload(c, 'p.F.2.more.json', packets[1]);
    y.engine.stop();
    y.engine = y.make();
    y.engine.start();
    // No listing is due by the clock: only the damage asks for one.
    for (let i = 0; i < 2; i++) await y.engine.sync();
    assert.equal(Object.keys(shown(y)).length, 4, damage);
    assert.equal(shown(y).x00.title, 'Edited', damage);
    assert.deepEqual(waitingRecords(y), [], damage);
    assert.deepEqual(state(y).waiting, [], damage);
    assert.equal(y.engine.status().state, 'synced', damage);
  }
});

test('parts that timed out, the end of their group gone, and a later packet of the maker read: the missing end is named', async () => {
  const c = counted();
  const y = device(c.provider, []);
  await y.engine.connect();
  const f = Replica.create('F');
  const { packets } = complete(f.committing(Object.fromEntries(pages('x', 3).map((n) => [n.id, n])), {}, {}, { bytes: 1, size: () => 1 }));
  const later = f.commit({ x00: note('x00', 'Later') }).packet!;
  const ups: CloudFile[] = [];
  for (const p of [...packets, later]) ups.push(await upload(c, `p.F.${p.seq}${p.more ? '.more' : ''}.json`, p));
  const read = c.provider.read;
  c.provider.read = (id, signal) => (ups.some((u) => u.id === id) ? Promise.reject(new CloudError('offline', 'Timed out')) : read(id, signal));
  await y.engine.sync();
  c.provider.read = read;
  await c.inner.remove(ups[2].id);
  for (let i = 0; i < 4; i++) {
    clock.now += 5 * 3600_000;
    await y.engine.sync();
  }
  assert.deepEqual(state(y).waiting.map((w: { seq: number }) => w.seq), [4]);
  assert.equal(y.engine.status().state, 'damaged');
  assert.equal(y.engine.status().file, 'p.F.3.json');
});

test('parts of a group that always time out do not keep the others from being read: a snapshot that covers the group fills it', async () => {
  const c = counted();
  const y = device(c.provider, []);
  await y.engine.connect();
  const f = Replica.create('F');
  const { packets } = complete(f.committing(Object.fromEntries(pages('x', 3).map((n) => [n.id, n])), {}, {}, { bytes: 1, size: () => 1 }));
  const ups: CloudFile[] = [];
  for (const p of packets) ups.push(await upload(c, `p.F.${p.seq}${p.more ? '.more' : ''}.json`, p));
  f.receive(packets);
  await c.inner.create('s.3.F.json', new TextEncoder().encode(encodeSnapshot(f.snapshot())));
  const read = c.provider.read;
  c.provider.read = (id, signal) => (id === ups[0].id || id === ups[1].id ? Promise.reject(new CloudError('offline', 'Timed out')) : read(id, signal));
  for (let i = 0; i < 6; i++) {
    clock.now += 5 * 3600_000;
    await y.engine.sync().catch(() => {});
  }
  assert.deepEqual(Object.keys(shown(y)).sort(), ['x00', 'x01', 'x02']);
  assert.equal(y.engine.status().state, 'synced');
});
