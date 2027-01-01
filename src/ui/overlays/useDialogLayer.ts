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
    const beneath = layer.previousElementSibling as HTMLElement | null;
    const siblings: HTMLElement[] = [];
    for (let node = layer.previousElementSibling; node; node = node.previousElementSibling) {
      if (node instanceof HTMLElement && !node.inert) {
        node.inert = true;
        siblings.push(node);
      }
    }

    // The first focus never lands on a control that cannot be undone.
    if (!layer.contains(document.activeElement)) tabStops(layer).find((node) => node.dataset.destructive !== 'true')?.focus({ preventScroll: true });
    const trap = (event: KeyboardEvent) => {
      if (event.key !== 'Tab' || layer.inert) return;
      const stops = tabStops(layer);
      event.preventDefault();
      if (!stops.length) return;
      const active = document.activeElement as HTMLElement | null;
      let index = stops.indexOf(active as HTMLElement);
      // Focus on something that is no tab stop itself (a heading the screen focused): go on from where it is.
      if (index < 0 && active && layer.contains(active)) {
        const after = stops.findIndex((node) => active.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING);
        index = event.shiftKey ? (after < 0 ? stops.length : after) : (after < 0 ? 0 : after) - 1;
      }
      const next = index < 0 && !layer.contains(active) ? (event.shiftKey ? stops.length - 1 : 0)
        : (index + (event.shiftKey ? -1 : 1) + stops.length) % stops.length;
      stops[next].focus();
    };
    // A key already held down when the dialog opened presses nothing in it: its repeats and its release
    // are dropped, so that a held Enter cannot confirm a dialog that appeared under it.
    const downHere = new Set<string>();
    const held = (event: KeyboardEvent) => {
      // A release counts also while a dialog above has the keys: that key is not down here any more.
      if (event.type === 'keyup' && downHere.delete(event.code)) return;
      // While a dialog above has the keys, nothing is down here: a key still held when it closes is not ours.
      if (layer.inert) return void downHere.clear();
      if (event.type === 'keydown' && !event.repeat) return void downHere.add(event.code);
      if (downHere.has(event.code)) {
        if (event.type === 'keyup') downHere.delete(event.code);
        return;
      }
      event.preventDefault();
      // The release still reaches the control that saw the press, so that it leaves its pressed look.
      if (event.type === 'keydown') event.stopImmediatePropagation();
    };
    document.addEventListener('keydown', held, true);
    document.addEventListener('keyup', held, true);
    document.addEventListener('keydown', trap, true);
    return () => {
      document.removeEventListener('keydown', held, true);
      document.removeEventListener('keyup', held, true);
      document.removeEventListener('keydown', trap, true);
      for (const node of siblings) node.inert = false;
      // A navigation or a creation has a new focus destination of its own.
      // React can return focus to the old button during the same commit.
      // Restore the range after that commit, before the next keystroke.
      queueMicrotask(() => {
        if (origin.page === store.getSnapshot().selectedId) origin.restore?.();
        // The control that opened this dialog went meanwhile: the dialog beneath may name where the
        // focus goes instead (FOCUS_RETURN), rather than leaving it nowhere.
        if (document.activeElement === document.body && beneath?.isConnected && !beneath.inert) {
          const back = beneath.querySelector<HTMLElement>('[data-focus-return="true"]');
          if (back) {
            back.tabIndex = -1;
            back.focus({ preventScroll: true });
          }
        }
      });
    };
  }, [origin, store, active]);

  return ref;
}
