// A small model of devices copied at any moment (a restored backup, a copied profile), apart from the engine:
// devices are merge replicas with their notes, the cloud is a list of files read through one complete feed.
// Every installation knows its place; a copy lands in another one. The rules are the engine's:
// - before it makes a packet, a device whose stored place is not the present one goes on under a new id;
//   what it packaged before keeps its id and bytes;
// - packets under its id that it did not make (more numbers than it made) give it a new id too.
// Uploads lose their answer now and then (a second file with the same bytes), devices die for good, the cache
// that holds a phone's place is cleared, a device is restored from an old backup of its own, and devices
// write snapshots and recovery snapshots named by their id and total.
// After random runs, once everyone has exchanged everything: no name ever holds two different files; all
// devices that go on, and a new device that takes any copy of each name, hold the same notes; every text that
// reached the cloud and that no device overwrote while it showed it is on every device; nobody writes another
// file; a device never copied keeps its id.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Note } from '../src/core';
import { Replica, encodePacket, encodeSnapshot, parsePacket, type Packet } from '../src/sync/merge';

function random(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), a | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return { next, chance: (p: number) => next() < p, pick: <T>(l: T[]) => l[Math.floor(next() * l.length)] };
}

const PAGES = ['a', 'b', 'c', 'd'];
const note = (id: string, title: string): Note => ({
  id, parentId: null, title, icon: '', cover: '', blocks: [{ id: 'x', type: 'text', text: 'start' }], favorite: false,
  deletedAt: null, createdAt: 1, updatedAt: 1, order: PAGES.indexOf(id),
});
const start = (device: string) => Replica.fromSnapshot(device, {
  format: 1, kind: 'snapshot', clock: {},
  pages: PAGES.map((id) => [id, [{ device: '', seq: 0, base: {}, fields: [], note: note(id, 'start ' + id), root: true }]]),
});
const packetOf = (text: string) => (parsePacket(text) as { value: Packet }).value;
const NAME = /^p\.([A-Za-z0-9_-]+)\.(\d+)\.json$/;
const total = (clock: Record<string, number>) => Object.values(clock).reduce((a, b) => a + b, 0);

type File = { id: string; name: string; text: string };
type Saved = { replica: ReturnType<Replica['save']>; notes: Record<string, Note>; pending: string[]; outbox: Packet[]; cursor: number; place: string };
type Dev = { label: string; family: number; place: string; saved: Saved; copied: boolean; ids: number; backups: Saved[] };

function run(seed: number, steps: number, copies: boolean) {
  const rnd = random(seed);
  const files: File[] = [];
  let [fileIds, labels, places, newIds] = [0, 0, 0, 0];
  /** Texts a device replaced while it showed them: knowingly gone. */
  const overwritten = new Set<string>();
  const fresh = (family: number): Dev => {
    const replica = start(`d${newIds++}`);
    const place = `place${places++}`;
    return {
      label: `#${labels++}`, family, place, copied: false, ids: 1, backups: [],
      saved: { replica: replica.save(), notes: replica.materialize(), pending: [], outbox: [], cursor: 0, place },
    };
  };
  const devices: Dev[] = [fresh(0), fresh(1), fresh(2)];
  const dead = new Set<Dev>();
  const log: string[] = [];
  const write = (name: string, text: string) => files.push({ id: `f${fileIds++}`, name, text });

  function exchange(dev: Dev) {
    const s = dev.saved;
    let replica = Replica.restore(s.replica);
    const own = replica.device;
    const applied = replica.applied();
    const feed = files.slice(s.cursor);
    const byName = new Map<string, File[]>();
    let taken = false;
    for (const f of feed) {
      const m = NAME.exec(f.name);
      if (!m || Number(m[2]) <= (applied[m[1]] ?? 0)) continue;
      if (m[1] === own) taken = true;
      byName.set(f.name, [...(byName.get(f.name) ?? []), f]);
    }
    // Store: another place, or its numbers taken: a new id before anything is made.
    if (s.place !== dev.place || taken) {
      log.push(`${dev.label} leaves ${own}${taken ? ' (taken)' : ''}`);
      replica = Replica.restore({ device: `d${newIds++}`, next: 1, snapshot: replica.snapshot(), waiting: replica.waiting() });
      dev.ids++;
      s.place = dev.place;
    }
    const mine = replica.commit(Object.fromEntries(s.pending.map((id) => [id, s.notes[id]])));
    // One copy of each new name, whichever.
    const theirs = replica.receive([...byName.values()].map((list) => packetOf(rnd.pick(list).text)));
    s.outbox = [...s.outbox, ...[mine.packet, theirs.packet].filter((p): p is Packet => !!p)];
    s.notes = replica.materialize();
    s.pending = [];
    s.cursor = files.length;
    s.replica = replica.save();
  }

  // Upload, in order; an answer may be lost (the file is there and is sent again) or the request may fail.
  function upload(dev: Dev, faults: boolean) {
    const s = dev.saved;
    while (s.outbox.length) {
      if (faults && rnd.chance(0.05)) break;
      const p = s.outbox[0];
      write(`p.${p.device}.${p.seq}.json`, encodePacket(p));
      if (faults && rnd.chance(0.1)) break;
      s.outbox.shift();
    }
  }

  // A snapshot or a recovery snapshot, as the engine writes them: after an exchange stored, under its id.
  function snapshot(dev: Dev, kind: 's' | 'r') {
    exchange(dev);
    const replica = Replica.restore(dev.saved.replica);
    write(`${kind}.${total(replica.applied())}.${replica.device}.json`, encodeSnapshot(replica.snapshot()));
  }

  const alive = () => devices.filter((d) => !dead.has(d));
  for (let step = 0; step < steps; step++) {
    const dev = rnd.pick(alive());
    const r = rnd.next();
    if (r < 0.35) {
      const id = rnd.pick(PAGES);
      const title = `${dev.label}.${step}`;
      overwritten.add(dev.saved.notes[id].title);
      dev.saved.notes = { ...dev.saved.notes, [id]: { ...dev.saved.notes[id], title } };
      if (!dev.saved.pending.includes(id)) dev.saved.pending.push(id);
    } else if (r < 0.6) {
      exchange(dev);
      // Often the upload comes later, after others pulled.
      if (rnd.chance(0.5)) upload(dev, true);
    } else if (r < 0.72) upload(dev, true);
    else if (r < 0.74) snapshot(dev, rnd.chance(0.5) ? 's' : 'r');
    else if (r < 0.77) dev.backups.push(structuredClone(dev.saved));
    else if (r < 0.85 && copies && devices.length < 7) {
      // Its storage as it is, in another place.
      const twin: Dev = { ...dev, label: `#${labels++}`, place: `place${places++}`, saved: structuredClone(dev.saved), ids: 1, backups: [] };
      dev.copied = twin.copied = true;
      devices.push(twin);
      log.push(`${twin.label} copies ${dev.label} at step ${step}`);
    } else if (r < 0.87 && copies && devices.length < 7 && alive().filter((d) => d.saved.place === dev.saved.place).length) {
      // A copy of a copy that has not exchanged yet: still the stored place of the first.
      const twin: Dev = { ...dev, label: `#${labels++}`, place: `place${places++}`, saved: structuredClone(dev.saved), ids: 1, backups: [] };
      dev.copied = twin.copied = true;
      devices.push(twin);
    } else if (r < 0.89 && copies) {
      // The cache that holds the marker is cleared: another place for the same device.
      dev.place = `place${places++}`;
      dev.copied = true;
    } else if (r < 0.9 && copies && dev.backups.length) {
      // Restored from an old backup of its own, on the same device: the marker is gone with the app.
      dev.saved = structuredClone(rnd.pick(dev.backups));
      dev.place = `place${places++}`;
      dev.copied = true;
      log.push(`${dev.label} restored from an old backup`);
    } else if (r < 0.92) {
      // Dies for good, as long as one of its family goes on.
      if (alive().some((d) => d !== dev && d.family === dev.family)) {
        dead.add(dev);
        log.push(`${dev.label} dies`);
      }
    }
  }
  // Everybody goes on without faults until nobody writes.
  let rounds = 0;
  const busy = () => alive().some((d) => d.saved.outbox.length || d.saved.pending.length);
  for (let count = -1; files.length !== count || busy(); rounds++) {
    assert.ok(rounds < 20, `seed ${seed}: files without end\n${log.join('\n')}`);
    count = files.length;
    for (const dev of alive()) exchange(dev), upload(dev, false);
  }
  // A name never holds two different files: whichever copy a reader takes, it takes the same.
  const names = new Map<string, File[]>();
  for (const f of files) names.set(f.name, [...(names.get(f.name) ?? []), f]);
  for (const [name, list] of names) assert.equal(new Set(list.map((f) => f.text)).size, 1, `seed ${seed}: ${name} holds one content\n${log.join('\n')}`);
  // A new device takes every packet.
  const joiner = start('joiner');
  joiner.receive([...names].filter(([name]) => NAME.test(name)).map(([, list]) => packetOf(list[0].text)));
  const view = (notes: Record<string, Note>) => JSON.stringify(Object.values(notes).map((n) => [n.id, n.title, n.blocks]));
  const expected = view(joiner.materialize());
  for (const dev of alive()) assert.equal(view(dev.saved.notes), expected, `seed ${seed}: ${dev.label} holds what a new device gets\n${log.join('\n')}`);
  assert.deepEqual(joiner.waiting(), [], `seed ${seed}: nothing waits`);
  // Every text in the cloud that nobody overwrote while showing it.
  const titles = new Set(Object.values(joiner.materialize()).map((n) => n.title));
  for (const [name, [f]] of names) {
    if (!NAME.test(name)) continue;
    for (const c of packetOf(f.text).pages) {
      if ('note' in c && c.note && !('root' in c) && !overwritten.has(c.note.title)) {
        assert.ok(titles.has(c.note.title), `seed ${seed}: "${c.note.title}" of ${f.name} is on every device\n${log.join('\n')}`);
      }
    }
  }
  for (const dev of devices) if (!dev.copied) assert.equal(dev.ids, 1, `seed ${seed}: ${dev.label} keeps its id`);
  const copiesMade = Object.keys(joiner.materialize()).filter((id) => id.includes('~')).length;
  return { copiesMade, changed: devices.filter((d) => d.ids > 1).length };
}

test('the model: copies made at any moment, each in a place of its own, lose no text and end identical', () => {
  let changed = 0;
  const seeds = Number(process.env.MODEL_SEEDS ?? 300);
  for (let seed = 1; seed <= seeds; seed++) changed += run(seed, 120, true).changed;
  assert.ok(changed > seeds / 2, `${changed} devices took a new id`);
});

test('the model: a device never copied keeps its id', () => {
  for (let seed = 1; seed <= 50; seed++) assert.equal(run(seed, 120, false).changed, 0, `seed ${seed}`);
});
