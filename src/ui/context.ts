import { createContext, useCallback, useContext, useRef, useSyncExternalStore } from 'react';
import { navigationKey, type Snapshot, type Store } from '../core';

export type Rect = { x: number; y: number; width: number; height: number };

export type MenuItem = {
  label: string;
  icon?: React.ComponentType<{ size?: number; color?: string; strokeWidth?: number }>;
  hint?: string;
  destructive?: boolean;
  disabled?: boolean;
  run: () => void;
};

export type Overlay =
  | { type: 'menu'; anchor: Rect | null; items: (MenuItem | 'divider')[] }
  | { type: 'search' }
  | { type: 'archive' }
  | { type: 'settings'; section?: 'sync' }
  | { type: 'versions'; id: string }
  | { type: 'move'; id: string }
  | { type: 'icon'; id: string }
  | { type: 'cover'; id: string }
  | { type: 'trash' }
  | {
      type: 'confirm';
      title: string;
      message: string;
      confirmLabel: string;
      destructive?: boolean;
      onConfirm: () => void;
    };

export type Ui = {
  store: Store;
  compact: boolean;
  workspaceName: string;
  open(overlay: Overlay): void;
  /** Closes the topmost overlay. */
  close(): void;
  toast(message: string, action?: { label: string; run: () => void }): void;
  /** Runs a store operation and reports a failure instead of crashing the screen. */
  attempt(run: () => void, failure: string): void;
  recentIds(): readonly string[];
  selectNote(id: string | null, match?: { blockId: string; start: number; end: number }): void;
  createNote(parentId: string | null): void;
  trashNote(id: string): void;
  noteMenu(id: string, anchor: Rect | null, place: 'row' | 'page' | 'favorite'): void;
  toggleSidebar(): void;
};

export const UiContext = createContext<Ui | null>(null);

export function useUi(): Ui {
  const ui = useContext(UiContext);
  if (!ui) throw new Error('UiContext is missing');
  return ui;
}

/**
 * Subscribes to a derived value of the store snapshot. Components re-render only when `equal`
 * says the derived value changed, so typing in one note does not re-render the tree.
 */
export function useStoreSelector<T>(store: Store, selector: (snapshot: Snapshot) => T, equal: (a: T, b: T) => boolean = Object.is): T {
  const memo = useRef<{ snapshot: Snapshot; selector: (s: Snapshot) => T; value: T } | null>(null);
  const subscribe = useCallback((onChange: () => void) => store.subscribe(onChange), [store]);
  const read = () => {
    const snapshot = store.getSnapshot();
    const last = memo.current;
    if (last && last.snapshot === snapshot && last.selector === selector) return last.value;
    const next = selector(snapshot);
    const value = last && equal(last.value, next) ? last.value : next;
    memo.current = { snapshot, selector, value };
    return value;
  };
  return useSyncExternalStore(subscribe, read, read);
}

export function useSnapshot<T>(selector: (snapshot: Snapshot) => T, equal?: (a: T, b: T) => boolean): T {
  return useStoreSelector(useUi().store, selector, equal);
}

/**
 * For navigation metadata only. Body edits can reuse the previous snapshot.
 * Traverse the tree in render, once after a batch of ancestor toggles, instead
 * of traversing it in the subscription on every individual store notification.
 */
export function useNavigationSnapshot(includeExpansion = false) {
  return useSnapshot((s) => s, (a, b) =>
    a.selectedId === b.selectedId && (!includeExpansion || a.expanded === b.expanded) &&
    navigationKey(a.notes) === navigationKey(b.notes));
}

export function useSaveStatus() {
  const { store } = useUi();
  const subscribe = useCallback((onChange: () => void) => store.subscribe(onChange), [store]);
  const read = () => store.status();
  return useSyncExternalStore(subscribe, read, read);
}

export function shallowEqual<T extends object>(a: T, b: T): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  const ka = Object.keys(a) as (keyof T)[];
  if (ka.length !== Object.keys(b).length) return false;
  return ka.every((k) => Object.is(a[k], b[k]));
}

export function listEqual<T extends object>(a: T[], b: T[]): boolean {
  return a === b || (a.length === b.length && a.every((item, i) => shallowEqual(item, b[i])));
}
