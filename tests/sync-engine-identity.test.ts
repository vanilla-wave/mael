// A restored phone or a copied profile: storage copied, the engine's memory not, into another place. The engine
// over real stores and the memory cloud. After every test no packet or recovery snapshot name holds two contents.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { memoryBackend, openStoreWith, type Note, type Store } from '../src/core';
import { SyncEngine, inOrder } from '../src/sync/engine';
import { parsePacket } from '../src/sync/merge';
import { CloudError, memoryProvider, type CloudProvider } from '../src/sync/provider';
import { notes as seedNotes } from './sync-seed';

const clock = { now: 1e12 };
let places = 0;
const newPlace = () => `place${places++}`;

/** The memory cloud, counting reads by file name, refusing or losing the answer of chosen uploads. */
function cloud() {
  const inner = memoryProvider({ pageSize: 50 });
  const names = new Map<string, string>();
  const reads: string[] = [];
  let next: Array<(name: string) => 'refuse' | 'lose' | undefined> = [];
  const provider = (who: Net): CloudProvider => ({
    changes: (cursor, signal) => inner.changes(cursor, signal),
    read: (id, signal) => (reads.push(names.get(id)!), who.reads?.push(names.get(id)!), inner.read(id, signal)),
    create: async (name, data, signal) => {
      if (who.refuse) throw new CloudError('offline', 'Network unreachable');
      const fault = next.map((f) => f(name)).find(Boolean);
      if (fault) next = [];
      if (fault === 'refuse') throw new CloudError('offline', 'Network unreachable');
      const file = await inner.create(name, data, signal);
      names.set(file.id, name);
      if (fault === 'lose') throw new CloudError('offline', 'Connection dropped');
      return file;
    },
    remove: (id, signal) => inner.remove(id, signal),
  });
  const files = async () => {
    const out: Array<{ id: string; name: string; text: string }> = [];
    for (let cursor: string | null = null; ;) {
      const page = await inner.changes(cursor);
      for (const f of page.files) out.push({ id: f.id, name: f.name, text: new TextDecoder().decode(await inner.read(f.id)) });
      cursor = page.cursor;
      if (!page.more) return out;
    }
  };
  return { inner, provider, reads, files, fault: (f: (name: string) => 'refuse' | 'lose' | undefined) => next.push(f) };
}
type Cloud = ReturnType<typeof cloud>;
type Net = { refuse?: boolean; reads?: string[] };
type Device = { backend: ReturnType<typeof memoryBackend>; store: Store; engine: SyncEngine; net: Net; place: string | null };

function engineFor(c: Cloud, d: Pick<Device, 'backend' | 'net' | 'place'>, quiet = 0) {
  return new SyncEngine({
    backend: d.backend, provider: c.provider(d.net), account: 'google:1', locks: null, random: () => 0.5, quiet, place: d.place,
    now: () => clock.now, setTimer: () => ({}), clearTimer: () => {},
  });
}

async function device(c: Cloud, quiet = 0, notes: Record<string, Note> = seedNotes(1), place: string | null = newPlace()): Promise<Device> {
  const backend = memoryBackend();
  const store = await openStoreWith({ notes, selectedId: null, expanded: [] }, backend, { saveDelay: 1e9 });
  await store.flush();
  const d = { backend, store, net: {}, place };
  return { ...d, engine: engineFor(c, d, quiet) };
}

/** The phone restored from a backup of this one, or its profile copied: storage as it is now, in another place. */
async function copyOf(c: Cloud, d: Device, quiet = 0, place: string | null = newPlace()): Promise<Device> {
  const backend = memoryBackend();
  Object.assign(backend.data, structuredClone({ ...d.backend.data }));
  const store = await openStoreWith(null as never, backend, { saveDelay: 1e9 });
  const copy = { backend, store, net: {}, place };
  const engine = engineFor(c, copy, quiet);
  engine.start();
  return { ...copy, engine };
}

/** The same storage, started again; in another place when given one (the cache that held the marker was cleared). */
function restart(c: Cloud, d: Device, place = d.place) {
  d.engine.stop();
  d.place = place;
  d.engine = engineFor(c, d);
  d.engine.start();
}

async function edit(d: Device, id: string, title: string) {
  d.store.update(id, { title });
  await d.store.flush();
  d.engine.edited();
}

const titles = (d: Device) => [...d.backend.data.notes.values()].map((raw) => (JSON.parse(raw as string) as Note).title);
const stateOf = (d: Device) => JSON.parse(d.backend.data.records.get('state')!) as { device: string; place?: string | null; debt: unknown; files: unknown };
const idOf = (d: Device) => stateOf(d).device;
const notes = (d: Device) => JSON.stringify([...d.backend.data.notes].sort(([a], [b]) => (a < b ? -1 : 1)));

/** No packet or recovery snapshot name holds two different contents: whichever copy a reader takes, it is the same. */
async function oneContentPerName(c: Cloud) {
  const by = new Map<string, Set<string>>();
  for (const f of await c.files()) if (/^[pr]\./.test(f.name)) by.set(f.name, (by.get(f.name) ?? new Set()).add(f.text));
  for (const [name, texts] of by) assert.equal(texts.size, 1, `${name} holds one content`);
}

/** Everyone exchanges until nothing new arrives; then all hold the same notes, say synced, and a new device gets them too. */
async function settle(c: Cloud, devices: Device[]) {
  for (let round = 0; ; round++) {
    assert.ok(round < 12, 'devices settle ' + devices.map((d) => JSON.stringify([d.engine.status(), stateOf(d).debt, stateOf(d).files])).join(' '));
    const before = (await c.files()).length;
    // A minute between rounds: a debt is judged once removals are quiet.
    clock.now += 61_000;
    for (const d of devices) await d.engine.sync();
    if (round && (await c.files()).length === before && devices.every((d) => d.engine.status().state === 'synced')) break;
  }
  const fresh = await device(c, 0, {});
  await fresh.engine.connect();
  for (const d of [...devices, fresh]) assert.equal(notes(d), notes(devices[0]), 'devices hold the same notes');
  // Idle: nobody reads or writes again.
  const [reads, files] = [c.reads.length, (await c.files()).length];
  for (const d of devices) await d.engine.sync();
  assert.deepEqual([c.reads.length, (await c.files()).length], [reads, files], 'nothing more is read or written');
  await oneContentPerName(c);
}

async function pair(c: Cloud) {
  const [a, b] = [await device(c), await device(c)];
  await a.engine.connect();
  await b.engine.connect();
  await settle(c, [a, b]);
  return [a, b];
}

/** Each packages what it has while no upload goes through: every packet is made before any other is in the cloud. */
async function packaged(devices: Device[]) {
  for (const d of devices) (d.net.refuse = true), await d.engine.sync();
  for (const d of devices) d.net.refuse = false;
}

const copiesOf = (d: Device) => [...d.backend.data.notes.values()].filter((raw) => (JSON.parse(raw as string) as Note).conflictOf);

test('one after the other: a copy that comes back weeks later takes a new id before it sends', async () => {
  const c = cloud();
  const [a, b] = await pair(c);
  const k = await copyOf(c, a);
  k.engine.stop();
  await edit(a, 'weekly', 'Оригинал');
  await a.engine.sync();
  clock.now += 21 * 86_400_000;
  k.engine.start();
  await edit(k, 'travel', 'Копия');
  await settle(c, [a, b, k]);
  assert.notEqual(idOf(k), idOf(a));
  for (const d of [a, b, k]) assert.ok(titles(d).includes('Оригинал') && titles(d).includes('Копия'));
});

test('at once: both edit the same page and send; every device gets both texts, one as a conflict copy', async () => {
  const c = cloud();
  const [a, b] = await pair(c);
  const id = idOf(a);
  const k = await copyOf(c, a);
  await edit(k, 'weekly', 'Копия');
  await edit(a, 'weekly', 'Оригинал');
  await packaged([k, a]);
  assert.equal(idOf(a), id, 'the original keeps its id');
  assert.notEqual(idOf(k), id, 'the copy took another before it made a packet');
  await settle(c, [a, b, k]);
  for (const d of [a, b, k]) assert.ok(titles(d).includes('Оригинал') && titles(d).includes('Копия'), 'both texts on every device');
});

test('at once, and the copy never comes back: its text still arrives', async () => {
  const c = cloud();
  const [a, b] = await pair(c);
  const k = await copyOf(c, a);
  await edit(a, 'weekly', 'Оригинал');
  a.net.refuse = true;
  await a.engine.sync();
  await edit(k, 'weekly', 'Копия');
  await k.engine.sync();
  k.engine.stop();
  a.net.refuse = false;
  await settle(c, [a, b]);
  for (const d of [a, b]) assert.ok(titles(d).includes('Оригинал') && titles(d).includes('Копия'));
});

test('an ordinary device pays nothing: no read of its own files, no new id on a restart or a lost answer', async () => {
  const c = cloud();
  const [a, b] = await pair(c);
  const id = idOf(a);
  a.net.reads = [];
  c.fault(() => 'lose');
  for (let i = 0; i < 5; i++) {
    await edit(a, 'weekly', 'a' + i);
    await a.engine.sync();
    if (i === 2) restart(c, a);
    await b.engine.sync();
  }
  await settle(c, [a, b]);
  assert.deepEqual(a.net.reads, [], 'a never reads its own packets');
  assert.equal(idOf(a), id, 'same id');
  assert.equal(stateOf(a).place, a.place, 'its place is kept');
});

test('three copies and a copy of a copy, all at once: every text arrives, four ids', async () => {
  const c = cloud();
  const [a, b] = await pair(c);
  const k1 = await copyOf(c, a);
  const k2 = await copyOf(c, a);
  // Copied before it exchanged: its storage still names the first place.
  const k3 = await copyOf(c, k1);
  const all = [a, k1, k2, k3];
  for (const [i, d] of all.entries()) await edit(d, 'weekly', 'Копия ' + i);
  await packaged(all);
  await settle(c, [a, b, ...all.slice(1)]);
  for (const d of [b, ...all]) for (const i of [0, 1, 2, 3]) assert.ok(titles(d).includes('Копия ' + i));
  assert.equal(new Set(all.map(idOf)).size, 4, 'four ids');
});

test('a copy with packaged and with typed edits: the same packet is sent by both, typed text meets as one value', async () => {
  const c = cloud();
  const [a, b] = await pair(c);
  // Packaged, not sent: both send the same bytes under the same name.
  await edit(a, 'weekly', 'До копии');
  a.net.refuse = true;
  await a.engine.sync();
  a.net.refuse = false;
  // Typed, not packaged yet: each packages it under its own id.
  await a.store.update('travel', { title: 'Набрано до копии' });
  await a.store.flush();
  const k = await copyOf(c, a);
  await edit(k, 'ideas', 'Только в копии');
  await edit(a, 'reading', 'Только в оригинале');
  await packaged([k, a]);
  await settle(c, [a, b, k]);
  for (const d of [a, b, k]) {
    for (const t of ['До копии', 'Набрано до копии', 'Только в копии', 'Только в оригинале']) assert.ok(titles(d).includes(t), t);
    assert.deepEqual(copiesOf(d), [], 'no conflict copy');
  }
});

test('a copy made in the middle of an upload: the packet of that number is the same from both', async () => {
  const c = cloud();
  const [a, b] = await pair(c);
  const id = idOf(a);
  await edit(a, 'weekly', 'В пути');
  // The file is there, the answer is lost: the outbox still holds it when the copy is made.
  c.fault(() => 'lose');
  await a.engine.sync();
  const k = await copyOf(c, a);
  await edit(k, 'travel', 'Копия');
  await edit(a, 'reading', 'Оригинал');
  await packaged([k, a]);
  await settle(c, [a, b, k]);
  assert.equal((await c.files()).filter((f) => f.name === `p.${id}.2.json`).length, 3, 'three files, one packet');
  for (const d of [a, b, k]) for (const t of ['В пути', 'Копия', 'Оригинал']) assert.ok(titles(d).includes(t), t);
});

test('a copy made while joining is a device that joins; one made after joining takes its own id', async () => {
  const c = cloud();
  const [a] = await pair(c);
  const j = await device(c, 0, seedNotes(1));
  const before = await copyOf(c, j);
  await j.engine.connect();
  const after = await copyOf(c, j);
  await before.engine.connect();
  await edit(j, 'weekly', 'Присоединился');
  await edit(after, 'travel', 'Копия после');
  await edit(before, 'ideas', 'Копия до');
  await packaged([j, after, before]);
  await settle(c, [a, j, after, before]);
  assert.equal(new Set([j, after, before].map(idOf)).size, 3);
  for (const t of ['Присоединился', 'Копия после', 'Копия до']) assert.ok(titles(a).includes(t), t);
});

test('a copy with a debt writes its recovery snapshot under its own id: every note reaches a new device', async () => {
  const c = cloud();
  const [a, b] = [await device(c, 60_000), await device(c, 60_000)];
  await a.engine.connect();
  await b.engine.connect();
  await edit(b, 'weekly', 'Было');
  await settle(c, [a, b]);
  // A packet goes while b is away for good: a and its copy both owe what it held.
  const lost = (await c.files()).find((f) => f.name === `p.${idOf(b)}.2.json`)!;
  await c.inner.remove(lost.id);
  b.engine.stop();
  await a.engine.sync();
  const k = await copyOf(c, a, 60_000);
  await edit(k, 'travel', 'Копия');
  await edit(a, 'ideas', 'Оригинал');
  await packaged([k, a]);
  clock.now += 120_000;
  await settle(c, [a, k]);
  const recoveries = (await c.files()).filter((f) => f.name.startsWith('r.'));
  assert.ok(recoveries.length >= 1, 'a recovery snapshot was written');
  assert.ok(!recoveries.some((f) => f.name.endsWith(`.${idOf(b)}.json`)));
  for (const d of [a, k]) for (const t of ['Было', 'Копия', 'Оригинал']) assert.ok(titles(d).includes(t), t);
});

test('the cache cleared while a packet is half uploaded: one new id, the packet sent as it was', async () => {
  const c = cloud();
  const [a, b] = await pair(c);
  const id = idOf(a);
  await edit(a, 'weekly', 'Половина');
  c.fault(() => 'lose');
  await a.engine.sync();
  restart(c, a, newPlace());
  await edit(a, 'travel', 'После');
  await settle(c, [a, b]);
  assert.notEqual(idOf(a), id);
  assert.equal((await c.files()).filter((f) => f.name === `p.${id}.2.json`).length, 2, 'the same packet twice');
  for (const t of ['Половина', 'После']) assert.ok(titles(b).includes(t), t);
});

test('restored from an old backup of its own on the same phone: the marker went with the app, so a new id', async () => {
  const c = cloud();
  const [a, b] = await pair(c);
  const old = await copyOf(c, a, 0, a.place);
  old.engine.stop();
  await edit(a, 'weekly', 'После копии');
  await a.engine.sync();
  a.engine.stop();
  // The phone is wiped and set up from the old backup.
  const r = await copyOf(c, old);
  await edit(r, 'travel', 'После восстановления');
  await settle(c, [r, b]);
  assert.notEqual(idOf(r), idOf(a));
  for (const t of ['После копии', 'После восстановления']) assert.ok(titles(b).includes(t), t);
});

test('without a place (the web) a copy that starts after the original went on is still told by its taken numbers', async () => {
  const c = cloud();
  const a = await device(c, 0, seedNotes(1), null);
  const b = await device(c, 0, seedNotes(1), null);
  await a.engine.connect();
  await b.engine.connect();
  await settle(c, [a, b]);
  const k = await copyOf(c, a, 0, null);
  k.engine.stop();
  await edit(a, 'weekly', 'Оригинал');
  await a.engine.sync();
  k.engine.start();
  await edit(k, 'travel', 'Копия');
  await settle(c, [a, b, k]);
  assert.notEqual(idOf(k), idOf(a));
  assert.equal(stateOf(k).place, null);
});

test('a state from before places takes a new id once when the platform gives a place, and none without one', async () => {
  const c = cloud();
  const [a, b] = await pair(c);
  for (const [place, changes] of [[null, false], [newPlace(), true]] as const) {
    const id = idOf(a);
    const state = stateOf(a);
    delete state.place;
    a.backend.data.records.set('state', JSON.stringify(state));
    restart(c, a, place);
    await edit(a, 'weekly', 'После обновления ' + changes);
    await settle(c, [a, b]);
    assert.equal(idOf(a) !== id, changes);
    restart(c, a);
    await a.engine.sync();
    assert.equal(idOf(a) !== id, changes, 'and only once');
  }
});

test('packets under the id it had go up before those under the new one, whichever id sorts first', async () => {
  const c = cloud();
  const [a, b] = await pair(c);
  const old = idOf(a);
  await edit(a, 'weekly', 'Первая');
  await packaged([a]);
  a.engine.stop();
  const k = await copyOf(c, a);
  await edit(k, 'weekly', 'Вторая');
  // The new id sorts before the old one; the upload of the old packet fails.
  const { randomUUID } = globalThis.crypto;
  Object.defineProperty(globalThis.crypto, 'randomUUID', { value: () => '00000000-0000-4000-8000-000000000000', configurable: true, writable: true });
  c.fault((name) => (name === `p.${old}.2.json` ? 'refuse' : undefined));
  try {
    await k.engine.sync();
  } finally {
    Object.defineProperty(globalThis.crypto, 'randomUUID', { value: randomUUID, configurable: true, writable: true });
  }
  assert.ok(idOf(k) < old);
  assert.deepEqual((await c.files()).filter((f) => f.name.startsWith(`p.${idOf(k)}.`)), [], 'nothing under the new id before the old packet');
  await settle(c, [b, k]);
  assert.ok(titles(b).includes('Вторая'));
});

test('two moves before anything went up: each packet goes after the one it is made on, whatever the ids', async () => {
  const c = cloud();
  const [a, b] = await pair(c);
  const first = idOf(a);
  // Every id made from now on sorts before the first one.
  const { randomUUID } = globalThis.crypto;
  let n = 0;
  Object.defineProperty(globalThis.crypto, 'randomUUID', {
    value: () => `00000000-0000-4000-8000-${String(n++).padStart(12, '0')}`, configurable: true, writable: true,
  });
  const ids: string[] = [];
  try {
    // Packaged under the first id, then under a second one, then under a third, with nothing sent.
    for (const title of ['Первая', 'Вторая', 'Третья']) {
      await edit(a, 'weekly', title);
      await packaged([a]);
      ids.push(idOf(a));
      restart(c, a, newPlace());
    }
  } finally {
    Object.defineProperty(globalThis.crypto, 'randomUUID', { value: randomUUID, configurable: true, writable: true });
  }
  assert.equal(new Set(ids).size, 3);
  assert.equal(ids[0], first);
  assert.ok(ids[1] < first && ids[2] < first);
  c.fault((name) => (name === `p.${first}.2.json` ? 'refuse' : undefined));
  await a.engine.sync();
  assert.deepEqual((await c.files()).filter((f) => ids.slice(1).some((id) => f.name.startsWith(`p.${id}.`))), [], 'nothing made on the first packet before it');
  await settle(c, [a, b]);
  assert.ok(titles(b).includes('Третья'));
});

test('whoever copies a data folder by hand and uses both: disconnecting and connecting one again gives it a new id', async () => {
  const c = cloud();
  const [a, b] = await pair(c);
  // Copied by hand within one place: nothing tells the two apart.
  const k = await copyOf(c, a, 0, a.place);
  assert.equal(idOf(k), idOf(a));
  await edit(k, 'travel', 'Копия до');
  await k.engine.sync();
  await k.engine.disconnect();
  await k.engine.connect();
  assert.notEqual(idOf(k), idOf(a));
  await edit(k, 'ideas', 'Копия после');
  await edit(a, 'reading', 'Оригинал');
  await packaged([k, a]);
  await settle(c, [a, b, k]);
  for (const t of ['Копия до', 'Копия после', 'Оригинал']) assert.ok(titles(b).includes(t), t);
});

test('the upload order reads no packet when the outbox holds one id, and each once when it holds more', () => {
  let parses = 0;
  const parse = (text: string) => (parses++, parsePacket(text));
  const packet = (device: string, seq: number, base: Record<string, number> = {}) => [`out:${device}.${seq}`, JSON.stringify({
    format: 1, kind: 'packet', device, seq, pages: [{ id: 'weekly', base, fields: ['title'], note: { ...seedNotes(1).weekly, title: device + seq } }],
  })] as [string, string];
  const one = inOrder([packet('b', 10), packet('b', 2), packet('b', 9)], parse);
  assert.deepEqual([one.map((p) => p.seq), parses], [[2, 9, 10], 0]);
  const two = inOrder([packet('a', 1, { z: 2 }), packet('z', 2), packet('z', 1)], parse);
  assert.deepEqual([two.map((p) => p.device + p.seq), parses], [['z1', 'z2', 'a1'], 3]);
});

test('the upload order takes a packet with more pages than a call takes arguments', () => {
  const pages = Array.from({ length: 200_000 }, (_, i) => ({ id: 'n' + i, base: { z: 1 }, purged: true }));
  const big: [string, string] = ['out:a.1', JSON.stringify({ format: 1, kind: 'packet', device: 'a', seq: 1, pages })];
  const small: [string, string] = ['out:z.1', JSON.stringify({ format: 1, kind: 'packet', device: 'z', seq: 1, pages: [] })];
  assert.deepEqual(inOrder([big, small]).map((p) => p.device), ['z', 'a']);
});

test('a place known before and unknown now is another place, and back again: a new id each time, nothing lost', async () => {
  const c = cloud();
  const [a, b] = await pair(c);
  const ids = [idOf(a)];
  // The first cold start on a new computer could not find out where it runs.
  const k = await copyOf(c, a, 0, null);
  await edit(k, 'travel', 'Неизвестно где');
  await edit(a, 'reading', 'Оригинал');
  await packaged([k, a]);
  ids.push(idOf(k));
  restart(c, k, newPlace());
  await edit(k, 'ideas', 'Снова известно');
  await k.engine.sync();
  ids.push(idOf(k));
  await settle(c, [a, b, k]);
  assert.equal(new Set(ids).size, 3);
  for (const t of ['Неизвестно где', 'Оригинал', 'Снова известно']) assert.ok(titles(b).includes(t), t);
});
