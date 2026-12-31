import type { Loaded, WriteBatch } from './backend';
import { newId, readNote } from './store';
import { reconcileParents } from './tree';
import type { Note } from './types';

// Collapse an interrupted in-flight save plus any later keystrokes into one
// atomic transaction. Compare against the first value seen for each page.
export function recoverEdits(batches: WriteBatch[], data: Loaded): WriteBatch {
  const first = batches[0];
  const stale = first.revision !== data.revision;
  const previous = new Map<string, string | null>();
  const writes = new Map<string, string | null>();
  let ui: string | undefined;
  for (const batch of batches) {
    // A legacy journal has no preimages. Never overwrite or delete another
    // version on its behalf. Differing drafts get independent ids below.
    for (const [id, json] of batch.previous ?? []) if (!previous.has(id)) previous.set(id, json);
    const edits = stale && batch.initialize && batch.edited ? new Set(batch.edited) : null;
    for (const [id, json] of batch.put) if (!edits || edits.has(id)) writes.set(id, json);
    for (const id of batch.remove) writes.set(id, null);
    ui = batch.ui ?? ui;
  }

  const now = Date.now();
  const raw = new Map(data.notes);
  const saved: Record<string, Note> = {};
  for (const [id, value] of raw) {
    const note = readNote(id, value, now);
    if (note) saved[id] = note;
  }
  const notes = { ...saved };
  const remove: string[] = [];
  const pending = new Map<string, Note>();
  const remap = new Map<string, string>();
  for (const [id, value] of writes) {
    const current = Object.hasOwn(saved, id) ? JSON.stringify(saved[id]) : null;
    const changed = (raw.has(id) && current === null) || (stale && current !== previous.get(id));
    if (value === null) {
      if (!changed && current) {
        remove.push(id);
        delete notes[id];
      }
      continue;
    }
    const note = readNote(id, value, now);
    if (!note) throw new Error('Invalid journal page');
    if (JSON.stringify(note) === current) continue;
    if (changed) remap.set(id, newId());
    pending.set(id, note);
  }
  const mapped = (id: string) => remap.get(id) ?? id;
  const dirty = new Set<string>();
  for (const [id, note] of pending) {
    const parentId = note.parentId === null ? null : mapped(note.parentId);
    notes[mapped(id)] = { ...note, id: mapped(id), parentId,
      ...(remap.has(id) ? { conflictOf: id, deletedAt: null } : {}) };
    dirty.add(mapped(id));
  }
  reconcileParents(notes, saved, dirty);
  if (remap.size) {
    // Body-only writes don't contain UI metadata. Make the recovered copy
    // discoverable even if the tab was closed before the conflict surfaced.
    const selection = ui ? JSON.parse(ui) : null;
    const firstCopy = remap.values().next().value;
    ui = JSON.stringify({
      selectedId: remap.get(selection?.selectedId) ?? firstCopy,
      expanded: Array.isArray(selection?.expanded) ? selection.expanded.map(mapped) : [],
    });
  }
  return {
    // A revision of its own: the journal's may be reused by its tab, or be one an engine read earlier.
    revision: data.revision, nextRevision: newId(),
    put: [...dirty].map(id => [id, JSON.stringify(notes[id])]), remove, ui,
    initialize: !stale && first.initialize,
  };
}
