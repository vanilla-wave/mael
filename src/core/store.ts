import { fold, pathMatcher, searchFields } from './search';
import { isId, parseArchive, validBlock, validIndent } from './archive';
import { StaleWrite, type Backend, type NotesChange, type WriteBatch } from './backend';
import {
  carryIndex, children, compareNotes, copyNotes, deletionGroup, descendantIds, isWithin, parentOf, reconcileParents, replaceContent,
} from './tree';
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
  if (!isId(key) || (value.conflictOf !== undefined && !isId(value.conflictOf))) return null;
  if (value.blocks !== undefined && !Array.isArray(value.blocks)) return null;
  const blocks: Block[] = [];
  const ids = new Set<string>();
  for (const b of (value.blocks as unknown[] | undefined) ?? []) {
    if (!isObject(b)) return null;
    const block = {
      ...b,
      ...(b.indent !== undefined && !validIndent(b.indent) ? { indent: undefined } : {}),
      id: typeof b.id === 'string' && b.id ? b.id : newId(),
      type: (typeof b.type === 'string' ? b.type : 'text') as Block['type'],
      text: typeof b.text === 'string' ? b.text : '',
    };
    if (!validBlock(block) || ids.has(block.id)) return null;
    ids.add(block.id);
    blocks.push(block);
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
  private damaged: Array<[string, unknown]> = [];
  private readFailed = false;

  private loaded = false;
  private firstLaunch = false;
  private recoveryFailed = false;
  /** Revision reserved for the pending batch; the next write uses it, so the close journal's receipt matches. */
  private pendingRevision?: string;
  /** A close journal of this tab may exist. */
  private journaled = false;
  private loading: Promise<void> | null = null;
  private writeFailed = false;
  private failures = 0;
  private flushing: Promise<void> | null = null;
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private lastStatus: SaveStatus = 'saved';

  private readonly backend: Backend;
  /** Last committed notes. Null while the user is working on the provisional seed. */
  private base: Snapshot['notes'] | null = null;
  private revision?: string;
  /**
   * The last revisions this snapshot contained, the current one last. A change that made one of them is
   * in it, such as a sync commit that landed before a save of this tab and made it reload.
   */
  private held: string[] = [];
  private hold(revision: string | undefined) {
    this.revision = revision;
    if (revision !== undefined && this.held.at(-1) !== revision) this.held = [...this.held.slice(-7), revision];
  }
  private inFlight?: WriteBatch;
  private lastTrashTime = 0;
  // The actively edited version keeps its React key when a collision gives it a new page id.
  private editorKeys = new Map<string, string>();
  editorKey = (id: string) => this.editorKeys.get(id) ?? id;

  keepBoth = (id: string) => {
    const note = this.live(id);
    if (note?.conflictOf) this.commit(replaceContent(this.snap.notes, { ...note, conflictOf: undefined }), [id]);
  };

  private fork(id: string): string {
    const copy = newId();
    this.editorKeys.set(copy, this.editorKey(id));
    this.editorKeys.set(id, newId());
    return copy;
  }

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
    for (const n of Object.values(notes)) this.lastTrashTime = Math.max(this.lastTrashTime, n.deletedAt ?? 0);
    this.snap = this.withUi(notes, seed?.selectedId ?? null, seed?.expanded ?? []);
    backend.watch?.(this.refresh);
  }

  private withUi(notes: Record<string, Note>, selectedId: string | null, expanded: readonly string[]): Snapshot {
    const sel = selectedId !== null && hasOwn(notes, selectedId) ? selectedId : null;
    const exp = [...new Set(expanded)].filter((id) => hasOwn(notes, id));
    return { notes, selectedId: sel, expanded: exp };
  }

  // ---- loading ---------------------------------------------------------------------------

  /** Reads every note. */
  load(): Promise<void> {
    return this.read(null);
  }

  /** The running read reads every note (false: only some, after a sync commit). */
  private loadingAll = false;

  /**
   * `heard`: the changes of sync commits to take in; null reads every note. `inWrite`: the reload a write
   * does itself on StaleWrite, inside `flushing`.
   */
  private read(heard: NotesChange[] | null, inWrite = false): Promise<void> {
    // A read of every note that runs serves another.
    if (!heard && this.loading && this.loadingAll) return this.loading;
    // Otherwise a read starts only when neither a read nor a write runs, looked at again after every wait.
    // Beside a write it would put a base from before the write over what was typed during it.
    if (!inWrite && (this.loading || this.flushing)) return this.idle().then(() => this.read(heard));
    this.loadingAll = !heard;
    // A take-in that fails for any reason reads every note: what write() and flush() wait for never rejects.
    this.loading = (heard ? this.takeIn(heard).catch(() => this.doLoad()) : this.doLoad()).finally(() => {
      this.loading = null;
      this.changed(false);
    });
    return this.loading;
  }

  /** Resolves once neither a read nor a write runs. */
  private async idle(): Promise<void> {
    while (this.loading || this.flushing) await (this.flushing ?? this.loading)!.catch(() => {});
  }

  /**
   * Reads only the notes that sync commits changed, when they follow on from this snapshot one after
   * another; otherwise, or when the read finds a later revision, every note.
   */
  private async takeIn(heard: NotesChange[]): Promise<void> {
    const base = this.base;
    let revision = this.revision;
    if (!base || !this.loaded || !this.backend.loadNotes || revision === undefined) return this.doLoad();
    // Revisions this snapshot already holds: a change that made one of them is in it, and so is its own base.
    const known = new Set(this.held);
    const ids = new Set<string>();
    /** Follows the changes on from `revision`, in any order; returns those that do not follow. */
    const follow = (changes: NotesChange[]) => {
      for (let progress = true; progress && changes.length;) {
        progress = false;
        changes = changes.filter((c) => {
          if (known.has(c.nextRevision)) known.add(c.revision);
          else if (c.revision === revision) {
            for (const id of c.put) ids.add(id);
            for (const id of c.remove) ids.add(id);
            known.add((revision = c.nextRevision));
          } else return true;
          progress = true;
          return false;
        });
      }
      return changes;
    };
    // A change from another base: one was missed or comes later, or another tab wrote notes.
    if (follow(heard).length) return this.doLoad();
    if (!ids.size) return;
    let read;
    for (let again = false; ; again = true) {
      try {
        read = await this.backend.loadNotes([...ids]);
      } catch {
        return this.doLoad();
      }
      if (read.stale) return this.doLoad();
      if (read.revision === revision) break;
      if (again) return this.doLoad();
      // A later commit came first. Its change is heard at once in this tab; from another, wait for it a moment.
      // Once the read's revision is followed, one more read takes in every change heard so far.
      if (this.heard) this.heard = follow(this.heard);
      if (!known.has(read.revision)) {
        await new Promise((resolve) => setTimeout(resolve, 0));
        // A message that says no change may have come meanwhile.
        if (this.heard) this.heard = follow(this.heard);
      }
      if (!known.has(read.revision)) return this.doLoad();
    }
    if (this.base !== base || !this.loaded) return this.doLoad();
    const t = this.now();
    const stored = copyNotes(base);
    const unreadable = new Set(this.unreadable);
    const damaged: Array<[string, unknown]> = this.damaged.filter(([id]) => !ids.has(id));
    const found = new Set(read.notes.map(([id]) => id));
    for (const id of ids) {
      if (!found.has(id)) delete stored[id];
      unreadable.delete(id);
    }
    for (const [key, raw] of read.notes) {
      const note = readNote(key, raw, t);
      if (note) {
        const old = base[key];
        stored[key] = old && JSON.stringify(old) === JSON.stringify(note) ? old : note;
        this.lastTrashTime = Math.max(this.lastTrashTime, note.deletedAt ?? 0);
      } else {
        delete stored[key];
        unreadable.add(key);
        damaged.push([key, raw]);
      }
    }
    this.unreadable = unreadable;
    this.damaged = damaged;
    this.hold(read.revision);
    this.merge(stored, unreadable, null, ids);
    this.loadedTail();
  }

  private async doLoad(): Promise<void> {
    let data;
    try {
      data = await this.backend.load();
      this.readFailed = false;
    } catch {
      this.readFailed = true;
      // Keep working in memory; nothing is written until a load succeeds. Also after a sync commit:
      // a store that could not read the newer notes is not loaded, so it shows an error and retries the read.
      this.loaded = false;
      this.scheduleRetry();
      return;
    }
    const t = this.now();
    const stored: Record<string, Note> = {};
    const unreadable = new Set<string>();
    for (const [key, raw] of data.notes) {
      const note = readNote(key, raw, t);
      if (note) {
        const old = this.base?.[key];
        stored[key] = old && JSON.stringify(old) === JSON.stringify(note) ? old : note;
        this.lastTrashTime = Math.max(this.lastTrashTime, note.deletedAt ?? 0);
      } else unreadable.add(key);
    }
    this.unreadable = unreadable;
    this.damaged = [...data.notes.filter(([id]) => unreadable.has(id)), ...data.unreadableJournals ?? []];
    this.recoveryFailed = !!data.recoveryFailed;
    this.hold(data.revision);
    this.needInit = !this.base && !data.initialized && data.notes.length === 0;
    if (this.needInit && this.recoveryFailed) {
      // With no saved version there is nothing to display until recovery succeeds.
      this.loaded = false;
      this.scheduleRetry();
      this.changed(true);
      return;
    }
    if (this.needInit) {
      this.firstLaunch = true;
      // Keep provisional seed records separate from actual edits until initialization commits.
      this.removed.clear();
    } else this.merge(stored, unreadable, data.ui);
    this.loadedTail();
  }

  /**
   * Puts unsaved edits on notes just read, as after StaleWrite. `ui`: the stored selection, for a first
   * load. `read`: the only ids whose stored note can differ from the base.
   */
  private merge(stored: Record<string, Note>, unreadable: Set<string>, ui: unknown, read?: Set<string>) {
    const current = this.snap;
    let notes: Record<string, Note>;
    let candidates: Set<string> | undefined;
    if (read) {
      // The snapshot shows the base except where it has unsaved edits: start from it, as it is indexed.
      // Without any, it is the base, and the notes just read are it.
      candidates = new Set([...read, ...this.dirty, ...this.removed]);
      notes = this.dirty.size || this.removed.size ? copyNotes(current.notes) : stored;
      for (const id of candidates) {
        if (hasOwn(stored, id)) notes[id] = stored[id];
        else delete notes[id];
      }
    } else {
      // Shared with the base when there is nothing to put on it: neither is ever changed in place.
      notes = this.dirty.size || this.removed.size ? copyNotes(stored) : stored;
    }
    const remap = new Map<string, string>();
    const base = this.base;
    const unchanged = (id: string) =>
      base && hasOwn(base, id) && hasOwn(stored, id) && (base[id] === stored[id] || JSON.stringify(base[id]) === JSON.stringify(stored[id]));

    // Stale deletes can only apply to the exact record we saw before deleting.
    for (const id of this.removed) {
      if (unchanged(id)) delete notes[id];
      else this.removed.delete(id);
    }
    // Never replace a different saved or unreadable note with a provisional edit.
    // Assign all new ids up front so local children follow their recovered parent.
    for (const id of this.dirty) {
      if (hasOwn(stored, id) && JSON.stringify(current.notes[id]) === JSON.stringify(stored[id])) {
        this.dirty.delete(id);
        continue;
      }
      const exists = hasOwn(stored, id) || (base && hasOwn(base, id));
      if (unreadable.has(id) || (exists && !unchanged(id))) {
        remap.set(id, this.fork(id));
      }
    }
    const mapId = (id: string) => remap.get(id) ?? id;
    for (const id of this.dirty) {
      const note = current.notes[id];
      const parentId = note.parentId === null ? null : mapId(note.parentId);
      // An edit that stays as it is keeps its object, and with it the caches keyed by it.
      notes[mapId(id)] = remap.has(id) || parentId !== note.parentId
        ? { ...note, id: mapId(id), parentId, ...(remap.has(id) ? { conflictOf: id } : {}) }
        : note;
    }
    const shown = this.uiDirty || this.base || remap.size ? current : readUi(ui) ?? current;
    this.base = stored;
    this.dirty = new Set([...this.dirty].map(mapId));
    if (candidates) for (const id of this.dirty) candidates.add(id);
    carryIndex(current.notes, notes, candidates);
    reconcileParents(notes, stored, this.dirty);
    const selectedId = shown.selectedId === null ? null : mapId(shown.selectedId);
    this.snap = this.withUi(notes, selectedId, shown.expanded.map(mapId));
    if (remap.size) this.uiDirty = true;
  }

  private loadedTail() {
    this.loaded = !this.recoveryFailed;
    // The close journal follows the merge. Its old revision may already be stored by a tab that
    // replayed it, so it is never reused: a rewritten journal reserves a new one.
    this.pendingRevision = undefined;
    if (this.journaled) this.prepareClose();
    if (this.recoveryFailed) this.scheduleRetry();
    else this.retryCleanup();
    this.writeFailed = false;
    this.schedule();
    this.changed(true);
  }

  private outdated = false;
  /** Changes of sync commits not taken in yet, in the order heard; null when one came without saying what it changed. */
  private heard: NotesChange[] | null = [];
  /** A sync commit changed notes: read them, merging unsaved edits as after StaleWrite. */
  private refresh = (change?: NotesChange) => {
    if (this.heard) {
      if (change) this.heard.push(change);
      else this.heard = null;
    }
    if (this.outdated) return;
    this.outdated = true;
    void (async () => {
      try {
        // Changes heard together are taken in together, in whatever order they came.
        await null;
        // Let a running write settle first, so it cannot restore an older base afterwards.
        if (this.loading || this.flushing) await this.idle();
      } finally {
        // Whatever happened, the next commit is heard: a tab that stays deaf shows old notes for good.
        this.outdated = false;
      }
      const heard = this.heard;
      this.heard = [];
      await this.read(heard);
    })();
  };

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

  storageState = () => !this.base && !this.loaded ? 'unavailable' as const :
    this.recoveryFailed ? 'recovery' as const : 'ready' as const;
  unreadableCount = () => this.damaged.length;
  unreadableData = () => JSON.stringify(this.damaged);
  refreshForBackup = async (): Promise<boolean> => {
    await this.flush();
    if (this.status() !== 'saved') return false;
    // The other tab may have committed notes since this one was last used.
    await this.load();
    return !this.readFailed && this.loaded && !this.damaged.length;
  };
  isFirstLaunch = () => this.firstLaunch;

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

  private pendingBatch(revision = this.revision): WriteBatch {
    const { notes, selectedId, expanded } = this.snap;
    const ids = this.needInit ? Object.keys(notes) : [...this.dirty];
    const batch: WriteBatch = {
      revision,
      put: ids.map((id) => [id, JSON.stringify(notes[id])]),
      remove: [...this.removed],
    };
    if (this.needInit) {
      batch.initialize = true;
      batch.edited = [...this.dirty];
    }
    if (this.uiDirty || this.needInit) batch.ui = JSON.stringify({ selectedId, expanded });
    if (this.needInit || ids.length || this.removed.size) batch.nextRevision = this.pendingRevision ??= newId();
    return batch;
  }

  /** Writes pending changes until none are left or a write fails. */
  private write(): Promise<void> {
    if (this.flushing) return this.flushing;
    // A reload replaces the snapshot a write takes its edits from: write after it.
    if (this.loading) return this.loading.then(() => this.write());
    if (!this.loaded || !this.hasPending()) return Promise.resolve();
    const run = (async () => {
      while (this.loaded && this.hasPending()) {
        const notes = this.snap.notes;
        const changedIds = [...this.dirty];
        const uiWritten = this.uiDirty;
        const init = this.needInit;
        const batch = this.pendingBatch();
        this.pendingRevision = undefined;
        this.inFlight = batch;
        const removedIds = batch.remove;
        this.dirty.clear();
        this.removed.clear();
        this.uiDirty = false;
        this.needInit = false;
        try {
          await this.backend.write(batch);
          this.base = notes;
          this.hold(batch.nextRevision ?? this.revision);
        } catch (error) {
          // Put everything back, unless it changed meanwhile in a way that supersedes it.
          for (const id of changedIds) if (!this.removed.has(id) && hasOwn(this.snap.notes, id)) this.dirty.add(id);
          for (const id of removedIds) if (!hasOwn(this.snap.notes, id)) this.removed.add(id);
          if (uiWritten) this.uiDirty = true;
          if (init) this.needInit = true;
          if (error instanceof StaleWrite) {
            this.inFlight = undefined;
            this.loaded = false;
            await this.read(null, true);
            continue;
          }
          this.writeFailed = true;
          this.scheduleRetry();
          return;
        } finally {
          this.inFlight = undefined;
        }
        this.writeFailed = false;
        this.retryCleanup();
      }
    })();
    this.flushing = run;
    this.changed(false);
    return run.finally(() => {
      this.flushing = null;
      if (this.status() === 'saved') this.clearJournal();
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

  // Close handlers cannot await IndexedDB. Include per-record preimages so a
  // changed notebook revision alone cannot invalidate an unrelated edit.
  prepareClose = (): boolean => {
    if (!this.dirty.size && !this.removed.size && !this.inFlight?.nextRevision && !this.needInit) {
      // No note change left to protect: a journal left from earlier must not be replayed.
      if (this.journaled) this.clearJournal();
      return true;
    }
    if (!this.backend.checkpoint || (!this.loaded && !this.base)) return false;
    const batches: WriteBatch[] = [];
    const earlier = new Map<string, string | null>();
    const capture = (batch: WriteBatch) => {
      if (!batch.nextRevision) return;
      const previous: Array<[string, string | null]> = [];
      for (const id of [...batch.put.map(([id]) => id), ...batch.remove]) {
        const note = this.base?.[id];
        previous.push([id, earlier.has(id) ? earlier.get(id)! : note ? JSON.stringify(note) : null]);
      }
      batches.push({ ...batch, previous });
      for (const [id, value] of batch.put) earlier.set(id, value);
      for (const id of batch.remove) earlier.set(id, null);
    };
    if (this.inFlight) capture(this.inFlight);
    if (this.hasPending()) {
      // Every journal gets a revision of its own: a receipt for an earlier one never covers newer edits.
      this.pendingRevision = newId();
      capture(this.pendingBatch(this.inFlight?.nextRevision));
    }
    const saved = this.backend.checkpoint(batches) === true;
    if (saved) this.journaled = batches.length > 0;
    return saved;
  };

  private clearJournal() {
    this.backend.checkpoint?.([]);
    this.journaled = false;
  }

  flush = async (): Promise<void> => {
    // A closing page may be gone at the first await, for instance during a reload after a sync commit:
    // back up first, synchronously.
    this.prepareClose();
    if (!this.loaded && this.hasPending()) await this.load();
    else if (this.loading) await this.loading;
    this.prepareClose();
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

  importArchive = (json: string): number => {
    const incoming = parseArchive(json);
    const pages = Object.values(incoming.notes).sort(compareNotes);
    if (!pages.length) return 0;
    const ids = new Map(pages.map(n => [n.id, newId()]));
    const notes = { ...this.snap.notes };
    let rootOrder = this.endOrder(null);
    for (const page of pages) {
      const id = ids.get(page.id)!;
      const parentId = page.parentId === null ? null : ids.get(page.parentId)!;
      const conflictOf = page.conflictOf ? ids.get(page.conflictOf) : undefined;
      notes[id] = { ...page, id, parentId, conflictOf, order: parentId ? page.order : rootOrder++ };
      this.lastTrashTime = Math.max(this.lastTrashTime, page.deletedAt ?? 0);
    }
    const selected = incoming.selectedId ?? pages.find(n => n.deletedAt === null)?.id;
    this.commit(notes, ids.values(), {
      expanded: [...this.snap.expanded, ...incoming.expanded.map(id => ids.get(id)!)],
      selectedId: selected ? ids.get(selected)! : this.snap.selectedId,
    });
    return pages.length;
  };

  update = (id: string, patch: NotePatch, base?: Pick<Note, 'title' | 'blocks'>): void => {
    const notes = this.snap.notes;
    if (typeof id !== 'string' || !hasOwn(notes, id) || !isObject(patch)) return;
    const prev = notes[id];
    // A delayed input must never use the revision of a different document.
    if (base && (prev.title !== base.title ||
        (prev.blocks !== base.blocks && JSON.stringify(prev.blocks) !== JSON.stringify(base.blocks)))) {
      const copy = this.fork(id);
      const draft = { ...prev, ...base, ...patch, id: copy, conflictOf: id, deletedAt: null, updatedAt: this.now() };
      this.commit({ ...notes, [copy]: draft }, [copy], { selectedId: copy });
      return;
    }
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
    this.commit(replaceContent(notes, next), [id]);
  };

  select = (id: string | null): void => {
    if (this.snap.selectedId === id || (id !== null && (typeof id !== 'string' || !hasOwn(this.snap.notes, id)))) return;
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
    if (!note || beforeId === id) return;
    if (parentId !== null && (!isId(parentId) || isWithin(this.snap, parentId, id))) return;
    // Where the note is shown. A parent that is not here or is in the trash comes only from Undo, for a note that
    // had it: the note keeps it and is shown at the root meanwhile, like every note whose parent is away.
    const shown = parentId === null || this.live(parentId) ? parentId : null;
    const siblings = children(this.snap, shown).filter((n) => n.id !== id);
    let at = siblings.length;
    if (beforeId !== undefined && beforeId !== null) {
      const i = siblings.findIndex((n) => n.id === beforeId);
      if (i >= 0) at = i;
    }
    // Nothing to do when the note already sits at that place.
    if (parentOf(this.snap, id) === shown && (shown === parentId || note.parentId === parentId)) {
      const current = children(this.snap, shown);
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
      // No room between neighbours: renumber the siblings, one shown here only while its parent is away too: what
      // the person sees must be what they did. It keeps its parent.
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
      shown !== null && !this.snap.expanded.includes(shown) ? [...this.snap.expanded, shown] : undefined;
    this.commit(notes, changed, expanded ? { expanded } : undefined);
  };

  trash = (id: string): void => {
    const note = this.live(id);
    if (!note) return;
    // deletedAt doubles as the restore group, even when two taps share a clock tick.
    const t = Math.max(this.now(), this.lastTrashTime + 1);
    this.lastTrashTime = t;
    const notes = { ...this.snap.notes };
    const ids = [id, ...descendantIds(this.snap, id).filter((x) => notes[x].deletedAt === null)];
    for (const x of ids) notes[x] = { ...notes[x], deletedAt: t };
    let selectedId = this.snap.selectedId;
    if (selectedId !== null && ids.includes(selectedId)) {
      const p = parentOf(this.snap, id);
      selectedId = p !== null && notes[p].deletedAt === null ? p : null;
      if (selectedId === null) {
        selectedId = children(this.snap, null).find((n) => n.id !== id)?.id ?? null;
      }
    }
    this.commit(notes, ids, { selectedId });
  };

  restore = (id: string, undo = false): void => {
    const notes0 = this.snap.notes;
    if (typeof id !== 'string' || !hasOwn(notes0, id) || notes0[id].deletedAt === null) return;
    const note = notes0[id];
    const notes = { ...notes0 };
    const ids = deletionGroup(this.snap, id);
    for (const x of ids) notes[x] = { ...notes[x], deletedAt: null };
    const p = parentOf(this.snap, id);
    if (!undo && note.parentId !== null && hasOwn(notes0, note.parentId) && (p === null || notes0[p].deletedAt !== null)) {
      // The parent is still in the trash: bring the note back at the root. One that is not here may still
      // arrive: the note keeps it and is shown at the root meanwhile. Undo keeps the parent in the trash too.
      notes[id] = { ...notes[id], parentId: null, order: this.endOrder(null) };
    }
    this.commit(notes, ids);
  };

  purge = (id: string): void => {
    const notes0 = this.snap.notes;
    if (typeof id !== 'string' || !hasOwn(notes0, id) || notes0[id].deletedAt === null) return;
    const ids = deletionGroup(this.snap, id);
    const notes = { ...notes0 };
    for (const x of ids) {
      delete notes[x];
      this.dirty.delete(x);
      this.removed.add(x);
    }
    const gone = new Set(ids);
    // Earlier deletion groups stay independent, with valid parent links even in an export. In the order
    // of the tree, not of the records, which a reload may change.
    const detached = Object.values(notes).filter((n) => n.parentId !== null && gone.has(n.parentId)).sort(compareNotes).map((n) => n.id);
    let order = this.endOrder(null);
    for (const id of detached) notes[id] = { ...notes[id], parentId: null, order: order++ };
    const expanded = this.snap.expanded.some((x) => gone.has(x))
      ? this.snap.expanded.filter((x) => !gone.has(x))
      : this.snap.expanded;
    const selectedId = this.snap.selectedId !== null && gone.has(this.snap.selectedId) ? null : this.snap.selectedId;
    this.commit(notes, detached, { selectedId, expanded });
  };

  search = (query: string): Note[] => {
    const q = fold(String(query ?? '')).trim();
    if (!q) return [];
    const terms = q.split(/\s+/);
    const scored: Array<{ note: Note; rank: number }> = [];
    const notes = this.snap.notes;
    const inPath = pathMatcher((note) => {
      const parent = parentOf(this.snap, note.id);
      return parent ? notes[parent] : undefined;
    });
    for (const id in notes) {
      const note = notes[id];
      if (note.deletedAt !== null) continue;
      const h = searchFields(note);
      let inTitle = 0;
      let onPage = 0;
      for (const term of terms) {
        if (h.title.includes(term)) inTitle++;
        else if (!h.body.includes(term)) continue;
        onPage++;
      }
      // Never match a whole subtree just because an ancestor matched.
      if (!onPage) continue;
      const qualified = onPage < terms.length;
      if (qualified && !terms.every((term) => h.title.includes(term) || h.body.includes(term) || inPath(note, term))) continue;
      const rank = qualified ? 5 : h.title.startsWith(q) ? 0 : h.title.includes(q) ? 1 : inTitle === terms.length ? 2 : inTitle ? 3 : 4;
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
