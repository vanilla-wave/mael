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
      parent.set(id, ok ? p : null);
      state.set(id, 2);
    }
    if (cycleAt !== null) {
      // A previously valid move can close a cycle after another tab reparents a
      // different branch. Drop the local move in preference to a saved edge.
      const local = moved && path.slice(path.indexOf(cycleAt)).find((id) => moved.has(id));
      parent.set(local ?? cycleAt, null);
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
  return { ids, parent, kids };
}

/** Normalize local edges on a fresh merge before saving or exposing the new snapshot. */
export function reconcileParents(notes: Notes, stored: Notes, dirty: Set<string>): void {
  if (!dirty.size) return;
  const moved = new Set([...dirty].filter((id) => notes[id].parentId !== stored[id]?.parentId));
  const index = build(notes, moved);
  for (const id of dirty) {
    const parentId = index.parent.get(id) ?? null;
    if (notes[id].parentId !== parentId) notes[id] = { ...notes[id], parentId };
  }
  indexes.set(notes, index);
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
