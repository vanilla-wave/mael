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
import { BlockRow, GrowingInput, webLineBottom, type RowApi, type Selection } from './BlockRow';
import { BlockSheet, CommandMenu } from './Menu';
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
  markdownShortcut,
  moveBlock,
  moveBlockTo,
  nearestTextual,
  normalizeNewlines,
  removeBlock,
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
} from './model';
import { colors, getMetrics } from './theme';

export type EditorProps = {
  note: Note;
  onChange: (patch: Partial<Pick<Note, 'title' | 'blocks'>>) => void;
  compact: boolean;
  autoFocus?: boolean;
};

const isWeb = Platform.OS === 'web';
const END = Number.MAX_SAFE_INTEGER;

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

export default function Editor({ note, onChange, compact, autoFocus }: EditorProps) {
  const metrics = useMemo(() => getMetrics(compact), [compact]);
  const gutterMode = isWeb && !compact;

  const [doc, setDoc] = useState<Doc>(() => initialDoc(note));
  const docRef = useRef(doc);
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const emitted = useRef(new WeakSet<Block[]>());
  const history = useRef(new History()).current;

  const [focusedId, setFocusedId] = useState<string | null>(null);
  const focusedRef = useRef<string | null>(null);
  const blurTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [hoverId, setHoverId] = useState<string | null>(null);

  const [slash, setSlashState] = useState<Slash | null>(null);
  const slashMenu = useRef<View | null>(null);
  const slashRef = useRef<Slash | null>(null);
  const [slashIndex, setSlashIndexState] = useState(0);
  const slashIndexRef = useRef(0);

  const [menu, setMenuState] = useState<{ id: string; index: number } | null>(null);
  const menuRef = useRef<{ id: string; index: number } | null>(null);
  const menuNode = useRef<View | null>(null);
  const menuClosed = useRef<{ id: string; at: number } | null>(null);
  const [sheetFor, setSheetFor] = useState<string | null>(null);

  const [drag, setDragState] = useState<{ id: string; gap: number; y: number } | null>(null);
  const dragRef = useRef<{ id: string; gap: number; y: number } | null>(null);

  const rootRef = useRef<View | null>(null);
  const titleRef = useRef<TextInput | null>(null);
  const inputs = useRef(new Map<string, TextInput>());
  const rows = useRef(new Map<string, View>());
  const selections = useRef(new Map<string, Selection>());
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

  const setMenu = useCallback((m: { id: string; index: number } | null) => {
    if (!m && menuRef.current) menuClosed.current = { id: menuRef.current.id, at: Date.now() };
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
      if (attempt < 4) requestAnimationFrame(() => applyFocus(f, attempt + 1));
      return;
    }
    const len = textLength(f.id);
    const start = Math.max(0, Math.min(f.caret, len));
    const end = Math.max(0, Math.min(f.end ?? start, len));
    selections.current.set(f.id, { start, end });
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
    const patch: Partial<Pick<Note, 'title' | 'blocks'>> = {};
    if (next.title !== prev.title) patch.title = next.title;
    if (next.blocks !== prev.blocks) {
      patch.blocks = next.blocks;
      emitted.current.add(next.blocks);
    }
    onChangeRef.current(patch);
  };

  const commit = useCallback((result: Partial<EditResult> | null | undefined, group?: string) => {
    if (!result) return;
    const prev = docRef.current;
    const next: Doc = { title: result.title ?? prev.title, blocks: result.blocks ?? prev.blocks };
    if (next.title !== prev.title || next.blocks !== prev.blocks) {
      history.record({ ...prev, focus: currentFocus() }, group);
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

  useEffect(() => {
    if (focusedRef.current) return;
    if (note.blocks && emitted.current.has(note.blocks)) return;
    const d = docRef.current;
    const incoming = note.blocks?.length ? note.blocks : null;
    const titleChanged = (note.title ?? '') !== d.title;
    const blocksChanged = incoming ? !sameBlocks(incoming, d.blocks) : !isBlankDoc(d.blocks);
    if (!titleChanged && !blocksChanged) return;
    const next = initialDoc(note);
    docRef.current = next;
    setDoc(next);
  }, [note.title, note.blocks]);

  // ----- auto focus -------------------------------------------------------------

  useEffect(() => {
    if (!autoFocus) return;
    requestFocus({ id: TITLE, caret: END }, isWeb ? 0 : 60);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => () => {
    if (blurTimer.current) clearTimeout(blurTimer.current);
    if (focusTimer.current) clearTimeout(focusTimer.current);
  }, []);

  // ----- operations -------------------------------------------------------------

  const find = (id: string) => docRef.current.blocks.find((b) => b.id === id);

  const selectionOf = (id: string): Selection => {
    const sel = selections.current.get(id);
    if (sel) return sel;
    const len = textLength(id);
    return { start: len, end: len };
  };

  const focusSibling = (id: string, dir: -1 | 1, at: 'start' | 'end') => {
    const blocks = docRef.current.blocks;
    const index = blocks.findIndex((b) => b.id === id);
    const target = nearestTextual(blocks, index + dir, dir);
    if (target) requestFocus({ id: target.id, caret: at === 'end' ? target.text.length : 0 });
    else if (dir === -1) requestFocus({ id: TITLE, caret: END });
  };

  const enter = (id: string) => {
    if (slashRef.current?.id === id) {
      const list = filterCommands(slashRef.current.query);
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
    const commandId = typeof cmd === 'string' ? cmd : cmd.id;
    let blocks = docRef.current.blocks;
    let caret: number | undefined;
    const s = slashRef.current;
    const block = blocks.find((b) => b.id === id);
    if (!block) return;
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
        result = setBlockType(blocks, id, commandId, caret) ?? keep(null);
    }
    if (!fromSlash && !isWeb && result?.focus) {
      // Coming from the bottom sheet: wait for the modal to go away first.
      const f = result.focus;
      commit({ ...result, focus: undefined });
      requestFocus(f, 320);
      return;
    }
    commit(result);
  };

  const changeText = (id: string, raw: string) => {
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

    const md = markdownShortcut(block.text, text, block.type, change);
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

    const nextSlash = updateSlash(slashRef.current, id, block.text, text, change);
    if (nextSlash !== slashRef.current) setSlash(nextSlash);
    commit({ blocks: setText(docRef.current.blocks, id, text) }, `text:${id}`);
    const { caret } = change;
    selections.current.set(id, { start: caret, end: caret });
  };

  const changeTitle = (raw: string) => {
    let text = normalizeNewlines(raw);
    const prev = docRef.current.title;
    if (text.includes('\n')) {
      const d = diffText(prev, text);
      if (d.inserted === '\n') {
        titleEnter(d.start, d.oldEnd);
        return;
      }
      text = text.replace(/\s*\n+\s*/g, ' ');
    }
    commit({ title: text }, 'title');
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
    const blocks = docRef.current.blocks;
    const index = blocks.findIndex((b) => b.id === id);
    const block = blocks[index];
    if (!block) return;
    if (block.type === 'text' && block.text === '') {
      // Reuse the empty block, just open the menu in it.
      commit({ blocks: setText(blocks, id, '/'), focus: { id, caret: 1 } });
      setSlash({ id, start: 0, query: '' });
      return;
    }
    const fresh = { ...createBlock(), text: '/' };
    const next = blocks.slice();
    next.splice(index + 1, 0, fresh);
    commit({ blocks: next, focus: { id: fresh.id, caret: 1 } });
    setSlash({ id: fresh.id, start: 0, query: '' });
  };

  const openMenu = (id: string) => {
    if (!isWeb) {
      Keyboard.dismiss();
      setSlash(null);
      setSheetFor(id);
      return;
    }
    const closed = menuClosed.current;
    if (closed && closed.id === id && Date.now() - closed.at < 250) return;
    setSlash(null);
    setMenu(menuRef.current?.id === id ? null : { id, index: 0 });
  };

  // ----- web keyboard -----------------------------------------------------------

  const caretOnEdgeLine = (node: HTMLTextAreaElement, sel: Selection, edge: 'first' | 'last', lineHeight: number) => {
    if (sel.start !== sel.end) return false;
    const value = node.value ?? '';
    if (edge === 'first') {
      if (value.slice(0, sel.start).includes('\n')) return false;
      return sel.start === 0 || node.clientHeight < lineHeight * 1.5;
    }
    if (value.slice(sel.end).includes('\n')) return false;
    return sel.end === value.length || node.clientHeight < lineHeight * 1.5;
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
      if (!(e.target instanceof HTMLTextAreaElement) && !e.isComposing) commonShortcuts(e as WebKeyEvent);
    };
    const onInput = (e: InputEvent) => {
      if (e.inputType !== 'historyUndo' && e.inputType !== 'historyRedo') return;
      e.preventDefault();
      if (e.inputType === 'historyUndo') undo();
      else redo();
    };
    root.addEventListener('keydown', onKey);
    root.addEventListener('beforeinput', onInput);
    return () => {
      root.removeEventListener('keydown', onKey);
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
      const list = filterCommands(s.query);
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
    const lineHeight = metrics.typo[block.type].lineHeight;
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
        if (!ne.shiftKey && caretOnEdgeLine(node, sel, 'first', lineHeight)) {
          e.preventDefault();
          focusSibling(id, -1, 'end');
        }
        return;
      case 'ArrowDown':
        if (!ne.shiftKey && caretOnEdgeLine(node, sel, 'last', lineHeight)) {
          e.preventDefault();
          focusSibling(id, 1, 'start');
        }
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
    } else if (ne.key === 'ArrowDown' && !ne.shiftKey && caretOnEdgeLine(node, sel, 'last', metrics.title.lineHeight)) {
      if (first) {
        e.preventDefault();
        requestFocus({ id: first.id, caret: 0 });
      }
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
    if (!isWeb || !slash || !slashMenu.current) return;
    const input = inputs.current.get(slash.id);
    const row = rows.current.get(slash.id) as unknown as HTMLElement;
    if (!input || !row) return;
    const bottom = webLineBottom(input, slash.start + slash.query.length);
    const popover = slashMenu.current as unknown as HTMLElement;
    popover.style.top = (bottom - row.getBoundingClientRect().top + 6) + 'px';
    // Show the full menu when it fits alongside the current line and page toolbar.
    if (!slash.query && popover.offsetHeight + 120 <= (window.visualViewport?.height ?? window.innerHeight)) {
      popover.scrollIntoView({ block: 'nearest' });
    }
  }, [slash, metrics]);

  // ----- web: block menu keyboard + outside click ------------------------------

  useEffect(() => {
    if (!isWeb || !menu || typeof document === 'undefined') return;
    const onDown = (ev: MouseEvent) => {
      const node = menuNode.current as unknown as HTMLElement | null;
      if (node && node.contains?.(ev.target as Node)) return;
      setMenu(null);
    };
    const onKey = (ev: KeyboardEvent) => {
      const m = menuRef.current;
      if (!m) return;
      const list = COMMANDS;
      if (ev.key === 'Escape') {
        ev.preventDefault();
        setMenu(null);
        requestFocus({ id: m.id, caret: END });
      } else if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
        ev.preventDefault();
        const index = (m.index + (ev.key === 'ArrowDown' ? 1 : list.length - 1)) % list.length;
        setMenu({ id: m.id, index });
      } else if (ev.key === 'Enter') {
        ev.preventDefault();
        pick(m.id, list[m.index], false);
      }
    };
    document.addEventListener('mousedown', onDown, true);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown, true);
      document.removeEventListener('keydown', onKey);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [menu?.id]);

  // ----- row api (stable) ---------------------------------------------------------

  const impl = {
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
        const s = slashRef.current;
        if (s && s.id === id && (sel.start !== sel.end || sel.end !== s.start + 1 + s.query.length)) {
          setSlash(null);
        }
      },
      focus: (id) => {
        if (focusTimer.current) clearTimeout(focusTimer.current);
        if (blurTimer.current) clearTimeout(blurTimer.current);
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
      dragBegin: () => {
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
        const pointer = own.y + own.height / 2 + dy;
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
  const slashCommands = useMemo(() => (slash ? filterCommands(slash.query) : []), [slash]);
  const onlyBlank = isBlankDoc(doc.blocks);
  const sheetBlock = sheetFor ? doc.blocks.find((b) => b.id === sheetFor) : undefined;
  void focusTick;

  const popoverStyle = (block: Block, anchor: 'caret' | 'handle') => {
    const typo = metrics.typo[block.type];
    if (!isWeb) return styles.inlineMenu;
    const top = block.type === 'divider' ? 30 : metrics.pad * 2 + typo.lineHeight + 4;
    if (gutterMode) return [styles.popover, { top, left: anchor === 'handle' ? metrics.gutter - 30 : metrics.gutter - 6 }];
    return [styles.popover, { top }, anchor === 'handle' ? { right: 0 } : { left: 0 }];
  };

  return (
    <View ref={rootRef} style={styles.root}>
      <GrowingInput
        inputRef={titleRef}
        value={doc.title}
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
        placeholderTextColor="#D3D2CE"
        accessibilityLabel="Название"
        style={[metrics.title, styles.title]}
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
                retainFocus
                style={popoverStyle(block, 'caret')}
              />
            );
          } else if (menu && menu.id === block.id) {
            overlay = (
              <CommandMenu
                menuRef={menuNode}
                commands={COMMANDS}
                selected={menu.index}
                onSelect={(index) => setMenu({ id: block.id, index })}
                onPick={(c) => pick(block.id, c, false)}
                currentType={block.type}
                heading="Превратить в"
                style={popoverStyle(block, 'handle')}
              />
            );
          }
          return (
            <BlockRow
              key={block.id}
              block={block}
              number={numbers[i]}
              metrics={metrics}
              api={api}
              focused={focused}
              hovered={hoverId === block.id && !drag}
              placeholder={placeholderFor(block, focused, onlyBlank)}
              gutter={gutterMode}
              trailing={!gutterMode}
              dragging={drag?.id === block.id}
              menuOpen={menu?.id === block.id || sheetFor === block.id}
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
            setSheetFor(null);
            if (target) pick(target, id, false);
          }}
          onUndo={() => {
            setSheetFor(null);
            undo();
          }}
          onRedo={() => {
            setSheetFor(null);
            redo();
          }}
          onClose={() => setSheetFor(null)}
        />
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  root: { alignSelf: 'stretch' },
  title: { color: colors.title },
  blocks: { position: 'relative' },
  drop: { position: 'absolute', left: 0, right: 0, height: 3, borderRadius: 1.5, backgroundColor: colors.drop },
  popover: { position: 'absolute', zIndex: 30 },
  inlineMenu: { marginTop: 6, marginBottom: 6, width: '100%', maxWidth: 380 },
});
