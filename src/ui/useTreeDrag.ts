import { useEffect, useState } from 'react';
import { Platform } from 'react-native';
import { ancestors } from '../core';
import type { Ui } from './context';
import { head, type NoteHead } from './tree';
import { dropAt, LEVEL_STEP, moveWithUndo, type DropMove } from './drop';

const MIME = 'application/x-listy-note';
type Marker = 'inside' | { edge: 'before' | 'after'; depth: number };
type Target = { id: string | null; paint: (marker: Marker | null) => void };
const targets = new WeakMap<Element, Target>();
type Preview = { note: NoteHead; ref(node: HTMLElement | null): void; finish(): void };
const dragListeners = new Set<(preview: Preview | null) => void>();
let active: Preview | null = null;

// Some desktop compositors fill transparent pixels of native drag images
// with a solid colour. Keep the rounded card in our view and give the OS
// a blank pixel. Chromium ignores detached canvases during dragstart.
function hideNativeImage(data: DataTransfer) {
  const pixel = document.createElement('canvas');
  pixel.width = pixel.height = 1;
  pixel.style.cssText = 'position:fixed;top:0;left:0;pointer-events:none';
  document.body.appendChild(pixel);
  data.setDragImage(pixel, 0, 0);
  requestAnimationFrame(() => pixel.remove());
}

// WebKit may deliver just one dragover while the pointer is held at the
// edge. Defer to the browser if it's already scrolling the list.
function edgeScroll(list: HTMLElement) {
  let speed = 0;
  let frame = 0;
  let last = 0;
  let resumeAt = 0;
  let offset = list.scrollTop;
  const tick = (now: number) => {
    frame = 0;
    if (!speed || !list.isConnected) return;
    if (list.scrollTop !== offset) resumeAt = now + 140;
    if (now >= resumeAt) {
      const before = list.scrollTop;
      list.scrollTop += speed * Math.min(now - last, 36);
      if (list.scrollTop === before) return;
    }
    offset = list.scrollTop;
    last = now;
    frame = requestAnimationFrame(tick);
  };
  return {
    track(x: number, clientY: number) {
      const rect = list.getBoundingClientRect();
      const y = clientY - rect.top;
      const edge = Math.min(36, rect.height / 4);
      speed = 0;
      if (x >= rect.left && x <= rect.right && y >= 0 && y <= rect.height) {
        if (y < edge) speed = -(edge - y) / edge;
        else if (y > rect.height - edge) speed = (y + edge - rect.height) / edge;
      }
      if (speed && !frame) {
        offset = list.scrollTop;
        resumeAt = performance.now() + 180;
        frame = requestAnimationFrame(tick);
      }
    },
    stop() {
      cancelAnimationFrame(frame);
      speed = frame = 0;
    },
  };
}

// The drag belongs to the tree. Virtualization may unmount its source row
// and even replace the original target before the button is released.
function begin(ui: Ui, id: string, startX: number, source: HTMLElement) {
  active?.finish();
  const note = ui.store.getSnapshot().notes[id];
  if (!note) return;
  let list = source.parentElement;
  while (list && !/^(auto|scroll)$/.test(getComputedStyle(list).overflowY)) list = list.parentElement;
  const scroll = list && edgeScroll(list);
  let marked: Target | undefined;
  let marker: Marker | null = null;
  const paint = (target?: Target, next: Marker | null = null) => {
    if (marked !== target) marked?.paint(null);
    else if (marker === next || (marker && next && marker !== 'inside' && next !== 'inside' &&
        marker.edge === next.edge && marker.depth === next.depth)) return;
    marked = target;
    marker = next;
    target?.paint(next);
  };

  // Use the same hit test for feedback and drop. After scrolling, WebKit
  // can still send drop to the row that was under the mouse before scrolling.
  const resolve = (x: number, y: number): DropMove | null | undefined => {
    const node = document.elementFromPoint(x, y)?.closest('[draggable="true"],[data-root-drop]');
    const target = node && targets.get(node);
    if (!target || !node) {
      paint();
      return;
    }
    if (target.id === null) {
      paint(target, 'inside');
      return { parentId: null };
    }
    const rect = node.getBoundingClientRect();
    const snapshot = ui.store.getSnapshot();
    const drop = dropAt(snapshot, id, target.id, {
      y: y - rect.top, height: rect.height, dx: x - startX, edge: x < rect.left + LEVEL_STEP,
    });
    if (!drop?.move) paint();
    else if (drop.position === 'inside') paint(target, 'inside');
    else {
      // Draw the line next to the pointer, even when the logical anchor
      // is at the other end of a very long, expanded branch.
      const edge = id === target.id || y < rect.top + rect.height / 2 ? 'before' : 'after';
      paint(target, { edge, depth: ancestors(snapshot, drop.rowId).length });
    }
    return drop?.move;
  };

  let pointer: { x: number; y: number } | null = null;
  let card: HTMLElement | null = null;
  let width = 0;
  let height = 0;
  // Move only the overlay, without measuring or re-rendering the tree on dragover.
  const positionCard = () => {
    if (!card) return;
    card.style.visibility = pointer ? 'visible' : 'hidden';
    if (!pointer) return;
    const { x, y } = pointer;
    const left = x + width + 24 <= window.innerWidth ? x + 16 : x - width - 16;
    const top = y + height + 26 <= window.innerHeight ? y + 18 : y - height - 18;
    card.style.transform = `translate3d(${Math.round(left)}px, ${Math.round(top)}px, 0)`;
  };
  const repaint = () => { if (pointer) resolve(pointer.x, pointer.y); };
  const over = (event: DragEvent) => {
    if (!event.dataTransfer?.types.includes(MIME)) return;
    const { clientX: x, clientY: y } = event;
    pointer = { x, y };
    positionCard();
    scroll?.track(x, y);
    if (resolve(x, y) !== undefined) {
      event.preventDefault();
      event.dataTransfer.dropEffect = 'move';
    }
  };
  const leave = (event: DragEvent) => {
    if (event.relatedTarget || event.clientX || event.clientY) return;
    pointer = null;
    positionCard();
    scroll?.stop();
    paint();
  };
  const drop = (event: DragEvent) => {
    if (event.dataTransfer?.getData(MIME) !== id) return finish();
    event.preventDefault();
    const move = resolve(event.clientX, event.clientY);
    finish();
    if (move) moveWithUndo(ui, id, move);
  };
  // An unmounted source may never emit dragend. Pointer events resume
  // only when the native drag has ended (including an Escape cancellation).
  const released = (event: PointerEvent) => { if (event.buttons === 0) finish(); };
  function finish() {
    if (active !== preview) return;
    active = null;
    clearTimeout(announce);
    scroll?.stop();
    paint();
    list?.removeEventListener('scroll', repaint);
    document.removeEventListener('dragenter', over, true);
    document.removeEventListener('dragover', over, true);
    document.removeEventListener('dragleave', leave, true);
    document.removeEventListener('drop', drop, true);
    document.removeEventListener('dragend', finish, true);
    document.removeEventListener('pointermove', released, true);
    window.removeEventListener('blur', finish);
    dragListeners.forEach(fn => fn(null));
  }
  const preview: Preview = {
    note: head(note),
    finish,
    ref(node) {
      card = node;
      if (!node) return;
      width = node.offsetWidth;
      height = node.offsetHeight;
      positionCard();
    },
  };
  active = preview;
  // Chromium cancels a drag if the row changes during dragstart.
  const announce = setTimeout(() => dragListeners.forEach(fn => fn(preview)));
  list?.addEventListener('scroll', repaint, { passive: true });
  document.addEventListener('dragenter', over, true);
  document.addEventListener('dragover', over, true);
  document.addEventListener('dragleave', leave, true);
  document.addEventListener('drop', drop, true);
  document.addEventListener('dragend', finish, true);
  document.addEventListener('pointermove', released, true);
  window.addEventListener('blur', finish);
}

export default function useTreeDrag(id: string, enabled: boolean, ui: Ui, node: HTMLElement | null) {
  const [position, setPosition] = useState<Marker | null>(null);
  useEffect(() => {
    if (Platform.OS !== 'web' || !enabled || !node) return;
    const start = (event: DragEvent) => {
      if (!event.dataTransfer) return;
      event.dataTransfer.setData(MIME, id);
      event.dataTransfer.effectAllowed = 'move';
      hideNativeImage(event.dataTransfer);
      begin(ui, id, event.clientX, node);
    };
    node.draggable = true;
    targets.set(node, { id, paint: setPosition });
    node.addEventListener('dragstart', start);
    return () => {
      node.removeEventListener('dragstart', start);
      node.draggable = false;
      targets.delete(node);
      setPosition(null);
    };
  }, [node, id, enabled, ui]);
  return position;
}

export function useRootDrop(node: HTMLElement | null, spot: 'header' | 'tail' = 'header') {
  const [preview, setPreview] = useState<Preview | null>(null);
  const [over, setOver] = useState(false);
  useEffect(() => {
    if (Platform.OS !== 'web' || !node) return;
    node.dataset.rootDrop = spot;
    targets.set(node, { id: null, paint: marker => setOver(!!marker) });
    dragListeners.add(setPreview);
    setPreview(active);
    return () => {
      delete node.dataset.rootDrop;
      targets.delete(node);
      dragListeners.delete(setPreview);
      setOver(false);
    };
  }, [node, spot]);
  return { dragging: !!preview, preview, over };
}
