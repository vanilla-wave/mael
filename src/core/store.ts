import type { Backend, WriteBatch } from './backend';
import { carryIndex, children, compareNotes, descendantIds, isWithin, parentOf } from './tree';
import type { Block, Note, NotePatch, SaveStatus, Snapshot, Store } from './types';

export type StoreOptions = {
  /** Delay before pending changes are written, in ms. Writes happen at most this often. */
  saveDelay?: number;
  /** First automatic retry after a failed write, in ms; doubles up to maxRetryDelay. */
  retryDelay?: number;
  maxRetryDelay?: number;
  now?: () => number;
};

const hasOwn = (o: object, k: string) => Object.prototype.hasOwnProperty.call(o, k);

export function newId(): string {
  const c = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (c && typeof c.randomUUID === 'function') return c.randomUUID();
  let s = Date.now().toString(36);
  for (let i = 0; i < 4; i++) s += Math.random().toString(36).slice(2, 10);
  return s;
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const num = (v: unknown, fallback: number) => (typeof v === 'number' && Number.isFinite(v) ? v : fallback);

/**
 * Reads a stored or seeded note. Returns null when the record is not a note at all; such records
 * are left untouched in storage. Fields this version does not know are kept as they are.
 */
export function readNote(key: string, raw: unknown, now: number): Note | null {
  let value = raw;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return null;
    }
  }
  if (!isObject(value)) return null;
  if (value.id !== undefined && value.id !== key) return null;
  if (key === '' || key === '__proto__') return null;
  if (value.blocks !== undefined && !Array.isArray(value.blocks)) return null;
  const blocks: Block[] = [];
  for (const b of (value.blocks as unknown[] | undefined) ?? []) {
    if (!isObject(b)) return null;
    blocks.push({
      ...b,
      id: typeof b.id === 'string' && b.id ? b.id : newId(),
      type: (typeof b.type === 'string' ? b.type : 'text') as Block['type'],
      text: typeof b.text === 'string' ? b.text : '',
    } as Block);
  }
  const createdAt = num(value.createdAt, now);
  return {
    ...value,
    id: key,
    parentId: typeof value.parentId === 'string' && value.parentId !== key ? value.parentId : null,
    title: typeof value.title === 'string' ? value.title : '',
    icon: typeof value.icon === 'string' ? value.icon : '',
    cover: typeof value.cover === 'string' ? value.cover : '',
    blocks,
    favorite: value.favorite === true,
    deletedAt: typeof value.deletedAt === 'number' && Number.isFinite(value.deletedAt) ? value.deletedAt : null,
    createdAt,
    updatedAt: num(value.updatedAt, createdAt),
    order: num(value.order, createdAt),
  } as Note;
}

function readUi(raw: unknown): { selectedId: string | null; expanded: string[] } | null {
  let value = raw;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return null;
    }
  }
  if (!isObject(value)) return null;
  return {
    selectedId: typeof value.selectedId === 'string' ? value.selectedId : null,
    expanded: Array.isArray(value.expanded) ? value.expanded.filter((x): x is string => typeof x === 'string') : [],
  };
}

/** Normalized search text: lower case, ё folded to е. */
function fold(s: string): string {
  return s.toLowerCase().replace(/ё/g, 'е');
}

const haystacks = new WeakMap<Note, { title: string; body: string }>();
function haystack(note: Note) {
  let h = haystacks.get(note);
  if (!h) {
    let body = '';
    for (const b of note.blocks) if (b.text) body += '\n' + b.text;
    h = { title: fold(note.title), body: fold(body) };
    haystacks.set(note, h);
  }
  return h;
}

const PATCH_KEYS = ['title', 'icon', 'cover', 'blocks', 'favorite'] as const;

class LocalStore implements Store {
  private snap: Snapshot;
  private listeners = new Set<() => void>();
  private readonly now: () => number;
  private readonly saveDelay: number;
  private readonly retryDelay: number;
  private readonly maxRetryDelay: number;

  /** Ids of notes whose record must be written. */
  private dirty = new Set<string>();
  /** Ids of notes whose record must be deleted. */
  private removed = new Set<string>();
  private uiDirty = false;
  private needInit = false;
  /** Stored keys that could not be read: never written, deleted or reused. */
  private unreadable = new Set<string>();

  private loaded = false;
  private loading: Promise<void> | null = null;
  private writeFailed = false;
  private failures = 0;
  private flushing: Promise<void> | null = null;
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private lastStatus: SaveStatus = 'saved';

  private readonly backend: Backend;
  private everLoadedUi = false;

  constructor(seed: Snapshot, backend: Backend, options: StoreOptions) {
    this.backend = backend;
    this.now = options.now ?? Date.now;
    this.saveDelay = options.saveDelay ?? 300;
    this.retryDelay = options.retryDelay ?? 1000;
    this.maxRetryDelay = options.maxRetryDelay ?? 30000;
    const t = this.now();
    const notes: Record<string, Note> = {};
    for (const key of Object.keys(seed?.notes ?? {})) {
      const note = readNote(key, seed.notes[key], t);
      if (note) notes[key] = note;
    }
    this.snap = this.withUi(notes, seed?.selectedId ?? null, seed?.expanded ?? []);
  }

  private withUi(notes: Record<string, Note>, selectedId: string | null, expanded: readonly string[]): Snapshot {
    const sel = selectedId !== null && hasOwn(notes, selectedId) ? selectedId : null;
    const exp = [...new Set(expanded)].filter((id) => hasOwn(notes, id));
    return { notes, selectedId: sel, expanded: exp };
  }

  // ---- loading ---------------------------------------------------------------------------

  load(): Promise<void> {
    if (!this.loading) {
      this.loading = this.doLoad().finally(() => {
        this.loading = null;
        this.changed(false);
      });
    }
    return this.loading;
  }

  private async doLoad(): Promise<void> {
    let data;
    try {
      data = await this.backend.load();
    } catch {
      // Keep working in memory; nothing is written until a load succeeds.
      this.scheduleRetry();
      return;
    }
    const t = this.now();
    const stored: Record<string, Note> = {};
    const unreadable = new Set<string>();
    for (const [key, raw] of data.notes) {
      const note = readNote(key, raw, t);
      if (note) stored[key] = note;
      else unreadable.add(key);
    }
    this.unreadable = unreadable;
    const current = this.snap;
    const firstRun = !data.initialized && data.notes.length === 0;

    if (firstRun) {
      // Empty database: persist what is in memory (the seed plus any edits made meanwhile).
      this.dirty = new Set(Object.keys(current.notes));
      this.removed.clear();
      this.needInit = true;
      this.uiDirty = true;
      this.loaded = true;
      this.retryCleanup();
      this.schedule();
      return;
    }

    // Existing data wins. Notes edited in memory before the load (only possible after a failed
    // first load) are applied on top; deletions made then are dropped, since they acted on a
    // seed that may not match what is stored.
    const notes = stored;
    const keep = new Set<string>();
    for (const id of this.dirty) {
      if (unreadable.has(id) || !hasOwn(current.notes, id)) continue;
      notes[id] = current.notes[id];
      keep.add(id);
    }
    this.dirty = keep;
    this.removed.clear();
    let selectedId = current.selectedId;
    let expanded = current.expanded;
    if (!this.everLoadedUi) {
      const ui = readUi(data.ui);
      if (ui) {
        selectedId = ui.selectedId;
        expanded = ui.expanded;
      }
    }
    this.everLoadedUi = true;
    this.snap = this.withUi(notes, selectedId, expanded);
    this.loaded = true;
    this.retryCleanup();
    this.schedule();
  }

  private retryCleanup() {
    if (this.retryTimer !== null) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    this.failures = 0;
  }

  // ---- notifications -----------------------------------------------------------------------

  getSnapshot = (): Snapshot => this.snap;

  subscribe = (callback: () => void): (() => void) => {
    const entry = () => callback();
    this.listeners.add(entry);
    return () => {
      this.listeners.delete(entry);
    };
  };

  status = (): SaveStatus => {
    if (!this.loaded || this.writeFailed) return 'error';
    if (this.dirty.size || this.removed.size || this.uiDirty || this.needInit || this.flushing) return 'saving';
    return 'saved';
  };

  /** Notifies listeners when the snapshot changed or the status moved. */
  private changed(snapshotChanged: boolean) {
    const s = this.status();
    if (!snapshotChanged && s === this.lastStatus) return;
    this.lastStatus = s;
    for (const fn of [...this.listeners]) {
      try {
        fn();
      } catch (e) {
        setTimeout(() => {
          throw e;
        }, 0);
      }
    }
  }

  private commit(notes: Record<string, Note>, changedIds: Iterable<string>, ui?: Partial<Snapshot>) {
    for (const id of changedIds) this.dirty.add(id);
    const next: Snapshot = {
      notes,
      selectedId: ui && 'selectedId' in ui ? (ui.selectedId ?? null) : this.snap.selectedId,
      expanded: ui?.expanded ?? this.snap.expanded,
    };
    if (next.selectedId !== this.snap.selectedId || next.expanded !== this.snap.expanded) this.uiDirty = true;
    this.snap = next;
    this.schedule();
    this.changed(true);
  }

  // ---- saving ------------------------------------------------------------------------------

  private hasPending() {
    return this.dirty.size > 0 || this.removed.size > 0 || this.uiDirty || this.needInit;
  }

  private schedule() {
    if (!this.loaded || this.saveTimer !== null || this.retryTimer !== null || !this.hasPending()) return;
    this.saveTimer = unref(
      setTimeout(() => {
        this.saveTimer = null;
        void this.write();
      }, this.saveDelay),
    );
  }

  private scheduleRetry() {
    if (this.retryTimer !== null) return;
    const delay = Math.min(this.maxRetryDelay, this.retryDelay * 2 ** Math.min(this.failures, 16));
    this.failures++;
    this.retryTimer = unref(
      setTimeout(() => {
        this.retryTimer = null;
        this.retry();
      }, delay),
    );
  }

  /** Writes pending changes until none are left or a write fails. */
  private write(): Promise<void> {
    if (this.flushing) return this.flushing;
    if (!this.loaded || !this.hasPending()) return Promise.resolve();
    const run = (async () => {
      while (this.loaded && this.hasPending()) {
        const notes = this.snap.notes;
        const putIds = [...this.dirty].filter((id) => hasOwn(notes, id) && !this.unreadable.has(id));
        const batch: WriteBatch = {
          put: putIds.map((id) => [id, JSON.stringify(notes[id])]),
          remove: [...this.removed].filter((id) => !this.unreadable.has(id)),
        };
        const uiWritten = this.uiDirty;
        if (uiWritten) {
          batch.ui = JSON.stringify({ selectedId: this.snap.selectedId, expanded: this.snap.expanded });
        }
        const init = this.needInit;
        if (init) batch.initialize = true;
        const removedIds = [...this.removed];
        this.dirty.clear();
        this.removed.clear();
        this.uiDirty = false;
        this.needInit = false;
        try {
          await this.backend.write(batch);
        } catch {
          // Put everything back, unless it changed meanwhile in a way that supersedes it.
          for (const id of putIds) if (!this.removed.has(id) && hasOwn(this.snap.notes, id)) this.dirty.add(id);
          for (const id of removedIds) if (!hasOwn(this.snap.notes, id)) this.removed.add(id);
          if (uiWritten) this.uiDirty = true;
          if (init) this.needInit = true;
          this.writeFailed = true;
          this.scheduleRetry();
          return;
        }
        this.writeFailed = false;
        this.retryCleanup();
      }
    })();
    this.flushing = run;
    this.changed(false);
    return run.finally(() => {
      this.flushing = null;
      this.changed(false);
      this.schedule();
    });
  }

  private clearSaveTimer() {
    if (this.saveTimer !== null) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
  }

  flush = async (): Promise<void> => {
    if (this.loading) await this.loading;
    // Wait for a write in progress, then write whatever is still pending (once, even after a failure).
    for (let i = 0; i < 2; i++) {
      if (this.flushing) await this.flushing;
      if (!this.loaded || !this.hasPending()) return;
      this.clearSaveTimer();
      await this.write();
      if (this.writeFailed) return;
    }
  };

  retry = (): void => {
    if (this.retryTimer !== null) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    if (!this.loaded) {
      void this.load();
      return;
    }
    this.clearSaveTimer();
    void this.write();
  };

  // ---- editing -----------------------------------------------------------------------------

  private live(id: string): Note | null {
    const notes = this.snap.notes;
    if (typeof id !== 'string' || !hasOwn(notes, id)) return null;
    const note = notes[id];
    return note.deletedAt === null ? note : null;
  }

  private endOrder(parentId: string | null, excludeId?: string): number {
    const list = children(this.snap, parentId);
    for (let i = list.length - 1; i >= 0; i--) if (list[i].id !== excludeId) return list[i].order + 1;
    return 0;
  }

  create = (parentId: string | null): string => {
    const parent = parentId === null ? null : this.live(parentId);
    const p = parent ? parent.id : null;
    let id = newId();
    while (hasOwn(this.snap.notes, id) || this.unreadable.has(id)) id = newId();
    const t = this.now();
    const note: Note = {
      id,
      parentId: p,
      title: '',
      icon: '',
      cover: '',
      blocks: [],
      favorite: false,
      deletedAt: null,
      createdAt: t,
      updatedAt: t,
      order: this.endOrder(p),
    };
    const expanded = p !== null && !this.snap.expanded.includes(p) ? [...this.snap.expanded, p] : this.snap.expanded;
    this.commit({ ...this.snap.notes, [id]: note }, [id], { selectedId: id, expanded });
    return id;
  };

  update = (id: string, patch: NotePatch): void => {
    const notes = this.snap.notes;
    if (typeof id !== 'string' || !hasOwn(notes, id) || !isObject(patch)) return;
    const prev = notes[id];
    let next: Note | null = null;
    for (const key of PATCH_KEYS) {
      if (!hasOwn(patch, key)) continue;
      const value = patch[key];
      const valid =
        key === 'blocks' ? Array.isArray(value) : key === 'favorite' ? typeof value === 'boolean' : typeof value === 'string';
      if (!valid || prev[key] === value) continue;
      next ??= { ...prev };
      (next as Record<string, unknown>)[key] = value;
    }
    if (!next) return;
    next.updatedAt = Math.max(this.now(), prev.updatedAt);
    const record = { ...notes, [id]: next };
    carryIndex(notes, record);
    this.commit(record, [id]);
  };

  select = (id: string): void => {
    if (typeof id !== 'string' || !hasOwn(this.snap.notes, id) || this.snap.selectedId === id) return;
    this.commit(this.snap.notes, [], { selectedId: id });
  };

  toggle = (id: string): void => {
    if (typeof id !== 'string' || !hasOwn(this.snap.notes, id)) return;
    const expanded = this.snap.expanded.includes(id)
      ? this.snap.expanded.filter((x) => x !== id)
      : [...this.snap.expanded, id];
    this.commit(this.snap.notes, [], { expanded });
  };

  move = (id: string, parentId: string | null, beforeId?: string): void => {
    parentId = typeof parentId === 'string' ? parentId : null;
    const note = this.live(id);
    if (!note) return;
    if (parentId !== null) {
      if (!this.live(parentId) || isWithin(this.snap, parentId, id)) return;
    }
    const siblings = children(this.snap, parentId).filter((n) => n.id !== id);
    let at = siblings.length;
    if (beforeId !== undefined && beforeId !== null) {
      const i = siblings.findIndex((n) => n.id === beforeId);
      if (i >= 0) at = i;
    }
    // Nothing to do when the note already sits at that place.
    if (parentOf(this.snap, id) === parentId) {
      const current = children(this.snap, parentId);
      const here = current.findIndex((n) => n.id === id);
      if (here === at) return;
    }
    const t = this.now();
    const notes = { ...this.snap.notes };
    const changed: string[] = [id];
    const prevOrder = at > 0 ? siblings[at - 1].order : undefined;
    const nextOrder = at < siblings.length ? siblings[at].order : undefined;
    let order: number;
    if (prevOrder === undefined) order = nextOrder === undefined ? 0 : nextOrder - 1;
    else if (nextOrder === undefined) order = prevOrder + 1;
    else order = (prevOrder + nextOrder) / 2;
    const fits =
      Number.isFinite(order) &&
      (prevOrder === undefined || order > prevOrder) &&
      (nextOrder === undefined || order < nextOrder);
    if (fits) {
      notes[id] = { ...note, parentId, order, updatedAt: Math.max(t, note.updatedAt) };
    } else {
      // No room between neighbours: renumber the siblings.
      const list = [...siblings];
      list.splice(at, 0, note);
      list.forEach((n, i) => {
        if (n.id === id) notes[id] = { ...note, parentId, order: i, updatedAt: Math.max(t, note.updatedAt) };
        else if (n.order !== i) {
          notes[n.id] = { ...n, order: i };
          changed.push(n.id);
        }
      });
    }
    const expanded =
      parentId !== null && !this.snap.expanded.includes(parentId) ? [...this.snap.expanded, parentId] : undefined;
    this.commit(notes, changed, expanded ? { expanded } : undefined);
  };

  trash = (id: string): void => {
    const note = this.live(id);
    if (!note) return;
    const t = this.now();
    const notes = { ...this.snap.notes };
    const ids = [id, ...descendantIds(this.snap, id).filter((x) => notes[x].deletedAt === null)];
    for (const x of ids) notes[x] = { ...notes[x], deletedAt: t };
    let selectedId = this.snap.selectedId;
    if (selectedId !== null && ids.includes(selectedId)) {
      const p = parentOf(this.snap, id);
      selectedId = p !== null && notes[p].deletedAt === null ? p : null;
      if (selectedId === null) {
        const roots = children(this.snap, null).filter((n) => !ids.includes(n.id));
        selectedId = roots.length ? roots[0].id : null;
      }
    }
    this.commit(notes, ids, { selectedId });
  };

  restore = (id: string): void => {
    const notes0 = this.snap.notes;
    if (typeof id !== 'string' || !hasOwn(notes0, id) || notes0[id].deletedAt === null) return;
    const note = notes0[id];
    const when = note.deletedAt;
    const notes = { ...notes0 };
    const ids = [id, ...descendantIds(this.snap, id).filter((x) => notes0[x].deletedAt === when)];
    for (const x of ids) notes[x] = { ...notes[x], deletedAt: null };
    const p = parentOf(this.snap, id);
    if (p === null || notes0[p].deletedAt !== null) {
      // The parent is gone or still in the trash: bring the note back at the root.
      notes[id] = { ...notes[id], parentId: null, order: this.endOrder(null) };
    }
    this.commit(notes, ids);
  };

  purge = (id: string): void => {
    const notes0 = this.snap.notes;
    if (typeof id !== 'string' || !hasOwn(notes0, id) || notes0[id].deletedAt === null) return;
    const ids = [id, ...descendantIds(this.snap, id)];
    const notes = { ...notes0 };
    for (const x of ids) {
      delete notes[x];
      this.dirty.delete(x);
      this.removed.add(x);
    }
    const gone = new Set(ids);
    const expanded = this.snap.expanded.some((x) => gone.has(x))
      ? this.snap.expanded.filter((x) => !gone.has(x))
      : this.snap.expanded;
    const selectedId = this.snap.selectedId !== null && gone.has(this.snap.selectedId) ? null : this.snap.selectedId;
    this.commit(notes, [], { selectedId, expanded });
  };

  search = (query: string): Note[] => {
    const q = fold(String(query ?? '')).trim();
    if (!q) return [];
    const terms = q.split(/\s+/);
    const scored: Array<{ note: Note; rank: number }> = [];
    const notes = this.snap.notes;
    for (const id in notes) {
      const note = notes[id];
      if (note.deletedAt !== null) continue;
      const h = haystack(note);
      let all = true;
      let inTitle = 0;
      for (const term of terms) {
        if (h.title.includes(term)) inTitle++;
        else if (!h.body.includes(term)) {
          all = false;
          break;
        }
      }
      if (!all) continue;
      const rank = h.title.startsWith(q) ? 0 : h.title.includes(q) ? 1 : inTitle === terms.length ? 2 : inTitle ? 3 : 4;
      scored.push({ note, rank });
    }
    scored.sort((a, b) => a.rank - b.rank || b.note.updatedAt - a.note.updatedAt || compareNotes(a.note, b.note));
    return scored.map((s) => s.note);
  };
}

function unref<T>(timer: T): T {
  const t = timer as { unref?: () => void };
  if (t && typeof t.unref === 'function') t.unref();
  return timer;
}

/** Opens a store on the given backend. Never rejects: storage failures show up as status() 'error'. */
export async function openStoreWith(seed: Snapshot, backend: Backend, options: StoreOptions = {}): Promise<Store> {
  const store = new LocalStore(seed, backend, options);
  await store.load();
  return store;
}
