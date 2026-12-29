import React, { useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from 'react';
import {
  Keyboard,
  Platform,
  Pressable,
  StyleSheet,
  TextInput,
  View,
  type NativeSyntheticEvent,
  type TextInputKeyPressEventData,
} from 'react-native';
import type { Block, Note } from '../core';
import { useUi } from '../ui/context';
import { modKey } from '../ui/theme';
import { installBlockCopy } from './selection';
import { BlockRow, GrowingInput, type RowApi, type Selection } from './BlockRow';
import { BlockSheet, CommandMenu } from './Menu';
import { FormatBar } from './FormatBar';
import { toggleMark, type Mark } from './markdown';
import {
  COMMANDS,
  History,
  TITLE,
  applyMultilineChange,
  backspaceAtStart,
  createBlock,
  deleteAtEnd,
  diffText,
  duplicateBlock,
  filterCommands,
  listNumbers,
  indentList,
  isList,
  markdownShortcut,
  moveBlock,
  moveBlockTo,
  nearestTextual,
  normalizeNewlines,
  removeBlock,
  pasteTitle,
  sameBlocks,
  setBlockType,
  setText,
  splitBlock,
  stripSlash,
  toggleChecked,
  updateSlash,
  withType,
  type BlockType,
  type Command,
  type CommandId,
  type Doc,
  type EditResult,
  type Focus,
  type Slash,
  type TextDiff,
} from './model';
import { editorStyles, getMetrics } from './theme';
import { adjacentOffset, edgeColumn, ensureVisible, positionMenu, positionSelection } from './web';

export type EditorProps = {
  note: Note;
  onChange: (patch: Partial<Doc>, base: Doc) => void;
  reveal?: { id: string; start: number; end: number } | null;
  compact: boolean;
  autoFocus?: boolean;
  titleActions?: React.ReactNode;
  onNativeToolbar?: (bar: React.ReactNode) => void;
};

const isWeb = Platform.OS === 'web';
const END = Number.MAX_SAFE_INTEGER;
const types = COMMANDS.filter((c) => c.kind === 'type');
const slashOptions = (query: string) => filterCommands(query, { actions: false });
type BlockMenu = { id: string; index: number; insert?: boolean; range?: Selection; cursor?: Selection; query?: string };
const menuOptions = (menu: BlockMenu) => menu.query
  ? slashOptions(menu.query)
  : menu.insert || menu.range ? types : COMMANDS;
type TextRange = Selection & { id: string };

// A navigation away from a page must not discard its undo stack. Reuse a
// stack only for the exact immutable document we left. A replacement from
// another tab (even if it has the same note id) invalidates the stack.
const sessions = new WeakMap<Block[], { id: string; title: string; history: History }>();
function historyFor(note: Note): History {
  const session = sessions.get(note.blocks);
  return session?.id === note.id && session.title === note.title ? session.history : new History();
}

type WebKeyEvent = KeyboardEvent & { target: HTMLTextAreaElement };
type WebInput = TextInput & Partial<HTMLTextAreaElement>;

const SHORTCUT_TYPES: Record<string, BlockType> = {
  Digit0: 'text',
  Digit1: 'h1',
  Digit2: 'h2',
  Digit4: 'todo',
  Digit5: 'bullet',
  Digit6: 'number',
  Digit7: 'quote',
};

function initialDoc(note: Note): Doc {
  return {
    title: note.title ?? '',
    blocks: note.blocks?.length ? note.blocks : [createBlock()],
  };
}

function isBlankDoc(blocks: Block[]): boolean {
  return blocks.length === 1 && blocks[0].type === 'text' && blocks[0].text === '';
}

function placeholderFor(block: Block, focused: boolean, onlyBlock: boolean): string {
  if (block.text) return '';
  switch (block.type) {
    case 'h1':
      return 'Заголовок 1';
    case 'h2':
      return 'Заголовок 2';
    case 'todo':
      return 'Задача';
    case 'quote':
      return 'Цитата';
    case 'bullet':
    case 'number':
      return focused ? 'Пункт списка' : '';
    case 'text':
      if (onlyBlock) return 'Начните писать или введите «/»';
      return focused ? 'Введите «/» для выбора блока' : '';
    default:
      return '';
  }
}

function TitleField({ actions, ...input }: React.ComponentProps<typeof GrowingInput> & { actions?: React.ReactNode }) {
  const [hovered, setHovered] = useState(false);
  if (!isWeb) return <GrowingInput {...input} />;
  return (
    <View
      onPointerEnter={actions ? e => {
        if (e.nativeEvent.pointerType !== 'touch' && !e.nativeEvent.buttons) setHovered(true);
      } : undefined}
      onPointerLeave={() => setHovered(false)}
    >
      <GrowingInput {...input} />
      {hovered && actions}
    </View>
  );
}

export default function Editor({ note, onChange, compact, autoFocus, reveal, titleActions, onNativeToolbar }: EditorProps) {
  const { toast } = useUi();
  const { colors, styles } = useStyles();
  const metrics = useMemo(() => getMetrics(compact), [compact]);
  const [touch, setTouch] = useState(() => isWeb && typeof window !== 'undefined' && window.matchMedia('(pointer: coarse)').matches);
  const gutterMode = isWeb && !compact && !touch;

  const [doc, setDoc] = useState<Doc>(() => initialDoc(note));
  const docRef = useRef(doc);
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const base = useRef<Doc>({ title: note.title, blocks: note.blocks });
  const [history] = useState(() => historyFor(note));
  const mounted = useRef(false);
  const currentId = useRef(note.id);
  currentId.current = note.id;
  const transfer = useRef<'drop' | 'paste' | null>(null);
  const nextColumn = useRef<number | null>(null);

  const [focusedId, setFocusedId] = useState<string | null>(null);
  const focusedRef = useRef<string | null>(null);
  const blurTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [selection, setSelection] = useState<Set<string> | null>(null);
  const [range, setRange] = useState<TextRange | null>(null);
  const showRange = useCallback((id: string, { start, end }: Selection) => {
    if (start >= end || id === TITLE) return setRange(null);
    setRange(prev => prev?.id === id && prev.start === start && prev.end === end ? prev : { id, start, end });
  }, []);
  const [hoverId, setHoverId] = useState<string | null>(null);

  const [slash, setSlashState] = useState<Slash | null>(null);
  const slashMenu = useRef<View | null>(null);
  const slashRef = useRef<Slash | null>(null);
  const [slashIndex, setSlashIndexState] = useState(0);
  const slashIndexRef = useRef(0);

  const [menu, setMenuState] = useState<BlockMenu | null>(null);
  const menuRef = useRef<BlockMenu | null>(null);
  const menuNode = useRef<View | null>(null);
  const [sheet, setSheet] = useState<{ id: string; range?: Selection } | null>(null);
  const sheetFor = sheet?.id;

  const [drag, setDragState] = useState<{ id: string; gap: number; y: number } | null>(null);
  const dragRef = useRef<{ id: string; gap: number; y: number } | null>(null);

  const rootRef = useRef<View | null>(null);
  const titleRef = useRef<TextInput | null>(null);
  const inputs = useRef(new Map<string, TextInput>());
  const rows = useRef(new Map<string, View>());
  const selections = useRef(new Map<string, Selection>());
  const dragOrigin = useRef(0);
  const layouts = useRef(new Map<string, { y: number; height: number }>());
  const focusTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingFocus = useRef<Focus | null>(null);
  const softBreak = useRef(false);
  const [focusTick, bumpFocus] = useReducer((x: number) => x + 1, 0);

  // ----- small state helpers ------------------------------------------------

  const setSlash = useCallback((s: Slash | null) => {
    const prev = slashRef.current;
    slashRef.current = s;
    setSlashState(s);
    if (!s || !prev || prev.query !== s.query || prev.id !== s.id) {
      slashIndexRef.current = 0;
      setSlashIndexState(0);
    }
  }, []);

  const setSlashIndex = useCallback((i: number) => {
    slashIndexRef.current = i;
    setSlashIndexState(i);
  }, []);

  const setMenu = useCallback((m: BlockMenu | null) => {
    menuRef.current = m;
    setMenuState(m);
  }, []);

  const setDrag = useCallback((d: { id: string; gap: number; y: number } | null) => {
    dragRef.current = d;
    setDragState(d);
  }, []);

  // ----- focus ----------------------------------------------------------------

  const inputFor = (id: string): TextInput | undefined =>
    id === TITLE ? titleRef.current ?? undefined : inputs.current.get(id);

  const textLength = (id: string): number => {
    if (id === TITLE) return docRef.current.title.length;
    return docRef.current.blocks.find((b) => b.id === id)?.text.length ?? 0;
  };

  const applyFocus = useCallback((f: Focus, attempt = 0) => {
    const input = inputFor(f.id);
    if (!input) {
      if (mounted.current && attempt < 4) requestAnimationFrame(() => applyFocus(f, attempt + 1));
      return;
    }
    const len = textLength(f.id);
    const start = Math.max(0, Math.min(f.caret, len));
    const end = Math.max(0, Math.min(f.end ?? start, len));
    selections.current.set(f.id, { start, end });
    showRange(f.id, {start, end});
    if (focusedRef.current !== f.id) {
      focusedRef.current = f.id;
      setFocusedId(f.id);
    }
    input.focus();
    const web = input as WebInput;
    if (isWeb && typeof web.setSelectionRange === 'function') {
      web.setSelectionRange(start, end);
    } else {
      const native = input as TextInput & { setSelection?: (s: number, e: number) => void };
      native.setSelection?.(start, end);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const requestFocus = useCallback((f: Focus, delay = 0) => {
    if (focusTimer.current) clearTimeout(focusTimer.current);
    if (delay) {
      focusTimer.current = setTimeout(() => applyFocus(f), delay);
      return;
    }
    pendingFocus.current = f;
    bumpFocus();
  }, [applyFocus]);

  useLayoutEffect(() => {
    const f = pendingFocus.current;
    if (!f) return;
    pendingFocus.current = null;
    applyFocus(f);
  });

  const currentFocus = (): Focus | undefined => {
    const id = focusedRef.current;
    if (!id) return undefined;
    const sel = selections.current.get(id);
    return { id, caret: sel?.start ?? textLength(id), end: sel?.end };
  };

  // ----- committing changes ---------------------------------------------------

  const emit = (prev: Doc, next: Doc) => {
    const patch: Partial<Doc> = {};
    if (next.title !== prev.title) patch.title = next.title;
    if (next.blocks !== prev.blocks) patch.blocks = next.blocks;
    const source = base.current;
    base.current = { ...source, ...patch };
    onChangeRef.current(patch, source);
  };

  const commit = useCallback((result: Partial<EditResult> | null | undefined, group?: string) => {
    if (!result) return;
    const prev = docRef.current;
    const next: Doc = { title: result.title ?? prev.title, blocks: result.blocks ?? prev.blocks };
    if (next.title !== prev.title || next.blocks !== prev.blocks) {
      const action = transfer.current;
      transfer.current = null;
      nextColumn.current = null;
      history.record({ ...prev, focus: currentFocus() }, action === 'drop' ? 'drop' : action === 'paste' ? undefined : group);
      docRef.current = next;
      setDoc(next);
      emit(prev, next);
    }
    if (result.focus) requestFocus(result.focus);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const restore = (snap: Doc & { focus?: Focus }) => {
    const prev = docRef.current;
    const next = { title: snap.title, blocks: snap.blocks };
    docRef.current = next;
    setDoc(next);
    setSlash(null);
    setMenu(null);
    emit(prev, next);
    if (snap.focus && (snap.focus.id === TITLE || next.blocks.some((b) => b.id === snap.focus!.id))) {
      requestFocus(snap.focus);
    }
  };

  const undo = () => {
    const snap = history.undo({ ...docRef.current, focus: currentFocus() });
    if (snap) restore(snap);
  };
  const redo = () => {
    const snap = history.redo({ ...docRef.current, focus: currentFocus() });
    if (snap) restore(snap);
  };

  // ----- external updates (sync, other windows) ------------------------------

  useLayoutEffect(() => {
    base.current = { title: note.title, blocks: note.blocks };
    const d = docRef.current;
    const blocksChanged = note.blocks.length ? !sameBlocks(note.blocks, d.blocks) : !isBlankDoc(d.blocks);
    if (note.title === d.title && !blocksChanged) return;

    // The store accepted another revision. Never leave a stale focused field
    // or a snapshot from an older revision able to overwrite that document.
    history.clear();
    setSlash(null);
    setMenu(null);
    setSheet(null);
    setSelection(null);
    setRange(null);
    const next = initialDoc(note);
    const id = focusedRef.current;
    if (id && inputFor(id)?.isFocused()) {
      const length = textLength(id);
      const selection = selectionOf(id);
      if (id === TITLE || next.blocks.some((b) => b.id === id && b.type !== 'divider')) {
        const atEnd = selection.start === length && selection.end === length;
        requestFocus({ id, caret: atEnd ? END : selection.start, end: atEnd ? END : selection.end });
      } else {
        focusedRef.current = null;
        setFocusedId(null);
      }
    }
    docRef.current = next;
    setDoc(next);
  }, [note.title, note.blocks]);

  useLayoutEffect(() => {
    mounted.current = true;
    sessions.delete(base.current.blocks);
    return () => {
      mounted.current = false;
      history.seal();
      const { title, blocks } = base.current;
      if (history.canUndo || history.canRedo) sessions.set(blocks, { id: currentId.current, title, history });
    };
  }, [history]);

  useLayoutEffect(() => {
    if (!autoFocus) return;
    const target = { id: TITLE, caret: END };
    if (isWeb) applyFocus(target);
    else requestFocus(target, 60);
  }, []);

  useLayoutEffect(() => {
    if (!reveal) return;
    const frame = requestAnimationFrame(() => {
      const { id, start, end } = reveal;
      if (!inputFor(id)) return;
      applyFocus({ id, caret: start, end });
      if (isWeb) ensureVisible(inputFor(id)!, start, true);
    });
    return () => cancelAnimationFrame(frame);
  }, [reveal]);

  useEffect(() => () => {
    if (blurTimer.current) clearTimeout(blurTimer.current);
    if (focusTimer.current) clearTimeout(focusTimer.current);
  }, []);

  // ----- operations -------------------------------------------------------------

  const find = (id: string) => docRef.current.blocks.find((b) => b.id === id);

  function selectionOf(id: string): Selection {
    const sel = selections.current.get(id);
    if (sel) return sel;
    const len = textLength(id);
    return { start: len, end: len };
  }

  const focusSibling = (id: string, dir: -1 | 1, at: 'start' | 'end') => {
    const blocks = docRef.current.blocks;
    const index = blocks.findIndex((b) => b.id === id);
    const target = nearestTextual(blocks, index + dir, dir);
    if (target) requestFocus({ id: target.id, caret: at === 'end' ? target.text.length : 0 });
    else if (dir === -1) requestFocus({ id: TITLE, caret: END });
  };

  const enter = (id: string) => {
    if (slashRef.current?.id === id) {
      const list = slashOptions(slashRef.current.query);
      if (list.length) {
        pick(id, list[Math.min(slashIndexRef.current, list.length - 1)], true);
        return;
      }
      setSlash(null);
    }
    const sel = selectionOf(id);
    commit(splitBlock(docRef.current.blocks, id, sel.start, sel.end));
  };

  const backspace = (id: string) => {
    setSlash(null);
    commit(backspaceAtStart(docRef.current, id));
  };

  const pick = (id: string, cmd: Command | CommandId, fromSlash: boolean) => {
    const selected = menuRef.current?.range ?? menuRef.current?.cursor ?? sheet?.range;
    const commandId = typeof cmd === 'string' ? cmd : cmd.id;
    let blocks = docRef.current.blocks;
    let caret: number | undefined;
    const s = slashRef.current;
    const block = blocks.find((b) => b.id === id);
    if (!block) return;
    if (menuRef.current?.insert && menuRef.current.id === id && typeof cmd !== 'string' && cmd.kind === 'type') {
      setMenu(null);
      if (block.type === 'text' && !block.text) {
        commit(setBlockType(blocks, id, cmd.id as BlockType, 0));
      } else {
        const next = blocks.slice();
        const fresh = createBlock();
        next.splice(blocks.indexOf(block) + 1, 0, fresh);
        commit(setBlockType(next, fresh.id, cmd.id as BlockType, 0));
      }
      return;
    }
    if (fromSlash && s && s.id === id) {
      const stripped = stripSlash(block.text, s);
      blocks = setText(blocks, id, stripped.text);
      caret = stripped.caret;
    } else if (focusedRef.current === id) {
      caret = selectionOf(id).start;
    }
    setSlash(null);
    setMenu(null);
    const keep = (b: Block[] | null): EditResult => ({
      blocks: b ?? blocks,
      focus: block.type === 'divider' ? undefined : { id, caret: caret ?? block.text.length },
    });
    let result: EditResult | null;
    switch (commandId) {
      case 'moveUp':
        result = keep(moveBlock(blocks, id, -1));
        break;
      case 'moveDown':
        result = keep(moveBlock(blocks, id, 1));
        break;
      case 'duplicate':
        result = duplicateBlock(blocks, id);
        break;
      case 'delete':
        result = removeBlock(blocks, id);
        break;
      default:
        if (selected && commandId === block.type) {
          requestFocus({ id, caret: selected.start, end: selected.end }, isWeb ? 0 : 320);
          return;
        }
        result = setBlockType(blocks, id, commandId, caret) ?? keep(null);
        if (selected && result.focus?.id === id) result.focus = { id, caret: selected.start, end: selected.end };
    }
    if (!fromSlash && !isWeb && result?.focus) {
      // Coming from the bottom sheet: wait for the modal to go away first.
      const f = result.focus;
      commit({ ...result, focus: undefined });
      requestFocus(f, 320);
    } else {
      commit(result);
    }
    if (commandId === 'delete' && result) {
      const deleted = docRef.current;
      toast('Блок удалён', {
        label: 'Отменить',
        run: () => {
          if (mounted.current && docRef.current === deleted) undo();
          else toast('Откройте исходную страницу и отмените последние изменения');
        },
      });
    }
  };

  // A replacement starts a fresh typing group, including the letters typed
  // after its first character. Erasing is a separate, repeatable action.
  const typingGroup = (id: string, change: TextDiff) => {
    if (!transfer.current && change.inserted && change.oldEnd > change.start) history.seal();
    return (change.inserted ? 'type:' : 'erase:') + id;
  };

  const format = (id: string, selection: Selection, mark: Mark) => {
    const block = find(id);
    if (!block || block.type === 'divider') return;
    const edit = toggleMark(block.text, selection, mark);
    if (edit.text === block.text) return;
    selections.current.set(id, selection);
    showRange(id, edit);
    setSlash(null);
    commit({ blocks: setText(docRef.current.blocks, id, edit.text),
      focus: { id, caret: edit.start, end: edit.end } });
  };

  const changeText = (id: string, raw: string) => {
    setRange(null);
    const block = find(id);
    if (!block) return;
    const text = normalizeNewlines(raw);
    const change = diffText(block.text, text, selections.current.get(id));
    const soft = softBreak.current && change.inserted === '\n';
    softBreak.current = false;
    if (!soft && change.inserted.includes('\n')) {
      if (change.inserted === '\n' && slashRef.current?.id === id) {
        enter(id);
      } else {
        setSlash(null);
        commit(applyMultilineChange(docRef.current.blocks, id, text, change));
      }
      return;
    }

    const md = !transfer.current && markdownShortcut(block.text, text, block.type, change);
    if (md) {
      setSlash(null);
      if (md.type === 'divider') {
        commit(setBlockType(setText(docRef.current.blocks, id, ''), id, 'divider'));
      } else {
        const blocks = docRef.current.blocks.map((b) =>
          b.id === id ? { ...withType(b, md.type, md.checked), text: md.text } : b,
        );
        commit({ blocks, focus: { id, caret: 0 } });
      }
      return;
    }

    const nextSlash = transfer.current ? null : updateSlash(slashRef.current, id, block.text, text, change);
    if (nextSlash !== slashRef.current) setSlash(nextSlash);
    commit({ blocks: setText(docRef.current.blocks, id, text) }, typingGroup(id, change));
    const { caret } = change;
    selections.current.set(id, { start: caret, end: caret });
  };

  const changeTitle = (raw: string) => {
    const text = normalizeNewlines(raw);
    const prev = docRef.current.title;
    const d = diffText(prev, text, selections.current.get(TITLE));
    if (d.inserted.includes('\n')) {
      if (d.inserted === '\n' && transfer.current !== 'paste') {
        titleEnter(d.start, d.oldEnd);
        return;
      }
      commit(pasteTitle(docRef.current, d));
      return;
    }
    commit({ title: text }, typingGroup(TITLE, d));
    selections.current.set(TITLE, { start: d.caret, end: d.caret });
  };

  const titleEnter = (start: number, end: number) => {
    const d = docRef.current;
    const before = d.title.slice(0, start);
    const after = d.title.slice(end);
    const first = d.blocks[0];
    if (!after && first && first.type === 'text' && first.text === '') {
      if (before !== d.title) commit({ title: before });
      requestFocus({ id: first.id, caret: 0 });
      return;
    }
    const fresh = createBlock('text', after.replace(/^\s+/, ''));
    const blocks = isBlankDoc(d.blocks) && after ? [fresh] : [fresh, ...d.blocks];
    commit({ title: after ? before.replace(/\s+$/, '') : before, blocks, focus: { id: fresh.id, caret: 0 } });
  };

  const focusEnd = () => {
    const blocks = docRef.current.blocks;
    const last = blocks[blocks.length - 1];
    if (last && last.type === 'text' && last.text === '') {
      requestFocus({ id: last.id, caret: 0 });
      return;
    }
    const fresh = createBlock();
    commit({ blocks: [...blocks, fresh], focus: { id: fresh.id, caret: 0 } });
  };

  const addBelow = (id: string) => {
    setSlash(null);
    setMenu({ id, index: 0, insert: true });
  };

  const openMenu = (id: string, cursor?: Selection) => {
    if (!isWeb) {
      Keyboard.dismiss();
      setSlash(null);
      setSheet({ id, range: cursor });
      return;
    }
    setSlash(null);
    const index = types.findIndex(c => c.id === find(id)?.type);
    setMenu(menuRef.current?.id === id ? null : { id, index: Math.max(0, index), cursor });
  };

  // ----- web keyboard -----------------------------------------------------------

  const moveVertically = (node: HTMLTextAreaElement, id: string, sel: Selection, dir: -1 | 1) => {
    if (sel.start !== sel.end) return false;
    const x = edgeColumn(node, sel.start, dir);
    if (x === null) {
      nextColumn.current = null;
      return false;
    }
    const blocks = docRef.current.blocks;
    const from = id === TITLE ? -1 : blocks.findIndex((b) => b.id === id);
    const target = nearestTextual(blocks, from + dir, dir)?.id ?? (dir === -1 ? TITLE : null);
    const input = target && inputFor(target);
    if (!target || !input) return false;
    const column = nextColumn.current ?? x;
    nextColumn.current = column;
    requestFocus({ id: target, caret: adjacentOffset(input, dir, column) });
    return true;
  };

  const commonShortcuts = (e: WebKeyEvent): boolean => {
    const mod = e.metaKey || e.ctrlKey;
    if (!mod || e.altKey) return false;
    if (e.code === 'KeyZ') {
      e.preventDefault();
      if (e.shiftKey) redo();
      else undo();
      return true;
    }
    if (e.code === 'KeyY' && !e.shiftKey) {
      e.preventDefault();
      redo();
      return true;
    }
    return false;
  };

  // Buttons such as checkboxes can hold focus after a click. Route their
  // shortcuts and the browser's Edit menu through the same document history.
  useEffect(() => {
    if (!isWeb) return;
    const root = rootRef.current as unknown as HTMLElement;
    const onKey = (e: KeyboardEvent) => {
      if (!(e.target instanceof HTMLTextAreaElement) && !(e.target instanceof HTMLInputElement) && !e.isComposing) commonShortcuts(e as WebKeyEvent);
    };
    const removeCopy = installBlockCopy(root, () => docRef.current, inputFor, setSelection,
      () => toast(modKey + '+C — скопировать блоки · Esc — продолжить ввод'));
    // Mobile selection handles and selectText() can change a textarea's
    // range without React's synthetic onSelect (which waits for mouseup).
    const onSelect = (event: Event) => {
      const input = event.target;
      const id = focusedRef.current;
      if (!(input instanceof HTMLTextAreaElement) || input !== document.activeElement ||
          input.readOnly || !id || id === TITLE || (inputFor(id) as unknown) !== input) return;
      const sel = { start: input.selectionStart, end: input.selectionEnd };
      selections.current.set(id, sel);
      showRange(id, sel);
    };
    const onPointer = (e: PointerEvent) => {
      history.seal();
      nextColumn.current = null;
      setTouch(e.pointerType === 'touch' || e.pointerType === 'pen');
    };
    const onMove = (e: KeyboardEvent) => {
      if (((e.ctrlKey || e.metaKey) && e.code === 'KeyA') ||
          e.key.startsWith('Arrow') || ['Home', 'End', 'PageDown', 'PageUp', 'Tab'].includes(e.key)) {
        history.seal();
      }
      if (!['ArrowUp', 'ArrowDown'].includes(e.key)) nextColumn.current = null;
    };
    const onTransfer = (e: Event) => {
      if (!(e instanceof InputEvent) || e.target instanceof HTMLInputElement) return;
      if (e.inputType === 'insertFromDrop' || e.inputType === 'deleteByDrag') transfer.current = 'drop';
      else if (e.inputType === 'insertFromPaste' || e.inputType === 'deleteByCut') transfer.current = 'paste';
      else transfer.current = null;
    };
    const onPaste = (e: ClipboardEvent) => {
      if (e.target instanceof HTMLInputElement) return;
      const text = normalizeNewlines(e.clipboardData?.getData('text/plain') ?? '');
      if (e.clipboardData?.files.length) {
        toast('Файлы пока нельзя вставить. Можно вставить текст или ссылку.');
        if (!text) e.preventDefault();
      }
      const node = e.target;
      const id = focusedRef.current;
      if (!id || !(node instanceof HTMLTextAreaElement) || !text.includes('\n')) return;
      if ((inputFor(id) as unknown) !== node) return;
      // Avoid first laying out the complete document inside a single field.
      const { selectionStart: start, selectionEnd: oldEnd } = node;
      const change = { start, oldEnd, inserted: text, caret: start + text.length };
      const source = docRef.current;
      const result = id === TITLE ? pasteTitle(source, change)
        : applyMultilineChange(source.blocks, id, node.value, change, true);
      if (result) {
        e.preventDefault();
        setSlash(null);
        setMenu(null);
        commit(result);
      }
    };
    const onInput = (e: InputEvent) => {
      if (e.target instanceof HTMLInputElement) return;
      // Mobile web keyboards can omit Backspace keydown (or send key 229).
      // A hardware Backspace is already cancelled in keyPress, so the browser
      // will not emit beforeinput for that key.
      if (e.inputType === 'deleteContentBackward' && e.cancelable && !e.isComposing) {
        const id = focusedRef.current;
        const node = e.target;
        if (id && id !== TITLE && node instanceof HTMLTextAreaElement && node.value === '' &&
            (inputFor(id) as unknown) === node && find(id)?.text === '') {
          e.preventDefault();
          backspace(id);
          return;
        }
      }
      if (e.inputType !== 'historyUndo' && e.inputType !== 'historyRedo') return;
      e.preventDefault();
      if (e.inputType === 'historyUndo') undo();
      else redo();
    };
    root.addEventListener('select', onSelect, true);
    root.addEventListener('keydown', onMove, true);
    root.addEventListener('keydown', onKey);
    root.addEventListener('pointerdown', onPointer, true);
    root.addEventListener('input', onTransfer, true);
    root.addEventListener('paste', onPaste, true);
    root.addEventListener('beforeinput', onInput);
    return () => {
      removeCopy();
      root.removeEventListener('select', onSelect, true);
      root.removeEventListener('keydown', onMove, true);
      root.removeEventListener('keydown', onKey);
      root.removeEventListener('pointerdown', onPointer, true);
      root.removeEventListener('input', onTransfer, true);
      root.removeEventListener('paste', onPaste, true);
      root.removeEventListener('beforeinput', onInput);
    };
  }, []);

  const keyPress = (id: string, event: NativeSyntheticEvent<TextInputKeyPressEventData>) => {
    if (!isWeb) {
      if (event.nativeEvent.key === 'Backspace') {
        const block = find(id);
        const sel = selections.current.get(id);
        if (block && (block.text === '' || (sel?.start === 0 && sel.end === 0))) backspace(id);
      }
      return;
    }
    const e = event as unknown as WebKeyEvent;
    const ne = (event.nativeEvent ?? e) as unknown as KeyboardEvent;
    if (ne.isComposing || ne.keyCode === 229) return;
    const node = (e.target ?? (ne.target as HTMLTextAreaElement)) as HTMLTextAreaElement;
    const sel: Selection = node && typeof node.selectionStart === 'number'
      ? { start: node.selectionStart, end: node.selectionEnd }
      : selectionOf(id);
    selections.current.set(id, sel);
    const key = ne.key;
    const mod = ne.metaKey || ne.ctrlKey;
    const block = find(id);
    if (!block) return;

    const s = slashRef.current;
    if (s && s.id === id) {
      const list = slashOptions(s.query);
      if (key === 'ArrowDown' || key === 'ArrowUp') {
        e.preventDefault();
        if (list.length) setSlashIndex((slashIndexRef.current + (key === 'ArrowDown' ? 1 : list.length - 1)) % list.length);
        return;
      }
      if ((key === 'Enter' || key === 'Tab') && list.length) {
        e.preventDefault();
        pick(id, list[Math.min(slashIndexRef.current, list.length - 1)], true);
        return;
      }
      if (key === 'Escape') {
        e.preventDefault();
        setSlash(null);
        requestFocus({ id, caret: sel.start, end: sel.end });
        return;
      }
    }
    if (key === 'Escape' && menuRef.current) {
      e.preventDefault();
      setMenu(null);
      return;
    }
    if (commonShortcuts(ne as WebKeyEvent)) return;
    if (mod && !ne.altKey && ne.code === 'Slash') {
      e.preventDefault();
      openMenu(id, sel);
      return;
    }
    if (mod && !ne.altKey && sel.start !== sel.end) {
      const mark = ne.shiftKey ? (ne.code === 'KeyX' ? 'strike' : null)
        : ne.code === 'KeyB' ? 'bold' : ne.code === 'KeyI' ? 'italic' : ne.code === 'KeyE' ? 'code' : null;
      if (mark) {
        e.preventDefault();
        format(id, sel, mark);
        return;
      }
    }
    if (key === 'Escape' && range) {
      e.preventDefault();
      setRange(null);
      return;
    }

    if (mod && ne.shiftKey && (key === 'ArrowUp' || key === 'ArrowDown')) {
      e.preventDefault();
      pick(id, key === 'ArrowUp' ? 'moveUp' : 'moveDown', false);
      return;
    }
    if (mod && !ne.shiftKey && !ne.altKey && ne.code === 'KeyD') {
      e.preventDefault();
      pick(id, 'duplicate', false);
      return;
    }
    if (mod && key === 'Enter') {
      e.preventDefault();
      if (block.type === 'todo') commit({ blocks: toggleChecked(docRef.current.blocks, id) ?? undefined });
      else pick(id, 'todo', false);
      return;
    }
    if (mod && (ne.altKey || ne.shiftKey) && SHORTCUT_TYPES[ne.code]) {
      e.preventDefault();
      pick(id, SHORTCUT_TYPES[ne.code], false);
      return;
    }
    if (key === 'Tab' && !mod && !ne.altKey && block.type === 'text' &&
        /^ *(?:[-+*•]|\d+[.)]|\[[ xXхХ]?\])\s/.test(block.text)) {
      // A pasted list is deliberately still literal text. Indent it literally.
      const text = ne.shiftKey ? block.text.replace(/^ {1,2}/, '') : '  ' + block.text;
      if (text !== block.text) {
        e.preventDefault();
        const delta = text.length - block.text.length;
        commit({ blocks: setText(docRef.current.blocks, id, text),
          focus: { id, caret: sel.start + delta, end: sel.end + delta } });
        return;
      }
    }
    if (key === 'Tab' && !mod && !ne.altKey && isList(block.type)) {
      const blocks = indentList(docRef.current.blocks, id, ne.shiftKey ? -1 : 1);
      if (blocks) {
        e.preventDefault();
        commit({ blocks, focus: { id, caret: sel.start, end: sel.end } });
        return;
      }
    }
    switch (key) {
      case 'Enter':
        if (ne.shiftKey) {
          softBreak.current = true;
          return;
        }
        e.preventDefault();
        enter(id);
        return;
      case 'Backspace':
        if (sel.start === 0 && sel.end === 0) {
          e.preventDefault();
          backspace(id);
        }
        return;
      case 'Delete':
        if (sel.start === sel.end && sel.end === block.text.length) {
          e.preventDefault();
          commit(deleteAtEnd(docRef.current.blocks, id));
        }
        return;
      case 'ArrowUp':
      case 'ArrowDown':
        if (!ne.shiftKey && !mod && moveVertically(node, id, sel, key === 'ArrowUp' ? -1 : 1)) e.preventDefault();
        return;
      case 'ArrowLeft':
        if (!ne.shiftKey && !mod && sel.start === 0 && sel.end === 0) {
          e.preventDefault();
          focusSibling(id, -1, 'end');
        }
        return;
      case 'ArrowRight':
        if (!ne.shiftKey && !mod && sel.start === sel.end && sel.end === block.text.length) {
          e.preventDefault();
          focusSibling(id, 1, 'start');
        }
        return;
      case 'Escape':
        node?.blur?.();
        return;
    }
  };

  const titleKeyPress = (event: NativeSyntheticEvent<TextInputKeyPressEventData>) => {
    if (!isWeb) return;
    const e = event as unknown as WebKeyEvent;
    const ne = (event.nativeEvent ?? e) as unknown as KeyboardEvent;
    if (ne.isComposing || ne.keyCode === 229) return;
    if (commonShortcuts(ne as WebKeyEvent)) return;
    const node = (e.target ?? ne.target) as HTMLTextAreaElement;
    const sel = { start: node.selectionStart ?? 0, end: node.selectionEnd ?? 0 };
    selections.current.set(TITLE, sel);
    const first = docRef.current.blocks.find((b) => b.type !== 'divider');
    if (ne.key === 'Enter') {
      e.preventDefault();
      titleEnter(sel.start, sel.end);
    } else if (ne.key === 'ArrowDown' && !ne.shiftKey && moveVertically(node, TITLE, sel, 1)) {
      e.preventDefault();
    } else if (ne.key === 'ArrowRight' && !ne.shiftKey && sel.start === sel.end && sel.end === node.value.length) {
      if (first) {
        e.preventDefault();
        requestFocus({ id: first.id, caret: 0 });
      }
    } else if (ne.key === 'Escape') {
      node.blur();
    }
  };

  useLayoutEffect(() => {
    if (!isWeb) return;
    positionPopup();
  }, [slash, menu?.id, menu?.range, menu?.cursor, menu?.query, metrics]);

  const positionPopup = () => {
    const s = slashRef.current;
    const m = menuRef.current;
    const id = s?.id ?? m?.id;
    const row = id && rows.current.get(id);
    const popup = s ? slashMenu.current : menuNode.current;
    if (!id || !row || !popup) return;
    const field = inputs.current.get(id);
    const anchor = m?.range ?? m?.cursor;
    if (anchor && field) positionSelection(popup, field, anchor, { menu: true, reveal: true });
    else positionMenu(popup, row, field, s ? s.start + s.query.length + 1 : undefined);
  };

  useEffect(() => {
    if (!isWeb) return;
    let frame = 0;
    const onResize = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const id = focusedRef.current;
        const input = id && inputFor(id);
        if (id && input && input.isFocused()) ensureVisible(input, selectionOf(id).end);
        positionPopup();
      });
    };
    window.addEventListener('resize', onResize);
    window.visualViewport?.addEventListener('resize', onResize);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener('resize', onResize);
      window.visualViewport?.removeEventListener('resize', onResize);
    };
  }, []);

  // ----- web: block menu keyboard + outside click ------------------------------

  useEffect(() => {
    if (!isWeb || !menu || typeof document === 'undefined') return;
    const onDown = (ev: MouseEvent) => {
      const node = menuNode.current as unknown as HTMLElement | null;
      if (node && node.contains(ev.target as Node)) return;
      // The row's own menu button toggles on release. Closing on down as
      // well would immediately reopen it or swallow the next real click.
      const row = rows.current.get(menu.id) as unknown as HTMLElement | undefined;
      if (ev.target instanceof Element && row?.contains(ev.target) && ev.target.closest('[role="button"]')) return;
      setMenu(null);
    };
    const onKey = (ev: KeyboardEvent) => {
      const m = menuRef.current;
      if (!m) return;
      if (ev.ctrlKey || ev.metaKey || ev.altKey || ev.isComposing || ev.keyCode === 229) return;
      if (ev.key === 'Tab') return setMenu(null);
      if (!['Escape', 'ArrowDown', 'ArrowUp', 'Enter'].includes(ev.key)) return;
      ev.stopPropagation();
      ev.preventDefault();
      const list = menuOptions(m);
      if (ev.key === 'Escape') {
        setMenu(null);
        const sel = m.range ?? m.cursor ?? selectionOf(m.id);
        requestFocus({ id: m.id, caret: sel.start, end: sel.end });
      } else if (ev.key === 'Enter') {
        if (list[m.index]) pick(m.id, list[m.index], false);
      } else if (list.length) {
        const index = (m.index + (ev.key === 'ArrowDown' ? 1 : list.length - 1)) % list.length;
        setMenu({ ...m, index });
      }
    };
    document.addEventListener('pointerdown', onDown, true);
    document.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('pointerdown', onDown, true);
      document.removeEventListener('keydown', onKey, true);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [menu?.id]);

  // ----- row api (stable) ---------------------------------------------------------

  const impl = {
    format,
    changeText,
    keyPress,
    enter,
    pick,
    openMenu,
    addBelow,
  };
  const implRef = useRef(impl);
  implRef.current = impl;

  const api = useMemo<RowApi>(
    () => ({
      register: (id, input) => {
        if (input) inputs.current.set(id, input);
        else inputs.current.delete(id);
      },
      changeText: (id, text) => implRef.current.changeText(id, text),
      selectionChange: (id, sel) => {
        selections.current.set(id, sel);
        if (focusedRef.current === id) showRange(id, sel);
        const s = slashRef.current;
        if (s && s.id === id && (sel.start !== sel.end || sel.end !== s.start + 1 + s.query.length)) {
          setSlash(null);
        }
      },
      focus: (id) => {
        if (focusTimer.current) clearTimeout(focusTimer.current);
        if (blurTimer.current) clearTimeout(blurTimer.current);
        if (focusedRef.current !== id) setRange(null);
        focusedRef.current = id;
        setFocusedId(id);
        if (slashRef.current && slashRef.current.id !== id) setSlash(null);
        if (menuRef.current && menuRef.current.id !== id) setMenu(null);
      },
      blur: (id) => {
        if (blurTimer.current) clearTimeout(blurTimer.current);
        blurTimer.current = setTimeout(() => {
          if (focusedRef.current !== id) return;
          focusedRef.current = null;
          setRange(null);
          setFocusedId(null);
          history.seal();
          if (slashRef.current?.id === id) setSlash(null);
        }, 160);
      },
      keyPress: (id, e) => implRef.current.keyPress(id, e),
      submit: (id) => implRef.current.enter(id),
      toggle: (id) => commit({ blocks: toggleChecked(docRef.current.blocks, id) ?? undefined }),
      hover: (id, on) => setHoverId((cur) => (on ? id : cur === id ? null : cur)),
      openMenu: (id) => implRef.current.openMenu(id),
      addBelow: (id) => implRef.current.addBelow(id),
      registerRow: (id, row) => {
        if (row) rows.current.set(id, row);
        else rows.current.delete(id);
      },
      dragBegin: (source, pageY) => {
        const row = rows.current.get(source) as unknown as HTMLElement;
        dragOrigin.current = pageY - window.scrollY - row.getBoundingClientRect().top;
        if (typeof document !== 'undefined') document.body.style.userSelect = 'none';
        // Measure rows now: positions shift as blocks are added above them.
        layouts.current.clear();
        rows.current.forEach((row, id) => {
          const node = row as unknown as HTMLElement;
          if (typeof node.offsetTop === 'number') layouts.current.set(id, { y: node.offsetTop, height: node.offsetHeight });
        });
      },
      dragMove: (id, dy) => {
        const blocks = docRef.current.blocks;
        const own = layouts.current.get(id);
        if (!own) return;
        const pointer = own.y + dragOrigin.current + dy;
        let gap = 0;
        for (const b of blocks) {
          const l = layouts.current.get(b.id);
          if (l && l.y + l.height / 2 < pointer) gap++;
        }
        const ref = gap === 0 ? layouts.current.get(blocks[0].id) : layouts.current.get(blocks[gap - 1].id);
        const y = !ref ? 0 : gap === 0 ? ref.y : ref.y + ref.height;
        const cur = dragRef.current;
        if (!cur || cur.gap !== gap || cur.id !== id) setDrag({ id, gap, y });
      },
      dragEnd: (id, moved) => {
        if (typeof document !== 'undefined') document.body.style.userSelect = '';
        const d = dragRef.current;
        setDrag(null);
        if (moved && d && d.id === id) {
          commit({ blocks: moveBlockTo(docRef.current.blocks, id, d.gap) ?? docRef.current.blocks });
        } else if (!moved) {
          implRef.current.openMenu(id);
        }
      },
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  // ----- render -------------------------------------------------------------------

  const numbers = useMemo(() => listNumbers(doc.blocks), [doc.blocks]);
  const slashCommands = useMemo(() => (slash ? slashOptions(slash.query) : []), [slash]);
  const onlyBlank = isBlankDoc(doc.blocks);
  const focusIndex = doc.blocks.findIndex(b => b.id === focusedId);
  const previous = nearestTextual(doc.blocks, focusIndex - 1, -1)?.id;
  const following = nearestTextual(doc.blocks, focusIndex + 1, 1)?.id;
  const sheetBlock = sheetFor ? doc.blocks.find((b) => b.id === sheetFor) : undefined;
  void focusTick;

  // On phones a block can be taller than the display. The native controls
  // belong next to the keyboard, outside the scrolling document.
  const selectedBlock = !menu && !slash && !selection && !drag && !sheet && range?.id === focusedId
    ? doc.blocks[focusIndex] : undefined;
  const toolbar = useMemo(() => {
    if (!selectedBlock || !range || !selectedBlock.text.slice(range.start, range.end).trim()) return null;
    const { id, type, text } = selectedBlock;
    return (
      <FormatBar
        type={type}
        text={text}
        range={range}
        input={inputs.current.get(id)}
        touch={!gutterMode}
        onMark={mark => implRef.current.format(id, range, mark)}
        onType={() => isWeb ? setMenu({ id, range, index: types.findIndex(c => c.id === type) })
          : implRef.current.openMenu(id, range)}
      />
    );
  }, [selectedBlock, range, gutterMode, setMenu]);

  useLayoutEffect(() => {
    if (!onNativeToolbar) return;
    onNativeToolbar(toolbar);
    return () => onNativeToolbar(null);
  }, [onNativeToolbar, toolbar]);

  const popoverStyle = (block: Block, anchor: 'caret' | 'handle') => {
    const typo = metrics.typo[block.type];
    if (!isWeb) return styles.inlineMenu;
    const top = block.type === 'divider' ? 30 : metrics.pad * 2 + typo.lineHeight + 4;
    if (gutterMode) return [styles.popover, { top, left: anchor === 'handle' ? metrics.gutter - 30 : metrics.gutter - 6 }];
    return [styles.popover, { top }, anchor === 'handle' ? { right: 0 } : { left: 0 }];
  };

  return (
    <View ref={rootRef} style={styles.root}>
      <TitleField
        actions={titleActions}
        inputRef={titleRef}
        value={!doc.title.trim() && focusedId !== TITLE ? '' : doc.title}
        onChangeText={changeTitle}
        onKeyPress={titleKeyPress}
        onSelectionChange={(e) => selections.current.set(TITLE, e.nativeEvent.selection)}
        onFocus={() => api.focus(TITLE)}
        onBlur={() => api.blur(TITLE)}
        {...(isWeb
          ? null
          : {
              submitBehavior: 'submit' as const,
              onSubmitEditing: () => {
                const sel = selectionOf(TITLE);
                titleEnter(sel.start, sel.end);
              },
            })}
        placeholder="Без названия"
        placeholderTextColor={colors.placeholder}
        accessibilityLabel="Название"
        style={[metrics.title, styles.title, selection?.has(TITLE) && { backgroundColor: colors.selection }]}
      />
      <View style={{ height: metrics.titleGap }} />
      <View style={styles.blocks}>
        {doc.blocks.map((block, i) => {
          const focused = focusedId === block.id;
          let overlay: React.ReactNode = null;
          if (slash && slash.id === block.id) {
            overlay = (
              <CommandMenu
                menuRef={slashMenu}
                commands={slashCommands}
                selected={slashIndex}
                onSelect={setSlashIndex}
                onPick={(c) => pick(block.id, c, true)}
                touch={!gutterMode}
                style={popoverStyle(block, 'caret')}
              />
            );
          } else if (menu && menu.id === block.id) {
            overlay = (
              <CommandMenu
                menuRef={menuNode}
                commands={menuOptions(menu)}
                touch={!gutterMode}
                query={menu.query}
                onQuery={query => setMenu({ ...menu, query, index: 0 })}
                selected={menu.index}
                onSelect={(index) => setMenu({ ...menu, index })}
                onPick={(c) => pick(block.id, c, false)}
                currentType={menu.insert ? undefined : block.type}
                heading={menu.insert ? 'Добавить блок' : 'Превратить в'}
                undo={!gutterMode && !menu.range && !menu.query && history.canUndo ? () => { setMenu(null); undo(); } : undefined}
                redo={!gutterMode && !menu.range && !menu.query && history.canRedo ? () => { setMenu(null); redo(); } : undefined}
                style={popoverStyle(block, menu.range || menu.cursor ? 'caret' : 'handle')}
              />
            );
          } else if (isWeb && selectedBlock === block) {
            overlay = toolbar;
          }
          return (
            <BlockRow
              key={block.id}
              block={block}
              number={numbers[i]}
              metrics={metrics}
              api={api}
              focused={focused || menu?.id === block.id || sheetFor === block.id}
              measure={focused || menu?.id === block.id || block.id === previous || block.id === following || block.id === reveal?.id}
              selected={!!selection?.has(block.id)}
              hovered={hoverId === block.id && !drag}
              placeholder={placeholderFor(block, focused, onlyBlank)}
              gutter={gutterMode}
              trailing={!gutterMode}
              dragging={drag?.id === block.id}
              menuOpen={(menu?.id === block.id && !menu.range) || sheetFor === block.id}
              space={i === 0 ? Math.min(metrics.spaceAbove[block.type], 6) : metrics.spaceAbove[block.type]}
              overlay={overlay}
            />
          );
        })}
        {drag ? <View pointerEvents="none" style={[styles.drop, { top: drag.y - 1.5 }]} /> : null}
      </View>
      <Pressable
        onPress={focusEnd}
        focusable={false}
        accessibilityLabel="Продолжить писать"
        style={[{ height: metrics.tailHeight }, isWeb && ({ cursor: 'text' } as object)]}
      />
      {!isWeb ? (
        <BlockSheet
          visible={!!sheetBlock}
          blockType={sheetBlock?.type}
          canUndo={history.canUndo}
          canRedo={history.canRedo}
          onPick={(id) => {
            const target = sheetFor;
            setSheet(null);
            if (target) pick(target, id, false);
          }}
          onUndo={() => {
            setSheet(null);
            undo();
          }}
          onRedo={() => {
            setSheet(null);
            redo();
          }}
          onClose={() => {
            setSheet(null);
            if (sheet?.range) requestFocus({ id: sheet.id, caret: sheet.range.start, end: sheet.range.end }, 320);
          }}
        />
      ) : null}
    </View>
  );
}

const useStyles = editorStyles(colors => StyleSheet.create({
  root: { alignSelf: 'stretch' },
  title: { color: colors.title },
  blocks: { position: 'relative', zIndex: 1 },
  drop: { position: 'absolute', left: 0, right: 0, height: 3, borderRadius: 1.5, backgroundColor: colors.drop },
  popover: { position: 'absolute', zIndex: 30 },
  inlineMenu: { marginTop: 6, marginBottom: 6, width: '100%', maxWidth: 380 },
}));
