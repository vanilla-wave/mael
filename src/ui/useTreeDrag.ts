import { useEffect, useState } from 'react';
import { Platform, type View } from 'react-native';
import type { Store } from '../core';
import { dropAt, type DropPosition } from './drop';

const MIME = 'application/x-listy-note';
/** The note being dragged in this window; drags from elsewhere never carry it. */
let dragging: string | null = null;

/**
 * Native HTML drag and drop for a sidebar tree row (web only; a no-op elsewhere or when disabled).
 * Attach `ref` to the row; `position` is where a drop onto it would land, for an indicator.
 */
export default function useTreeDrag(id: string, enabled: boolean, store: Store): {
  ref: React.Ref<View>;
  position: DropPosition | null;
} {
  const [node, setNode] = useState<HTMLElement | null>(null);
  const [position, setPosition] = useState<DropPosition | null>(null);

  useEffect(() => {
    if (Platform.OS !== 'web' || !enabled || !node) return;
    const ours = (e: DragEvent) => dragging !== null && !!e.dataTransfer?.types.includes(MIME);
    const target = (e: DragEvent) => {
      const rect = node.getBoundingClientRect();
      return dragging === null ? null : dropAt(store.getSnapshot(), dragging, id, e.clientY - rect.top, rect.height);
    };

    const onStart = (e: DragEvent) => {
      if (!e.dataTransfer) return;
      dragging = id;
      e.dataTransfer.setData(MIME, id);
      e.dataTransfer.effectAllowed = 'move';
    };
    const onEnd = () => {
      if (dragging === id) dragging = null;
    };
    const onOver = (e: DragEvent) => {
      const drop = ours(e) ? target(e) : null;
      setPosition(drop?.position ?? null);
      if (!drop) return; // not calling preventDefault refuses the drop
      e.preventDefault();
      e.dataTransfer!.dropEffect = 'move';
    };
    const onLeave = (e: DragEvent) => {
      if (!(e.relatedTarget instanceof Node && node.contains(e.relatedTarget))) setPosition(null);
    };
    const onDrop = (e: DragEvent) => {
      setPosition(null);
      const from = dragging;
      const drop = ours(e) ? target(e) : null;
      if (!drop || from === null || e.dataTransfer?.getData(MIME) !== from) return;
      e.preventDefault();
      dragging = null;
      store.move(from, drop.move.parentId, drop.move.beforeId);
    };

    node.draggable = true;
    const listeners = [
      ['dragstart', onStart], ['dragend', onEnd], ['dragover', onOver], ['dragleave', onLeave], ['drop', onDrop],
    ] as const;
    for (const [type, fn] of listeners) node.addEventListener(type, fn);
    return () => {
      for (const [type, fn] of listeners) node.removeEventListener(type, fn);
      node.draggable = false;
      setPosition(null);
    };
  }, [node, id, enabled, store]);

  // On web the ref receives the row's DOM element.
  return { ref: enabled ? setNode as unknown as React.Ref<View> : null, position };
}
