import type { Note } from '../core';
import {
  FORMAT, encodePacket, isDevice, parsePacket, readPage, readSnapshot, readable, wireVersion,
  type Clock, type PageChange, type Packet, type SyncSnapshot, type Version,
} from './merge-format';

export * from './merge-format';

/*
 * Every page change is a version (device, seq) that names the versions of the page it was made on.
 * Merging is per field group: for each group, the writers that no later version of the page has
 * overwritten form its frontier. One writer: its value. Several, all equal: that value. Several,
 * different: a deterministic winner by an order that extends causality (never by clock); for title and
 * blocks every other value stays on a conflict copy whose id is derived from the page and the version
 * that wrote it. A deletion beats a concurrent restore or edit, and those survive as restored copies,
 * unless their own line deleted the page as hard; a copy whose line trashed it is in the trash.
 * A copy changed or deleted while its original still showed its text leaves that text to the
 * original; if the original loses it later, it returns as a copy of the copy.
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

/**
 * Total order on versions, the same on every device: their page clocks (base plus the version itself)
 * compared from the highest device id down. It extends causality, so whatever a version lost to, it
 * also loses to everything built on that.
 */
function rank(a: Version, b: Version): number {
  const x: Clock = { ...a.base, [a.device]: a.seq };
  const y: Clock = { ...b.base, [b.device]: b.seq };
  for (const d of [...new Set([...Object.keys(x), ...Object.keys(y)])].sort().reverse()) {
    if ((x[d] ?? 0) !== (y[d] ?? 0)) return (x[d] ?? 0) - (y[d] ?? 0);
  }
  return 0;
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

/** Text a copy keeps: field group and value. */
type Kept = Array<[string, unknown]>;

type View = {
  /** The page itself; null when deleted permanently. */
  note: Note | null;
  /** Versions whose content stays on a conflict copy, in rank order. */
  losers: Version[];
  /** Per loser, the lost text its copy keeps. */
  keeps: Map<Version, Kept>;
  /** Losers whose own line moved the page to the trash after them: their copies are in the trash. */
  trashed: Map<Version, number>;
  /** Text groups the page shows from its deletion rather than from the versions that wrote them. */
  held: string[];
  /** Frontier of every field group, and the latest versions overall. */
  frontier: Map<string, Version[]>;
  heads: Version[];
  root: Version | undefined;
  roots: Version[];
};

const views = new WeakMap<Version[], View>();

/**
 * Which versions get a copy, and the text each keeps: every version whose text did not make it, for
 * the fields it lost, and every restore that met a deletion unless an edit built on it keeps the page
 * alive. A copy belongs to the version that wrote its text, so which copies exist never depends on
 * what else arrived, and deleting one is final.
 */
function holders(restores: Version[], lost: Map<Version, string[]>): Map<Version, Kept> {
  const out = new Map<Version, Kept>();
  for (const r of restores) if (![...lost.keys()].some((w) => before(r, w) && w.note?.deletedAt === null)) out.set(r, []);
  for (const [v, groups] of lost) out.set(v, groups.map((g) => [g, (v.note as Note)[g as 'title']]));
  return new Map([...out].sort(([a], [b]) => rank(a, b)));
}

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
  // The strongest deletion someone who had the version applied: a version keeps that fate. It is saved
  // from the deletion that decides the page only when its own fate is weaker.
  const fate = (v: Version) => deleters.filter((d) => deletion(d) > 0 && before(v, d))
    .reduce<Version | undefined>((a, d) => (a && (deletion(a) - deletion(d) || rank(a, d)) >= 0 ? a : d), undefined);
  const saved = (v: Version) => {
    const own = fate(v);
    return !!deleted && savedFrom(v, deleted) && !(own && deletion(own) >= deletion(deleted));
  };
  // A restore that meets a deletion is kept like an edit.
  const restores = deleted ? deleters.filter((v) => deletion(v) === 0) : [];
  const lost = new Map<Version, string[]>();
  const lose = (v: Version, g: string) => lost.set(v, [...(lost.get(v) ?? []), g]);
  const held: string[] = [];

  const withNote = heads.filter((v) => v.note);
  const fallback = (root?.note ?? (withNote.length ? best(withNote).note : null)) as Note | null;
  let note: Note | null = null;
  if (deleted?.note === null || !fallback) {
    for (const g of TEXT) for (const v of frontier.get(g) ?? []) if (saved(v)) lose(v, g);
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
      const pool = list.filter((v) => !saved(v));
      const value = pool.length ? (best(pool).note as Note)[g] : deleted ? (deleted.note as Note)[g] : fallback[g];
      out[g] = value;
      if (list.length && !same((best(list).note as Note)[g], value)) held.push(g);
      for (const v of list) if (saved(v) || !same((v.note as Note)[g], value)) lose(v, g);
    }
    out.id = id;
    out.updatedAt = Math.max(...withNote.map((v) => (v.note as Note).updatedAt));
    for (const k of Object.keys(out)) if (out[k] === undefined) delete out[k];
    note = out as Note;
  }
  const keeps = holders(restores, lost);
  const trashed = new Map<Version, number>();
  for (const v of keeps.keys()) {
    const own = fate(v);
    if (own?.note && own.note.deletedAt !== null) trashed.set(v, own.note.deletedAt);
  }
  cached = { note, losers: [...keeps.keys()], keeps, trashed, held, frontier, heads, root, roots };
  views.set(versions, cached);
  return cached;
}

/**
 * Keeps only what a future merge can still need: heads, every frontier and the roots. Under a permanent
 * deletion nothing it has seen is needed again, so the page stays only as that deletion and the edits
 * it never saw. Every device applies the deletion before anything built on it, so all drop the same.
 */
function prune(id: string, versions: Version[]): Version[] {
  const v = view(id, versions);
  const keep = new Set<Version>(v.heads);
  for (const list of v.frontier.values()) for (const x of list) keep.add(x);
  // Every root stays: which one decides depends on what else arrived.
  for (const x of v.roots) keep.add(x);
  const purges = (v.frontier.get('deletedAt') ?? []).filter((d) => d.note === null);
  return versions.filter((x) => keep.has(x) && !purges.some((d) => before(x, d))).sort(rank);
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
    if (!Number.isSafeInteger(saved.next) || saved.next < 1) throw new TypeError('Saved replica is malformed');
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
   * against it. Returns the packet to upload (null when nothing changed), what to store, and the ids
   * of notes that are not valid pages: those are left out, and storage keeps them as they are.
   */
  commit(changes: Record<string, Note | null | undefined>, seed?: Record<string, Note>): { packet: Packet | null; delta: Delta; rejected: string[] } {
    const pages: PageChange[] = [];
    const rejected: string[] = [];
    for (const id of Object.keys(changes).sort()) {
      const local = changes[id];
      const current = this.notes.get(id);
      const shown = this.output(id);
      const known = this.pages.has(id) || !!current;
      const fromSeed = seed && Object.hasOwn(seed, id) ? seed[id] : undefined;
      // A change to a copy names the text its original still showed of what the copy keeps.
      const shownKept = this.kept(id);
      const kept = shownKept.length ? { kept: shownKept } : {};
      if (!local) {
        if (current) pages.push({ id, base: this.pageClock(id), purged: true, ...kept });
        else if (!known && fromSeed) pages.push({ id, base: {}, purged: true });
        continue;
      }
      const note = JSON.parse(JSON.stringify(local)) as Note;
      if (!readPage(note, id)) {
        rejected.push(id);
        continue;
      }
      let change: PageChange;
      if (current && shown) {
        const fields = changedKeys(note, shown, ['id', 'updatedAt']);
        if (!fields.length) continue;
        // Text the page shows only because of a deletion is stated, or a restore would lose it.
        for (const g of this.held(id)) if (!fields.includes(g)) fields.push(g);
        change = { id, base: this.pageClock(id), fields: fields.sort(), note, ...kept };
      } else {
        const fields = fromSeed && !known
          ? changedKeys(note, fromSeed, ['id', 'updatedAt', 'createdAt'])
          : changedKeys(note, {} as Note, ['id', 'updatedAt']);
        change = { id, base: known ? this.pageClock(id) : {}, fields, note, ...kept };
      }
      if (readable(change)) pages.push(change);
      else rejected.push(id);
    }
    // A move, trash or restore builds on the tree as shown: pages shown at the root to break a loop
    // stay there, wherever the loop would be cut now.
    if (pages.some((c) => 'note' in c && c.fields.some((f) => groupOf(f) === 'parentId' || f === 'deletedAt'))) {
      for (const id of [...this.broken].sort()) {
        const change = pages.find((c) => c.id === id);
        if (!change) {
          const fields = ['parentId', ...this.held(id)].sort();
          pages.push({ id, base: this.pageClock(id), fields, note: this.output(id)! });
        } else if ('note' in change && !change.fields.includes('parentId')) {
          change.fields = [...change.fields, 'parentId'].sort();
        }
      }
    }
    // A copy someone has seen stays, even when the versions that made it are later overwritten.
    for (const change of [...pages]) {
      for (const id of this.dependents(change.id)) {
        if (this.pages.has(id) || pages.some((c) => c.id === id)) continue;
        const note = this.notes.get(id);
        if (note) pages.push({ id, base: this.pageClock(id), fields: [], note });
      }
    }
    const tx = this.begin();
    // Storage holds the local notes: return whatever the merge shows differently, such as a time alone.
    const left = new Set(rejected);
    for (const id of Object.keys(changes)) if (!left.has(id)) tx.prior.set(id, changes[id] ?? undefined);
    let packet: Packet | null = null;
    if (pages.length) {
      packet = { format: FORMAT, kind: 'packet', device: this.device, seq: this.next, pages };
      this.apply(packet, tx);
    }
    return { packet, delta: this.end(tx), rejected };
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

  private held(id: string): string[] {
    const versions = this.pages.get(id);
    return versions ? view(id, versions).held : [];
  }

  /** Versions of other pages whose content a copy of this page keeps. */
  private losers(id: string): Version[] {
    const versions = this.pages.get(id);
    if (!versions) return [];
    const own = view(id, versions).losers;
    const lost = this.overwritten(id, versions);
    return lost && !own.includes(lost) ? [...own, lost] : own;
  }

  /** Text fields a copy still shows alike with its original: changing those on the copy discards nothing. */
  private kept(id: string): string[] {
    const origin = copyOrigin(id);
    const copy = this.notes.get(id);
    const page = origin && this.notes.get(origin.page);
    return copy && page ? TEXT.filter((g) => same(page[g], copy[g])) : [];
  }

  /**
   * The loser a copy was made from, when the copy was changed, trashed or deleted while its original
   * still showed the text the copy keeps for it, and the original has lost that text since: it gets a
   * copy of the copy. Text the copy alone held when it was changed was replaced knowingly.
   */
  private overwritten(id: string, versions: Version[]): Version | undefined {
    const origin = copyOrigin(id);
    const original = origin && this.pages.get(origin.page);
    if (!origin || !original) return undefined;
    const page = view(origin.page, original);
    const loser = page.losers.find((v) => versionKey(v) === origin.key);
    const copy = view(id, versions);
    const deleters = copy.frontier.get('deletedAt') ?? [];
    for (const [g, text] of (loser && page.keeps.get(loser)) ?? []) {
      const shows = !!copy.note && same(copy.note[g as 'title'], text);
      if (shows && copy.note!.deletedAt === null) continue;
      const writers = shows ? deleters : [...(copy.frontier.get(g) ?? []), ...deleters];
      if (writers.some((e) => e.kept?.includes(g))) return loser;
    }
    return undefined;
  }

  /** Copies whose content depends on a page: its copies, and theirs when a copy has a record. */
  private dependents(id: string, out = new Set<string>()): Set<string> {
    for (const loser of this.losers(id)) {
      const copy = copyId(id, loser);
      if (out.has(copy)) continue;
      out.add(copy);
      if (this.pages.has(copy)) this.dependents(copy, out);
    }
    return out;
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
      const was = this.dependents(change.id);
      const kept = change.kept ? { kept: change.kept } : {};
      const v: Version = 'purged' in change
        ? { device: p.device, seq: p.seq, base: change.base, fields: [], note: null, ...kept }
        : { device: p.device, seq: p.seq, base: change.base, fields: change.fields, note: change.note, ...kept };
      this.pages.set(change.id, prune(change.id, [...old, v]));
      tx.records.add(change.id);
      this.refresh(tx, change.id);
      for (const id of new Set([...was, ...this.dependents(change.id)])) this.refresh(tx, id);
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
    if (!loser) return null;
    // A copy of an edited copy keeps the text of the original page's loser, and says so.
    const own2 = this.pages.get(origin.page);
    const home = own2 && view(origin.page, own2).losers.includes(loser) ? origin.page : copyOrigin(origin.page)!.page;
    const trashed = view(home, this.pages.get(home)!).trashed.get(loser);
    return { ...copyNote(origin.page, loser), conflictOf: home, ...(trashed === undefined ? {} : { deletedAt: trashed }) };
  }

  private refresh(tx: Tx, id: string) {
    this.remember(tx, id);
    const old = this.notes.get(id);
    const note = this.compute(id);
    if (note) this.notes.set(id, note);
    else this.notes.delete(id);
    // Where a loop is cut depends on parents, existence and the trash.
    if (!old !== !note || old?.parentId !== note?.parentId || old?.deletedAt !== note?.deletedAt) tx.edges.add(id);
  }

  private end(tx: Tx): Delta {
    // Loops can change only where an edge did; cut loops are checked again only then.
    if (tx.edges.size) this.breakCycles(tx, [...tx.edges, ...this.broken]);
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
    for (const id of this.pages.keys()) {
      this.refresh(tx, id);
      for (const copy of this.dependents(id)) this.refresh(tx, copy);
    }
    this.breakCycles(tx, this.notes.keys());
  }
}

function encodeable(snapshot: SyncSnapshot): unknown {
  return { ...snapshot, pages: snapshot.pages.map(([id, vs]) => [id, vs.map(wireVersion)]) };
}
