import type { TextInput } from 'react-native';
import { TITLE, serializeDoc, type Doc } from './model';
import { edgeColumn } from './web';

/** Shift+Arrow, repeated Select All and drags across fields select whole
 * blocks. A normal selection inside one field stays owned by the browser. */
export function installBlockCopy(
  root: HTMLElement,
  getDocument: () => Doc,
  getInput: (id: string) => TextInput | undefined,
  paint: (selection: Set<string> | null) => void,
  explain: () => void,
) {
  let range: { source: Doc; anchor: number; tip: number } | null = null;
  let selectAllPressed = false;
  let mouse: HTMLTextAreaElement | null = null;
  let locked: HTMLTextAreaElement | null = null;
  const collapse = () => {
    if (locked) locked.setSelectionRange(locked.selectionEnd, locked.selectionEnd);
  };
  const unlock = () => {
    if (locked) locked.readOnly = false;
    locked = null;
  };
  const clear = () => {
    unlock();
    if (range) paint(null);
    range = null;
    selectAllPressed = false;
  };
  const blockIndex = (node: HTMLTextAreaElement) => {
    const matches = (id: string) => (getInput(id) as unknown) === node;
    if (matches(TITLE)) return 0;
    const i = getDocument().blocks.findIndex((b) => matches(b.id));
    return i < 0 ? -1 : i + 1;
  };
  const select = (anchor: number, tip: number) => {
    const source = getDocument();
    if (anchor === tip || anchor < 0 || tip < 0) return clear();
    if (range?.anchor === anchor && range.tip === tip && range.source === source) return;
    if (!range) {
      // A second Ctrl+A leaves a real browser selection underneath the
      // whole-block highlight. Collapse it and also guard IME operations
      // that can bypass keydown and non-cancellable beforeinput events.
      const active = document.activeElement;
      if (active instanceof HTMLTextAreaElement && root.contains(active) && !active.readOnly) {
        locked = active;
        collapse();
        locked.readOnly = true;
      }
      explain();
    }
    range = { anchor, tip, source };
    const ids = [TITLE, ...source.blocks.map(b => b.id)];
    paint(new Set(ids.slice(Math.min(anchor, tip), Math.max(anchor, tip) + 1)));
  };
  const onKey = (e: KeyboardEvent) => {
    const node = e.target;
    if (!(node instanceof HTMLTextAreaElement) || e.isComposing) return;
    if (range && range.source !== getDocument()) clear();
    const mod = e.ctrlKey || e.metaKey;
    if (mod && e.code === 'KeyA') {
      if (selectAllPressed || range) {
        e.preventDefault();
        select(0, getDocument().blocks.length);
      }
      selectAllPressed = true;
      return;
    }
    if (['Control', 'Meta', 'Shift'].includes(e.key) || (mod && e.code === 'KeyC')) return;
    if (e.shiftKey && !mod && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
      const dir = e.key === 'ArrowDown' ? 1 : -1;
      const offset = dir > 0 ? node.selectionEnd : node.selectionStart;
      if (range || edgeColumn(node, offset, dir) !== null) {
        const anchor = range?.anchor ?? blockIndex(node);
        const tip = Math.min(getDocument().blocks.length, Math.max(0, (range?.tip ?? anchor) + dir));
        if (range || anchor !== tip) {
          e.preventDefault();
          select(anchor, tip);
          const block = getDocument().blocks[tip - 1];
          const input = getInput(block ? block.id : TITLE);
          (input as unknown as HTMLElement)?.scrollIntoView({ block: 'nearest' });
          return;
        }
      }
    }
    if (!range || e.key.startsWith('Arrow') || ['Home', 'End', 'PageDown', 'PageUp', 'Tab'].includes(e.key)) {
      clear();
      return;
    }
    // Copy mode persists until an explicit cursor move, click, blur or Esc.
    // In particular, typing a word must not leave its tail in one paragraph.
    e.preventDefault();
    e.stopImmediatePropagation();
    if (e.key === 'Escape') clear();
    else if (!e.repeat) explain();
  };
  const onMouseDown = (e: MouseEvent) => {
    clear();
    mouse = e.button === 0 && e.target instanceof HTMLTextAreaElement ? e.target : null;
  };
  const stopDrag = () => {
    if (mouse && range) collapse();
    mouse = null;
  };
  const onMove = (e: MouseEvent) => {
    if (!mouse || !e.buttons) return;
    const target = document.elementFromPoint(e.clientX, e.clientY);
    if (target instanceof HTMLTextAreaElement && root.contains(target)) select(blockIndex(mouse), blockIndex(target));
  };
  const onCopy = (e: ClipboardEvent) => {
    if (!range || !e.clipboardData || range.source !== getDocument()) return;
    const { anchor, tip, source } = range;
    const start = Math.min(anchor, tip);
    const end = Math.max(anchor, tip);
    const text = serializeDoc(source, start, end);
    e.clipboardData.setData('text/plain', text);
    e.preventDefault();
  };
  const preventPartialEdit = (e: Event) => {
    if (!range) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    explain();
  };
  root.addEventListener('keydown', onKey, true);
  root.addEventListener('beforeinput', preventPartialEdit, true);
  root.addEventListener('cut', preventPartialEdit, true);
  root.addEventListener('paste', preventPartialEdit, true);
  root.addEventListener('mousedown', onMouseDown);
  root.addEventListener('mousemove', onMove);
  root.addEventListener('copy', onCopy);
  root.addEventListener('focusout', clear);
  root.addEventListener('dragstart', stopDrag);
  document.addEventListener('mouseup', stopDrag);
  return () => {
    unlock();
    root.removeEventListener('keydown', onKey, true);
    root.removeEventListener('beforeinput', preventPartialEdit, true);
    root.removeEventListener('cut', preventPartialEdit, true);
    root.removeEventListener('paste', preventPartialEdit, true);
    root.removeEventListener('mousedown', onMouseDown);
    root.removeEventListener('mousemove', onMove);
    root.removeEventListener('copy', onCopy);
    root.removeEventListener('focusout', clear);
    root.removeEventListener('dragstart', stopDrag);
    document.removeEventListener('mouseup', stopDrag);
  };
}
