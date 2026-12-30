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
  get(...packets: Packet[]): Delta {
    assert.equal(this.pending.size, 0, 'commit before receiving');
    const delta = this.replica.receive(packets);
    this.write(delta);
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

test('one packet on 10 000 pages costs about what it costs on 100', () => {
  const time = (size: number) => {
    const author = Replica.create('a');
    const notes: Record<string, Note> = {};
    for (let i = 0; i < size; i++) notes['p' + i] = page('p' + i, { order: i, parentId: i % 10 ? 'p' + (i - (i % 10)) : null });
    const replica = Replica.create('b');
    replica.receive([author.commit(notes).packet!]);
    const edits: Packet[] = [];
    for (let i = 0; i < 300; i++) {
      const id = 'p' + ((i * 7) % size);
      edits.push(author.commit({ [id]: { ...author.note(id)!, title: 'правка ' + i } }).packet!);
    }
    const start = performance.now();
    for (const packet of edits) {
      const delta = replica.receive([packet]);
      assert.equal(delta.put.length + delta.remove.length, 1);
    }
    return performance.now() - start;
  };
  time(100);
  const small = Math.min(time(100), time(100));
  const large = Math.min(time(10_000), time(10_000));
  assert.ok(large < small * 5 + 30, `10 000 pages: ${large.toFixed(1)} ms, 100 pages: ${small.toFixed(1)} ms`);
});

// ---- text ----------------------------------------------------------------------------------

test('the same field edited on the same base keeps both versions, the loser on a copy every device names alike', () => {
  const [a, b] = devices(['a', 'b'], page('n', { title: 'План' }));
  a.edit('n', { title: 'План A' });
  const pa = a.send();
  b.edit('n', { title: 'План B' });
  const pb = b.send();
  a.get(pb);
  b.get(pa);
  assert.deepEqual(a.notes, b.notes);
  const [copy] = a.copies('n');
  assert.equal(a.copies('n').length, 1);
  const loser = pa.device < pb.device ? pa : pb;
  assert.equal(copy.id, copyId('n', loser));
  assert.deepEqual(new Set([a.notes.n.title, copy.title]), new Set(['План A', 'План B']));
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
  // What c saw when it restored is what it keeps, and the copy it saw stays.
  assert.equal(c.notes.n.title, 'Было');
  for (const d of [a, b]) d.get(pc, pb, pa);
  for (const d of [a, b]) assert.deepEqual(d.notes, c.notes);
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
  ]) {
    assert.deepEqual(bad(JSON.stringify({ ...raw, pages: [broken] })), { ok: false, error: 'malformed' }, JSON.stringify(broken));
  }
  const snapshot = encodeSnapshot(a.replica.snapshot());
  assert.equal(parseSnapshot(snapshot).ok, true);
  assert.deepEqual(parseSnapshot(snapshot.replace('"format":1', '"format":2')), { ok: false, error: 'newer' });
  assert.deepEqual(parseSnapshot(snapshot.replace('"title":"n"', '"title":null')), { ok: false, error: 'malformed' });
  assert.deepEqual(parseSnapshot(snapshot.replace('"clock":{"a":1}', '"clock":{}')), { ok: false, error: 'malformed' });
  assert.throws(() => Replica.fromSnapshot('b', JSON.parse(snapshot.replace('"title":"n"', '"title":null'))));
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
  // Y settles it by editing the page; the copy it saw stays.
  y.edit('n', { title: 'Тема Y' });
  const py = y.send();
  z.get(py);
  z.get(pb);
  z.get(pa);
  for (const d of [a, b]) d.get(py, pa, pb);
  for (const d of [a, b, z]) assert.deepEqual(d.notes, y.notes);
  assert.equal(y.notes.n.title, 'Тема Y');
  assert.deepEqual(y.copies('n').map((n) => n.title), shown);
});

test('the losing branch gets one more edit: every device ends with the same copies', () => {
  const [a, b, y] = devices(['a', 'b', 'y'], page('n', { title: 'Тема' }));
  a.edit('n', { title: 'Тема A' });
  const a1 = a.send();
  b.edit('n', { title: 'Тема B' });
  const b1 = b.send();
  y.get(a1, b1);
  a.edit('n', { title: 'Тема A, исправленная' });
  const a2 = a.send();
  y.get(a2);
  a.get(b1);
  b.get(a2, a1);
  for (const d of [a, b]) assert.deepEqual(d.notes, y.notes);
  const titles = [y.notes.n, ...y.copies('n')].map((n) => n.title).sort();
  assert.deepEqual(titles, ['Тема A, исправленная', 'Тема B']);
});

test('the copy itself can be edited, moved, deleted or kept, and never comes back', () => {
  const [a, b, c] = devices(['a', 'b', 'c'], page('n', { title: 'Тема' }), page('folder', { order: 1 }));
  a.edit('n', { title: 'A' });
  const pa = a.send();
  b.edit('n', { title: 'B' });
  const pb = b.send();
  for (const d of [a, b, c]) d.get(pa, pb);
  const id = a.copies('n')[0].id;
  a.edit(id, { blocks: [text('1', 'дописал в копии')] });
  const ea = a.send();
  b.edit(id, { parentId: 'folder' });
  const eb = b.send();
  const { conflictOf: _, ...kept } = c.notes[id];
  c.put(kept);
  const ec = c.send();
  for (const d of [a, b, c]) d.get(ea, eb, ec);
  for (const d of [b, c]) assert.deepEqual(d.notes, a.notes);
  assert.equal(a.notes[id].blocks[0].text, 'дописал в копии');
  assert.equal(a.notes[id].parentId, 'folder');
  assert.equal(a.notes[id].conflictOf, undefined);

  a.edit(id, { deletedAt: 4 });
  const trash = a.send();
  a.purge(id);
  const gone = a.send();
  // The original keeps changing on a device that has not seen the deletion.
  b.edit('n', { title: 'B ещё раз' });
  const later = b.send();
  c.get(later);
  c.get(gone, trash);
  a.get(later);
  assert.equal(a.notes[id], undefined);
  assert.deepEqual(c.notes, a.notes);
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

test('a commit stores the merged note back when only the time changed', () => {
  const [a] = devices(['a'], page('n'));
  a.edit('n', {});
  assert.equal(a.commit(), null);
  assert.equal(a.notes.n.updatedAt, 1);
});
