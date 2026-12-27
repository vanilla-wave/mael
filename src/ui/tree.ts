import { bodyHit, firstLine } from '../core/search';
import { ancestors, children, navigationKey, trashed, parentOf, type Note, type Snapshot, type Store } from '../core';

/** The few note fields navigation UI needs; cheap to compare so body edits do not re-render it. */
export type NoteHead = { id: string; title: string; icon: string };

export type SidebarItem =
  | { kind: 'header'; key: string; section: 'favorites' | 'notes' }
  | { kind: 'empty'; key: string }
  | {
      kind: 'row';
      key: string;
      id: string;
      depth: number;
      title: string;
      icon: string;
      hasChildren: boolean;
      expanded: boolean;
      selected: boolean;
      conflict: boolean;
      /** Number of visible descendants up to the next sibling, for drop markers. */
      span: number;
    };

export const head = (n: Note): NoteHead => ({ id: n.id, title: n.title.trim() || firstLine(n), icon: n.icon });

export function isLive(s: Snapshot, id: string | null | undefined): id is string {
  return !!id && Object.prototype.hasOwnProperty.call(s.notes, id) && s.notes[id].deletedAt === null;
}

export function parentIdOf(s: Snapshot, id: string): string | null {
  return parentOf(s, id);
}

// Reopening the current page may leave both selection and expansion unchanged.
const revealListeners = new WeakMap<Store, () => void>();
export function onReveal(store: Store, callback: () => void) {
  revealListeners.set(store, callback);
  return () => { if (revealListeners.get(store) === callback) revealListeners.delete(store); };
}

/** Keep the whole path visible after opening, creating or moving a nested note. */
export function revealNote(store: Store, id: string) {
  const s = store.getSnapshot();
  if (!isLive(s, id)) return;
  const expanded = new Set(s.expanded);
  for (const parent of ancestors(s, id)) {
    if (!expanded.has(parent.id)) store.toggle(parent.id);
  }
  if (id === s.selectedId) revealListeners.get(store)?.();
}

export function favoriteNotes(s: Snapshot): Note[] {
  const out: Note[] = [];
  for (const id in s.notes) {
    const n = s.notes[id];
    if (n.favorite && n.deletedAt === null) out.push(n);
  }
  return out.sort((a, b) => a.createdAt - b.createdAt || a.order - b.order);
}

// Avoid rebuilding all visible rows and traversing the trash on each keystroke.
const cached = new WeakMap<object, {
  expanded: string[]; selected: string | null; rows: SidebarItem[]; trashCount: number;
}>();
export function sidebarData(s: Snapshot) {
  const key = navigationKey(s.notes);
  const last = cached.get(key);
  if (last && last.expanded === s.expanded && last.selected === s.selectedId) return last;
  const data = {
    expanded: s.expanded, selected: s.selectedId, rows: buildRows(s),
    trashCount: last?.trashCount ?? trashed(s).length,
  };
  cached.set(key, data);
  return data;
}

export function sidebarItems(s: Snapshot): SidebarItem[] {
  return sidebarData(s).rows;
}

// Use explicit stack frames to support long chains, including imported paths.
function walkTree(s: Snapshot, visit: (n: Note, depth: number) => boolean) {
  const stack = [{ list: children(s, null), i: 0 }];
  while (stack.length) {
    const frame = stack[stack.length - 1];
    if (frame.i === frame.list.length) {
      stack.pop();
      continue;
    }
    const note = frame.list[frame.i++];
    if (visit(note, stack.length - 1)) {
      const list = children(s, note.id);
      if (list.length) stack.push({ list, i: 0 });
    }
  }
}

/** Flattened, visible sidebar list: favorites, then the expanded part of the tree. */
function buildRows(s: Snapshot): SidebarItem[] {
  const items: SidebarItem[] = [];
  const favorites = favoriteNotes(s);
  if (favorites.length) {
    items.push({ kind: 'header', key: 'h:favorites', section: 'favorites' });
    for (const n of favorites) {
      items.push({
        kind: 'row', key: `f:${n.id}`, ...head(n), depth: 0, span: 0, conflict: !!n.conflictOf,
        hasChildren: false, expanded: false, selected: n.id === s.selectedId,
      });
    }
  }
  items.push({ kind: 'header', key: 'h:notes', section: 'notes' });
  const expanded = new Set(s.expanded);
  const before = items.length;
  const branchStarts: number[] = [];
  const closeBranches = (depth: number) => {
    while (branchStarts.length > depth) {
      const index = branchStarts.pop()!;
      const parent = items[index];
      if (parent.kind === 'row') parent.span = items.length - index - 1;
    }
  };
  walkTree(s, (n, depth) => {
    closeBranches(depth);
    const hasChildren = children(s, n.id).length > 0;
    const open = hasChildren && expanded.has(n.id);
    if (open) branchStarts.push(items.length);
    items.push({
      kind: 'row', key: 't:' + n.id, ...head(n), depth, span: 0, conflict: !!n.conflictOf,
      hasChildren, expanded: open, selected: n.id === s.selectedId,
    });
    return open;
  });
  closeBranches(0);
  if (items.length === before) items.push({ kind: 'empty', key: 'empty' });
  return items;
}

/** Ids of the live subtree under `id`, excluding `id`. */
export function liveDescendants(s: Snapshot, id: string): Set<string> {
  const out = new Set<string>();
  const stack = children(s, id).slice();
  while (stack.length) {
    const n = stack.pop()!;
    if (out.has(n.id) || n.id === id) continue;
    out.add(n.id);
    for (const child of children(s, n.id)) stack.push(child);
  }
  return out;
}

/** Every live note that `id` may be moved under (never itself or its own subtree). */
export function moveTargets(s: Snapshot, id: string): (NoteHead & { depth: number })[] {
  const out: (NoteHead & { depth: number })[] = [];
  walkTree(s, (n, depth) => {
    if (n.id === id) return false;
    out.push({ ...head(n), depth });
    return true;
  });
  return out;
}

export const trashRoots = trashed;

export function pathLabel(s: Snapshot, id: string, fallback: string): string {
  return ancestors(s, id)
    .map((n) => head(n).title || fallback)
    .join(' / ');
}

export function snippet(note: Note, query: string): string {
  return bodyHit(note, query)?.excerpt ?? '';
}

export function relativeTime(ts: number, now = Date.now()): string {
  const min = Math.round((now - ts) / 60000);
  if (min < 1) return 'только что';
  if (min < 60) return `${min} мин назад`;
  const hours = Math.round(min / 60);
  if (hours < 24) return `${hours} ч назад`;
  return new Date(ts).toLocaleDateString('ru-RU', { day: 'numeric', month: 'long' });
}

export function plural(n: number, one: string, few: string, many: string): string {
  const m10 = n % 10;
  const m100 = n % 100;
  if (m10 === 1 && m100 !== 11) return one;
  if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return few;
  return many;
}
