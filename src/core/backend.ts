/** A concurrent writer committed first. Reload before applying local changes. */
export class StaleWrite extends Error {}

/** What a storage backend holds: one record per note, plus one UI record and an "initialized" flag. */
export type Loaded = {
  /** Revision of the notes read in this snapshot. */
  revision?: string;
  /** True once a seed was written; a store never seeds an initialized database again. */
  initialized: boolean;
  recoveryFailed?: boolean;
  unreadableJournals?: Array<[string, string]>;
  /** Raw note records as stored, keyed by note id. Values are normally JSON strings. */
  notes: Array<[string, unknown]>;
  /** Raw UI record (selection and expanded notes), or null. */
  ui: unknown;
};

export type WriteBatch = {
  /** Reject with StaleWrite if another writer has changed the notes since load. */
  revision?: string;
  /** Unique revision assigned when this batch changes notes. */
  nextRevision?: string;
  /** Note records to insert or replace: [id, JSON]. */
  put: Array<[string, string]>;
  /** Note ids to delete. */
  remove: string[];
  /** UI record JSON, when it changed. */
  ui?: string;
  /** Marks the database initialized. */
  initialize?: boolean;
  /** Original records only included in the synchronous close journal. */
  previous?: Array<[string, string | null]>;
  /** During initial seeding only these records are real user edits. */
  edited?: string[];
};

/**
 * Persistence used by the store. `write` must apply a batch atomically or fail without
 * applying it. Both methods may reject; the store keeps working in memory and retries.
 */
export type Backend = {
  /** `recover: false` leaves other tabs' journals alone: their tabs may still be open. */
  load(options?: { recover?: boolean }): Promise<Loaded>;
  /** Also marks every put and removed id as pending, in the same transaction. */
  write(batch: WriteBatch): Promise<void>;
  /** Best-effort synchronous backup when the host may exit before flush resolves. */
  checkpoint?(batches: WriteBatch[]): boolean | void;
  /** Calls back after a sync commit changed notes, here or in another tab. Returns an unsubscribe. */
  watch?(changed: () => void): () => void;
};

/** One consistent read for the sync engine. */
export type SyncRead = {
  revision: string;
  /**
   * Changes with every sync commit and every local note write, and never returns to an earlier value,
   * so neither a second engine nor a later edit can be overwritten by a commit on this read.
   */
  syncRevision: string;
  /** Ids written locally, deletions included, since their mark was last cleared. At most one per id. */
  pending: string[];
  /** Raw records of the pending and the requested notes. A missing id has no record. */
  notes: Array<[string, unknown]>;
  /** Every sync record. Opaque here. */
  records: Array<[string, string]>;
};

export type SyncCommit = {
  /** Both from the SyncRead this commit is based on; StaleWrite when either changed. */
  revision: string;
  syncRevision: string;
  /** Unique. Becomes the sync revision, and the notebook revision when notes change. */
  nextRevision: string;
  /** Notes written here are not marked pending. */
  put?: Array<[string, string]>;
  remove?: string[];
  putRecords?: Array<[string, string]>;
  removeRecords?: string[];
  /** Pending marks to clear. */
  clear?: string[];
};

/** Storage that keeps sync records and pending marks in the same database as the notes. */
export type SyncBackend = Backend & {
  /** `ids`: notes to return besides the pending ones, or 'all'. */
  readSync(ids?: readonly string[] | 'all'): Promise<SyncRead>;
  /** Applies the whole commit atomically or nothing. */
  commitSync(commit: SyncCommit): Promise<void>;
  watch(changed: () => void): () => void;
};

/** Ids whose pending mark a store write sets. */
export const touched = (batch: WriteBatch) => [...batch.put.map(([id]) => id), ...batch.remove];

/**
 * The sync revision a read returns: the last sync commit's, plus a count of local note writes that
 * storage keeps itself. Notebook revisions come from callers, and a replayed journal brings an old
 * one back; the count never repeats.
 */
export const syncToken = (syncRevision: string, localWrites: number) => `${syncRevision}#${localWrites}`;

export const changesNotes = (commit: SyncCommit) => !!(commit.put?.length || commit.remove?.length);

/** Subscriptions to sync commits. */
export function listeners() {
  const set = new Set<() => void>();
  return {
    get size() {
      return set.size;
    },
    add(changed: () => void) {
      const entry = () => changed();
      set.add(entry);
      return () => void set.delete(entry);
    },
    notify() {
      for (const fn of [...set]) {
        try {
          fn();
        } catch (e) {
          setTimeout(() => {
            throw e;
          }, 0);
        }
      }
    },
  };
}

/** A backend kept in memory, for tests and for platforms without storage. */
export function memoryBackend(initial?: Partial<Loaded>): SyncBackend & {
  data: {
    initialized: boolean;
    notes: Map<string, unknown>;
    ui: unknown;
    pending: Set<string>;
    records: Map<string, string>;
  };
  writes: WriteBatch[];
} {
  const data = {
    revision: initial?.revision ?? '',
    syncRevision: '',
    localWrites: 0,
    initialized: initial?.initialized ?? false,
    notes: new Map<string, unknown>(initial?.notes ?? []),
    ui: initial?.ui ?? null,
    // Records written before marks existed count as unsent, like an upgraded database.
    pending: new Set<string>((initial?.notes ?? []).map(([id]) => id)),
    records: new Map<string, string>(),
  };
  const writes: WriteBatch[] = [];
  const watchers = listeners();
  return {
    data,
    writes,
    async load() {
      return { revision: data.revision, initialized: data.initialized, notes: [...data.notes], ui: data.ui };
    },
    async write(batch) {
      if (batch.revision !== undefined && batch.revision !== data.revision) throw new StaleWrite();
      const marks = touched(batch);
      if (marks.length) data.localWrites++;
      if (batch.nextRevision) data.revision = batch.nextRevision;
      writes.push(batch);
      for (const [id, json] of batch.put) data.notes.set(id, json);
      for (const id of batch.remove) data.notes.delete(id);
      for (const id of marks) data.pending.add(id);
      if (batch.ui !== undefined) data.ui = batch.ui;
      if (batch.initialize) data.initialized = true;
    },
    async readSync(ids = []) {
      const pending = [...data.pending];
      const wanted = ids === 'all' ? data.notes.keys() : new Set([...pending, ...ids]);
      const notes: Array<[string, unknown]> = [];
      for (const id of wanted) if (data.notes.has(id)) notes.push([id, data.notes.get(id)]);
      return { revision: data.revision, syncRevision: syncToken(data.syncRevision, data.localWrites), pending, notes, records: [...data.records] };
    },
    async commitSync(commit) {
      if (commit.revision !== data.revision || commit.syncRevision !== syncToken(data.syncRevision, data.localWrites)) throw new StaleWrite();
      for (const [id, json] of commit.put ?? []) data.notes.set(id, json);
      for (const id of commit.remove ?? []) data.notes.delete(id);
      for (const [key, value] of commit.putRecords ?? []) data.records.set(key, value);
      for (const key of commit.removeRecords ?? []) data.records.delete(key);
      for (const id of commit.clear ?? []) data.pending.delete(id);
      data.syncRevision = commit.nextRevision;
      if (changesNotes(commit)) {
        data.revision = commit.nextRevision;
        watchers.notify();
      }
    },
    watch: watchers.add,
  };
}
