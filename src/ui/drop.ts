import type { Ui } from './context';
import { head, pathLabel, revealNote, sidebarItems, type SidebarItem } from './tree';
import { ancestors, children, isWithin, parentOf, type Snapshot } from '../core';

export type DropPosition = 'before' | 'after' | 'inside';
/** Arguments for Store.move: the new parent and the sibling to land before (end when absent). */
export type DropMove = { parentId: string | null; beforeId?: string };

const live = (s: Snapshot, id: string) =>
  Object.prototype.hasOwnProperty.call(s.notes, id) && s.notes[id].deletedAt === null;

/** The top and bottom quarters of a row reorder next to it; the middle nests inside it. */
export function zoneAt(y: number, height: number): DropPosition {
  if (y < height / 4) return 'before';
  if (y > (height * 3) / 4) return 'after';
  return 'inside';
}

/** Where dropping `dragId` at `position` of `targetId` moves it; null for cycles, dead notes and no-op moves. */
export function resolveDrop(s: Snapshot, dragId: string, targetId: string, position: DropPosition): DropMove | null {
  if (!live(s, dragId) || !live(s, targetId) || isWithin(s, targetId, dragId)) return null;
  const parentId = position === 'inside' ? targetId : parentOf(s, targetId);
  const current = children(s, parentId);
  const siblings = current.filter((n) => n.id !== dragId);
  let at = siblings.length;
  if (position !== 'inside') at = siblings.findIndex((n) => n.id === targetId) + (position === 'after' ? 1 : 0);
  if (parentOf(s, dragId) === parentId && current.findIndex((n) => n.id === dragId) === at) return null;
  const beforeId = siblings[at]?.id;
  return beforeId === undefined ? { parentId } : { parentId, beforeId };
}

/** Horizontal travel that changes the level by one; wide enough to ignore the drift of a vertical drag. */
export const LEVEL_STEP = 24;

export type DropPoint = {
  /** Distance from the top of the row, and the row's height. */
  y: number;
  height: number;
  /** Horizontal travel since the drag started. */
  dx?: number;
  /** The pointer is at the left edge of the tree: take the outermost level available. */
  edge?: boolean;
};
/** `rowId` and `position` say where to draw the marker; `move` is null when the note is already there. */
export type Drop = { rowId: string; position: DropPosition; move: DropMove | null };

type TreeRow = Extract<SidebarItem, { kind: 'row' }>;

// Sidebar rows are already a contiguous traversal. Index a visible tree once,
// not once for every dragover event as the pointer crosses an expanded branch.
const visibleTrees = new WeakMap<SidebarItem[], { rows: TreeRow[]; index: Map<string, number> }>();
function visibleTree(snapshot: Snapshot) {
  const items = sidebarItems(snapshot);
  let tree = visibleTrees.get(items);
  if (!tree) {
    const rows = items.filter((item): item is TreeRow => item.kind === 'row' && item.key.startsWith('t:'));
    tree = { rows, index: new Map(rows.map((row, i) => [row.id, i])) };
    visibleTrees.set(items, tree);
  }
  return tree;
}

/**
 * Drop for a pointer over the row of `targetId`, or null when it is not allowed (cycles, dead notes).
 * The lower edge of a row and the upper edge of the next one are the same gap and give the same result.
 * Below the last note of a branch a gap fits several levels: the dragged note keeps its own level where
 * it can, and moving the pointer sideways picks another. Over its own row a note can only change level.
 */
export function dropAt(
  s: Snapshot, dragId: string, targetId: string, { y, height, dx = 0, edge = false }: DropPoint,
): Drop | null {
  const self = dragId === targetId;
  if (!live(s, dragId) || !live(s, targetId) || (!self && isWithin(s, targetId, dragId))) return null;
  const zone = zoneAt(y, height);
  const at = (rowId: string, position: DropPosition): Drop =>
    ({ rowId, position, move: resolveDrop(s, dragId, rowId, position) });
  if (!self && zone === 'inside') return at(targetId, zone);

  const { rows, index } = visibleTree(s);
  const target = index.get(targetId);
  if (target === undefined) return null;
  const gap = target + (!self && zone === 'after' ? 1 : 0);
  const own = index.get(dragId);
  const end = own === undefined ? -1 : own + 1 + rows[own].span;
  // Both ends of the lifted subtree form the same gap in the remaining tree.
  const home = own !== undefined && (gap === own || gap === end);
  const above = rows[(home ? own : gap) - 1];
  const below = rows[home ? end : gap];
  const min = below?.depth ?? 0;
  const level = own === undefined ? ancestors(s, dragId).length : rows[own].depth;
  // At home an only child has its parent above, one level up.
  const max = Math.max(min, above?.depth ?? 0, home ? level : 0);
  const wanted = level + Math.trunc(dx / LEVEL_STEP);
  const depth = edge ? min : Math.min(max, Math.max(min, wanted));
  if (home && depth === level) return { rowId: dragId, position: 'inside', move: null };
  if (below && depth === below.depth) return at(below.id, 'before');
  if (!above) return null;
  let anchor = above.id;
  for (let d = above.depth; d > depth; d--) anchor = parentOf(s, anchor)!;
  return at(anchor, 'after');
}

/** Capture sibling references, not a stale note snapshot. Undo must not discard intervening edits. */
export function moveWithUndo(
  ui: Pick<Ui, 'store' | 'attempt' | 'toast'> & { workspaceName?: string }, id: string, { parentId, beforeId }: DropMove,
) {
  const { store } = ui;
  const previous = store.getSnapshot();
  /** `away`: the parent may be one that is not here or is in the trash; the note is then shown at the root. */
  const canPlace = (s: Snapshot, parent: string | null, before?: string, away = false) => {
    const shown = parent === null || live(s, parent) ? parent : away ? null : undefined;
    return shown !== undefined && live(s, id) && (parent === null || !isWithin(s, parent, id)) &&
      (before === undefined || (live(s, before) && parentOf(s, before) === shown));
  };
  if (!canPlace(previous, parentId, beforeId)) {
    ui.toast('Место назначения изменилось. Выберите его ещё раз.');
    return;
  }
  const oldParent = parentOf(previous, id);
  // Undo gives a note shown at the root while its parent is not here or is in the trash that parent back.
  const had = previous.notes[id].parentId;
  const home = had !== null && !live(previous, had) && !isWithin(previous, had, id) ? had : oldParent;
  const siblings = children(previous, oldParent);
  const next = siblings[siblings.findIndex((n) => n.id === id) + 1]?.id;
  if (oldParent === parentId && next === beforeId) return;
  ui.attempt(() => {
    store.move(id, parentId, beforeId);
    const after = store.getSnapshot();
    if (after === previous) return;
    revealNote(store, id);
    const path = pathLabel(after, id, 'Без названия') || ui.workspaceName || 'Верхний уровень';
    const name = head(after.notes[id]).title || 'Без названия';
    ui.toast(`«${name}» → ${path}`, {
      label: 'Отменить',
      run: () => ui.attempt(() => {
        const current = store.getSnapshot();
        // That parent came back meanwhile: the note goes back under it.
        const before = home !== oldParent && live(current, home!) ? undefined : next;
        if (!canPlace(current, home, before, home !== oldParent) || parentOf(current, id) !== parentId ||
            current.notes[id].order !== after.notes[id].order) {
          ui.toast('Порядок страниц изменился. Переместите заметку вручную.');
          return;
        }
        store.move(id, home, before);
        revealNote(store, id);
      }, 'Не удалось отменить перенос'),
    });
  }, 'Не удалось переместить заметку');
}
