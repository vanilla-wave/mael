import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Block, Note } from '../src/core';
import {
  FORMAT, Replica, copyId, encodePacket, encodeSnapshot, parsePacket, parseSnapshot,
  type Delta, type Packet,
} from '../src/sync/merge';
import { notes as seedNotes } from './sync-seed';

function page(id: string, extra: Partial<Note> = {}): Note {
  return {
    id, parentId: null, title: id, icon: '', cover: '', blocks: [], favorite: false,
    deletedAt: null, createdAt: 1, updatedAt: 1, order: 0, ...extra,
  };
}
const text = (id: string, value: string): Block => ({ id, type: 'text', text: value });
const todo = (id: string, value: string, checked = false): Block => ({ id, type: 'todo', text: value, checked });

/** A device: its stored notes, pending marks and replica, committing before it receives. */
class Device {
  replica: Replica;
  notes: Record<string, Note> = {};
  private pending = new Set<string>();
  constructor(readonly name: string, start: Record<string, Note> = {}) {
    this.replica = Replica.create(name);
    for (const note of Object.values(start)) this.put(note);
  }
  put(note: Note) {
    this.notes[note.id] = note;
    this.pending.add(note.id);
  }
  edit(id: string, patch: Partial<Note>) {
    this.put({ ...this.notes[id], ...patch, updatedAt: this.notes[id].updatedAt + 1 });
  }
  purge(id: string) {
    delete this.notes[id];
    this.pending.add(id);
  }
  send(seed?: Record<string, Note>): Packet {
    const packet = this.commit(seed);
    assert.ok(packet, `${this.name} has something to send`);
    return packet;
  }
  commit(seed?: Record<string, Note>): Packet | null {
    const changes: Record<string, Note | null> = {};
    for (const id of this.pending) changes[id] = this.notes[id] ?? null;
    this.pending.clear();
    const { packet, delta } = this.replica.commit(changes, seed);
    this.write(delta);
    return packet;
  }
  /** Packets this device made for the copies its batches left. */
  made: Packet[] = [];
  get(...packets: Packet[]): Delta {
    assert.equal(this.pending.size, 0, 'commit before receiving');
    const { packet, delta } = this.replica.receive(packets);
    this.write(delta);
    if (packet) this.made.push(packet);
    return delta;
  }
  private write(delta: Delta) {
    for (const note of delta.put) this.notes[note.id] = note;
    for (const id of delta.remove) delete this.notes[id];
    assert.deepEqual(this.notes, this.replica.materialize(), `${this.name} stores what it merged`);
  }
  copies(of: string): Note[] {
    return Object.values(this.notes).filter((n) => n.conflictOf === of);
  }
}

/** Devices that start from the same synced page. */
function devices(names: string[], ...start: Note[]): Device[] {
  const [first, ...rest] = names.map((n) => new Device(n));
  for (const note of start) first.put(note);
  const packet = first.send();
  for (const d of rest) d.get(packet);
  return [first, ...rest];
}

/**
 * Gives every device every packet, the copies devices make included, until nobody makes another;
 * then all devices hold the same notes.
 */
function exchange(devs: Device[], ...packets: Packet[]) {
  for (let round = 0; ; round++) {
    assert.ok(round < 10, 'devices settle');
    const all = [...packets, ...devs.flatMap((d) => d.made)];
    for (const d of devs) d.get(...all);
    if (devs.flatMap((d) => d.made).length + packets.length === all.length) break;
  }
  for (const d of devs.slice(1)) assert.deepEqual(d.notes, devs[0].notes, `${d.name} holds what ${devs[0].name} holds`);
}

function permutations<T>(list: T[]): T[][] {
  if (list.length <= 1) return [list];
  return list.flatMap((x, i) => permutations([...list.slice(0, i), ...list.slice(i + 1)]).map((p) => [x, ...p]));
}

function noCycles(notes: Record<string, Note>) {
  for (const id of Object.keys(notes)) {
    const seen = new Set<string>();
    for (let cur: string | null = id; cur !== null && notes[cur]; cur = notes[cur].parentId) {
      assert.ok(!seen.has(cur), `cycle through ${id}`);
      seen.add(cur);
    }
  }
}

// ---- convergence ---------------------------------------------------------------------------

test('the same packets give the same notes in every order, with duplicates and in batches', () => {
  const [a, b, c] = devices(['a', 'b', 'c'],
    page('n', { blocks: [text('1', 'один'), text('2', 'два')] }), page('p', { order: 1 }), page('q', { order: 2 }));
  const base = a.replica.snapshot();
  const history = [] as Packet[];
  a.edit('n', { title: 'от A' });
  history.push(a.send());
  b.edit('n', { title: 'от B' });
  b.edit('q', { parentId: 'p' });
  history.push(b.send());
  c.edit('p', { deletedAt: 5 });
  c.edit('n', { blocks: [text('2', 'два'), text('1', 'один')] });
  history.push(c.send());
  a.edit('n', { icon: 'Звезда' });
  history.push(a.send());
  const reference = Replica.fromSnapshot('o', base);
  reference.receive(history);
  const expected = reference.materialize();
  let runs = 0;
  for (const order of permutations(history)) {
    for (const batch of [1, 2, 4]) {
      const r = Replica.fromSnapshot('o', base);
      const list = [...order, order[0], order[order.length - 1]];
      for (let i = 0; i < list.length; i += batch) r.receive(list.slice(i, i + batch));
      assert.deepEqual(r.materialize(), expected);
      runs++;
    }
  }
  assert.equal(runs, 72);
  assert.equal(expected.n.icon, 'Звезда');
  assert.equal(expected.q.parentId, 'p');
});

test('a snapshot plus the remaining packets replaces the full history, from a device that lacks packets or two at once', () => {
  const [a, b, c] = devices(['a', 'b', 'c'], page('n'), page('m', { order: 1 }));
  const start = a.replica.snapshot();
  a.edit('n', { title: 'A' });
  const pa = a.send();
  b.edit('n', { title: 'B' });
  b.edit('m', { favorite: true });
  const pb = b.send();
  c.get(pa);
  c.edit('m', { parentId: 'n' });
  const pc = c.send();
  a.get(pb);
  b.get(pc);
  // Made at once on two devices, each lacking a packet the other has.
  const sa = parseSnapshot(encodeSnapshot(a.replica.snapshot()));
  const sb = parseSnapshot(encodeSnapshot(b.replica.snapshot()));
  assert.ok(sa.ok && sb.ok);
  const history = Replica.fromSnapshot('history', start);
  history.receive([pa, pb, pc]);
  const expected = history.materialize();
  for (const snapshot of [sa.value, sb.value, start]) {
    const late = Replica.fromSnapshot('late', snapshot);
    late.receive([pc, pa, pb]);
    assert.deepEqual(late.materialize(), expected);
  }
  assert.equal(expected.m.parentId, 'n');
  assert.equal(expected.m.favorite, true);
  assert.equal(Object.values(expected).filter((n) => n.conflictOf).length, 1);
});

/** Lookups and iteration steps on every Map and Set while `run` runs: the pages a packet visits. */
function work(run: () => void): number {
  let steps = 0;
  const restore: Array<() => void> = [];
  const wrap = (proto: object, key: string | symbol, make: (orig: Function) => Function) => {
    const orig = Reflect.get(proto, key) as Function;
    Object.defineProperty(proto, key, { value: make(orig), configurable: true, writable: true });
    restore.push(() => Object.defineProperty(proto, key, { value: orig, configurable: true, writable: true }));
  };
  const lookup = (orig: Function) => function (this: unknown, ...args: unknown[]) {
    steps++;
    return orig.apply(this, args);
  };
  const iterate = (orig: Function) => function (this: unknown, ...args: unknown[]) {
    const it = orig.apply(this, args) as Iterator<unknown>;
    return { next: () => (steps++, it.next()), [Symbol.iterator]() { return this; } };
  };
  for (const proto of [Map.prototype, Set.prototype]) {
    wrap(proto, 'has', lookup);
    for (const key of ['keys', 'values', 'entries', Symbol.iterator]) wrap(proto, key, iterate);
  }
  wrap(Map.prototype, 'get', lookup);
  try {
    run();
  } finally {
    for (const undo of restore.reverse()) undo();
  }
  return steps;
}

test('one packet on 10 000 pages does the same work as on 100', () => {
  const measure = (size: number) => {
    const author = Replica.create('a');
    const notes: Record<string, Note> = {};
    for (let i = 0; i < size; i++) notes['p' + i] = page('p' + i, { order: i, parentId: i % 10 ? 'p' + (i - (i % 10)) : null });
    const replica = Replica.create('b');
    replica.receive([author.commit(notes).packet!]);
    const edit = (id: string, patch: Partial<Note>) => author.commit({ [id]: { ...author.note(id)!, ...patch } }).packet!;
    const packets = [
      edit('p7', { title: 'правка' }),
      edit('p55', { parentId: 'p70' }),
      edit('p3', { deletedAt: 9 }),
      edit('p3', { deletedAt: null }),
    ];
    return packets.map((packet) => work(() => {
      const { delta } = replica.receive([packet]);
      assert.equal(delta.records.length, 1);
    }));
  };
  assert.deepEqual(measure(10_000), measure(100));
});

// ---- text ----------------------------------------------------------------------------------

test('the same field edited on the same base keeps both versions, the loser on a copy every device names alike', () => {
  const [a, b] = devices(['a', 'b'], page('n', { title: 'План' }));
  a.edit('n', { title: 'План A' });
  const pa = a.send();
  b.edit('n', { title: 'План B' });
  const pb = b.send();
  // Each device makes the copy itself, and both make the same one.
  a.get(pb);
  b.get(pa);
  assert.deepEqual(a.notes, b.notes);
  const [copy] = a.copies('n');
  assert.equal(a.copies('n').length, 1);
  assert.equal(copy.id, copyId('n', pa, 'title'));
  assert.deepEqual(new Set([a.notes.n.title, copy.title]), new Set(['План A', 'План B']));
  // The copy is an ordinary page from then on: the device that made it sent it like a change.
  assert.deepEqual(a.made.map((p) => p.pages.map((c) => c.id)), [[copy.id]]);
});

test('edits to different fields merge without a copy', () => {
  const [phone, computer] = devices(['phone', 'computer'], page('n', { title: 'Дела', blocks: [todo('t', 'Купить хлеб')] }));
  phone.edit('n', { title: 'Дела на субботу' });
  const pp = phone.send();
  computer.edit('n', { blocks: [todo('t', 'Купить хлеб', true)] });
  const pc = computer.send();
  phone.get(pc);
  computer.get(pp);
  assert.deepEqual(phone.notes, computer.notes);
  assert.equal(phone.notes.n.title, 'Дела на субботу');
  assert.equal(phone.notes.n.blocks[0].checked, true);
  assert.equal(phone.copies('n').length, 0);
});

test('reordered blocks against edited text is a conflict, never a silent drop', () => {
  const [a, b] = devices(['a', 'b'], page('n', { blocks: [text('1', 'один'), text('2', 'два')] }));
  a.edit('n', { blocks: [text('2', 'два'), text('1', 'один')] });
  const pa = a.send();
  b.edit('n', { blocks: [text('1', 'один и ещё'), text('2', 'два')] });
  const pb = b.send();
  a.get(pb);
  b.get(pa);
  assert.deepEqual(a.notes, b.notes);
  const versions = [a.notes.n, ...a.copies('n')].map((n) => n.blocks.map((x) => x.text).join('|'));
  assert.deepEqual(versions.sort(), ['два|один', 'один и ещё|два']);
});

test('equal results are not a conflict', () => {
  const [a, b] = devices(['a', 'b'], page('n', { title: 'Старое' }));
  a.edit('n', { title: 'Новое' });
  b.edit('n', { title: 'Новое' });
  const pa = a.send();
  const pb = b.send();
  a.get(pb);
  b.get(pa);
  assert.equal(a.notes.n.title, 'Новое');
  assert.equal(a.copies('n').length + b.copies('n').length, 0);
});

test('equal texts written independently keep their own copies, and a deleted copy never comes back', () => {
  const [a, b, c] = devices(['a', 'b', 'c'], page('n'));
  a.edit('n', { title: 'то же' });
  const pa = a.send();
  b.edit('n', { title: 'то же' });
  const pb = b.send();
  // b edits once more on top of its own text, before it hears from anyone.
  b.edit('n', { title: 'новое' });
  const later = b.send();
  c.edit('n', { title: 'победа' });
  const pc = c.send();
  c.get(pa, pb);
  assert.deepEqual(c.copies('n').map((n) => n.title), ['то же', 'то же']);
  // c deletes every copy it sees. Nothing it deleted comes back when b's next edit arrives.
  for (const copy of c.copies('n')) c.purge(copy.id);
  const gone = c.send();
  exchange([a, b, c], pa, pb, pc, gone, later);
  assert.deepEqual(Object.values(c.notes).map((n) => n.title).sort(), ['новое', 'победа']);
});

test('a change to another field never takes back a newer title', () => {
  const [a, b, c] = devices(['a', 'b', 'c'], page('n'));
  a.edit('n', { title: 'X' });
  const pa = a.send();
  b.edit('n', { title: 'Y' });
  const pb = b.send();
  c.get(pa, pb);
  b.get(pa);
  const winner = b.notes.n.title;
  c.edit('n', { favorite: true });
  const pc = c.send();
  const [d] = winner === 'Y' ? [b] : [a];
  if (d === a) a.get(pb);
  d.edit('n', { title: winner + '2' });
  const pd = d.send();
  exchange([a, b, c], pa, pb, pc, pd);
  assert.equal(a.notes.n.title, winner + '2');
  assert.equal(a.notes.n.favorite, true);
  assert.deepEqual(a.copies('n').map((n) => n.title), [winner === 'Y' ? 'X' : 'Y']);
});

test('what a version lost to it also loses to what was built on that, so a deleted copy stays deleted', () => {
  const [a, m, z] = devices(['a', 'm', 'z'], page('n', { title: 'Тема' }));
  m.edit('n', { title: 'M' });
  const pm = m.send();
  z.edit('n', { title: 'Z' });
  const pz = z.send();
  m.get(pz);
  const [copy] = m.copies('n');
  const lostTitle = copy.title;
  m.purge(copy.id);
  const gone = m.send();
  // a saw only the winner and builds on it.
  const winner = lostTitle === 'M' ? pz : pm;
  a.get(winner);
  a.edit('n', { title: 'A' });
  const pa = a.send();
  exchange([a, m, z], pm, pz, ...m.made, gone, pa);
  assert.equal(a.notes.n.title, 'A');
  assert.deepEqual(a.copies('n'), []);
});

test('device clocks never pick the winner', () => {
  const winner = (clockA: number, clockB: number) => {
    const [a, b] = devices(['a', 'b'], page('n', { title: 'Тема', updatedAt: 1 }));
    a.put({ ...a.notes.n, title: 'A', updatedAt: clockA });
    const pa = a.send();
    b.put({ ...b.notes.n, title: 'B', updatedAt: clockB });
    const pb = b.send();
    a.get(pb);
    return a.notes.n.title;
  };
  assert.equal(winner(10, 1e13), winner(1e13, 10));
});

// ---- tree ----------------------------------------------------------------------------------

test('moves, order and favorite pick one winner without a copy', () => {
  const [a, b] = devices(['a', 'b'], page('p'), page('q', { order: 1 }), page('x', { order: 2 }));
  a.edit('x', { parentId: 'p', order: 0, favorite: true });
  const pa = a.send();
  b.edit('x', { parentId: 'q', order: 7 });
  const pb = b.send();
  a.get(pb);
  b.get(pa);
  assert.deepEqual(a.notes, b.notes);
  assert.equal(a.notes.x.favorite, true);
  assert.ok(a.notes.x.parentId === 'p' ? a.notes.x.order === 0 : a.notes.x.order === 7);
  assert.equal(Object.keys(a.notes).length, 3);
});

test('a branch moves as one operation', () => {
  const [a, b] = devices(['a', 'b'],
    page('p'), page('x', { order: 1 }), page('x1', { parentId: 'x' }), page('x2', { parentId: 'x', order: 1 }));
  a.edit('x', { parentId: 'p' });
  const pa = a.send();
  b.edit('x2', { title: 'внутри' });
  const pb = b.send();
  a.get(pb);
  b.get(pa);
  assert.deepEqual(a.notes, b.notes);
  assert.deepEqual(['x', 'x1', 'x2'].map((id) => a.notes[id].parentId), ['p', 'x', 'x']);
});

test('concurrent moves never leave a cycle or an unreachable page', () => {
  const [a, b, c, d] = devices(['a', 'b', 'c', 'd'], page('x'), page('y', { order: 1 }), page('y1', { parentId: 'y' }));
  a.edit('x', { parentId: 'y1' });
  const pa = a.send();
  b.edit('y', { parentId: 'x' });
  const pb = b.send();
  a.get(pb);
  b.get(pa);
  c.get(pb, pa);
  for (const dev of [a, b, c]) {
    noCycles(dev.notes);
    assert.deepEqual(dev.notes, a.notes);
  }
  // Exactly one page of the loop went to the root, and everything else hangs below it.
  assert.deepEqual(['x', 'y', 'y1'].filter((id) => a.notes[id].parentId === null), ['x']);

  // A device that never saw the loop moves y back: x returns to where it was put.
  d.get(pb);
  d.edit('y', { parentId: null });
  const pd = d.send();
  const seen = Replica.fromSnapshot('seen', a.replica.snapshot());
  seen.receive([pd]);
  assert.equal(seen.note('x')?.parentId, 'y1');
  assert.equal(seen.note('y')?.parentId, null);

  // A device that saw x at the root keeps it there when it moves something.
  c.edit('y1', { order: 5 });
  const pc = c.send();
  a.get(pc);
  noCycles(a.notes);
  assert.equal(a.notes.x.parentId, null);
  assert.deepEqual(a.notes, c.notes);
});

test('a move made where a loop was cut keeps the tree its device showed', () => {
  const [a, b, d] = devices(['a', 'b', 'd'], page('b'), page('c', { order: 1 }), page('a', { parentId: 'b' }));
  a.edit('b', { parentId: 'c' });
  const pa = a.send();
  b.edit('c', { parentId: 'b' });
  const pb = b.send();
  d.get(pa, pb);
  assert.deepEqual(['a', 'b', 'c'].map((id) => d.notes[id].parentId), ['b', null, 'b']);
  // d moves c under a. Its b stood at the root and stays there.
  d.edit('c', { parentId: 'a' });
  d.send();
  noCycles(d.notes);
  assert.deepEqual(['a', 'b', 'c'].map((id) => d.notes[id].parentId), ['b', null, 'a']);
});

test('a loop through a trashed page is cut where nothing visible changes', () => {
  const [a, b] = devices(['a', 'b'], page('p'), page('w', { order: 1 }), page('s', { parentId: 'p' }));
  a.edit('w', { parentId: 's' });
  a.edit('s', { deletedAt: 5 });
  const pa = a.send();
  b.get(pa);
  // b shows w at the root, since its parent is in the trash, and moves p under it.
  b.edit('p', { parentId: 'w' });
  const pb = b.send();
  a.get(pb);
  noCycles(a.notes);
  assert.deepEqual(a.notes, b.notes);
  assert.equal(a.notes.p.parentId, 'w');
  assert.equal(a.notes.w.parentId, null);
});

test('a loop cut where a trash moved it is the same in a running replica and in one loaded from its snapshot', () => {
  const a = Replica.create('a');
  const start = a.commit({ x: page('x'), y: page('y', { order: 1 }) }).packet!;
  const [b, c] = ['b', 'c'].map((d) => Replica.create(d));
  for (const r of [b, c]) r.receive([start]);
  const pa = a.commit({ x: { ...a.note('x')!, parentId: 'y' } }).packet!;
  const pb = b.commit({ y: { ...b.note('y')!, parentId: 'x' } }).packet!;
  // c never saw the loop and moves x to the trash: the cut moves to y, a live page under it.
  const pc = c.commit({ x: { ...c.note('x')!, deletedAt: 5 } }).packet!;
  const running = Replica.create('r');
  for (const p of [start, pa, pb, pc]) running.receive([p]);
  noCycles(running.materialize());
  assert.equal(running.note('y')?.parentId, null);
  assert.deepEqual(Replica.fromSnapshot('s', running.snapshot()).materialize(), running.materialize());
});

test('restoring a page in a cut loop keeps the tree its device showed', () => {
  const [a, b, c] = devices(['a', 'b', 'c'], page('g'), page('p', { order: 1 }));
  a.edit('p', { parentId: 'g' });
  const pa = a.send();
  b.edit('g', { parentId: 'p', deletedAt: 5 });
  const pb = b.send();
  c.get(pa, pb);
  // The loop is cut at p, the live page under a trashed parent.
  assert.deepEqual(['g', 'p'].map((id) => c.notes[id].parentId), ['p', null]);
  c.edit('g', { deletedAt: null });
  const pc = c.send();
  assert.deepEqual(['g', 'p'].map((id) => c.notes[id].parentId), ['p', null]);
  for (const d of [a, b]) d.get(pa, pb, pc);
  for (const d of [a, b]) assert.deepEqual(d.notes, c.notes);
  noCycles(c.notes);
});

test('a trash elsewhere never fixes a loop cut, so a page returns when the loop is gone', () => {
  const a = Replica.create('a');
  const start = a.commit({ x: page('x'), y: page('y', { order: 1 }), z: page('z', { order: 2 }) }).packet!;
  const [b, d, e] = ['b', 'd', 'e'].map((n) => Replica.create(n));
  for (const r of [b, d, e]) r.receive([start]);
  const pa = a.commit({ x: { ...a.note('x')!, parentId: 'y' } }).packet!;
  const pb = b.commit({ y: { ...b.note('y')!, parentId: 'x' } }).packet!;
  // d shows x at the root to cut the loop, and moves an unrelated page to the trash.
  d.receive([pa, pb]);
  const pd = d.commit({ z: { ...d.note('z')!, deletedAt: 9 } }).packet!;
  assert.deepEqual(pd.pages.map((c) => c.id), ['z']);
  // e, which never saw the loop, moves y away: x is back under y.
  e.receive([pa]);
  const pe = e.commit({ y: { ...e.note('y')!, parentId: 'z' } }).packet!;
  const r = Replica.create('r');
  r.receive([start, pa, pb, pd, pe]);
  assert.equal(r.note('x')?.parentId, 'y');
});

test('a change states only the cut of the loop it touches', () => {
  const a = Replica.create('a');
  const pages = Object.fromEntries(['p', 'q', 'r', 's', 't'].map((id, i) => [id, page(id, { order: i })]));
  const start = a.commit(pages).packet!;
  const [b, d, e] = ['b', 'd', 'e'].map((n) => Replica.create(n));
  for (const x of [b, d, e]) x.receive([start]);
  const pa = a.commit({ p: { ...a.note('p')!, parentId: 'q' }, r: { ...a.note('r')!, parentId: 's' } }).packet!;
  const pb = b.commit({ q: { ...b.note('q')!, parentId: 'p' }, s: { ...b.note('s')!, parentId: 'r' } }).packet!;
  d.receive([pa, pb]);
  // d trashes a page of the first loop, makes a new page and reorders another: none touches the second.
  const pd = d.commit({ q: { ...d.note('q')!, deletedAt: 9 }, k: page('k', { order: 9 }), t: { ...d.note('t')!, order: 7 } }).packet!;
  assert.ok(!pd.pages.some((c) => c.id === 'r'));
  // e, which never saw the loops, moves s under t: r is back under s.
  e.receive([pa]);
  const pe = e.commit({ s: { ...e.note('s')!, parentId: 't' } }).packet!;
  const x = Replica.create('x');
  x.receive([start, pa, pb, pd, pe]);
  assert.equal(x.note('r')?.parentId, 's');
});

test('a rejected page in a cut loop is not stated by the move that comes with it', () => {
  const a = Replica.create('a');
  const start = a.commit({ x: page('x'), y: page('y', { order: 1 }), z: page('z', { order: 2 }) }).packet!;
  const b = Replica.create('b');
  b.receive([start]);
  const pa = a.commit({ x: { ...a.note('x')!, parentId: 'y' } }).packet!;
  const pb = b.commit({ y: { ...b.note('y')!, parentId: 'x' } }).packet!;
  const d = Replica.create('d');
  d.receive([start, pa, pb]);
  const cut = ['x', 'y'].find((id) => d.note(id)?.parentId === null)!;
  const other = cut === 'x' ? 'y' : 'x';
  // The cut page's note is damaged; the other page of the loop moves to the root in the same commit.
  const { packet, rejected } = d.commit({ [cut]: { ...d.note(cut)!, parentId: '' }, [other]: { ...d.note(other)!, parentId: null } });
  assert.deepEqual(rejected, [cut]);
  assert.ok(!packet?.pages.some((c) => c.id === cut));
});

test('two loops cut at once both stay cut when an unrelated page arrives', () => {
  const a = Replica.create('a');
  const start = a.commit({ p: page('p'), q: page('q', { order: 1 }), r: page('r', { order: 2 }), s: page('s', { order: 3 }) }).packet!;
  const b = Replica.create('b');
  b.receive([start]);
  const pa = a.commit({ p: { ...a.note('p')!, parentId: 'q' }, r: { ...a.note('r')!, parentId: 's' } }).packet!;
  const pb = b.commit({ q: { ...b.note('q')!, parentId: 'p' }, s: { ...b.note('s')!, parentId: 'r' } }).packet!;
  const k = a.commit({ k: page('k', { order: 4 }) }).packet!;
  const x = Replica.create('x');
  x.receive([start, pa, pb]);
  x.receive([k]);
  noCycles(x.materialize());
  assert.deepEqual(['p', 'r'].map((id) => x.note(id)?.parentId), [null, null]);
});

// ---- deletion ------------------------------------------------------------------------------

test('trash against an offline edit keeps the original in the trash and the edit as a restored copy', () => {
  const [a, b] = devices(['a', 'b'], page('n', { blocks: [text('1', 'было')] }), page('child', { parentId: 'n' }));
  a.edit('n', { deletedAt: 9 });
  a.edit('child', { deletedAt: 9 });
  const pa = a.send();
  b.edit('n', { blocks: [text('1', 'стало')] });
  const pb = b.send();
  a.get(pb);
  b.get(pa);
  assert.deepEqual(a.notes, b.notes);
  assert.equal(a.notes.n.deletedAt, 9);
  assert.equal(a.notes.n.blocks[0].text, 'было');
  const [copy] = a.copies('n');
  assert.equal(copy.deletedAt, null);
  assert.equal(copy.blocks[0].text, 'стало');
});

test('permanent delete against an offline edit keeps the edit as a restored copy', () => {
  const [a, b] = devices(['a', 'b'], page('n', { title: 'Черновик', deletedAt: 3 }));
  a.purge('n');
  const pa = a.send();
  b.edit('n', { deletedAt: null, title: 'Черновик, исправленный' });
  const pb = b.send();
  a.get(pb);
  b.get(pa);
  assert.deepEqual(a.notes, b.notes);
  assert.equal(a.notes.n, undefined);
  const [copy] = a.copies('n');
  assert.equal(copy.title, 'Черновик, исправленный');
  assert.equal(copy.deletedAt, null);
});

test('restoring the original after such a conflict brings back the text it had in the trash', () => {
  const [a, b, c] = devices(['a', 'b', 'c'], page('n', { title: 'Было' }));
  a.edit('n', { deletedAt: 9 });
  const pa = a.send();
  b.edit('n', { title: 'Стало' });
  const pb = b.send();
  c.get(pa, pb);
  assert.equal(c.notes.n.title, 'Было');
  c.edit('n', { deletedAt: null });
  const pc = c.send();
  // What c saw when it restored is what it keeps, and the copy it made stays.
  assert.equal(c.notes.n.title, 'Было');
  exchange([c, a, b], pc, pb, pa);
  assert.equal(a.notes.n.title, 'Было');
  assert.deepEqual(c.copies('n').map((n) => [n.title, n.deletedAt]), [['Стало', null]]);
});

test('a restore against a permanent delete keeps the restored page as a copy', () => {
  const [a, b] = devices(['a', 'b'], page('n', { title: 'Из корзины', deletedAt: 3 }));
  a.purge('n');
  const pa = a.send();
  b.edit('n', { deletedAt: null });
  const pb = b.send();
  a.get(pb);
  b.get(pa);
  assert.deepEqual(a.notes, b.notes);
  assert.equal(a.notes.n, undefined);
  assert.deepEqual(a.copies('n').map((n) => [n.title, n.deletedAt]), [['Из корзины', null]]);
});

test('a device that edited and then deleted the page for good leaves no copy when another did the same', () => {
  const [a, z] = devices(['a', 'z'], page('n', { title: 'Тема' }));
  a.edit('n', { title: 'передумал' });
  const a1 = a.send();
  a.edit('n', { deletedAt: 5 });
  const a2 = a.send();
  a.purge('n');
  const a3 = a.send();
  z.edit('n', { deletedAt: 6 });
  const z1 = z.send();
  z.purge('n');
  const z2 = z.send();
  a.get(z1, z2);
  z.get(a1, a2, a3);
  assert.deepEqual(a.notes, {});
  assert.deepEqual(z.notes, {});
});

test('an offline device that edited twice against a deletion keeps both edits, each on the copy of the version that wrote it', () => {
  const [d, e] = devices(['d', 'e'], page('n', { title: 'Тема', blocks: [text('1', 'было')] }));
  d.edit('n', { title: 'Новая тема' });
  const d1 = d.send();
  d.edit('n', { blocks: [text('1', 'стало')] });
  const d2 = d.send();
  e.edit('n', { deletedAt: 3 });
  const pe = e.send();
  d.get(pe);
  e.get(d1, d2);
  assert.deepEqual(d.notes, e.notes);
  assert.equal(d.notes.n.deletedAt, 3);
  assert.deepEqual(d.copies('n').map((n) => [n.title, n.blocks[0].text, n.deletedAt]),
    [['Новая тема', 'было', null], ['Новая тема', 'стало', null]]);
});

test('a restore and an edit on it against a permanent delete keep a copy each', () => {
  const [a, b] = devices(['a', 'b'], page('n', { title: 'Из корзины', deletedAt: 3 }));
  a.purge('n');
  const pa = a.send();
  b.edit('n', { deletedAt: null });
  const b1 = b.send();
  b.edit('n', { title: 'Исправил после восстановления' });
  const b2 = b.send();
  a.get(b1, b2);
  b.get(pa);
  assert.deepEqual(a.notes, b.notes);
  assert.equal(a.notes.n, undefined);
  assert.deepEqual(a.copies('n').map((n) => [n.id, n.title, n.deletedAt]),
    [[copyId('n', b1), 'Из корзины', null], [copyId('n', b2, 'title'), 'Исправил после восстановления', null]]);
});

test('a page deleted for good keeps no text in its record or in snapshots, only what the deletion never saw', () => {
  const secret = 'секрет '.repeat(200);
  const [a, b] = devices(['a', 'b'], page('n', { title: 'Тема', blocks: [text('1', secret)] }));
  a.edit('n', { title: 'Тема ' + secret });
  const edited = a.send();
  a.edit('n', { deletedAt: 4 });
  const trashed = a.send();
  a.purge('n');
  const gone = a.send();
  assert.ok(!JSON.stringify(a.replica.record('n')).includes('секрет'));
  assert.ok(!encodeSnapshot(a.replica.snapshot()).includes('секрет'));
  // An edit the deletion never saw still arrives as a restored copy, on a device that started from that snapshot too.
  b.edit('n', { blocks: [text('1', 'дописал офлайн')] });
  const late = b.send();
  const joined = Replica.fromSnapshot('c', a.replica.snapshot());
  joined.receive([late]);
  a.get(late);
  b.get(gone, trashed, edited);
  assert.deepEqual(a.notes, b.notes);
  assert.deepEqual(joined.materialize(), a.notes);
  assert.deepEqual(a.copies('n').map((n) => n.blocks[0].text), ['дописал офлайн']);
});

test('a change to a page in the trash against a permanent delete keeps its text as a copy', () => {
  const [a, b] = devices(['a', 'b'], page('n', { title: 'Тема', deletedAt: 3 }));
  a.edit('n', { title: 'Поправил в корзине' });
  const pa = a.send();
  b.purge('n');
  const pb = b.send();
  exchange([a, b], pa, pb);
  assert.equal(a.notes.n, undefined);
  assert.deepEqual(a.copies('n').map((n) => [n.title, n.deletedAt]), [['Поправил в корзине', 3]]);
});

test('an edit made together with a trash merges into the trashed page against another trash', () => {
  const [a, b] = devices(['a', 'b'], page('n', { title: 'Тема' }));
  a.edit('n', { title: 'Перед корзиной', deletedAt: 5 });
  const pa = a.send();
  b.edit('n', { deletedAt: 6 });
  const pb = b.send();
  exchange([a, b], pa, pb);
  assert.notEqual(a.notes.n.deletedAt, null);
  assert.equal(a.notes.n.title, 'Перед корзиной');
  assert.deepEqual(a.copies('n'), []);
});

test('an edit its own device moved to the trash merges into the trashed page against another trash', () => {
  const [a, z] = devices(['a', 'z'], page('n', { title: 'Тема' }));
  a.edit('n', { title: 'передумал' });
  const a1 = a.send();
  a.edit('n', { deletedAt: 5 });
  const a2 = a.send();
  z.edit('n', { deletedAt: 6 });
  const z1 = z.send();
  a.get(z1);
  z.get(a1, a2);
  assert.deepEqual(a.notes, z.notes);
  assert.notEqual(a.notes.n.deletedAt, null);
  assert.equal(a.notes.n.title, 'передумал');
  assert.deepEqual(a.copies('n'), []);
});

test('an edit its own device moved to the trash survives as a copy against a permanent delete', () => {
  const [a, b] = devices(['a', 'b'], page('n', { title: 'Тема' }));
  a.edit('n', { title: 'передумал' });
  const a1 = a.send();
  a.edit('n', { deletedAt: 5 });
  const a2 = a.send();
  b.edit('n', { deletedAt: 6 });
  const b1 = b.send();
  b.purge('n');
  const b2 = b.send();
  a.get(b1, b2);
  b.get(a1, a2);
  assert.deepEqual(a.notes, b.notes);
  assert.equal(a.notes.n, undefined);
  // The copy is the edit as written: what a device has seen of later changes never shapes it.
  assert.deepEqual(a.copies('n').map((n) => [n.title, n.deletedAt]), [['передумал', null]]);
});

// ---- input ---------------------------------------------------------------------------------

test('packets with a missing predecessor or base wait and apply when it arrives', () => {
  const a = new Device('a');
  a.put(page('n'));
  const p1 = a.send();
  a.edit('n', { title: 'второй' });
  const p2 = a.send();
  const b = new Device('b');
  assert.deepEqual(b.get(p2), { put: [], remove: [], records: [] });
  assert.equal(b.replica.waiting().length, 1);
  b.get(p1);
  assert.equal(b.notes.n.title, 'второй');
  assert.equal(b.replica.waiting().length, 0);

  b.edit('n', { icon: 'Книга' });
  const pb = b.send();
  const c = new Device('c');
  c.get(pb, p2);
  assert.deepEqual(c.notes, {});
  c.get(p1);
  assert.deepEqual(c.notes, b.notes);
});

test('malformed and newer data is reported as such and never read as deleting notes', () => {
  const a = new Device('a');
  a.put(page('n'));
  const good = encodePacket(a.send());
  const bad = (json: string) => parsePacket(json);
  const raw = JSON.parse(good);
  assert.deepEqual(bad(good.slice(0, 40)), { ok: false, error: 'malformed' });
  assert.deepEqual(bad('null'), { ok: false, error: 'malformed' });
  assert.deepEqual(bad(JSON.stringify({ ...raw, format: FORMAT + 1, pages: 'whatever' })), { ok: false, error: 'newer' });
  const change = raw.pages[0];
  for (const broken of [
    { id: 'n', base: {} },
    { id: 'n', base: {}, fields: [], note: null },
    { id: 'n', base: {}, fields: ['title'] },
    { id: 'n', base: {}, purged: false },
    { ...change, note: { ...change.note, title: 5 } },
    { ...change, note: { ...change.note, id: 'other' } },
    { ...change, note: { ...change.note, blocks: [{ id: 'x', type: 'unknown', text: '' }] } },
    { ...change, base: { a: 1 } },
    { ...change, fields: ['id'] },
    { ...change, fields: ['toString'] },
    { id: 'n', root: true, note: change.note, after: { a: 1 } },
    { ...change, fields: ['constructor'] },
  ]) {
    assert.deepEqual(bad(JSON.stringify({ ...raw, pages: [broken] })), { ok: false, error: 'malformed' }, JSON.stringify(broken));
  }
  const snapshot = encodeSnapshot(a.replica.snapshot());
  assert.equal(parseSnapshot(snapshot).ok, true);
  assert.deepEqual(parseSnapshot(snapshot.replace('"format":1', '"format":2')), { ok: false, error: 'newer' });
  assert.deepEqual(parseSnapshot(snapshot.replace('"title":"n"', '"title":null')), { ok: false, error: 'malformed' });
  assert.deepEqual(parseSnapshot(snapshot.replace('"clock":{"a":1}', '"clock":{}')), { ok: false, error: 'malformed' });
  assert.throws(() => Replica.fromSnapshot('b', JSON.parse(snapshot.replace('"title":"n"', '"title":null'))));
  // A version without a note that names fields, or one missing its note, is damage, never read as a deletion.
  const stored = a.replica.snapshot();
  const damaged = { ...stored, pages: stored.pages.map(([id, vs]) => [id, vs.map((v) => ({ ...v, note: null }))]) };
  assert.throws(() => Replica.fromSnapshot('b', damaged as typeof stored));
  const missing = { ...stored, pages: stored.pages.map(([id, vs]) => [id, vs.map(({ note: _, ...v }) => ({ ...v, fields: [] }))]) };
  assert.throws(() => Replica.fromSnapshot('b', missing as unknown as typeof stored));
  // Versions that were each made on the other, or on part of the other's history, cannot exist.
  const version = (device: string, seq: number, base: Record<string, number>) => ({ device, seq, base, fields: ['title'], note: page('n') });
  for (const versions of [
    [version('a', 1, { b: 1 }), version('b', 1, { a: 1 })],
    [version('a', 1, { c: 1 }), version('b', 1, { a: 1 }), version('c', 1, { b: 1 })],
  ]) {
    const looped = JSON.stringify({ format: FORMAT, kind: 'snapshot', clock: { a: 1, b: 1, c: 1 }, pages: [['n', versions]] });
    assert.deepEqual(parseSnapshot(looped), { ok: false, error: 'malformed' });
  }
});

test('unknown note fields survive and merge', () => {
  const [newer, older] = devices(['newer', 'older'], page('n', { color: 'red' } as Partial<Note>));
  newer.edit('n', { color: 'blue' } as Partial<Note>);
  const pn = newer.send();
  older.edit('n', { title: 'Старое приложение' });
  const po = older.send();
  newer.get(po);
  older.get(pn);
  assert.deepEqual(newer.notes, older.notes);
  assert.equal((older.notes.n as Note & { color: string }).color, 'blue');
  assert.equal(older.notes.n.title, 'Старое приложение');
});

// ---- traps ---------------------------------------------------------------------------------

test('a conflict resolved on one device leaves the same copies on devices that saw another order', () => {
  const [a, b, y, z] = devices(['a', 'b', 'y', 'z'], page('n', { title: 'Тема' }));
  a.edit('n', { title: 'Тема A' });
  const pa = a.send();
  b.edit('n', { title: 'Тема B' });
  const pb = b.send();
  y.get(pa, pb);
  const shown = y.copies('n').map((n) => n.title);
  assert.equal(shown.length, 1);
  // y settles it by editing the page; the copy it made stays.
  y.edit('n', { title: 'Тема Y' });
  const py = y.send();
  // z gets them in another order, in separate batches; y's edit waits for y's copy.
  z.get(py);
  z.get(pb);
  z.get(pa);
  exchange([y, z, a, b], pa, pb, py);
  assert.equal(y.notes.n.title, 'Тема Y');
  assert.deepEqual(z.copies('n').map((n) => n.title), shown);
});

test('the losing branch gets one more edit: one more copy, the same on every device', () => {
  const [a, b, y] = devices(['a', 'b', 'y'], page('n', { title: 'Тема' }));
  a.edit('n', { title: 'Тема A' });
  const a1 = a.send();
  b.edit('n', { title: 'Тема B' });
  const b1 = b.send();
  y.get(a1, b1);
  a.edit('n', { title: 'Тема A, исправленная' });
  const a2 = a.send();
  y.get(a2);
  exchange([y, a, b], a1, b1, a2);
  const titles = [y.notes.n, ...y.copies('n')].map((n) => n.title).sort();
  assert.deepEqual(titles, ['Тема A', 'Тема A, исправленная', 'Тема B']);
});

test('the copy itself can be edited, moved, deleted or kept, and never comes back', () => {
  const [a, b, c] = devices(['a', 'b', 'c'], page('n', { title: 'Тема' }), page('folder', { order: 1 }));
  a.edit('n', { title: 'A' });
  const pa = a.send();
  b.edit('n', { title: 'B' });
  const pb = b.send();
  exchange([a, b, c], pa, pb);
  const id = a.copies('n')[0].id;
  a.edit(id, { blocks: [text('1', 'дописал в копии')] });
  const ea = a.send();
  b.edit(id, { parentId: 'folder' });
  const eb = b.send();
  const { conflictOf: _, ...kept } = c.notes[id];
  c.put(kept);
  const ec = c.send();
  exchange([a, b, c], pa, pb, ea, eb, ec);
  assert.equal(a.notes[id].blocks[0].text, 'дописал в копии');
  assert.equal(a.notes[id].parentId, 'folder');
  assert.equal(a.notes[id].conflictOf, undefined);

  a.edit(id, { deletedAt: 4 });
  const trash = a.send();
  a.purge(id);
  const gone = a.send();
  // The original keeps changing on a device that has not seen the deletion, and the old creations
  // arrive again: neither brings the copy back.
  b.edit('n', { title: 'B ещё раз' });
  const later = b.send();
  exchange([a, b, c], pa, pb, ea, eb, ec, gone, trash, later);
  assert.equal(a.notes[id], undefined);
});

test('text a copy was edited away from while the original still had it survives when the original loses it later', () => {
  const [a, b, c] = devices(['a', 'b', 'c'], page('n', { title: 'Тема', blocks: [text('1', 'было')] }));
  a.edit('n', { title: 'A', blocks: [text('1', 'ОБЗОР')] });
  const pa = a.send();
  b.edit('n', { title: 'B' });
  const pb = b.send();
  c.edit('n', { blocks: [text('1', 'от C')] });
  const pc = c.send();
  a.get(pb);
  // a's title lost, its body stayed on the original: a gets a title copy and reworks its body.
  const [copy] = a.copies('n');
  assert.equal(copy.id, copyId('n', pa, 'title'));
  assert.equal(a.notes.n.blocks[0].text, 'ОБЗОР');
  a.edit(copy.id, { blocks: [text('1', 'ПОДРОБНО')] });
  const edit = a.send();
  // c's body wins over a's: a's body gets its own copy.
  exchange([a, b, c], pa, pb, pc, edit);
  const bodies = Object.values(a.notes).map((n) => n.blocks[0].text).sort();
  assert.deepEqual(bodies, ['ОБЗОР', 'ПОДРОБНО', 'от C'].sort());
  assert.equal(a.notes[copyId('n', pa)].blocks[0].text, 'ОБЗОР');
  assert.deepEqual(Replica.fromSnapshot('late', a.replica.snapshot()).materialize(), a.notes);

  // Lost together, title and body make one copy; editing it then replaces that body knowingly.
  const [x, y, z] = devices(['x', 'y', 'z'], page('m', { title: 'Тема', blocks: [text('1', 'было')] }));
  x.edit('m', { title: 'X', blocks: [text('1', 'ОБЗОР')] });
  const px = x.send();
  y.edit('m', { title: 'Y', blocks: [text('1', 'от Y')] });
  const py = y.send();
  z.get(px, py);
  const [known] = z.copies('m');
  z.edit(known.id, { blocks: [text('1', 'ПОДРОБНО')] });
  const pz = z.send();
  exchange([z, x, y], px, py, pz);
  assert.equal(Object.values(z.notes).length, 2);

  // Deleting a title copy for good while the original still had the body is no decision about that body.
  const [k, l, o] = devices(['k', 'l', 'o'], page('q', { title: 'Тема', blocks: [text('1', 'было')] }));
  k.edit('q', { title: 'K', blocks: [text('1', 'ОБЗОР')] });
  const pk = k.send();
  l.edit('q', { title: 'L' });
  const pl = l.send();
  o.edit('q', { blocks: [text('1', 'от O')] });
  const po = o.send();
  k.get(pl);
  const [unwanted] = k.copies('q');
  assert.equal(k.notes.q.blocks[0].text, 'ОБЗОР');
  k.purge(unwanted.id);
  const purge = k.send();
  exchange([k, l, o], pk, pl, po, purge);
  assert.ok(Object.values(k.notes).some((n) => n.blocks[0]?.text === 'ОБЗОР'));
});

test('a copy can arrive only after the versions that made it', () => {
  const [a, c, x, y] = devices(['a', 'c', 'x', 'y'], page('n', { blocks: [text('1', 'было')] }));
  a.edit('n', { blocks: [text('1', 'ОБЗОР')] });
  const pa = a.send();
  c.edit('n', { blocks: [text('1', 'от C')] });
  const pc = c.send();
  x.get(pa, pc);
  const [made] = x.made;
  assert.ok(made);
  // y has a's text on the original and gets x's copy without c's packet: the copy waits for it, so y
  // never sees a duplicate it might delete while the original still holds that text.
  y.get(pa, made);
  assert.deepEqual(y.copies('n'), []);
  assert.equal(y.replica.waiting().length, 1);
  y.get(pc);
  assert.equal(y.copies('n').length, 1);
  assert.deepEqual(y.notes, x.notes);
});

test('a change to a copy waits, like the copy, for the versions that made it', () => {
  const acts: Array<[(d: Device, id: string) => void, boolean]> = [
    [(d, id) => d.edit(id, { favorite: true }), true],
    // y saw the loss: deleting the copy is its decision.
    [(d, id) => d.purge(id), false],
  ];
  for (const [act, keeps] of acts) {
    const [a, z, x, y] = devices(['a', 'z', 'x', 'y'], page('n', { blocks: [text('1', 'было')] }));
    a.edit('n', { blocks: [text('1', 'ЧЕРНОВИК')] });
    const pa = a.send();
    z.edit('n', { blocks: [text('1', 'ПОБЕДА')] });
    const pz = z.send();
    x.get(pa, pz);
    y.get(pa, pz, ...x.made);
    act(y, y.copies('n')[0].id);
    const change = y.send();
    // a has only its own text: y's change to the copy may not show a duplicate a could delete.
    a.get(change);
    assert.deepEqual(a.copies('n'), []);
    a.get(...x.made);
    assert.deepEqual(a.copies('n'), []);
    exchange([a, z, x, y], pa, pz, change);
    assert.equal(Object.values(a.notes).some((n) => n.blocks[0]?.text === 'ЧЕРНОВИК'), keeps);
  }
});

test('a copy deleted for good is never made again, and nobody sends another packet for it', () => {
  const [a, b] = devices(['a', 'b'], page('n', { title: 'Тема' }));
  a.edit('n', { title: 'A' });
  const pa = a.send();
  b.edit('n', { title: 'B' });
  const pb = b.send();
  a.get(pb);
  b.get(pa);
  const [copy] = a.copies('n');
  a.purge(copy.id);
  const gone = a.send();
  b.get(gone);
  b.edit('n', { icon: 'Звезда' });
  const icon = b.send();
  const before = a.made.length;
  a.get(...b.made, icon);
  assert.equal(a.made.length, before);
  assert.equal(a.notes[copy.id], undefined);
});

test('a title lost after its version body got a copy needs no copy of its own', () => {
  const [a, b, c, d] = devices(['a', 'b', 'c', 'd'], page('n', { title: 'Тема', blocks: [text('1', 'было')] }));
  a.edit('n', { title: 'A', blocks: [text('1', 'текст A')] });
  const pa = a.send();
  b.edit('n', { blocks: [text('1', 'текст B')] });
  const pb = b.send();
  // d sees a's body lose (and makes its copy), then rewrites the body on the original knowingly.
  d.get(pa, pb);
  assert.ok(d.notes[copyId('n', pa)]);
  d.edit('n', { blocks: [text('1', 'итог')] });
  const pd = d.send();
  // Now only a's title can still lose: c's concurrent title wins over it.
  c.edit('n', { title: 'C' });
  const pc = c.send();
  exchange([a, b, c, d], pa, pb, ...d.made, pd, pc);
  assert.ok(a.notes[copyId('n', pa)]);
  assert.equal(a.notes[copyId('n', pa, 'title')], undefined);
});

test('a copy two devices made joins what made it, so their records agree', () => {
  const [a, z, c, x, y] = devices(['a', 'z', 'c', 'x', 'y'], page('n', { blocks: [text('1', 'было')] }));
  a.edit('n', { blocks: [text('1', 'A')] });
  const pa = a.send();
  z.edit('n', { blocks: [text('1', 'Z')] });
  const pz = z.send();
  c.edit('n', { icon: 'Звезда' });
  const pc = c.send();
  x.get(pa, pz);
  y.get(pa, pz, pc);
  exchange([x, y], pa, pz, pc);
  assert.deepEqual(x.replica.record(copyId('n', pa)), y.replica.record(copyId('n', pa)));
});

test('a copy deleted for good keeps no text in its record', () => {
  const [a, b] = devices(['a', 'b'], page('n', { blocks: [text('1', 'было')] }));
  a.edit('n', { blocks: [text('1', 'секрет')] });
  const pa = a.send();
  b.edit('n', { blocks: [text('1', 'победа')] });
  const pb = b.send();
  a.get(pb);
  const id = a.copies('n')[0].id;
  a.edit(id, { deletedAt: 3 });
  a.send();
  a.purge(id);
  a.send();
  assert.ok(!JSON.stringify(a.replica.record(id)).includes('секрет'));
  void pa;
});

test('a version whose body and title lost in separate packets keeps both', () => {
  const [a, b, c, m] = devices(['a', 'b', 'c', 'm'], page('n', { title: 'Тема', blocks: [text('1', 'было')] }));
  a.edit('n', { blocks: [text('1', 'своё')] });
  const a1 = a.send();
  a.edit('n', { title: 'A' });
  const a2 = a.send();
  b.edit('n', { title: 'B' });
  const pb = b.send();
  c.edit('n', { blocks: [text('1', 'от C')] });
  const pc = c.send();
  // m sees a's title lose first; a reworks that copy's body while the original still shows 'своё'.
  m.get(a1, a2, pb);
  a.get(pb, ...m.made);
  const [copy] = a.copies('n');
  assert.equal(a.notes.n.blocks[0].text, 'своё');
  a.edit(copy.id, { blocks: [text('1', 'в копии')] });
  const edit = a.send();
  exchange([a, b, c, m], a1, a2, pb, pc, edit);
  assert.ok(Object.values(a.notes).some((n) => n.blocks[0]?.text === 'своё'));
  assert.ok(Object.values(a.notes).some((n) => n.title === 'A'));
});

test('settling the original brings back no copy someone deleted', () => {
  const [a, z, m] = devices(['a', 'z', 'm'], page('n', { title: 'Тема', blocks: [text('1', 'было')] }));
  a.edit('n', { blocks: [text('1', 'текст A')] });
  const a1 = a.send();
  a.edit('n', { title: 'заголовок A' });
  const a2 = a.send();
  z.edit('n', { title: 'заголовок Z', blocks: [text('1', 'текст Z')] });
  const pz = z.send();
  m.get(a1, a2, pz);
  // m deletes every copy it sees, then settles the title on the original.
  for (const copy of m.copies('n')) m.purge(copy.id);
  const gone = m.send();
  m.edit('n', { title: 'итог' });
  const settled = m.send();
  assert.deepEqual(m.copies('n'), []);
  exchange([m, a, z], a1, a2, pz, gone, settled);
  assert.deepEqual(m.copies('n'), []);
});

test('a copy changed, trashed or deleted while the original showed a title keeps that title alive when the original loses it', () => {
  const run = (act: (d: Device, id: string) => void) => {
    const [a, b, c] = devices(['a', 'b', 'c'], page('n', { title: 'Тема', blocks: [text('1', 'было')] }));
    a.edit('n', { title: 'A' });
    const a1 = a.send();
    a.edit('n', { blocks: [text('1', 'текст A')] });
    const a2 = a.send();
    c.edit('n', { blocks: [text('1', 'текст C')] });
    const pc = c.send();
    b.edit('n', { title: 'B' });
    const pb = b.send();
    // a sees its body lose: the original keeps a's title, the copy has a's body and that title.
    a.get(pc);
    const copy = a.copies('n').find((n) => n.blocks[0].text === 'текст A')!;
    assert.equal(a.notes.n.title, 'A');
    act(a, copy.id);
    const change = a.send();
    // b's concurrent title wins over a's, written by another version: it gets a copy of its own.
    exchange([a, b, c], a1, a2, pc, pb, change);
    assert.ok(Object.values(a.notes).some((n) => n.title === 'A' && n.deletedAt === null));
  };
  run((d, id) => d.purge(id));
  run((d, id) => d.edit(id, { title: 'другое' }));
  run((d, id) => d.edit(id, { deletedAt: 7 }));
});

test('an example page exactly as shipped is sent as its root alone', () => {
  const seed = seedNotes(0);
  const a = new Device('a', { weekly: seed.weekly });
  const packet = a.send(seed);
  assert.deepEqual(packet.pages.map((c) => ['root' in c, c.id]), [[true, 'weekly']]);
  const b = new Device('b');
  b.get(packet);
  assert.deepEqual(b.notes.weekly, seed.weekly);
});

test('example pages on a second device are not duplicated, and an edited example is no conflict', () => {
  const seed = seedNotes(0);
  const a = new Device('a', seedNotes(1000));
  const b = new Device('b', seedNotes(2000));
  a.edit('weekly', { blocks: [...a.notes.weekly.blocks, todo('mine', 'Своя задача')] });
  a.edit('guide', { deletedAt: 1500 });
  b.purge('ideas');
  const pa = a.send(seed);
  const pb = b.send(seed);
  a.get(pb);
  b.get(pa);
  assert.deepEqual(a.notes, b.notes);
  assert.equal(Object.values(a.notes).filter((n) => n.conflictOf).length, 0);
  assert.equal(Object.keys(a.notes).length, Object.keys(seed).length - 1);
  assert.equal(a.notes.weekly.blocks.at(-1)?.text, 'Своя задача');
  assert.equal(a.notes.guide.deletedAt, 1500);
  assert.equal(a.notes.ideas, undefined);
});

test('a page that is not a valid note is left out of the commit and reported, the rest is sent', () => {
  const [a] = devices(['a'], page('n'), page('m', { order: 1 }), page('k', { order: 2 }));
  a.put({ ...a.notes.n, parentId: '' });
  a.put({ ...a.notes.k, constructor: 'чужое поле' } as Note);
  a.edit('m', { title: 'Дошло' });
  const changes = { n: a.notes.n, m: a.notes.m, k: a.notes.k };
  const { packet, delta, rejected } = a.replica.commit(changes);
  assert.deepEqual(rejected, ['k', 'n']);
  assert.deepEqual(packet?.pages.map((c) => c.id), ['m']);
  // A page whose id looks like a marker is still a page next to an example page's root.
  const odd = new Device('odd', { weekly: seedNotes(1).weekly, 'root:weekly': page('root:weekly') });
  assert.ok(parsePacket(encodePacket(odd.send(seedNotes(0)))).ok);
  // A damaged page naming its own future copy as parent still gives a readable copy and replica.
  const bad = (device: string, parentId: string | null, body: string): Packet => ({ format: FORMAT, kind: 'packet', device, seq: 1,
    pages: [{ id: 'n', base: {}, fields: ['blocks', 'parentId'], note: page('n', { parentId, blocks: [text('1', body)] }) }] });
  const r = Replica.create('r');
  const made = r.receive([bad('a', 'n~a.1', 'A'), bad('b', null, 'B')]).packet;
  assert.ok(made && parsePacket(encodePacket(made)).ok);
  assert.ok(Replica.restore(JSON.parse(JSON.stringify(r.save()))));
  assert.ok(parsePacket(encodePacket(packet!)).ok);
  assert.ok(parseSnapshot(encodeSnapshot(a.replica.snapshot())).ok);
  // Storage keeps its own note n; only m's merged time could come back.
  assert.ok(delta.put.every((n) => n.id === 'm'));
  assert.equal(a.replica.note('n')?.parentId, null);
});

test('records are the same in every arrival order when several devices created a page and one deleted it', () => {
  const seed = seedNotes(0);
  // a runs a newer app whose example page has one more field; b runs this one.
  const newer = { ...seed, weekly: { ...seed.weekly, extra: 'новое поле' } as Note };
  const a = new Device('a', { weekly: { ...seedNotes(1000).weekly, extra: 'новое поле' } as Note });
  const b = new Device('b', { weekly: seedNotes(2000).weekly });
  const a1 = a.send(newer);
  a.edit('weekly', { title: 'Неделя' });
  const a2 = a.send(newer);
  const b1 = b.send(seed);
  b.purge('weekly');
  const b2 = b.send(seed);
  b.put({ ...seedNotes(3000).weekly, id: 'weekly' });
  const b3 = b.send(seed);
  const first = Replica.create('r1');
  first.receive([b1, b2, b3]);
  first.receive([a1, a2]);
  const second = Replica.create('r2');
  second.receive([a1, a2]);
  second.receive([b1, b2, b3]);
  assert.deepEqual(first.snapshot().pages, second.snapshot().pages);
  assert.deepEqual(first.materialize(), second.materialize());
});

test('equal roots are one version whatever order their keys came in', () => {
  const root = (title: string, order: 'plain' | 'sorted') => {
    const note = page('n', { title });
    const keys = Object.keys(note);
    return Object.fromEntries((order === 'plain' ? keys : keys.sort()).map((k) => [k, note[k as keyof Note]])) as Note;
  };
  const packet = (device: string, note: Note): Packet => ({ format: FORMAT, kind: 'packet', device, seq: 1, pages: [{ id: 'n', root: true, note }] });
  const one = packet('a', root('ОДИН', 'plain'));
  const again = packet('b', root('ОДИН', 'sorted'));
  const two = packet('c', root('ДВА', 'plain'));
  const shown = permutations([one, again, two]).map((order) => {
    const r = Replica.create('r');
    for (const p of order) r.receive([p]);
    return r.note('n')?.title;
  });
  assert.equal(new Set(shown).size, 1);
});

test('a packet whose base skips part of the history still leaves a replica that saves and restores', () => {
  const [m, a] = devices(['m', 'a'], page('n'));
  a.edit('n', { title: 'от a' });
  m.get(a.send());
  // Hand-made: q builds on a's change but does not name m's, which that change was made on.
  const odd: Packet = { format: FORMAT, kind: 'packet', device: 'q', seq: 1,
    pages: [{ id: 'n', base: { a: 1 }, fields: ['favorite'], note: { ...m.notes.n, favorite: true } }] };
  m.get(odd);
  const back = Replica.restore(JSON.parse(JSON.stringify(m.replica.save())));
  assert.deepEqual(back.materialize(), m.replica.materialize());
});

test('a commit stores the merged note back when only the time changed', () => {
  const [a] = devices(['a'], page('n'));
  a.edit('n', {});
  assert.equal(a.commit(), null);
  assert.equal(a.notes.n.updatedAt, 1);
});

/** What `device` would hold after receiving, in one call, every packet of `packets` that `clock` covers. */
function received(device: Device, packets: Packet[], clock: Record<string, number>) {
  const twin = Replica.restore(JSON.parse(JSON.stringify(device.replica.save())));
  const made = twin.receive(packets.filter((p) => p.seq <= (clock[p.device] ?? 0)));
  return { twin, made };
}

test('taking in a snapshot is receiving every packet it covers, also a copy both sides made', () => {
  const [a, z, c, x, y] = devices(['a', 'z', 'c', 'x', 'y'], page('n', { blocks: [text('1', 'было')] }));
  a.edit('n', { blocks: [text('1', 'A')] });
  const pa = a.send();
  z.edit('n', { blocks: [text('1', 'Z')] });
  const pz = z.send();
  c.edit('n', { icon: 'Звезда' });
  const pc = c.send();
  x.get(pa, pz);
  y.get(pa, pz, pc);
  // Both made the copy, on different versions of the original.
  assert.ok(x.made.length && y.made.length);
  const snapshot = parseSnapshot(encodeSnapshot(y.replica.snapshot()));
  assert.ok(snapshot.ok);
  const { twin, made } = received(x, [pa, pz, pc, ...y.made], snapshot.value.clock);
  const taken = x.replica.takeIn(snapshot.value);
  assert.deepEqual(x.replica.materialize(), twin.materialize());
  assert.deepEqual(x.replica.snapshot(), twin.snapshot());
  assert.deepEqual(taken.packet, made.packet);
  assert.deepEqual(x.replica.record(copyId('n', pa)), y.replica.record(copyId('n', pa)));
});

test('taking in a snapshot keeps own edits, sent or not, lets waiting packets go and drops those it covers', () => {
  const [a, b, c] = devices(['a', 'b', 'c'], page('n', { title: 'было' }), page('m'));
  b.edit('m', { title: 'B1' });
  const b1 = b.send();
  b.edit('m', { title: 'B2' });
  const b2 = b.send();
  b.edit('n', { icon: 'Лист' });
  const b3 = b.send();
  a.get(b1, b2, b3);
  // c lost b1: b2 and b3 wait. Its own edit went out, another is committed and not sent yet.
  c.get(b2, b3);
  assert.equal(c.replica.waiting().length, 2);
  c.edit('n', { title: 'C sent' });
  c.send();
  c.edit('m', { favorite: true });
  c.commit();
  const before = c.replica.applied();
  c.replica.takeIn(a.replica.snapshot());
  assert.equal(c.replica.waiting().length, 0);
  assert.equal(c.replica.applied().b, 3);
  assert.equal(c.replica.applied().c, before.c);
  const notes = c.replica.materialize();
  assert.equal(notes.n.title, 'C sent');
  assert.equal(notes.n.icon, 'Лист');
  assert.equal(notes.m.title, 'B2');
  assert.equal(notes.m.favorite, true);
});

test('a snapshot that is behind in part never takes anything back, and never reads as a deletion', () => {
  const [a, b] = devices(['a', 'b'], page('n'), page('m'));
  const old = a.replica.snapshot();
  b.edit('n', { title: 'новое' });
  b.purge('m');
  b.put(page('k'));
  b.send();
  const notes = b.replica.materialize();
  const { packet, delta } = b.replica.takeIn(old);
  assert.equal(packet, null);
  assert.deepEqual(delta.put, []);
  assert.deepEqual(delta.remove, []);
  assert.deepEqual(b.replica.materialize(), notes);
});

test('a snapshot that holds later packets of this very device is refused: its numbers are taken', () => {
  const [a, b] = devices(['a', 'b'], page('n'));
  a.edit('n', { title: 'A2' });
  b.get(a.send());
  // A restored backup of a, from before it sent its edit.
  const restored = Replica.create('a');
  assert.throws(() => restored.takeIn(b.replica.snapshot()), /packets of this device/);
  assert.deepEqual(restored.materialize(), {});
});

test('taking in a snapshot after a purge and a page made again under its id keeps nothing the purge removed', () => {
  const [a, b, t] = ['a', 'b', 't'].map((d) => Replica.create(d));
  const first = a.commit({ x: page('x', { title: 'старый текст', deletedAt: 12, conflictOf: 'other' }) }).packet!;
  b.receive([first]);
  t.receive([first]);
  const purge = a.commit({ x: null }).packet!;
  const again = a.commit({ x: page('x') }).packet!;
  t.receive([purge, again]);
  b.takeIn(a.snapshot());
  assert.deepEqual(b.materialize(), t.materialize());
  assert.deepEqual(b.snapshot(), t.snapshot());
  assert.ok(!encodeSnapshot(b.snapshot()).includes('старый текст'), 'the purged text is gone');
});
