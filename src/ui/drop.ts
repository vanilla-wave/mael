import type { Ui } from './context';
import { head, pathLabel, revealNote } from './tree';
import { children, isWithin, parentOf, type Snapshot } from '../core';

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

/** Drop under the pointer at `y` px from the top of a `height` px row, or null when nothing would change. */
export function dropAt(
  s: Snapshot, dragId: string, targetId: string, y: number, height: number,
): { position: DropPosition; move: DropMove } | null {
  const position = zoneAt(y, height);
  const move = resolveDrop(s, dragId, targetId, position);
  return move ? { position, move } : null;
}

/** Capture sibling references, not a stale note snapshot. Undo must not discard intervening edits. */
export function moveWithUndo(ui: Pick<Ui, 'store' | 'attempt' | 'toast'>, id: string, { parentId, beforeId }: DropMove) {
  const { store } = ui;
  const previous = store.getSnapshot();
  const canPlace = (s: Snapshot, parent: string | null, before?: string) =>
    live(s, id) && (parent === null || (live(s, parent) && !isWithin(s, parent, id))) &&
    (before === undefined || (live(s, before) && parentOf(s, before) === parent));
  if (!canPlace(previous, parentId, beforeId)) {
    ui.toast('Место назначения изменилось. Выберите его ещё раз.');
    return;
  }
  const oldParent = parentOf(previous, id);
  const siblings = children(previous, oldParent);
  const next = siblings[siblings.findIndex((n) => n.id === id) + 1]?.id;
  if (oldParent === parentId && next === beforeId) return;
  ui.attempt(() => {
    store.move(id, parentId, beforeId);
    const after = store.getSnapshot();
    if (after === previous) return;
    revealNote(store, id);
    const path = pathLabel(after, id, 'Без названия') || 'Верхний уровень';
    const name = head(after.notes[id]).title || 'Без названия';
    ui.toast(`«${name}» → ${path}`, {
      label: 'Отменить',
      run: () => ui.attempt(() => {
        const current = store.getSnapshot();
        if (!canPlace(current, oldParent, next) || parentOf(current, id) !== parentId ||
            current.notes[id].order !== after.notes[id].order) {
          ui.toast('Порядок страниц изменился. Переместите заметку вручную.');
          return;
        }
        store.move(id, oldParent, next);
        revealNote(store, id);
      }, 'Не удалось отменить перенос'),
    });
  }, 'Не удалось переместить заметку');
}
