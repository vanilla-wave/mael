import type { Block, Note, Snapshot } from './types';
import { parentOf } from './tree';

const format = 'listy-notebook';
const version = 1;
const kinds: Block['type'][] = ['text','h1','h2','bullet','number','todo','quote','divider'];

export function exportArchive({ notes, selectedId, expanded }: Snapshot): string {
  const snapshot = { notes, selectedId, expanded };
  const pages = Object.values(notes).map(note => ({ ...note, parentId: parentOf(snapshot, note.id) }));
  return JSON.stringify({ format, version, selectedId, expanded, notes: pages });
}

function invalid(): never {
  throw new Error('Архив повреждён или создан в другой версии «Листов».');
}

function record(x: unknown): x is Record<string, unknown> {
  return x !== null && typeof x === 'object' && !Array.isArray(x);
}

export function isId(x: unknown): x is string {
  return typeof x === 'string' && x.length > 0 && !Object.hasOwn(Object.prototype, x);
}

export function validIndent(x: unknown): x is number {
  return typeof x === 'number' && Number.isInteger(x) && x >= 1 && x <= 6;
}

export function validBlock(value: unknown): value is Block {
  return record(value) && isId(value.id) && typeof value.text === 'string' &&
    kinds.includes(value.type as Block['type']) && (value.checked === undefined || typeof value.checked === 'boolean') &&
    (value.indent === undefined || validIndent(value.indent));
}

// Unlike the permissive loader for legacy databases, import is all-or-nothing.
export function parseArchive(json: string): Snapshot {
  let raw: unknown;
  try { raw = JSON.parse(json); } catch { return invalid(); }
  if (!record(raw) || raw.format !== format || raw.version !== version ||
      !Array.isArray(raw.notes) || !Array.isArray(raw.expanded)) return invalid();
  const notes: Record<string, Note> = {};
  for (const n of raw.notes) {
    if (!record(n) || !isId(n.id) || Object.hasOwn(notes, n.id) ||
        (n.parentId !== null && !isId(n.parentId)) ||
        (n.conflictOf !== undefined && !isId(n.conflictOf)) ||
        typeof n.title !== 'string' || typeof n.icon !== 'string' || typeof n.cover !== 'string' ||
        typeof n.favorite !== 'boolean' || !Array.isArray(n.blocks) ||
        ![n.createdAt, n.updatedAt, n.order].every(Number.isFinite) ||
        (n.deletedAt !== null && !Number.isFinite(n.deletedAt))) return invalid();
    const seen = new Set<string>();
    for (const b of n.blocks) {
      if (!validBlock(b) || seen.has(b.id)) return invalid();
      seen.add(b.id);
    }
    notes[n.id] = n as Note;
  }
  const exists = (x: unknown): x is string => isId(x) && Object.hasOwn(notes, x);
  if ((raw.selectedId !== null && !exists(raw.selectedId)) || !raw.expanded.every(exists)) return invalid();
  const snapshot = { notes, selectedId: raw.selectedId, expanded: raw.expanded };
  for (const note of Object.values(notes)) {
    if (parentOf(snapshot, note.id) !== note.parentId) return invalid();
  }
  return snapshot;
}
