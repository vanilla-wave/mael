import { useCallback, useLayoutEffect, useReducer, useRef, useState } from 'react';
import { newId, type Store } from '../core';
import { useStoreSelector, type Ui } from './context';
import { isLive, revealNote } from './tree';
import { desktop, isWeb } from './theme';

type Entry = { id: string | null; key: string };
const routeHash = (id: string | null) => id === null ? '#workspace' : '#note=' + encodeURIComponent(id);
const inBrowser = isWeb && !desktop && typeof window !== 'undefined';

export function openNoteLink(store: Store) {
  if (!inBrowser) return;
  if (location.hash === '#workspace') return store.select(null);
  const id = new URLSearchParams(location.hash.slice(1)).get('note');
  const snapshot = store.getSnapshot();
  const current = snapshot.selectedId && snapshot.notes[snapshot.selectedId];
  // A reload can create a recovered copy before the previous URL is read.
  // Let the user see that version first rather than jumping to the original.
  const navigation = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined;
  if (navigation?.type === 'reload' && current && current.conflictOf === id) return;
  if (id !== snapshot.selectedId && isLive(snapshot, id)) {
    store.select(id);
    revealNote(store, id);
  }
}

const sessionKey = 'listy:page-history';

function restoreRoute(id: string | null) {
  if (inBrowser && window.history.state?.listy?.id === id) {
    try {
      const stack: Entry[] = JSON.parse(sessionStorage.getItem(sessionKey) ?? '[]');
      const index = stack.findIndex(item => item.key === window.history.state.listy.key && item.id === id);
      if (index >= 0) return { stack, index };
    } catch { /* Storage is optional. Keep ordinary in-memory navigation. */ }
  }
  return { stack: [] as Entry[], index: -1 };
}

function saveRoute(stack: Entry[]) {
  if (inBrowser) {
    try { sessionStorage.setItem(sessionKey, JSON.stringify(stack)); } catch { /* quota or disabled */ }
  }
}

export function usePageHistory(ui: Ui, id: string | null, dismiss: () => void) {
  const { store } = ui;
  const [initial] = useState(() => restoreRoute(id));
  const route = useRef(initial);
  const [, redraw] = useReducer(n => n + 1, 0);
  const onNavigate = useRef({ ui, dismiss });
  onNavigate.current = { ui, dismiss };

  useLayoutEffect(() => {
    const h = route.current;
    if (h.stack[h.index]?.id === id) return;
    const entry = { id, key: newId() };
    if (inBrowser) {
      const method = h.index === -1 ? 'replaceState' : 'pushState';
      window.history[method]({ listy: entry }, '', routeHash(id));
    }
    h.stack = [...h.stack.slice(0, h.index + 1), entry].slice(-100);
    h.index = h.stack.length - 1;
    saveRoute(h.stack);
    redraw();
  }, [id]);

  useLayoutEffect(() => {
    if (!inBrowser) return;
    const pop = (event: PopStateEvent) => {
      const entry = event.state?.listy as Entry | undefined;
      const h = route.current;
      onNavigate.current.dismiss();
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
      if (!entry) return openNoteLink(store);
      const i = h.stack.findIndex(item => item.key === entry.key);
      if (entry.id !== null && !isLive(store.getSnapshot(), entry.id)) {
        // We have physically reached this browser entry, even if its note
        // no longer exists. Never jump past the known notebook history.
        const previous = h.stack[h.index];
        if (i >= 0) {
          const direction = i < h.index ? -1 : 1;
          h.index = i;
          for (let j = i + direction; j >= 0 && j < h.stack.length; j += direction) {
            if (h.stack[j].id === null || isLive(store.getSnapshot(), h.stack[j].id)) {
              window.history.go(j - i);
              return;
            }
          }
        }
        if (previous) {
          const fallback = { id: previous.id, key: entry.key };
          if (i < 0) h.stack = [fallback];
          else h.stack[i] = fallback;
          h.index = Math.max(0, i);
          window.history.replaceState({ listy: fallback }, '', routeHash(fallback.id));
          saveRoute(h.stack);
          redraw();
        }
        return;
      }
      if (i < 0) {
        h.stack = [entry];
        saveRoute(h.stack);
      }
      h.index = Math.max(0, i);
      onNavigate.current.ui.selectNote(entry.id);
      redraw();
    };
    window.addEventListener('popstate', pop);
    return () => window.removeEventListener('popstate', pop);
  }, [store]);

  const findStep = useCallback((dir: -1 | 1) => {
    const s = store.getSnapshot();
    const { stack, index } = route.current;
    for (let i = index + dir; i >= 0 && i < stack.length; i += dir) {
      if ((stack[i].id === null || isLive(s, stack[i].id)) && stack[i].id !== s.selectedId) return i;
    }
    return -1;
  }, [store]);

  const canBack = useStoreSelector(store, () => findStep(-1) >= 0);
  const canForward = useStoreSelector(store, () => findStep(1) >= 0);
  const travel = useCallback((dir: -1 | 1) => {
    const i = findStep(dir);
    if (i < 0) return;
    const h = route.current;
    if (inBrowser && window.history.state?.listy?.key === h.stack[h.index]?.key) window.history.go(i - h.index);
    else {
      h.index = i;
      onNavigate.current.ui.selectNote(h.stack[i].id);
      redraw();
    }
  }, [findStep]);
  return { findStep, travel, canBack, canForward };
}
