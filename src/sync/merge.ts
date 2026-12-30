import type { Note } from '../core';
import {
  FORMAT, encodePacket, isDevice, parsePacket, readPage, readSnapshot, wireVersion,
  type Clock, type PageChange, type Packet, type SyncSnapshot, type Version,
} from './merge-format';

export * from './merge-format';

/*
 * Every page change is a version (device, seq) that names the versions of the page it was made on.
 * Merging is per field group: for each group, the writers that no later version of the page has
 * overwritten form its frontier. One writer: its value. Several, all equal: that value. Several,
 * different: a deterministic winner by version id (never by clock); for title and blocks every other
 * value stays on a conflict copy whose id is derived from the page and the losing version.
 * A deletion beats a concurrent restore or edit, and those survive as restored copies.
 * The visible notes are thus a function of the set of applied versions alone.
 */

export type Delta = {
  /** Notes to write, sorted by id. */
  put: Note[];
  /** Note ids to delete, sorted. */
  remove: string[];
  /** Pages whose sync record (see record()) changed and must be stored again, sorted. */
  records: string[];
};

/** What a device keeps between runs. The snapshot can be assembled from the stored records. */
export type SavedReplica = { device: string; next: number; snapshot: SyncSnapshot; waiting: Packet[] };

const TEXT = ['title', 'blocks'] as const;
const groupOf = (field: string) => (field === 'order' ? 'parentId' : field);
const keysOf = (group: string) => (group === 'parentId' ? ['parentId', 'order'] : [group]);
const versionKey = (v: { device: string; seq: number }) => v.device + '.' + v.seq;

/** Total order on versions, the same on every device. */
function rank(a: Version, b: Version): number {
  return a.device < b.device ? -1 : a.device > b.device ? 1 : a.seq - b.seq;
}
const best = (list: Version[]) => list.reduce((a, b) => (rank(a, b) >= 0 ? a : b));

/** True when `b` was made on a page state that already contained `a`. */
const before = (a: Version, b: Version) => a !== b && (b.base[a.device] ?? 0) >= a.seq;
const concurrent = (a: Version, b: Version) => a !== b && !before(a, b) && !before(b, a);
const writes = (v: Version, group: string) =>
  v.note === null ? group === 'deletedAt' : v.fields.some((f) => groupOf(f) === group);
/**
 * An edit that met a deletion wanted the page alive: it is restored, even with the same text.
 * Text written by a device that also deleted the page merges into the deleted page, unless the page
 * is gone for good; then it stays as a copy in the trash.
 */
const savedFrom = (v: Version, deleted: Version) =>
  concurrent(v, deleted) && (v.note?.deletedAt === null || deleted.note === null);
/** Purge beats trash beats restore. */
const deletion = (v: Version) => (v.note === null ? 2 : v.note.deletedAt !== null ? 1 : 0);

export function same(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => same(x, b[i]));
  }
  const x = a as Record<string, unknown>;
  const y = b as Record<string, unknown>;
  const kx = Object.keys(x).filter((k) => x[k] !== undefined);
  const ky = Object.keys(y).filter((k) => y[k] !== undefined);
  return kx.length === ky.length && kx.every((k) => Object.hasOwn(y, k) && same(x[k], y[k]));
}

/** Id of the copy that keeps `loser`'s version of `page`. Every device derives the same one. */
export function copyId(page: string, loser: { device: string; seq: number }): string {
  return page + '~' + versionKey(loser);
}

function copyOrigin(id: string): { page: string; key: string } | null {
  const at = id.lastIndexOf('~');
  if (at <= 0 || !/^[A-Za-z0-9_-]+\.[1-9][0-9]*$/.test(id.slice(at + 1))) return null;
  return { page: id.slice(0, at), key: id.slice(at + 1) };
}

function copyNote(page: string, loser: Version): Note {
  return { ...(loser.note as Note), id: copyId(page, loser), conflictOf: page };
}

type View = {
  /** The page itself; null when deleted permanently. */
  note: Note | null;
  /** Versions whose content stays on a conflict copy, sorted by version id. */
  losers: Version[];
  /** Frontier of every field group, and the latest versions overall. */
  frontier: Map<string, Version[]>;
  heads: Version[];
  root: Version | undefined;
};

const views = new WeakMap<Version[], View>();

function maximal(list: Version[]): Version[] {
  return list.filter((v) => !list.some((w) => before(v, w)));
}

/** Merges the retained versions of one page. Memoized per (immutable) version list. */
function view(id: string, versions: Version[]): View {
  let cached = views.get(versions);
  if (cached) return cached;
  const heads = maximal(versions);
  const groups = new Set<string>();
  for (const v of versions) {
    if (v.note === null) groups.add('deletedAt');
    else for (const f of v.fields) groups.add(groupOf(f));
  }
  const frontier = new Map<string, Version[]>();
  for (const g of [...groups].sort()) frontier.set(g, maximal(versions.filter((v) => writes(v, g))));
  const roots = versions.filter((v) => Object.keys(v.base).length === 0);
  const root = roots.length ? best(roots) : undefined;

  const deleters = frontier.get('deletedAt') ?? [];
  const top = deleters.length
    ? deleters.reduce((a, b) => ((deletion(a) - deletion(b) || rank(a, b)) >= 0 ? a : b))
    : undefined;
  const deleted = top && deletion(top) > 0 ? top : undefined;
  const losers = new Set<Version>();
  // A restore that meets a deletion is kept like an edit.
  if (deleted) for (const v of deleters) if (deletion(v) === 0) losers.add(v);

  const withNote = heads.filter((v) => v.note);
  const fallback = (root?.note ?? (withNote.length ? best(withNote).note : null)) as Note | null;
  let note: Note | null = null;
  if (deleted?.note === null || !fallback) {
    for (const g of TEXT) for (const v of frontier.get(g) ?? []) if (deleted && savedFrom(v, deleted)) losers.add(v);
  } else {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(fallback)) if (k !== '__proto__') out[k] = (fallback as Record<string, unknown>)[k];
    for (const [g, list] of frontier) {
      if (g === 'title' || g === 'blocks') continue;
      const winner = g === 'deletedAt' ? (deleted ?? best(list)) : best(list);
      for (const k of keysOf(g)) out[k] = (winner.note as Record<string, unknown>)[k];
    }
    for (const g of TEXT) {
      const list = frontier.get(g) ?? [];
      // Edits made without seeing the deletion never decide the text of the deleted page.
      const pool = deleted ? list.filter((v) => !savedFrom(v, deleted)) : list;
      const value = pool.length ? (best(pool).note as Note)[g] : deleted ? (deleted.note as Note)[g] : fallback[g];
      out[g] = value;
      for (const v of list) if ((deleted && savedFrom(v, deleted)) || !same((v.note as Note)[g], value)) losers.add(v);
    }
    out.id = id;
    out.updatedAt = Math.max(...withNote.map((v) => (v.note as Note).updatedAt));
    for (const k of Object.keys(out)) if (out[k] === undefined) delete out[k];
    note = out as Note;
  }
  cached = { note, losers: [...losers].sort(rank), frontier, heads, root };
  views.set(versions, cached);
  return cached;
}

/** Keeps only what a future merge can still need: heads, every frontier and the root. */
function prune(id: string, versions: Version[]): Version[] {
  const v = view(id, versions);
  const keep = new Set<Version>(v.heads);
  for (const list of v.frontier.values()) for (const x of list) keep.add(x);
  if (v.root) keep.add(v.root);
  return versions.filter((x) => keep.has(x)).sort(rank);
}

function changedKeys(a: Note, b: Note, ignore: string[]): string[] {
  const x = a as Record<string, unknown>;
  const y = b as Record<string, unknown>;
  const keys = new Set([...Object.keys(x), ...Object.keys(y)]);
  return [...keys].filter((k) => !ignore.includes(k) && !same(x[k], y[k])).sort();
}

type Tx = { prior: Map<string, Note | undefined>; edges: Set<string>; records: Set<string> };

/**
 * The merge state of one device. Deterministic and free of I/O: the same set of packets gives the
 * same notes on every device, whatever the order, duplicates or batching. Work per packet is
 * proportional to the pages it touches.
 *
 * Commit local edits before receiving: a pending local change must become a version first, or a
 * remote change would overwrite it in storage. If a storage transaction fails, restore the replica
 * from what was saved.
 */
export class Replica {
  readonly device: string;
  private next: number;
  private clock: Clock = {};
  private pages = new Map<string, Version[]>();
  private queue = new Map<string, Packet>();
  /** Merged note of every existing page, before cycles are broken. */
  private notes = new Map<string, Note>();
  /** One page per cycle of parents, shown at the root. */
  private broken = new Set<string>();

  private constructor(device: string, next: number) {
    if (!isDevice(device)) throw new TypeError('Invalid device id');
    this.device = device;
    this.next = next;
  }

  static create(device: string): Replica {
    return new Replica(device, 1);
  }

  /**
   * A device that starts from someone's snapshot. Packets up to its clock are ignored afterwards.
   * A device that already has notes commits them in a fresh replica first and passes those packets
   * to receive() here, so they meet the snapshot as concurrent versions.
   */
  static fromSnapshot(device: string, snapshot: SyncSnapshot): Replica {
    // A plain, checked copy: the replica never shares objects with its caller.
    const checked = readSnapshot(JSON.parse(JSON.stringify(encodeable(snapshot))));
    if (!checked.ok) throw new TypeError(`Snapshot is ${checked.error}`);
    const replica = new Replica(device, (checked.value.clock[device] ?? 0) + 1);
    replica.load(checked.value);
    return replica;
  }

  static restore(saved: SavedReplica): Replica {
    const replica = Replica.fromSnapshot(saved.device, saved.snapshot);
    replica.next = Math.max(replica.next, saved.next);
    for (const p of saved.waiting) {
      const checked = parsePacket(encodePacket(p));
      if (!checked.ok) throw new TypeError(`Waiting packet is ${checked.error}`);
      replica.queue.set(versionKey(p), checked.value);
    }
    return replica;
  }

  save(): SavedReplica {
    return { device: this.device, next: this.next, snapshot: this.snapshot(), waiting: [...this.queue.values()] };
  }

  snapshot(): SyncSnapshot {
    const pages = [...this.pages].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return { format: FORMAT, kind: 'snapshot', clock: { ...this.clock }, pages };
  }

  /** The retained versions of one page, as stored between runs. */
  record(id: string): Version[] | undefined {
    return this.pages.get(id);
  }

  /** Per device, the last packet applied. */
  applied(): Clock {
    return { ...this.clock };
  }

  /** Packets received but waiting for a predecessor or a base. */
  waiting(): Packet[] {
    return [...this.queue.values()];
  }

  note(id: string): Note | undefined {
    return this.output(id);
  }

  materialize(): Record<string, Note> {
    const out: Record<string, Note> = {};
    for (const id of [...this.notes.keys()].sort()) out[id] = this.output(id) as Note;
    return out;
  }

  /**
   * Packages local changes: id → the note as stored now, or null when it was deleted permanently.
   * `seed` holds the example pages every fresh install starts with; changes to them are measured
   * against it. Returns the packet to upload (null when nothing changed) and what to store.
   */
  commit(changes: Record<string, Note | null | undefined>, seed?: Record<string, Note>): { packet: Packet | null; delta: Delta } {
    const pages: PageChange[] = [];
    for (const id of Object.keys(changes).sort()) {
      const local = changes[id];
      const current = this.notes.get(id);
      const shown = this.output(id);
      const known = this.pages.has(id) || !!current;
      const fromSeed = seed && Object.hasOwn(seed, id) ? seed[id] : undefined;
      if (!local) {
        if (current) pages.push({ id, base: this.pageClock(id), purged: true });
        else if (!known && fromSeed) pages.push({ id, base: {}, purged: true });
        continue;
      }
      const note = JSON.parse(JSON.stringify(local)) as Note;
      if (!readPage(note, id)) throw new TypeError(`Invalid note ${id}`);
      if (current && shown) {
        const fields = changedKeys(note, shown, ['id', 'updatedAt']);
        if (!fields.length) continue;
        // Building on a conflict settles it: this version states the text it kept.
        if (this.losers(id).length) for (const g of TEXT) if (!fields.includes(g)) fields.push(g);
        pages.push({ id, base: this.pageClock(id), fields: fields.sort(), note });
      } else {
        const fields = fromSeed && !known
          ? changedKeys(note, fromSeed, ['id', 'updatedAt', 'createdAt'])
          : changedKeys(note, {} as Note, ['id', 'updatedAt']);
        pages.push({ id, base: known ? this.pageClock(id) : {}, fields, note });
      }
    }
    // A move builds on the tree as shown: pages shown at the root to break a loop stay there.
    if (pages.some((c) => 'note' in c && c.fields.some((f) => groupOf(f) === 'parentId'))) {
      for (const id of [...this.broken].sort()) {
        const change = pages.find((c) => c.id === id);
        if (!change) {
          const fields = ['parentId', ...(this.losers(id).length ? TEXT : [])].sort();
          pages.push({ id, base: this.pageClock(id), fields, note: this.output(id)! });
        } else if ('note' in change && !change.fields.includes('parentId')) {
          change.fields = [...change.fields, 'parentId'].sort();
        }
      }
    }
    // A copy someone has seen stays, even when the versions that made it are later overwritten.
    for (const change of [...pages]) {
      for (const loser of this.losers(change.id)) {
        const id = copyId(change.id, loser);
        if (this.pages.has(id) || pages.some((c) => c.id === id)) continue;
        pages.push({ id, base: { [loser.device]: loser.seq }, fields: [], note: copyNote(change.id, loser) });
      }
    }
    const tx = this.begin();
    // Storage holds the local notes: return whatever the merge shows differently, such as a time alone.
    for (const id of Object.keys(changes)) tx.prior.set(id, changes[id] ?? undefined);
    let packet: Packet | null = null;
    if (pages.length) {
      packet = { format: FORMAT, kind: 'packet', device: this.device, seq: this.next, pages };
      this.apply(packet, tx);
    }
    return { packet, delta: this.end(tx) };
  }

  /** Applies every packet whose predecessors and bases are present; keeps the rest waiting. */
  receive(packets: readonly Packet[]): Delta {
    const tx = this.begin();
    for (const p of packets) {
      if (p.format > FORMAT) throw new TypeError('Packet is newer than this version');
      if (p.seq > (this.clock[p.device] ?? 0)) this.queue.set(versionKey(p), p);
    }
    for (let progress = true; progress;) {
      progress = false;
      for (const device of new Set([...this.queue.values()].map((p) => p.device))) {
        for (;;) {
          const key = device + '.' + ((this.clock[device] ?? 0) + 1);
          const p = this.queue.get(key);
          if (!p || !this.ready(p)) break;
          this.queue.delete(key);
          this.apply(p, tx);
          progress = true;
        }
      }
    }
    for (const [key, p] of this.queue) if (p.seq <= (this.clock[p.device] ?? 0)) this.queue.delete(key);
    return this.end(tx);
  }

  // ---- internals ---------------------------------------------------------------------------

  private ready(p: Packet): boolean {
    return p.pages.every((c) => Object.entries(c.base).every(([d, s]) => (this.clock[d] ?? 0) >= s));
  }

  private losers(id: string): Version[] {
    const versions = this.pages.get(id);
    return versions ? view(id, versions).losers : [];
  }

  /** Versions of a page this device has, as a base for the next change. */
  private pageClock(id: string): Clock {
    const versions = this.pages.get(id);
    const clock: Clock = {};
    if (versions) {
      for (const v of versions) {
        for (const [d, s] of Object.entries(v.base)) clock[d] = Math.max(clock[d] ?? 0, s);
        clock[v.device] = Math.max(clock[v.device] ?? 0, v.seq);
      }
      return clock;
    }
    const origin = copyOrigin(id);
    const loser = origin && this.losers(origin.page).find((v) => versionKey(v) === origin.key);
    if (loser) clock[loser.device] = loser.seq;
    return clock;
  }

  private output(id: string): Note | undefined {
    const note = this.notes.get(id);
    return note && this.broken.has(id) ? { ...note, parentId: null } : note;
  }

  private begin(): Tx {
    return { prior: new Map(), edges: new Set(), records: new Set() };
  }

  private remember(tx: Tx, id: string) {
    if (!tx.prior.has(id)) tx.prior.set(id, this.output(id));
  }

  private apply(p: Packet, tx: Tx) {
    for (const change of p.pages) {
      const old = this.pages.get(change.id) ?? [];
      const was = old.length ? view(change.id, old).losers : [];
      const v: Version = 'purged' in change
        ? { device: p.device, seq: p.seq, base: change.base, fields: [], note: null }
        : { device: p.device, seq: p.seq, base: change.base, fields: change.fields, note: change.note };
      const versions = prune(change.id, [...old, v]);
      this.pages.set(change.id, versions);
      tx.records.add(change.id);
      this.refresh(tx, change.id);
      for (const loser of new Set([...was, ...view(change.id, versions).losers])) this.refresh(tx, copyId(change.id, loser));
    }
    this.clock[p.device] = p.seq;
    if (p.device === this.device) this.next = Math.max(this.next, p.seq + 1);
  }

  private compute(id: string): Note | null {
    const own = this.pages.get(id);
    if (own) return view(id, own).note;
    const origin = copyOrigin(id);
    if (!origin) return null;
    const loser = this.losers(origin.page).find((v) => versionKey(v) === origin.key);
    return loser ? copyNote(origin.page, loser) : null;
  }

  private refresh(tx: Tx, id: string) {
    this.remember(tx, id);
    const old = this.notes.get(id);
    const note = this.compute(id);
    if (note) this.notes.set(id, note);
    else this.notes.delete(id);
    if (!old !== !note || old?.parentId !== note?.parentId) tx.edges.add(id);
  }

  private end(tx: Tx): Delta {
    this.breakCycles(tx, [...tx.edges, ...this.broken]);
    const put: Note[] = [];
    const remove: string[] = [];
    for (const id of [...tx.prior.keys()].sort()) {
      const before = tx.prior.get(id);
      const after = this.output(id);
      if (same(before, after)) continue;
      if (after) put.push(after);
      else remove.push(id);
    }
    return { put, remove, records: [...tx.records].sort() };
  }

  /**
   * Concurrent moves can close a loop of parents. Each loop is cut at a live page under a trashed
   * parent, which is shown at the root anyway, or else at the page with the smallest id. That page
   * goes to the root and returns under its parent once the loop is gone. Only loops reachable from
   * `starts` can have changed.
   */
  private breakCycles(tx: Tx, starts: Iterable<string>) {
    const state = new Map<string, 1 | 2>();
    const next = new Set<string>();
    for (const start of starts) {
      if (state.has(start)) continue;
      const path: string[] = [];
      let cur: string | null = start;
      while (cur !== null && this.notes.has(cur) && !state.has(cur)) {
        state.set(cur, 1);
        path.push(cur);
        cur = this.notes.get(cur)!.parentId;
      }
      if (cur !== null && state.get(cur) === 1) {
        const loop = path.slice(path.indexOf(cur));
        const hidden = loop.filter((id) => this.notes.get(id)!.deletedAt === null &&
          this.notes.get(this.notes.get(id)!.parentId!)!.deletedAt !== null);
        next.add((hidden.length ? hidden : loop).reduce((a, b) => (b < a ? b : a)));
      }
      for (const id of path) state.set(id, 2);
    }
    for (const id of new Set([...this.broken, ...next])) {
      if (this.broken.has(id) === next.has(id)) continue;
      this.remember(tx, id);
      if (next.has(id)) this.broken.add(id);
      else this.broken.delete(id);
    }
  }

  private load(snapshot: SyncSnapshot) {
    this.clock = { ...snapshot.clock };
    const tx = this.begin();
    for (const [id, versions] of snapshot.pages) this.pages.set(id, prune(id, versions));
    for (const [id, versions] of this.pages) {
      this.refresh(tx, id);
      for (const loser of view(id, versions).losers) this.refresh(tx, copyId(id, loser));
    }
    this.breakCycles(tx, this.notes.keys());
  }
}

function encodeable(snapshot: SyncSnapshot): unknown {
  return { ...snapshot, pages: snapshot.pages.map(([id, vs]) => [id, vs.map(wireVersion)]) };
}
