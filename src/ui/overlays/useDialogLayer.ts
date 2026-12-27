import { useLayoutEffect, useRef, useState } from 'react';
import type { View } from 'react-native';
import { useUi } from '../context';
import { isWeb } from '../theme';

function captureFocus() {
  if (!isWeb || typeof document === 'undefined') return;
  const target = document.activeElement;
  if (!(target instanceof HTMLElement) || target === document.body) return;
  const field = target instanceof HTMLTextAreaElement || target instanceof HTMLInputElement ? target : null;
  const range = field && field.selectionStart !== null && field.selectionEnd !== null
    ? { start: field.selectionStart, end: field.selectionEnd, value: field.value }
    : null;
  return () => {
    if (!target.isConnected || target.closest('[inert]')) return;
    target.focus({ preventScroll: true });
    if (field && range && field.value === range.value) field.setSelectionRange(range.start, range.end);
  };
}

function tabStops(root: HTMLElement) {
  return Array.from(root.querySelectorAll<HTMLElement>('input,textarea,button,a[href],[tabindex]'))
    .filter((node) => node.tabIndex >= 0 && !node.matches(':disabled,[aria-disabled="true"]') && node.getClientRects().length);
}

/** Workspace renders overlays in stack order. Only the top layer accepts keyboard input. */
export function useDialogLayer(active = true) {
  const { store } = useUi();
  const ref = useRef<View>(null);
  // Capture before mounting an autoFocus field changes the active element.
  const [origin] = useState(() => ({ page: store.getSnapshot().selectedId, restore: captureFocus() }));

  useLayoutEffect(() => {
    if (!isWeb) return;
    const layer = ref.current as unknown as HTMLElement;
    if (!active) {
      // The closing drawer remains mounted while it slides offscreen.
      layer.inert = true;
      return () => { layer.inert = false; };
    }
    const siblings: HTMLElement[] = [];
    for (let node = layer.previousElementSibling; node; node = node.previousElementSibling) {
      if (node instanceof HTMLElement && !node.inert) {
        node.inert = true;
        siblings.push(node);
      }
    }

    if (!layer.contains(document.activeElement)) tabStops(layer)[0]?.focus({ preventScroll: true });
    const trap = (event: KeyboardEvent) => {
      if (event.key !== 'Tab' || layer.inert) return;
      const stops = tabStops(layer);
      event.preventDefault();
      if (!stops.length) return;
      const index = stops.indexOf(document.activeElement as HTMLElement);
      const next = index < 0 ? (event.shiftKey ? stops.length - 1 : 0)
        : (index + (event.shiftKey ? -1 : 1) + stops.length) % stops.length;
      stops[next].focus();
    };
    document.addEventListener('keydown', trap, true);
    return () => {
      document.removeEventListener('keydown', trap, true);
      for (const node of siblings) node.inert = false;
      // A navigation or a creation has a new focus destination of its own.
      // React can return focus to the old button during the same commit.
      // Restore the range after that commit, before the next keystroke.
      queueMicrotask(() => {
        if (origin.page === store.getSnapshot().selectedId) origin.restore?.();
      });
    };
  }, [origin, store, active]);

  return ref;
}
