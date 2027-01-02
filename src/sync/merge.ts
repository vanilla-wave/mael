import type { Note } from '../core';
import {
  FORMAT, canonical, complete, encodePacket, isDevice, parsePacket, readPage, readSnapshot, readable, readingSnapshot, rootFields,
  wireVersion, type Clock, type PageChange, type Packet, type SyncSnapshot, type Version,
} from './merge-format';

export * from './merge-format';

/*
 * Every page change is a version (device, seq) that names the versions of the page it was made on.
 * Merging is per field group: for each group, the writers that no later version of the page has
 * overwritten form its frontier. One writer: its value. Several, all equal: that value. Several,
 * different: a deterministic winner by an order that extends causality (never by clock). A deletion
 * beats a concurrent restore or edit, unless the edit's own line deleted the page as hard.
 *
 * Text that did not make it becomes an ordinary page. After a batch of packets, the device creates,
 * in a packet of its own, a page for every losing version that has none yet, live or deleted: `n~v`
 * when the body of version v lost (with or without its title), `n~v~title` when only its title lost
 * and `n~v` does not exist. The page is v's note with `conflictOf`, as a root: every device derives
 * the same one, and an edit, trash or deletion of it always wins over a late duplicate. From then on
 * the copy and its original never touch each other. Whoever overwrites a losing text has seen it, so
 * its copy came first; whoever saw only the conflict creates the copy itself.
 *
 * A purged copy never returns under the same id; a title copy may appear beside it if the purge had
 * not arrived yet (an extra copy after a race, not a loss).
 *
 * Accepted limits, both of a copy changed while its original showed the same text again:
 * - The body of v loses first; someone retitles or deletes `n~v` while the original still shows v's
 *   title; the original then loses that title too. The title is gone.
 * - A trash meets an edit v, so `n~v` exists; a restore that never saw v loses to v, so the original
 *   shows v's text again; someone changes or deletes `n~v`; later a version that never saw v wins on
 *   the original, a deletion or an edit. That text is gone. Any path that needs v to win on the
 *   original again after `n~v` exists is this one.
 *
 * Once devices have exchanged every packet, the copies they made included, their notes are identical
 * and none of them makes another packet.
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
 * Total order on versions, the same on every device: roots first, by their note; then page clocks
 * (base plus the version itself) compared from the highest device id down. It extends causality, so
 * whatever a version lost to, it also loses to everything built on that.
 */
function rank(a: Version, b: Version): number {
  if (a.root || b.root) {
    if (!a.root || !b.root) return a.root ? -1 : 1;
    const x = canonical(a.note);
    const y = canonical(b.note);
    return x < y ? -1 : x > y ? 1 : 0;
  }
  const x: Clock = { ...a.base, [a.device]: a.seq };
  const y: Clock = { ...b.base, [b.device]: b.seq };
  for (const d of [...new Set([...Object.keys(x), ...Object.keys(y)])].sort().reverse()) {
    if ((x[d] ?? 0) !== (y[d] ?? 0)) return (x[d] ?? 0) - (y[d] ?? 0);
  }
  return 0;
}
const best = (list: Version[]) => list.reduce((a, b) => (rank(a, b) >= 0 ? a : b));

/** True when `b` was made on a page state that already contained `a`. A root comes before everything else. */
const before = (a: Version, b: Version) => a !== b && !b.root && (!!a.root || (b.base[a.device] ?? 0) >= a.seq);
const concurrent = (a: Version, b: Version) => a !== b && !before(a, b) && !before(b, a);
const writes = (v: Version, group: string) =>
  v.note === null ? group === 'deletedAt' : v.fields.some((f) => groupOf(f) === group);
/** An edit that met a deletion wanted the page alive; one that also deleted it merges into the deleted page. */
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

/** Id of the page that keeps `loser`'s text of `page`: its body, or its title alone. Every device derives the same one. */
export function copyId(page: string, loser: { device: string; seq: number }, only?: 'title'): string {
  return page + '~' + versionKey(loser) + (only ? '~' + only : '');
}

/** A page to create for text that did not make it, unless it or, for a title alone, `whole` exists. */
type Copy = { id: string; whole: string; note: Note };

type View = {
  /** The page itself; null when deleted permanently. */
  note: Note | null;
  copies: Copy[];
  /** Frontier of every field group, and the latest versions overall. */
  frontier: Map<string, Version[]>;
  heads: Version[];
  roots: Version[];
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
  const roots = versions.filter((v) => v.root);

  const deleters = frontier.get('deletedAt') ?? [];
  const top = deleters.length
    ? deleters.reduce((a, b) => ((deletion(a) - deletion(b) || rank(a, b)) >= 0 ? a : b))
    : undefined;
  const deleted = top && deletion(top) > 0 ? top : undefined;
  // The strongest deletion someone who had the version applied: its own fate. It is saved from the
  // deletion that decides the page only when that fate is weaker.
  const fate = (v: Version) => deleters.filter((d) => deletion(d) > 0 && before(v, d))
    .reduce<Version | undefined>((a, d) => (a && (deletion(a) - deletion(d) || rank(a, d)) >= 0 ? a : d), undefined);
  const saved = (v: Version) => {
    const own = fate(v);
    return !!deleted && savedFrom(v, deleted) && !(own && deletion(own) >= deletion(deleted));
  };
  // Per losing version, the text groups it lost. A restore writes the text it restores, so it is one of them.
  const lost = new Map<Version, Set<string>>();
  const lose = (v: Version, g: string) => lost.set(v, (lost.get(v) ?? new Set()).add(g));

  const withNote = heads.filter((v) => v.note);
  const fallback = ((roots.length ? best(roots) : undefined)?.note ?? (withNote.length ? best(withNote).note : null)) as Note | null;
  let note: Note | null = null;
  if (deleted?.note === null || !fallback) {
    for (const g of TEXT) for (const v of frontier.get(g) ?? []) if (saved(v)) lose(v, g);
  } else {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(fallback)) out[k] = (fallback as Record<string, unknown>)[k];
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
      for (const v of list) if (saved(v) || !same((v.note as Note)[g], value)) lose(v, g);
    }
    out.id = id;
    out.updatedAt = Math.max(...withNote.map((v) => (v.note as Note).updatedAt));
    for (const k of Object.keys(out)) if (out[k] === undefined) delete out[k];
    note = out as Note;
  }
  const copies: Copy[] = [];
  for (const [v, gone] of [...lost].sort(([a], [b]) => rank(a, b))) {
    if (v.root) continue;
    const whole = copyId(id, v);
    const copy = gone.has('blocks') ? whole : copyId(id, v, 'title');
    // The note as written: what the creating device has seen of anything else must not matter. A
    // parent that names the copy itself can only come from a damaged page; the copy goes to the root.
    const note = { ...(v.note as Note), id: copy, conflictOf: id };
    if (note.parentId === copy) note.parentId = null;
    copies.push({ id: copy, whole, note });
  }
  cached = { note, copies, frontier, heads, roots };
  views.set(versions, cached);
  return cached;
}

/**
 * Keeps only what a future merge can still need: heads, every frontier and the roots. Under a permanent
 * deletion nothing it has seen is needed again, so the page stays only as that deletion and the edits
 * it never saw. Every device applies the deletion before anything built on it, so all drop the same.
 * A root may arrive after the deletion and after a page made again on top of it, so every deletion
 * stays as a tombstone and a page that has one keeps no root.
 */
function prune(id: string, versions: Version[]): Version[] {
  const v = view(id, versions);
  const tombstones = versions.filter((x) => x.note === null);
  const keep = new Set<Version>([...v.heads, ...v.roots, ...tombstones]);
  for (const list of v.frontier.values()) for (const x of list) keep.add(x);
  // Everything a permanent deletion has seen is gone, whatever came after it: a device that applied the
  // deletion dropped those versions then, so a join of two version lists must drop them too.
  const gone = (x: Version) => (x.root ? tombstones.length > 0 : tombstones.some((d) => before(x, d)));
  const kept = versions.filter((x) => keep.has(x) && !gone(x)).sort(rank);
  // Nothing to drop: the same list, whose merge is known already.
  return kept.length === versions.length && kept.every((x, i) => x === versions[i]) ? versions : kept;
}

function changedKeys(a: Note, b: Note, ignore: string[]): string[] {
  const x = a as Record<string, unknown>;
  const y = b as Record<string, unknown>;
  const keys = new Set([...Object.keys(x), ...Object.keys(y)]);
  return [...keys].filter((k) => !ignore.includes(k) && !same(x[k], y[k])).sort();
}

type Tx = { prior: Map<string, Note | undefined>; edges: Set<string>; records: Set<string> };

type Saved = {
  clock: Clock; next: number; queue: Map<string, Packet>; broken: Set<string>;
  pages: Map<string, Version[] | undefined>; notes: Map<string, Note | undefined>;
};

/**
 * The merge state of one device. Deterministic and free of I/O. Work per packet is proportional to
 * the pages it touches.
 *
 * Commit local edits before receiving: a pending local change must become a version first, or a
 * remote change would overwrite it in storage. Store and send the packet receive() returns like a
 * commit. If a storage transaction fails, restore the replica from what was saved.
 */
/** A text an example page shipped with before. */
export type ShippedText = Pick<Note, 'title' | 'blocks'>;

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
  /** Since checkpoint(): what it was, and the old entries of every page changed since. */
  private saved: Saved | null = null;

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
   * A device that already has notes commits them in a fresh replica first and passes all those
   * packets to receive() here in one call, so they meet the snapshot as concurrent versions; a copy
   * that call makes takes the next number after them.
   */
  static fromSnapshot(device: string, snapshot: SyncSnapshot): Replica {
    return complete(Replica.loading(device, snapshot));
  }

  /**
   * fromSnapshot, a step per page. `entry`, when given, turns each item of `snapshot.pages` into the page
   * entry to read, and the replica takes over the snapshot and what `entry` returns: the caller, who just
   * read them from JSON, keeps nothing of them. Otherwise the replica reads a plain copy of each.
   */
  static *loading(device: string, snapshot: SyncSnapshot, entry?: (item: unknown) => unknown): Generator<void, Replica> {
    // A plain, checked copy: the replica never shares objects with its caller.
    const checked = yield* (entry ? readingSnapshot(snapshot, entry) : readingSnapshot(plain({ ...snapshot, pages: [] }, snapshot.pages), plainEntry));
    if (!checked.ok) throw new TypeError(`Snapshot is ${checked.error}`);
    const replica = new Replica(device, (checked.value.clock[device] ?? 0) + 1);
    yield* replica.load(checked.value);
    return replica;
  }

  static restore(saved: SavedReplica): Replica {
    return complete(Replica.restoring(saved));
  }

  /** restore, a step per page; `entry` as for loading(). */
  static *restoring(saved: SavedReplica, entry?: (item: unknown) => unknown): Generator<void, Replica> {
    if (!Number.isSafeInteger(saved.next) || saved.next < 1) throw new TypeError('Saved replica is malformed');
    const replica = yield* Replica.loading(saved.device, saved.snapshot, entry);
    replica.next = Math.max(replica.next, saved.next);
    for (const p of saved.waiting) {
      yield;
      const checked = parsePacket(encodePacket(p));
      if (!checked.ok) throw new TypeError(`Waiting packet is ${checked.error}`);
      replica.queue.set(versionKey(p), checked.value);
    }
    return replica;
  }

  /**
   * Remembers the replica as it is: undo() puts it back so, with work that grows only with what changed
   * since, and keep() forgets it. Only the last checkpoint can be undone.
   */
  checkpoint(): { undo(): void; keep(): void } {
    const saved: Saved = { clock: { ...this.clock }, next: this.next, queue: new Map(this.queue), broken: new Set(this.broken), pages: new Map(), notes: new Map() };
    this.saved = saved;
    return {
      undo: () => {
        if (this.saved !== saved) throw new Error('Only the last checkpoint can be undone');
        for (const [id, versions] of saved.pages) if (versions) this.pages.set(id, versions); else this.pages.delete(id);
        for (const [id, note] of saved.notes) if (note) this.notes.set(id, note); else this.notes.delete(id);
        [this.clock, this.next, this.queue, this.broken, this.saved] = [saved.clock, saved.next, saved.queue, saved.broken, null];
      },
      keep: () => {
        if (this.saved === saved) this.saved = null;
      },
    };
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
   * `seed` holds the example pages every fresh install starts with: a page from it starts from that
   * note as a root, and a change to it is measured against it. `earlier` holds texts those pages had
   * in earlier versions: a title or a body that shows one is as untouched as one that shows the seed's,
   * and takes the seed's; only the rest is a change. Returns the packet
   * to upload (null when nothing changed), what to store, and the ids of notes that are not valid
   * pages: those are left out, and storage keeps them as they are.
   */
  commit(
    changes: Record<string, Note | null | undefined>, seed?: Record<string, Note>,
    earlier?: Record<string, readonly ShippedText[]>,
  ): { packet: Packet | null; delta: Delta; rejected: string[] } {
    const { packets, delta, rejected } = complete(this.committing(changes, seed, earlier));
    return { packet: packets[0] ?? null, delta, rejected };
  }

  /**
   * commit(), a step per page, as one change however it is cut: with `cut`, the pages go in packets of about
   * `cut.bytes` each (by `cut.size` of each page id, a page whole), one group, every packet but the last with
   * `more`. Every page change is made on the replica as it was before, as in one packet; only the sequence
   * numbers differ.
   */
  *committing(
    changes: Record<string, Note | null | undefined>, seed?: Record<string, Note>,
    earlier?: Record<string, readonly ShippedText[]>, cut?: { bytes: number; size: (id: string) => number },
  ): Generator<void, { packets: Packet[]; delta: Delta; rejected: string[] }> {
    const pages: PageChange[] = [];
    const rejected: string[] = [];
    const add = (id: string, ...list: PageChange[]) => {
      if (list.every(readable)) pages.push(...list);
      else rejected.push(id);
    };
    for (const id of Object.keys(changes).sort()) {
      yield;
      const local = changes[id];
      const current = this.notes.get(id);
      const shown = this.output(id);
      const known = this.pages.has(id) || !!current;
      const fromSeed = seed && Object.hasOwn(seed, id) && !known ? JSON.parse(JSON.stringify(seed[id])) as Note : undefined;
      const root: PageChange[] = fromSeed ? [{ id, root: true, note: fromSeed }] : [];
      if (!local) {
        if (current) pages.push({ id, base: this.pageClock(id), purged: true });
        else if (fromSeed) add(id, ...root, { id, base: {}, purged: true });
        continue;
      }
      const note = JSON.parse(JSON.stringify(local)) as Note;
      if (!readPage(note, id)) {
        rejected.push(id);
        continue;
      }
      if (current && shown) {
        const fields = changedKeys(note, shown, ['id', 'updatedAt']);
        if (!fields.length) continue;
        // A change to a page in the trash, a restore included, states the text it shows: that text may
        // come from the deletion, and the change must not hand it to an edit the deletion had met.
        if (shown.deletedAt !== null) for (const g of TEXT) if (!fields.includes(g)) fields.push(g);
        add(id, { id, base: this.pageClock(id), fields: fields.sort(), note });
      } else {
        // Title and body are groups of their own: each that shows a text shipped before takes the seed's.
        const before = fromSeed && earlier && Object.hasOwn(earlier, id) ? earlier[id] : [];
        const made = !fromSeed ? note : {
          ...note,
          ...(before.some((t) => same(t.title, note.title)) ? { title: fromSeed.title } : {}),
          ...(before.some((t) => same(t.blocks, note.blocks)) ? { blocks: fromSeed.blocks } : {}),
        };
        const fields = changedKeys(made, fromSeed ?? ({} as Note), ['id', 'updatedAt']);
        add(id, ...root, ...(fields.length || !fromSeed ? [{ id, base: known ? this.pageClock(id) : {}, fields, note: made }] : []));
      }
    }
    // A move, trash or restore of a page in a cut loop builds on the tree as shown: the page shown at the
    // root to break that loop stays there, wherever the loop would be cut now. Nothing else can change
    // where a loop is cut, since no page outside a loop is an ancestor of its pages.
    const left = new Set(rejected);
    const loop = (from: string) => {
      const seen = new Set<string>();
      for (let cur: string | null = from; cur !== null && !seen.has(cur); cur = this.notes.get(cur)?.parentId ?? null) seen.add(cur);
      return seen;
    };
    const touched = (pagesOf: Set<string>) => pages.some((c) => 'fields' in c && pagesOf.has(c.id) &&
      c.fields.some((f) => groupOf(f) === 'parentId' || f === 'deletedAt'));
    for (const id of [...this.broken].sort().filter((b) => !left.has(b) && touched(loop(b)))) {
      const change = pages.find((c) => c.id === id && !('root' in c));
      if (!change) pages.push({ id, base: this.pageClock(id), fields: ['parentId'], note: this.output(id)! });
      else if ('fields' in change && !change.fields.includes('parentId')) change.fields = [...change.fields, 'parentId'].sort();
    }
    const tx = this.begin();
    // Storage holds the local notes: return whatever the merge shows differently, such as a time alone.
    for (const id of Object.keys(changes)) if (!left.has(id)) tx.prior.set(id, changes[id] ?? undefined);
    // A page's root and its change stay together: neither can wait for its own packet.
    const portions: PageChange[][] = [];
    let total = 0;
    let last: string | undefined;
    for (const change of pages) {
      if (change.id !== last) {
        const size = cut ? cut.size(change.id) : 0;
        if (!portions.length || (cut && total + size > cut.bytes)) [portions[portions.length], total] = [[], 0];
        total += size;
      }
      portions[portions.length - 1].push(change);
      last = change.id;
    }
    const packets = portions.map((list, i): Packet => ({
      format: FORMAT, kind: 'packet', device: this.device, seq: this.next + i, ...(i < portions.length - 1 ? { more: true as const } : {}), pages: list,
    }));
    for (const p of packets) yield* this.applying(p, tx);
    return { packets, delta: yield* this.ending(tx), rejected };
  }

  /**
   * Applies every packet whose predecessors and bases are present and keeps the rest waiting. Then
   * creates the pages for text that did not make it: the returned packet, if any, is to be stored and
   * sent like a commit.
   */
  receive(packets: readonly Packet[]): { packet: Packet | null; delta: Delta } {
    const tx = this.begin();
    for (const p of packets) {
      if (p.format > FORMAT) throw new TypeError('Packet is newer than this version');
      if (p.seq > (this.clock[p.device] ?? 0)) this.queue.set(versionKey(p), p);
    }
    return this.settle(tx);
  }

  /**
   * Takes in someone's snapshot: the same as receiving, in one call, every packet it covers, copies
   * included (receiving them in other batches ends the same once all copies are exchanged, up to the
   * limits above). Per page the versions kept on either side are joined and pruned again: whatever one
   * side dropped, a later version it kept overwrites, so the join keeps exactly what the whole history
   * would. Commit local edits first, as before receive(); waiting packets go on, and the returned packet
   * is sent like a commit. A snapshot that holds a later packet of this device is refused: its numbers
   * are taken, and the caller goes on under a new id first.
   */
  takeIn(snapshot: SyncSnapshot): { packet: Packet | null; delta: Delta } {
    const checked = readSnapshot(plain({ ...snapshot, pages: [] }, snapshot.pages.map(plainEntry)));
    if (!checked.ok) throw new TypeError(`Snapshot is ${checked.error}`);
    // Packets of this device it never made: its numbers are taken, and it must go on under another id.
    if ((checked.value.clock[this.device] ?? 0) > (this.clock[this.device] ?? 0)) throw new TypeError('Snapshot holds packets of this device it did not make');
    const tx = this.begin();
    for (const [id, theirs] of checked.value.pages) {
      const mine = this.pages.get(id) ?? [];
      const joined = [...mine];
      for (const v of theirs) {
        if (v.root) {
          // Equal roots are one version; it depends on what made any of them.
          const at = joined.findIndex((x) => x.root && same(x.note, v.note));
          if (at < 0) joined.push(v);
          else {
            const after: Clock = { ...joined[at].after };
            for (const [d, s] of Object.entries(v.after ?? {})) after[d] = Math.max(after[d] ?? 0, s);
            joined[at] = { ...joined[at], ...(Object.keys(after).length ? { after } : {}) };
          }
        } else if (!joined.some((x) => !x.root && x.device === v.device && x.seq === v.seq)) joined.push(v);
      }
      const pruned = prune(id, joined);
      if (same(pruned.map(wireVersion), mine.map(wireVersion))) continue;
      this.preserve(id);
      this.pages.set(id, pruned);
      tx.records.add(id);
      this.refresh(tx, id);
    }
    for (const [d, s] of Object.entries(checked.value.clock)) this.clock[d] = Math.max(this.clock[d] ?? 0, s);
    return this.settle(tx);
  }

  /** Applies the waiting packets that can go, then creates the pages for text that did not make it. */
  private settle(tx: Tx): { packet: Packet | null; delta: Delta } {
    for (let progress = true; progress;) {
      progress = false;
      for (const device of new Set([...this.queue.values()].map((p) => p.device))) {
        for (let group = this.group(device); group; group = this.group(device)) {
          for (const p of group) this.queue.delete(versionKey(p));
          for (const p of group) this.apply(p, tx);
          progress = true;
        }
      }
    }
    for (const [key, p] of this.queue) if (p.seq <= (this.clock[p.device] ?? 0)) this.queue.delete(key);
    const pages: PageChange[] = [];
    const made = new Set<string>();
    for (const id of [...tx.records].sort()) {
      for (const copy of view(id, this.pages.get(id)!).copies) {
        const exists = (x: string) => this.pages.has(x) || made.has(x);
        // A copy does not arrive anywhere before the versions of its original that made it.
        if (!exists(copy.id) && !(copy.id !== copy.whole && exists(copy.whole))) {
          pages.push({ id: copy.id, root: true, note: copy.note, after: this.pageClock(id) });
          made.add(copy.id);
        }
      }
    }
    let packet: Packet | null = null;
    if (pages.length) {
      packet = { format: FORMAT, kind: 'packet', device: this.device, seq: this.next, pages };
      this.apply(packet, tx);
    }
    return { packet, delta: this.end(tx) };
  }

  // ---- internals ---------------------------------------------------------------------------

  /**
   * The next group of `device` when it can go: every packet of it here, from the one after the last applied up
   * to one without `more`, and everything any of them is made on applied or an earlier packet of the group.
   */
  private group(device: string): Packet[] | null {
    const group: Packet[] = [];
    for (let seq = (this.clock[device] ?? 0) + 1; ; seq++) {
      const p = this.queue.get(device + '.' + seq);
      if (!p) return null;
      group.push(p);
      if (!p.more) break;
    }
    const ready = group.every((p) => p.pages.every((c) => Object.entries('root' in c ? c.after ?? {} : c.base)
      .every(([d, s]) => (this.clock[d] ?? 0) >= s || (d === device && s < p.seq))));
    return ready ? group : null;
  }

  /**
   * Versions of a page this device has, as a base for the next change, and what made the page exist:
   * a change to a copy depends on the versions of its original that made the copy.
   */
  private pageClock(id: string): Clock {
    const clock: Clock = {};
    for (const v of this.pages.get(id) ?? []) {
      for (const [d, s] of Object.entries(v.root ? v.after ?? {} : v.base)) clock[d] = Math.max(clock[d] ?? 0, s);
      if (!v.root) clock[v.device] = Math.max(clock[v.device] ?? 0, v.seq);
    }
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
    complete(this.applying(p, tx));
  }

  /** apply(), a step per page. */
  private *applying(p: Packet, tx: Tx): Generator<void> {
    for (const change of p.pages) {
      yield;
      const old = [...(this.pages.get(change.id) ?? [])];
      let v: Version;
      if ('root' in change) {
        // Equal roots are one version; it depends on what made any of them.
        const twin = old.find((x) => x.root && same(x.note, change.note));
        const after: Clock = { ...twin?.after };
        for (const [d, s] of Object.entries(change.after ?? {})) after[d] = Math.max(after[d] ?? 0, s);
        v = { device: '', seq: 0, base: {}, fields: rootFields(change.note), note: change.note, root: true,
          ...(Object.keys(after).length ? { after } : {}) };
        if (twin) {
          if (same(twin.after ?? {}, after)) continue;
          old.splice(old.indexOf(twin), 1);
        }
      } else {
        v = 'purged' in change
          ? { device: p.device, seq: p.seq, base: change.base, fields: [], note: null }
          : { device: p.device, seq: p.seq, base: change.base, fields: change.fields, note: change.note };
      }
      this.preserve(change.id);
      this.pages.set(change.id, prune(change.id, [...old, v]));
      tx.records.add(change.id);
      this.refresh(tx, change.id);
    }
    this.clock[p.device] = p.seq;
    if (p.device === this.device) this.next = Math.max(this.next, p.seq + 1);
  }

  /** Before a page's entries change: their old values, for undo(). */
  private preserve(id: string) {
    const saved = this.saved;
    if (!saved) return;
    if (!saved.pages.has(id)) saved.pages.set(id, this.pages.get(id));
    if (!saved.notes.has(id)) saved.notes.set(id, this.notes.get(id));
  }

  private refresh(tx: Tx, id: string) {
    this.remember(tx, id);
    const old = this.notes.get(id);
    const versions = this.pages.get(id);
    const note = versions ? view(id, versions).note : null;
    if (note) this.notes.set(id, note);
    else this.notes.delete(id);
    // Where a loop is cut depends on parents, existence and the trash.
    if (!old !== !note || old?.parentId !== note?.parentId || old?.deletedAt !== note?.deletedAt) tx.edges.add(id);
  }

  private end(tx: Tx): Delta {
    return complete(this.ending(tx));
  }

  /** end(), a step per page changed. */
  private *ending(tx: Tx): Generator<void, Delta> {
    // Loops can change only where an edge did; cut loops are checked again only then.
    if (tx.edges.size) this.breakCycles(tx, [...tx.edges, ...this.broken]);
    const put: Note[] = [];
    const remove: string[] = [];
    for (const id of [...tx.prior.keys()].sort()) {
      yield;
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

  private *load(snapshot: SyncSnapshot): Generator<void> {
    this.clock = { ...snapshot.clock };
    const tx = this.begin();
    for (const [id, versions] of snapshot.pages) {
      this.pages.set(id, prune(id, versions));
      yield;
    }
    for (const id of this.pages.keys()) {
      this.refresh(tx, id);
      yield;
    }
    this.breakCycles(tx, this.notes.keys());
  }
}

/** A plain copy of a snapshot without its pages, with `pages` as given. */
function plain(header: SyncSnapshot, pages: unknown[]): unknown {
  return { ...JSON.parse(JSON.stringify(header)), pages };
}

/** A plain copy of a page entry of a snapshot, as it is written. */
function plainEntry(entry: unknown): unknown {
  const [id, versions] = entry as [string, Version[]];
  return JSON.parse(JSON.stringify([[id, versions.map(wireVersion)]]))[0];
}
