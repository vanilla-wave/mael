import type { Note } from './types';

/** Preview for an untitled note. This is a label, never a change to its title. */
export function firstLine(note: Note): string {
  for (const block of note.blocks) {
    const first = block.text.trim().split('\n', 1)[0];
    if (first) return first.length > 100 ? first.slice(0, 99) + '…' : first;
  }
  return '';
}

/** Share normalisation between ranking, the visible excerpt and the selected text. */
export function fold(text: string): string {
  return text.toLowerCase().replace(/ё/g, 'е');
}

const fields = new WeakMap<Note, { title: string; body: string }>();
export function searchFields(note: Note) {
  let entry = fields.get(note);
  if (!entry) {
    let body = '';
    for (const block of note.blocks) if (block.text) body += '\n' + block.text;
    entry = { title: fold(note.title.trim() || 'Без названия'), body: fold(body) };
    fields.set(note, entry);
  }
  return entry;
}

/** For a compound query an ancestor's name can qualify a hit on the page.
 * Cache paths per term, without ever joining 10,000 long breadcrumbs. */
export function pathMatcher(parent: (note: Note) => Note | undefined) {
  const seen = new Map<string, Map<Note, boolean>>();
  return (note: Note, term: string) => {
    let cache = seen.get(term);
    if (!cache) seen.set(term, cache = new Map());
    const path: Note[] = [];
    let match = false;
    let next = parent(note);
    while (next) {
      if (cache.has(next)) {
        match = cache.get(next)!;
        break;
      }
      path.push(next);
      if (searchFields(next).title.includes(term)) {
        match = true;
        break;
      }
      next = parent(next);
    }
    for (const n of path) cache.set(n, match);
    return match;
  };
}

type BodyHit = { blockId: string; start: number; end: number; excerpt: string };

/** Editor offsets are UTF-16 offsets in the original, untrimmed block. */
export function bodyHit(note: Note, query: string): BodyHit | undefined {
  const q = fold(query).trim();
  if (!q) return;
  const title = searchFields(note).title;
  const terms = q.split(/\s+/).filter((term) => !title.includes(term));
  if (!terms.length) return;
  let fallback: BodyHit | undefined;
  for (const { id, text } of note.blocks) {
    const lower = fold(text);
    const exact = lower.indexOf(q);
    if (exact < 0 && fallback) continue;
    const term = exact >= 0 ? q : terms.find((word) => lower.includes(word));
    if (!term) continue;
    let start = exact >= 0 ? exact : lower.indexOf(term);
    let end = start + term.length;
    // Lowercasing some scripts can introduce extra code points, e.g. İ.
    if (lower.length !== text.length) {
      const normalizedStart = start;
      let original = 0;
      let normalized = 0;
      for (const c of text) {
        if (normalized <= normalizedStart) start = original;
        original += c.length;
        normalized += fold(c).length;
        if (normalized >= end) {
          end = original;
          break;
        }
      }
    }
    // Preserve short lines and avoid opening an excerpt halfway through a word.
    let left = start <= 26 ? 0 : start - 22;
    const boundary = left && text.slice(left, start).search(/\s/);
    if (boundary > 0 && boundary < 12) left += boundary + 1;
    const excerpt = (left ? '…' : '') + text.slice(left, left + 110).replace(/\s+/g, ' ').trim();
    const hit = { blockId: id, start, end, excerpt };
    if (exact >= 0) return hit;
    fallback = hit;
  }
  return fallback;
}

/** Suggest a shorter Russian word only on an empty result. Never silently change a query. */
export function shorterQuery(query: string): string {
  const shorter = query.replace(/[а-яё]+/gi, (word) => {
    const stem = word.replace(/(?:ами|ями|ого|ему|ому|его|ым|им|ом|ем|ов|ев|ам|ям|ах|ях|ой|ей|ая|ые|ие|ый|ий|а|я|е|у|ю|ы|и)$/i, '');
    return stem.length >= 4 ? stem : word;
  });
  return shorter === query ? '' : shorter;
}
