/** Local Markdown edits in one block, using the input's UTF-16 offsets. */
export type Mark = 'bold' | 'italic' | 'strike' | 'code' | 'link';
type Range = { start: number; end: number };
type Edit = Range & { text: string };
type Wrapper = Range & { mark: Mark; from: number; to: number };

const delimiters = { bold: '**', italic: '*', strike: '~~' } as const;
const styles = ['bold', 'italic', 'strike'] as const;
const address = 'https://';

function selected(text: string, { start, end }: Range): Range | null {
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end > text.length || start >= end) return null;
  const part = text.slice(start, end);
  if (!part.trim() || /^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/.test(part)) return null;
  return { start: end - part.trimStart().length, end: start + part.trimEnd().length };
}

// Find the matching bracket, allowing nested labels and parentheses in an address.
function closing(text: string, from: number, open: string, close: string): number {
  let depth = 0;
  for (let i = from; i < text.length; i++) {
    if (text[i] === '\\') i++;
    else if (text[i] === open) depth++;
    else if (text[i] === close && --depth === 0) return i;
  }
  return -1;
}

function linkAt(text: string, from: number): Wrapper | undefined {
  if (text[from] !== '[') return;
  const end = closing(text, from, '[', ']');
  if (end <= from + 1 || text[end + 1] !== '(') return;
  const close = closing(text, end + 1, '(', ')');
  if (close < 0) return;
  return { mark: 'link', from, to: close + 1, start: from + 1, end };
}

function surrounding(text: string, start: number, end: number): Wrapper | undefined {
  for (const mark of styles) {
    const d = delimiters[mark];
    if (text.endsWith(d, start) && text.startsWith(d, end)) {
      return { mark, start, end, from: start - d.length, to: end + d.length };
    }
  }
  // Code touching a backtick needs a space on both sides to separate the fences.
  const pad = text[start - 1] === ' ' && text[end] === ' ' ? 1 : 0;
  let from = start - pad;
  let to = end + pad;
  while (text[from - 1] === '`') from--;
  while (text[to] === '`') to++;
  if (from < start - pad && start - from === to - end) return { mark: 'code', start, end, from, to };

  if (text[start - 1] === '[' && text.startsWith('](', end)) {
    const link = linkAt(text, start - 1);
    if (link?.end === end) return link;
  }
  if (text.endsWith('](', start) && text[end] === ')') {
    // The URL, including the initially selected placeholder, can also remove a link.
    let depth = 1;
    for (let i = start - 3; i >= 0; i--) {
      if (text[i - 1] === '\\') continue;
      if (text[i] === ']') depth++;
      if (text[i] === '[' && --depth === 0) {
        const link = linkAt(text, i);
        if (link?.end === start - 2 && link.to === end + 1) return link;
        break;
      }
    }
  }
}

// Users may select the literal delimiters along with the words. Only unwrap
// a single span, never the outermost stars from two separate bold phrases.
function content(text: string, { start, end }: Range): Range | undefined {
  const link = linkAt(text, start);
  if (link?.to === end) return { start: link.start, end: link.end };
  for (const mark of styles) {
    const d = delimiters[mark];
    if (!text.startsWith(d, start) || !text.endsWith(d, end) || end - start <= 2 * d.length) continue;
    const inner = text.slice(start + d.length, end - d.length);
    if (inner.includes(d)) break;
    return { start: start + d.length, end: end - d.length };
  }
  if (text[start] === '`' && text[end - 1] === '`') {
    let n = 1;
    while (text[start + n] === '`') n++;
    if (end - start > 2 * n && text.endsWith('`'.repeat(n), end)) {
      const inner = selected(text, { start: start + n, end: end - n });
      if (inner && !text.slice(inner.start, inner.end).includes('`'.repeat(n))) return inner;
    }
  }
}

function layers(text: string, range: Range) {
  const result = new Map<Mark, Wrapper>();
  // Inspect at most one layer per available mark, even on long runs of brackets.
  for (let i = 0; i < styles.length + 2; i++) {
    const inner = content(text, range);
    if (!inner) break;
    range = inner;
  }
  let { start, end } = range;
  for (;;) {
    const wrap = surrounding(text, start, end);
    if (!wrap || result.has(wrap.mark)) return result;
    result.set(wrap.mark, wrap);
    start = wrap.from;
    end = wrap.to;
  }
}

export function activeMarks(text: string, selection: Range): Set<Mark> {
  const range = selected(text, selection);
  return range ? new Set(layers(text, range).keys()) : new Set();
}

export function toggleMark(text: string, selection: Range, mark: Mark): Edit {
  const range = selected(text, selection);
  if (!range) return { text, start: selection.start, end: selection.end };
  const { start, end } = range;
  const wrap = layers(text, range).get(mark);
  if (wrap) {
    const raw = text.slice(wrap.start, wrap.end);
    const inner = mark === 'link' ? raw.replace(/\\([\\[\]])/g, '$1') : raw;
    const next = text.slice(0, wrap.from) + inner + text.slice(wrap.to);
    if (inner === raw && start >= wrap.start && end <= wrap.end) {
      const shift = wrap.start - wrap.from;
      return { text: next, start: start - shift, end: end - shift };
    }
    return { text: next, start: wrap.from, end: wrap.from + inner.length };
  }

  const value = text.slice(start, end);
  if (mark === 'link') {
    const caption = value.replace(/[\\[\]]/g, '\\$&');
    const prefix = text.slice(0, start) + '[' + caption + '](';
    const next = prefix + address + ')' + text.slice(end);
    return { text: next, start: prefix.length, end: prefix.length + address.length };
  }

  let d: string;
  let pad = '';
  if (mark === 'code') {
    let width = 1;
    for (const run of value.match(/`+/g) ?? []) width = Math.max(width, run.length + 1);
    d = '`'.repeat(width);
    if (value.startsWith('`') || value.endsWith('`')) pad = ' ';
  } else d = delimiters[mark];
  const offset = d.length + pad.length;
  const next = text.slice(0, start) + d + pad + value + pad + d + text.slice(end);
  return { text: next, start: start + offset, end: end + offset };
}
