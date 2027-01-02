import { firstLine } from './search';
import type { Note, Snapshot } from './types';

type Notes = Record<string, Note>;

/** Structure of a notes record: depends only on ids, parentId, order, createdAt and deletedAt. */
type Index = {
  ids: string[];
  /** Effective parent of every note: null when the stored parent is missing or part of a cycle. */
  parent: Map<string, string | null>;
  /** Live (not trashed) children per parent, in display order. */
  kids: Map<string | null, string[]>;
  /** Notes whose stored parent link was dropped to break a cycle. */
  cut: Set<string>;
  /** Notes whose stored parent does not exist (yet). */
  orphans: Set<string>;
};

// The sidebar is independent of body text and the edit timestamp. Its token is
// shared only while all the names, icons, favorites and tree positions match.
const navigationKeys = new WeakMap<Notes, object>();
export function navigationKey(notes: Notes): object {
  let key = navigationKeys.get(notes);
  if (!key) navigationKeys.set(notes, key = {});
  return key;
}

const indexes = new WeakMap<Notes, Index>();
const childCache = new WeakMap<Notes, Map<string | null, Note[]>>();
const EMPTY: Note[] = [];

export function compareNotes(a: Note, b: Note): number {
  return a.order - b.order || a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

function build(notes: Notes, moved?: Set<string>): Index {
  const parent = new Map<string, string | null>();
  const ids = Object.keys(notes);
  // 0 = unvisited, 1 = on the current path, 2 = resolved.
  const state = new Map<string, number>();
  const cut = new Set<string>();
  const orphans = new Set<string>();
  for (const start of ids) {
    if (state.get(start) === 2) continue;
    const path: string[] = [];
    let cur: string | null = start;
    let cycleAt: string | null = null;
    while (cur !== null && state.get(cur) !== 2) {
      if (state.get(cur) === 1) {
        cycleAt = cur;
        break;
      }
      state.set(cur, 1);
      path.push(cur);
      const p: string | null = notes[cur].parentId;
      cur = p !== null && p !== cur && Object.prototype.hasOwnProperty.call(notes, p) ? p : null;
    }
    for (const id of path) {
      const p = notes[id].parentId;
      const ok = p !== null && p !== id && Object.prototype.hasOwnProperty.call(notes, p);
      if (!ok && p !== null && p !== id) orphans.add(id);
      parent.set(id, ok ? p : null);
      state.set(id, 2);
    }
    if (cycleAt !== null) {
      // A previously valid move can close a cycle after another tab reparents a
      // different branch. Drop the local move in preference to a saved edge. Which link goes does not
      // depend on the order of the records, which a reload and a take-in keep differently.
      const loop = path.slice(path.indexOf(cycleAt)).sort();
      const id = loop.find((x) => moved?.has(x)) ?? loop[0];
      parent.set(id, null);
      cut.add(id);
    }
  }
  const kids = new Map<string | null, string[]>();
  for (const id of ids) {
    const note = notes[id];
    if (note.deletedAt !== null) continue;
    let p = parent.get(id) ?? null;
    // A live child of a stale trashed parent must remain reachable and safe from purge.
    if (p !== null && notes[p].deletedAt !== null) {
      p = null;
      parent.set(id, null);
    }
    let list = kids.get(p);
    if (!list) kids.set(p, (list = []));
    list.push(id);
  }
  for (const list of kids.values()) list.sort((a, b) => compareNotes(notes[a], notes[b]));
  return { ids, parent, kids, cut, orphans };
}

const hasOwn = (o: object, k: string) => Object.prototype.hasOwnProperty.call(o, k);
/** The fields that place a note in the tree. */
const samePlace = (a: Note, b: Note) =>
  a.parentId === b.parentId && a.order === b.order && a.createdAt === b.createdAt && a.deletedAt === b.deletedAt;
/** The fields the sidebar shows, when the place is the same. */
const sameLabel = (a: Note, b: Note) => a.title === b.title && a.icon === b.icon && a.favorite === b.favorite &&
  a.conflictOf === b.conflictOf && (b.title.trim() !== '' || firstLine(a) === firstLine(b));

/** A copy of a notes record: faster than a spread when its keys are known. */
export function copyNotes(notes: Notes): Notes {
  const next: Notes = {};
  const ids = indexes.get(notes)?.ids;
  if (ids) for (const id of ids) next[id] = notes[id];
  else for (const id in notes) next[id] = notes[id];
  return next;
}

/**
 * Gives `next` the index `build` would, worked out from the index of `prev` with work that grows with
 * the notes that differ, not with the notebook. It shares the sidebar token when no name, icon,
 * favorite or place changed. `candidates`: every id whose note may differ; without them the records are
 * compared. Does nothing when `prev` has no index, or had a cycle or gets one: `next` is then indexed in
 * full when first asked.
 */
export function carryIndex(prev: Notes, next: Notes, candidates?: Iterable<string>): void {
  const old = indexes.get(prev);
  if (!old || old.cut.size || indexes.has(next)) return;
  let changed: string[] = [];
  if (candidates) changed = [...new Set(candidates)].filter((id) => next[id] !== prev[id]);
  else {
    for (const id in next) if (next[id] !== prev[id]) changed.push(id);
    for (const id of old.ids) if (!hasOwn(next, id)) changed.push(id);
  }
  const removed = changed.filter((id) => !hasOwn(next, id));
  const added = changed.filter((id) => !hasOwn(prev, id));
  const moved = changed.filter((id) => !hasOwn(prev, id) || !hasOwn(next, id) || !samePlace(prev[id], next[id]));
  if (!moved.length) {
    indexes.set(next, old);
    if (changed.every((id) => sameLabel(prev[id], next[id]))) navigationKeys.set(next, navigationKey(prev));
    return;
  }
  // Notes that appear, go or change trash state also move their children, whose links point at them.
  const affected = new Set(moved.filter((id) => hasOwn(next, id)));
  const gone = new Set(moved.filter((id) => hasOwn(prev, id) && (!hasOwn(next, id) || prev[id].deletedAt !== next[id].deletedAt)));
  if (gone.size) for (const id in next) if (gone.has(next[id].parentId as string)) affected.add(id);
  const arrived = new Set(added);
  for (const id of old.orphans) if (hasOwn(next, id) && arrived.has(next[id].parentId as string)) affected.add(id);
  const link = (id: string) => {
    const p = next[id].parentId;
    return p !== null && p !== id && hasOwn(next, p) ? p : null;
  };
  // A new link may close a cycle, and it passes through the note that got it. A note whose ancestors were
  // walked to the root already ends a walk: the work grows with the notes walked, not with their depth.
  const rooted = new Set<string>();
  for (const id of affected) {
    if (rooted.has(id)) continue;
    const path = new Set([id]);
    for (let cur = link(id); cur !== null && !rooted.has(cur); cur = link(cur)) {
      if (path.has(cur)) return;
      path.add(cur);
    }
    for (const x of path) rooted.add(x);
  }
  const parent = new Map(old.parent);
  const orphans = new Set(old.orphans);
  for (const id of removed) {
    parent.delete(id);
    orphans.delete(id);
  }
  for (const id of affected) {
    let p = link(id);
    const raw = next[id].parentId;
    if (p === null && raw !== null && raw !== id) orphans.add(id);
    else orphans.delete(id);
    // A live child of a trashed parent is shown at the root, as in build.
    if (p !== null && next[id].deletedAt === null && next[p].deletedAt !== null) p = null;
    parent.set(id, p);
  }
  const kids = new Map(old.kids);
  const lists = new Set<string | null>();
  const place = (notes: Notes, index: Map<string, string | null>, id: string) => {
    if (hasOwn(notes, id) && notes[id].deletedAt === null) lists.add(index.get(id) ?? null);
  };
  const touched = new Set([...affected, ...removed]);
  for (const id of touched) {
    place(prev, old.parent, id);
    place(next, parent, id);
  }
  const joining = new Map<string | null, string[]>();
  for (const id of affected) {
    if (next[id].deletedAt !== null) continue;
    const key = parent.get(id) ?? null;
    const list = joining.get(key);
    if (list) list.push(id);
    else joining.set(key, [id]);
  }
  for (const key of lists) {
    const list = (old.kids.get(key) ?? []).filter((id) => !touched.has(id));
    for (const id of joining.get(key) ?? []) list.push(id);
    list.sort((a, b) => compareNotes(next[a], next[b]));
    if (list.length) kids.set(key, list);
    else kids.delete(key);
  }
  const ids = removed.length || added.length ? [...(removed.length ? old.ids.filter((id) => hasOwn(next, id)) : old.ids), ...added] : old.ids;
  indexes.set(next, { ids, parent, kids, cut: new Set(), orphans });
}

/**
 * Normalize local edges on a fresh merge before saving or exposing the new snapshot. A repair of the tree is
 * shown, never written: a page whose parent is not here yet, or is in the trash, keeps its parentId and
 * returns under that parent once it is back. Only where a loop of parents is cut is written, for a note of
 * this tab.
 */
export function reconcileParents(notes: Notes, stored: Notes, dirty: Set<string>): void {
  if (!dirty.size) return;
  const moved = new Set([...dirty].filter((id) => notes[id].parentId !== stored[id]?.parentId));
  // A carried index has no cycle, so which link a cycle would lose does not arise.
  const index = indexes.get(notes) ?? build(notes, moved);
  let changed = false;
  for (const id of dirty) {
    if (!index.cut.has(id)) continue;
    notes[id] = { ...notes[id], parentId: null };
    changed = true;
  }
  // An index is kept only for the notes it was worked out from: a link rewritten here (one that closed a
  // loop, for one) can change where other notes stand, and they are indexed afresh when first asked.
  if (changed) indexes.delete(notes);
  else indexes.set(notes, index);
}

export function indexOf(notes: Notes): Index {
  let index = indexes.get(notes);
  if (!index) {
    index = build(notes);
    indexes.set(notes, index);
  }
  return index;
}

/** A content edit keeps the same tree. Reuse its keys instead of enumerating every note per keystroke. */
export function replaceContent(notes: Notes, note: Note): Notes {
  const index = indexOf(notes);
  const next: Notes = {};
  for (const id of index.ids) next[id] = notes[id];
  next[note.id] = note;
  const previous = notes[note.id];
  if (previous.title === note.title && previous.icon === note.icon && previous.favorite === note.favorite &&
      previous.conflictOf === note.conflictOf && (note.title.trim() || firstLine(previous) === firstLine(note))) {
    navigationKeys.set(next, navigationKey(notes));
  }
  indexes.set(next, index);
  return next;
}

/** The effective parent of a note (null for roots, orphans and broken cycles). */
export function parentOf(snapshot: Snapshot, id: string): string | null {
  return indexOf(snapshot.notes).parent.get(id) ?? null;
}

/** Live children of `parentId` (null for the root), in display order. */
export function children(snapshot: Snapshot, parentId: string | null): Note[] {
  const notes = snapshot.notes;
  let cache = childCache.get(notes);
  if (!cache) childCache.set(notes, (cache = new Map()));
  let list = cache.get(parentId);
  if (!list) {
    const ids = indexOf(notes).kids.get(parentId);
    list = ids ? ids.map((id) => notes[id]) : EMPTY;
    cache.set(parentId, list);
  }
  return list;
}

/** Ancestors of a note, root first, excluding the note itself. */
export function ancestors(snapshot: Snapshot, id: string): Note[] {
  const { notes } = snapshot;
  const { parent } = indexOf(notes);
  const out: Note[] = [];
  let cur = parent.get(id) ?? null;
  while (cur !== null) {
    out.push(notes[cur]);
    cur = parent.get(cur) ?? null;
  }
  return out.reverse();
}

/** True when `id` is `ancestorId` or lies under it. */
export function isWithin(snapshot: Snapshot, id: string, ancestorId: string): boolean {
  const { parent } = indexOf(snapshot.notes);
  let cur: string | null = id;
  while (cur !== null) {
    if (cur === ancestorId) return true;
    cur = parent.get(cur) ?? null;
  }
  return false;
}

/** Ids of every note under `id` (any state), depth first, excluding `id`. */
export function descendantIds(snapshot: Snapshot, id: string): string[] {
  return walkDescendants(snapshot, id);
}

/** Both restore and permanent deletion stop at an independently deleted subtree. */
export function deletionGroup(snapshot: Snapshot, id: string): string[] {
  const when = snapshot.notes[id]?.deletedAt;
  if (when == null) return [];
  return [id, ...walkDescendants(snapshot, id, when)];
}

function walkDescendants(snapshot: Snapshot, id: string, deletedAt?: number): string[] {
  const { parent } = indexOf(snapshot.notes);
  const all = new Map<string, string[]>();
  for (const [child, p] of parent) {
    if (p === null || (deletedAt !== undefined && snapshot.notes[child].deletedAt !== deletedAt)) continue;
    let list = all.get(p);
    if (!list) all.set(p, (list = []));
    list.push(child);
  }
  // In the order of the tree, not of the index, which a carried index and a fresh one keep differently.
  for (const list of all.values()) list.sort((a, b) => compareNotes(snapshot.notes[a], snapshot.notes[b]));
  const out: string[] = [];
  const stack = [...(all.get(id) ?? [])];
  while (stack.length) {
    const cur = stack.pop()!;
    out.push(cur);
    const next = all.get(cur);
    if (next) for (const child of next) stack.push(child);
  }
  return out;
}

/** One root per deletion group, newest first. Earlier deletions remain visible under trashed parents. */
export function trashed(snapshot: Snapshot): Note[] {
  const { notes } = snapshot;
  const { parent } = indexOf(notes);
  const out: Note[] = [];
  for (const id in notes) {
    const note = notes[id];
    if (note.deletedAt === null) continue;
    const p = parent.get(id) ?? null;
    if (p !== null && notes[p].deletedAt === note.deletedAt) continue;
    out.push(note);
  }
  return out.sort((a, b) => (b.deletedAt as number) - (a.deletedAt as number) || compareNotes(a, b));
}

/** Live favorite notes in display order of the tree. */
export function favorites(snapshot: Snapshot): Note[] {
  const out: Note[] = [];
  for (const id in snapshot.notes) {
    const note = snapshot.notes[id];
    if (note.favorite && note.deletedAt === null) out.push(note);
  }
  return out.sort(compareNotes);
}
