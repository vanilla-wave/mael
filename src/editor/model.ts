// Pure editing logic for the block editor. No React / React Native imports here,
// so everything can be unit-tested with `tsx --test`.
import type { Block } from '../core';

export type BlockType = Block['type'];

/** Special focus target for the note title. */
export const TITLE = '__title__';

export type Focus = { id: string; caret: number; end?: number };
export type Doc = { title: string; blocks: Block[] };
export type EditResult = { title?: string; blocks: Block[]; focus?: Focus };

let counter = 0;
export function makeId(): string {
  counter = (counter + 1) % 1679616;
  return (
    Date.now().toString(36) +
    counter.toString(36).padStart(4, '0') +
    Math.random().toString(36).slice(2, 8)
  );
}

export function createBlock(type: BlockType = 'text', text = '', checked?: boolean): Block {
  const block: Block = { id: makeId(), type, text: type === 'divider' ? '' : text };
  if (type === 'todo') block.checked = !!checked;
  return block;
}

/** Returns a copy of `block` converted to `type`, keeping unknown fields. */
export function withType(block: Block, type: BlockType, checked?: boolean): Block {
  const next: Block = { ...block, type };
  if (type === 'todo') next.checked = checked ?? block.checked ?? false;
  else delete next.checked;
  if (type === 'divider') next.text = '';
  if (!isList(type)) delete next.indent;
  return next;
}

export function isList(type: BlockType): boolean {
  return type === 'bullet' || type === 'number' || type === 'todo';
}

function atDepth(block: Block, indent: number): Block {
  const next = { ...block };
  if (indent) next.indent = indent;
  else delete next.indent;
  return next;
}

/** Indent the current list item together with any nested list that belongs to it. */
export function indentList(blocks: Block[], id: string, delta: -1 | 1): Block[] | null {
  const index = indexOf(blocks, id);
  const current = blocks[index];
  if (!current || !isList(current.type)) return null;
  const depth = current.indent ?? 0;
  const prev = blocks[index - 1];
  if (delta < 0 && !depth) return null;
  if (delta > 0 && (!prev || !isList(prev.type) || (prev.indent ?? 0) < depth)) return null;
  const next = blocks.slice();
  for (let i = index; i < blocks.length; i++) {
    const indent = blocks[i].indent ?? 0;
    if (i !== index && indent <= depth) break;
    if (indent + delta > 6) return null;
    next[i] = atDepth(blocks[i], indent + delta);
  }
  return next;
}

/** Type a new block gets when Enter is pressed inside a block of `type`. */
export function continuationType(type: BlockType): BlockType {
  return isList(type) ? type : 'text';
}

export const isTextual = (b: Block | undefined): b is Block => !!b && b.type !== 'divider';

function indexOf(blocks: Block[], id: string): number {
  return blocks.findIndex((b) => b.id === id);
}

function replaceAt(blocks: Block[], index: number, ...items: Block[]): Block[] {
  const next = blocks.slice();
  next.splice(index, 1, ...items);
  return next;
}

// ---------------------------------------------------------------------------
// Text diffing helpers

export function commonPrefix(a: string, b: string): number {
  const n = Math.min(a.length, b.length);
  let i = 0;
  while (i < n && a.charCodeAt(i) === b.charCodeAt(i)) i++;
  return i;
}

/** Common suffix that does not overlap the given common prefix. */
export function commonSuffix(a: string, b: string, prefix = commonPrefix(a, b)): number {
  const n = Math.min(a.length, b.length) - prefix;
  let i = 0;
  while (i < n && a.charCodeAt(a.length - 1 - i) === b.charCodeAt(b.length - 1 - i)) i++;
  return i;
}

export type TextDiff = {
  /** Index where the change starts (same in old and new text). */
  start: number;
  /** End of the replaced range in the old text. */
  oldEnd: number;
  /** Inserted text. */
  inserted: string;
  /** Caret position in the new text right after the insertion. */
  caret: number;
};

type Selection = { start: number; end: number };

export function diffText(oldText: string, newText: string, selection?: Selection): TextDiff {
  // A common prefix can extend into untouched text, e.g. paste "a\nb" before "a".
  // Use the actual replacement range when it explains the edit. Autocorrect,
  // deletion and delayed selection events may require the diff fallback.
  if (selection) {
    const { start, end } = selection;
    const caret = newText.length - (oldText.length - end);
    if (start >= 0 && start <= end && end <= oldText.length && caret >= start &&
        newText.startsWith(oldText.slice(0, start)) && newText.endsWith(oldText.slice(end))) {
      return { start, oldEnd: end, inserted: newText.slice(start, caret), caret };
    }
  }
  const start = commonPrefix(oldText, newText);
  const suffix = commonSuffix(oldText, newText, start);
  const inserted = newText.slice(start, newText.length - suffix);
  return { start, oldEnd: oldText.length - suffix, inserted, caret: start + inserted.length };
}

export function normalizeNewlines(text: string): string {
  return text.replace(/\r\n?/g, '\n').replace(/[\u2028\u2029]/g, '\n');
}

// ---------------------------------------------------------------------------
// Structural operations

/**
 * Enter pressed in block `id` with selection [start, end).
 * Mirrors Notion: empty list item → plain text, Enter at the very start inserts
 * a block above, otherwise the text after the caret moves to a new block.
 */
export function splitBlock(blocks: Block[], id: string, start: number, end = start): EditResult | null {
  const index = indexOf(blocks, id);
  const block = blocks[index];
  if (!isTextual(block)) return null;
  const s = Math.max(0, Math.min(start, end, block.text.length));
  const e = Math.min(block.text.length, Math.max(start, end));
  const before = block.text.slice(0, s);
  const after = block.text.slice(e);

  if (block.text === '' && block.type !== 'text') {
    if (block.indent) return { blocks: indentList(blocks, id, -1) ?? blocks, focus: { id, caret: 0 } };
    return { blocks: replaceAt(blocks, index, withType(block, 'text')), focus: { id, caret: 0 } };
  }
  if (before === '' && after !== '') {
    const above = atDepth(createBlock(continuationType(block.type)), block.indent ?? 0);
    const current = { ...block, text: after };
    return { blocks: replaceAt(blocks, index, above, current), focus: { id, caret: 0 } };
  }
  const next = atDepth(createBlock(continuationType(block.type), after), block.indent ?? 0);
  return {
    blocks: replaceAt(blocks, index, { ...block, text: before }, next),
    focus: { id: next.id, caret: 0 },
  };
}

/**
 * Backspace with the caret at offset 0 of block `id`.
 * Non-text blocks turn into text first; otherwise the block joins the previous
 * one (or the title for the first block).
 */
export function backspaceAtStart(doc: Doc, id: string): EditResult | null {
  const { blocks } = doc;
  const index = indexOf(blocks, id);
  const block = blocks[index];
  if (!block) return null;
  if (block.indent) return { blocks: indentList(blocks, id, -1) ?? blocks, focus: { id, caret: 0 } };
  if (block.type !== 'text' && block.type !== 'divider') {
    return { blocks: replaceAt(blocks, index, withType(block, 'text')), focus: { id, caret: 0 } };
  }
  if (index === 0) {
    const caret = doc.title.length;
    if (block.text === '') {
      const rest = blocks.slice(1);
      return { blocks: rest.length ? rest : blocks, focus: { id: TITLE, caret } };
    }
    const title = doc.title + block.text.replace(/\n/g, ' ');
    const rest = blocks.slice(1);
    return { title, blocks: rest.length ? rest : [createBlock()], focus: { id: TITLE, caret } };
  }
  const prev = blocks[index - 1];
  if (prev.type === 'divider') {
    const next = blocks.slice();
    next.splice(index - 1, 1);
    return { blocks: next, focus: { id, caret: 0 } };
  }
  const caret = prev.text.length;
  const next = blocks.slice();
  next.splice(index - 1, 2, { ...prev, text: prev.text + block.text });
  return { blocks: next, focus: { id: prev.id, caret } };
}

/** Delete pressed with the caret at the end of block `id`: pulls the next block in. */
export function deleteAtEnd(blocks: Block[], id: string): EditResult | null {
  const index = indexOf(blocks, id);
  const block = blocks[index];
  const nextBlock = blocks[index + 1];
  if (!isTextual(block) || !nextBlock) return null;
  const caret = block.text.length;
  const next = blocks.slice();
  if (nextBlock.type === 'divider') next.splice(index + 1, 1);
  else next.splice(index, 2, { ...block, text: block.text + nextBlock.text });
  return { blocks: next, focus: { id, caret } };
}

export function removeBlock(blocks: Block[], id: string): EditResult | null {
  const index = indexOf(blocks, id);
  if (index < 0) return null;
  const next = blocks.slice();
  next.splice(index, 1);
  if (!next.length) {
    const empty = createBlock();
    return { blocks: [empty], focus: { id: empty.id, caret: 0 } };
  }
  const prev = nearestTextual(next, index - 1, -1);
  if (prev) return { blocks: next, focus: { id: prev.id, caret: prev.text.length } };
  const after = nearestTextual(next, index, 1);
  return { blocks: next, focus: after ? { id: after.id, caret: 0 } : { id: TITLE, caret: Number.MAX_SAFE_INTEGER } };
}

export function duplicateBlock(blocks: Block[], id: string): EditResult | null {
  const index = indexOf(blocks, id);
  if (index < 0) return null;
  const copy: Block = { ...blocks[index], id: makeId() };
  const next = blocks.slice();
  next.splice(index + 1, 0, copy);
  return { blocks: next, focus: isTextual(copy) ? { id: copy.id, caret: copy.text.length } : undefined };
}

export function moveBlock(blocks: Block[], id: string, delta: number): Block[] | null {
  const from = indexOf(blocks, id);
  const to = from + delta;
  if (from < 0 || to < 0 || to >= blocks.length) return null;
  const next = blocks.slice();
  const [item] = next.splice(from, 1);
  next.splice(to, 0, item);
  return next;
}

/** Moves block `id` into the gap before `gap` (0..blocks.length, measured before removal). */
export function moveBlockTo(blocks: Block[], id: string, gap: number): Block[] | null {
  const from = indexOf(blocks, id);
  if (from < 0) return null;
  const g = Math.max(0, Math.min(blocks.length, gap));
  const to = g > from ? g - 1 : g;
  if (to === from) return null;
  const next = blocks.slice();
  const [item] = next.splice(from, 1);
  next.splice(to, 0, item);
  return next;
}

export function setBlockType(blocks: Block[], id: string, type: BlockType, caret?: number): EditResult | null {
  const index = indexOf(blocks, id);
  const block = blocks[index];
  if (!block) return null;
  if (type === 'divider') {
    if (block.type === 'divider') return null;
    const divider = createBlock('divider');
    if (block.text === '') {
      // The empty block becomes the divider; keep typing in the block after it.
      const following = blocks[index + 1];
      if (isTextual(following) && following.text === '' && following.type === 'text') {
        return { blocks: replaceAt(blocks, index, { ...divider, id }), focus: { id: following.id, caret: 0 } };
      }
      const fresh = createBlock();
      return { blocks: replaceAt(blocks, index, { ...divider, id }, fresh), focus: { id: fresh.id, caret: 0 } };
    }
    const fresh = createBlock();
    return { blocks: replaceAt(blocks, index, block, divider, fresh), focus: { id: fresh.id, caret: 0 } };
  }
  if (block.type === 'divider') {
    return { blocks: replaceAt(blocks, index, withType(block, type)), focus: { id, caret: 0 } };
  }
  return {
    blocks: replaceAt(blocks, index, withType(block, type)),
    focus: { id, caret: caret ?? block.text.length },
  };
}

export function toggleChecked(blocks: Block[], id: string): Block[] | null {
  const index = indexOf(blocks, id);
  const block = blocks[index];
  if (!block || block.type !== 'todo') return null;
  return replaceAt(blocks, index, { ...block, checked: !block.checked });
}

export function setText(blocks: Block[], id: string, text: string): Block[] {
  const index = indexOf(blocks, id);
  if (index < 0 || blocks[index].text === text) return blocks;
  return replaceAt(blocks, index, { ...blocks[index], text });
}

export function nearestTextual(blocks: Block[], from: number, step: 1 | -1): Block | undefined {
  for (let i = from; i >= 0 && i < blocks.length; i += step) {
    if (isTextual(blocks[i])) return blocks[i];
  }
  return undefined;
}

/** List numbers for `number` blocks (1-based, restarting after any other block). */
export function listNumbers(blocks: Block[]): number[] {
  const out: number[] = [];
  const levels: number[] = [];
  for (const b of blocks) {
    const depth = b.indent ?? 0;
    levels.length = depth + 1;
    levels[depth] = b.type === 'number' ? (levels[depth] ?? 0) + 1 : 0;
    out.push(levels[depth]);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Markdown

type Shortcut = { re: RegExp; type: BlockType; checked?: boolean };
const SHORTCUTS: Shortcut[] = [
  { re: /^##[ \u00a0]/, type: 'h2' },
  { re: /^#[ \u00a0]/, type: 'h1' },
  { re: /^\[[xXхХ]\][ \u00a0]/, type: 'todo', checked: true },
  { re: /^\[ ?\][ \u00a0]/, type: 'todo' },
  { re: /^[-*+•–][ \u00a0]/, type: 'bullet' },
  { re: /^1[.)][ \u00a0]/, type: 'number' },
  { re: /^[>"“«][ \u00a0]/, type: 'quote' },
];
const DIVIDER_RE = /^(?:-{3,}|\*{3,}|_{3,}|—-+|–-+|—{2,})$/;

export type Shortcut_Result = { type: BlockType; text: string; checked?: boolean };

/**
 * Detects a markdown shortcut typed at the start of a block, e.g. "# " or "- ".
 * Only fires when the user just typed the final character of the prefix.
 */
export function markdownShortcut(oldText: string, newText: string, type: BlockType, diff = diffText(oldText, newText)): Shortcut_Result | null {
  if (type === 'divider' || newText.length !== oldText.length + 1) return null;
  const { start } = diff;
  if (type === 'text' && DIVIDER_RE.test(newText) && start === newText.length - 1) {
    return { type: 'divider', text: '' };
  }
  for (const s of SHORTCUTS) {
    const m = newText.match(s.re);
    if (!m || start !== m[0].length - 1) continue;
    // Already this type: keep the literal characters (e.g. "- " inside a bullet).
    if (s.type === type) return null;
    return { type: s.type, text: newText.slice(m[0].length), checked: s.checked };
  }
  return null;
}

/** Parses one pasted line with optional markdown prefix. */
export function parseLine(raw: string): Shortcut_Result {
  const line = raw.replace(/\s+$/, '');
  if (DIVIDER_RE.test(line.trim())) return { type: 'divider', text: '' };
  const trimmed = line.replace(/^\s+/, '');
  let m: RegExpMatchArray | null;
  if ((m = trimmed.match(/^#{3,6}\s+/))) return { type: 'h2', text: trimmed.slice(m[0].length) };
  if ((m = trimmed.match(/^##\s+/))) return { type: 'h2', text: trimmed.slice(m[0].length) };
  if ((m = trimmed.match(/^#\s+/))) return { type: 'h1', text: trimmed.slice(m[0].length) };
  if ((m = trimmed.match(/^(?:[-*+]\s+)?\[([ xX])\]\s+/))) {
    return { type: 'todo', text: trimmed.slice(m[0].length), checked: m[1] !== ' ' };
  }
  if ((m = trimmed.match(/^[-*+•]\s+/))) return { type: 'bullet', text: trimmed.slice(m[0].length) };
  if ((m = trimmed.match(/^\d{1,3}[.)]\s+/))) return { type: 'number', text: trimmed.slice(m[0].length) };
  if ((m = trimmed.match(/^>\s+/))) return { type: 'quote', text: trimmed.slice(m[0].length) };
  return { type: 'text', text: line };
}

export function serializeBlock(b: Block, number = 1): string {
  switch (b.type) {
    case 'h1': return `# ${b.text}`;
    case 'h2': return `## ${b.text}`;
    case 'bullet': return `- ${b.text}`;
    case 'number': return `${number}. ${b.text}`;
    case 'todo': return `- [${b.checked ? 'x' : ' '}] ${b.text}`;
    case 'quote': return `> ${b.text}`;
    case 'divider': return '---';
    default: return b.text;
  }
}

/** Only explicit web addresses, never implicit links or other URI schemes. */
export function webLinks(text: string): string[] {
  const matches = text.match(/\bhttps?:\/\/[^\s<>"«»]+/gi) ?? [];
  const links = new Set<string>();
  for (const match of matches) {
    let url = match.replace(/[.,;:!?]+$/, '');
    if (url.endsWith(')')) {
      // Preserve balanced parentheses in the address, discard the Markdown closing delimiter.
      let balance = 0;
      for (const c of url) {
        if (c === '(') balance++;
        else if (c === ')') balance--;
      }
      while (balance < 0 && url.endsWith(')')) {
        url = url.slice(0, -1);
        balance++;
      }
    }
    try {
      const parsed = new URL(url);
      if (parsed.hostname && !parsed.username && !parsed.password) links.add(url);
    } catch { /* Incomplete address being typed. */ }
  }
  return [...links];
}

/** Clipboard representation shared by “Copy note” and the editor. */
export function serializeDoc(doc: Doc, start = 0, end = doc.blocks.length): string {
  const numbers = listNumbers(doc.blocks);
  const body = doc.blocks.map((block, i) => '  '.repeat(block.indent ?? 0) + serializeBlock(block, numbers[i]));
  body.unshift(doc.title);
  return body.slice(start === 0 && !doc.title ? 1 : start, end + 1).join('\n');
}

/**
 * Applies a text change containing line breaks (paste, or Enter on platforms
 * where it arrives as "\n" in the text). Returns null when no newline was inserted.
 */
export function applyMultilineChange(blocks: Block[], id: string, newTextRaw: string, change?: TextDiff, plainPaste = false): EditResult | null {
  const index = indexOf(blocks, id);
  const block = blocks[index];
  if (!isTextual(block)) return null;
  const newText = normalizeNewlines(newTextRaw);
  const diff = change ?? diffText(block.text, newText);
  if (!diff.inserted.includes('\n')) return null;
  if (!plainPaste && diff.inserted === '\n') return splitBlock(blocks, id, diff.start, diff.oldEnd);

  const before = block.text.slice(0, diff.start);
  const after = block.text.slice(diff.oldEnd);
  // Plain paste must round-trip literal prefixes, blank lines and spaces.
  // Typing shortcuts are intentionally handled outside this function.
  const [first, ...rest] = diff.inserted.split('\n');
  const pasted = rest.map((line) => createBlock('text', line));
  const last = pasted[pasted.length - 1];
  const caret = last.text.length;
  last.text += after;
  return {
    blocks: replaceAt(blocks, index, { ...block, text: before + first }, ...pasted),
    focus: { id: last.id, caret },
  };
}

/** Keep the first pasted line in the title and place the rest before the body. */
export function pasteTitle(doc: Doc, change: TextDiff): EditResult {
  const [first, ...rest] = change.inserted.split('\n');
  const title = doc.title.slice(0, change.start) + first;
  const pasted = rest.map((line) => createBlock('text', line));
  const last = pasted[pasted.length - 1];
  const caret = last.text.length;
  last.text += doc.title.slice(change.oldEnd);
  const body = doc.blocks.length === 1 && doc.blocks[0].type === 'text' && !doc.blocks[0].text ? [] : doc.blocks;
  return { title, blocks: [...pasted, ...body], focus: { id: last.id, caret } };
}

// ---------------------------------------------------------------------------
// Commands (slash menu / block menu)

export type ActionId = 'moveUp' | 'moveDown' | 'duplicate' | 'delete';
export type CommandId = BlockType | ActionId;
export type Command = {
  id: CommandId;
  kind: 'type' | 'action';
  label: string;
  description: string;
  hint?: string;
  keywords: string[];
};

export const COMMANDS: Command[] = [
  { id: 'text', kind: 'type', label: 'Текст', description: 'Обычный абзац', keywords: ['text', 'paragraph', 'plain', 'текст', 'абзац', 'p'] },
  { id: 'h1', kind: 'type', label: 'Заголовок 1', description: 'Крупный заголовок раздела', hint: '#', keywords: ['h1', 'heading', 'title', 'заголовок', 'большой', '#'] },
  { id: 'h2', kind: 'type', label: 'Заголовок 2', description: 'Подзаголовок', hint: '##', keywords: ['h2', 'heading', 'subheading', 'заголовок', 'подзаголовок', '##'] },
  { id: 'todo', kind: 'type', label: 'Задача', description: 'Пункт с флажком', hint: '[]', keywords: ['todo', 'task', 'check', 'checkbox', 'задача', 'дело', 'чек', 'флажок', '[]'] },
  { id: 'bullet', kind: 'type', label: 'Маркированный список', description: 'Простой список', hint: '-', keywords: ['bullet', 'list', 'ul', 'список', 'маркер', 'пункт', '-'] },
  { id: 'number', kind: 'type', label: 'Нумерованный список', description: 'Список с номерами', hint: '1.', keywords: ['number', 'numbered', 'ordered', 'ol', 'list', 'список', 'нумерованный', 'номер', '1.'] },
  { id: 'quote', kind: 'type', label: 'Цитата', description: 'Выделенная цитата', hint: '>', keywords: ['quote', 'blockquote', 'цитата', '>'] },
  { id: 'divider', kind: 'type', label: 'Разделитель', description: 'Горизонтальная линия', hint: '---', keywords: ['divider', 'line', 'hr', 'separator', 'разделитель', 'линия', 'черта', '---'] },
  { id: 'moveUp', kind: 'action', label: 'Переместить выше', description: '', keywords: ['move', 'up', 'вверх', 'выше', 'переместить'] },
  { id: 'moveDown', kind: 'action', label: 'Переместить ниже', description: '', keywords: ['move', 'down', 'вниз', 'ниже', 'переместить'] },
  { id: 'duplicate', kind: 'action', label: 'Дублировать', description: '', keywords: ['duplicate', 'copy', 'дублировать', 'копия', 'копировать'] },
  { id: 'delete', kind: 'action', label: 'Удалить', description: '', keywords: ['delete', 'remove', 'удалить', 'убрать', 'стереть'] },
];

const norm = (s: string) => s.toLowerCase().replace(/ё/g, 'е').trim();

/** Filters and ranks commands for a slash query. */
export function filterCommands(query: string, opts: { actions?: boolean } = {}): Command[] {
  const q = norm(query);
  const pool = COMMANDS.filter((c) => opts.actions !== false || c.kind === 'type');
  if (!q) return pool;
  const scored: { c: Command; score: number; i: number }[] = [];
  pool.forEach((c, i) => {
    const label = norm(c.label);
    const words = [label, ...label.split(/\s+/), ...c.keywords.map(norm)];
    let score = 0;
    if (label.startsWith(q)) score = 4;
    else if (words.some((w) => w.startsWith(q))) score = 3;
    else if (label.includes(q)) score = 2;
    else if (c.keywords.some((k) => norm(k).includes(q))) score = 1;
    if (score) scored.push({ c, score, i });
  });
  return scored.sort((a, b) => b.score - a.score || a.i - b.i).map((s) => s.c);
}

// ---------------------------------------------------------------------------
// Slash menu state

export type Slash = { id: string; start: number; query: string };

/** Tracks the "/query" the user is typing. Returns the new slash state. */
export function updateSlash(prev: Slash | null, id: string, oldText: string, newText: string, d = diffText(oldText, newText)): Slash | null {
  if (prev && prev.id === id) {
    if (newText[prev.start] !== '/' || d.caret <= prev.start) return null;
    const query = newText.slice(prev.start + 1, d.caret);
    if (query.includes('\n') || query.length > 32) return null;
    if (/\s\s$/.test(query) || (query.endsWith(' ') && !filterCommands(query).length)) return null;
    return { id, start: prev.start, query };
  }
  if (d.inserted === '/' && (d.start === 0 || /\s/.test(newText[d.start - 1]))) {
    return { id, start: d.start, query: '' };
  }
  return null;
}

/** Removes the "/query" text from a block, returning the new text and caret. */
export function stripSlash(text: string, slash: Slash): { text: string; caret: number } {
  const end = Math.min(text.length, slash.start + 1 + slash.query.length);
  return { text: text.slice(0, slash.start) + text.slice(end), caret: slash.start };
}

// ---------------------------------------------------------------------------
// Undo history

export type Snapshot = Doc & { focus?: Focus };

export class History {
  private undoStack: Snapshot[] = [];
  private redoStack: Snapshot[] = [];
  private lastKey: string | undefined;
  private lastAt = 0;
  private readonly limit: number;
  private readonly now: () => number;
  private readonly window: number;

  constructor(opts: { limit?: number; now?: () => number; window?: number } = {}) {
    this.limit = opts.limit ?? 200;
    this.now = opts.now ?? Date.now;
    this.window = opts.window ?? 1000;
  }

  /**
   * Records the state *before* a change. Consecutive changes with the same
   * `group` key (e.g. typing in one block) within the time window coalesce
   * into a single undo step.
   */
  record(before: Snapshot, group?: string): void {
    const t = this.now();
    const coalesce = group !== undefined && group === this.lastKey && t - this.lastAt < this.window;
    this.lastKey = group;
    this.lastAt = t;
    this.redoStack = [];
    if (coalesce) return;
    this.undoStack.push(before);
    if (this.undoStack.length > this.limit) this.undoStack.shift();
  }

  clear(): void {
    this.undoStack = [];
    this.redoStack = [];
    this.seal();
  }

  /** Ends the current typing group so the next change starts a new undo step. */
  seal(): void {
    this.lastKey = undefined;
  }

  undo(current: Snapshot): Snapshot | null {
    const prev = this.undoStack.pop();
    if (!prev) return null;
    this.redoStack.push(current);
    this.lastKey = undefined;
    return prev;
  }

  redo(current: Snapshot): Snapshot | null {
    const next = this.redoStack.pop();
    if (!next) return null;
    this.undoStack.push(current);
    this.lastKey = undefined;
    return next;
  }

  get canUndo(): boolean {
    return this.undoStack.length > 0;
  }

  get canRedo(): boolean {
    return this.redoStack.length > 0;
  }
}

export function sameBlocks(a: Block[], b: Block[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    const y = b[i];
    if (x === y) continue;
    if (x.indent !== y.indent || x.id !== y.id || x.type !== y.type || x.text !== y.text || !!x.checked !== !!y.checked) return false;
  }
  return true;
}
