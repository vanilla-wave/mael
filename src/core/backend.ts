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
 * What a sync commit did to the notes, as storage announces it: the notebook revision it was made on,
 * the one it made, and the ids it put and removed.
 */
export type NotesChange = { revision: string; nextRevision: string; put: string[]; remove: string[] };

/** Some notes, read together with the notebook revision they belong to. */
export type LoadedNotes = {
  revision: string;
  /** Raw records of the ids asked for, each once. A missing id has no record. */
  notes: Array<[string, unknown]>;
  /** Storage holds something only `load` takes in, such as the journal of a tab closed meanwhile: load everything. */
  stale?: boolean;
};

/**
 * Persistence used by the store. `write` must apply a batch atomically or fail without
 * applying it. Every method may reject; the store keeps working in memory and retries.
 */
export type Backend = {
  load(): Promise<Loaded>;
  /** Reads only these notes, in one read. No journal is replayed. */
  loadNotes?(ids: readonly string[]): Promise<LoadedNotes>;
  /**
   * Also marks every put and removed id as pending, in the same transaction. A batch that puts or removes
   * notes names a `nextRevision`: stores take in sync commits only while the revision changes with every note write.
   */
  write(batch: WriteBatch): Promise<void>;
  /** Best-effort synchronous backup when the host may exit before flush resolves. */
  checkpoint?(batches: WriteBatch[]): boolean | void;
  /**
   * Calls back after a sync commit changed notes, here or in another tab, with what it changed. Without
   * a change (another tab of an older version, a replayed journal) anything may have changed.
   * Returns an unsubscribe.
   */
  watch?(changed: (change?: NotesChange) => void): () => void;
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
  /** The ids the last local writes marked, oldest first, as storage logs them (see WriteLog); null: a write of many. */
  recent: Array<string[] | null>;
  /** Where local writes and sync commits stand at this read: the `since` of a later one. Opaque. */
  written: string;
  /**
   * With `since`, when the log covers every local write since then: the ids those writes marked, still pending,
   * as no sync commit was made since. `pending` then holds these alone: the others are the earlier read's.
   * Otherwise absent, and the read is one without `since`.
   */
  changed?: string[];
  /** Raw records of the pending (with `changed`: of those) and the requested notes. A missing id has no record. */
  notes: Array<[string, unknown]>;
  /** The sync records asked for (see SyncQuery), by default every one. Opaque here. */
  records: Array<[string, string]>;
  /** The keys of the sync records asked for without their values. */
  keys: string[];
};

/**
 * What a sync read returns besides the revisions and the pending ids. A pattern is a record key, or a
 * prefix followed by '*' ('*' alone: every record). A backend may return more than was asked for, and a
 * record that patterns overlap on more than once.
 */
export type SyncQuery = {
  /** Records returned with their values. Default: every one. */
  records?: readonly string[];
  /** Records of which only the keys are returned, in `keys`. */
  keys?: readonly string[];
  /** False: the notes of the pending ids are not returned, only their ids. Default: true. */
  pendingNotes?: boolean;
  /** The `written` of an earlier read: see SyncRead.changed. */
  since?: string;
};

/**
 * The last local writes, oldest first: each its number (the count of local writes it made, see syncToken) and
 * the ids it marked, or null when it marked more than LOG_IDS. Kept in the same transaction as the write it
 * logs, at most LOG_WRITES of them. A version before this one counts its writes and logs none.
 */
export type WriteLog = Array<[number, string[] | null]>;
export const LOG_WRITES = 32;
export const LOG_IDS = 64;

/** A stored log as it is, or none when it is not one (absent, cleared, broken). */
export function readLog(raw: unknown): WriteLog {
  let log = raw;
  if (typeof raw === 'string') {
    try {
      log = JSON.parse(raw);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(log)) return [];
  const ok = (e: unknown): e is [number, string[] | null] => Array.isArray(e) && e.length === 2 && Number.isSafeInteger(e[0]) &&
    (e[1] === null || (Array.isArray(e[1]) && e[1].every((id: unknown) => typeof id === 'string')));
  return log.every(ok) ? log : [];
}

/** The log after write `number`, which marked `marks`. */
export const logged = (raw: unknown, number: number, marks: string[]): WriteLog =>
  [...readLog(raw), [number, marks.length <= LOG_IDS ? marks : null] as [number, string[] | null]].slice(-LOG_WRITES);

export const writtenToken = (sync: string, writes: number) => JSON.stringify([sync, writes]);

/**
 * The rule of SyncQuery.since: the ids the local writes since `since` marked, when the log holds every one of
 * them and no sync commit was made since (a sync commit puts notes and clears marks, and logs nothing); null
 * otherwise, and then everything counts as written since. A write of many pages, a write of a version before
 * this one, a write past this storage, or a log that is lost leaves a gap.
 */
export function writtenSince(since: string | undefined, sync: string, writes: number, log: WriteLog): string[] | null {
  if (since === undefined) return null;
  let p: unknown;
  try {
    p = JSON.parse(since);
  } catch {
    return null;
  }
  if (!Array.isArray(p) || p.length !== 2 || p[0] !== sync || !Number.isSafeInteger(p[1]) || p[1] > writes) return null;
  const from = p[1] as number;
  const byNumber = new Map(log);
  const ids = new Set<string>();
  for (let n = from + 1; n <= writes; n++) {
    const marked = byNumber.get(n);
    if (!marked) return null;
    for (const id of marked) ids.add(id);
  }
  return [...ids];
}

/** Whether `key` matches a pattern of a SyncQuery. */
export const matches = (pattern: string, key: string) => (pattern.endsWith('*') ? key.startsWith(pattern.slice(0, -1)) : key === pattern);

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

/**
 * A write to storage that the engine of this tab did not make. 'saved': a note write of this tab
 * (a save, or a journal it replayed) is stored. 'edited': another tab wrote notes. 'synced': another
 * tab made a sync commit, with or without notes: an exchange, connecting or disconnecting.
 * 'wake' and 'sync', which are no writes: another tab came to the front, or the person asked it to
 * exchange now (see nudge()).
 */
export type Written = 'saved' | 'edited' | 'synced' | 'wake' | 'sync';

/** Storage that keeps sync records and pending marks in the same database as the notes. */
export type SyncBackend = Backend & {
  /** `ids`: notes to return besides the pending ones, or 'all'. `query`: which records, and whether the pending notes. */
  readSync(ids?: readonly string[] | 'all', query?: SyncQuery): Promise<SyncRead>;
  /** Applies the whole commit atomically or nothing. */
  commitSync(commit: SyncCommit): Promise<void>;
  loadNotes(ids: readonly string[]): Promise<LoadedNotes>;
  watch(changed: (change?: NotesChange) => void): () => void;
  /**
   * Calls back once per write the engine of this tab did not make; never for this tab's sync commits,
   * so an engine that answers with a look hears no echo. Stores do not listen: a write of another tab
   * reaches a store as StaleWrite, and a sync commit that changed notes through watch. Returns an unsubscribe.
   */
  written(listener: (what: Written) => void): () => void;
  /** Tells the other tabs' engines to wake, or to exchange now: the tab that holds the lock does. Writes nothing. */
  nudge(what: 'wake' | 'sync'): void;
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

/** What a commit that changes notes announces. */
export const notesChange = (commit: SyncCommit): NotesChange => ({
  revision: commit.revision,
  nextRevision: commit.nextRevision,
  put: (commit.put ?? []).map(([id]) => id),
  remove: [...(commit.remove ?? [])],
});

const strings = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string');

/** A change heard from another tab, or undefined when the message does not say one (an older version's). */
export function readChange(data: unknown): NotesChange | undefined {
  const c = data as Partial<NotesChange> | null;
  if (typeof c !== 'object' || c === null || typeof c.revision !== 'string' || typeof c.nextRevision !== 'string' ||
    !strings(c.put) || !strings(c.remove)) return undefined;
  return { revision: c.revision, nextRevision: c.nextRevision, put: c.put, remove: c.remove };
}

/** Subscriptions to sync commits, or to writes. */
export function listeners<T extends unknown[] = []>() {
  const set = new Set<(...args: T) => void>();
  return {
    get size() {
      return set.size;
    },
    add(changed: (...args: T) => void) {
      const entry = (...args: T) => changed(...args);
      set.add(entry);
      return () => void set.delete(entry);
    },
    notify(...args: T) {
      for (const fn of [...set]) {
        try {
          fn(...args);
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
    log: WriteLog;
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
    log: [] as WriteLog,
    records: new Map<string, string>(),
  };
  const writes: WriteBatch[] = [];
  const watchers = listeners<[NotesChange?]>();
  const written = listeners<[Written]>();
  return {
    data,
    writes,
    async load() {
      return { revision: data.revision, initialized: data.initialized, notes: [...data.notes], ui: data.ui };
    },
    async loadNotes(ids) {
      const notes: Array<[string, unknown]> = [];
      for (const id of new Set(ids)) if (data.notes.has(id)) notes.push([id, data.notes.get(id)]);
      return { revision: data.revision, notes };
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
      if (marks.length) data.log = logged(data.log, data.localWrites, marks);
      if (batch.ui !== undefined) data.ui = batch.ui;
      if (batch.initialize) data.initialized = true;
      if (marks.length) written.notify('saved');
    },
    async readSync(ids = [], query = {}) {
      const changed = writtenSince(query.since, data.syncRevision, data.localWrites, data.log)?.filter((id) => data.pending.has(id));
      const pending = changed ?? [...data.pending];
      const wanted = ids === 'all' ? data.notes.keys() : new Set([...(query.pendingNotes === false ? [] : pending), ...ids]);
      const notes: Array<[string, unknown]> = [];
      for (const id of wanted) if (data.notes.has(id)) notes.push([id, data.notes.get(id)]);
      const asked = (patterns: readonly string[] | undefined, key: string) => !patterns || patterns.some((p) => matches(p, key));
      const records = [...data.records].filter(([key]) => asked(query.records, key));
      const keys = query.keys ? [...data.records.keys()].filter((key) => asked(query.keys, key)) : [];
      return {
        revision: data.revision, syncRevision: syncToken(data.syncRevision, data.localWrites), pending, recent: data.log.map(([, marked]) => marked),
        written: writtenToken(data.syncRevision, data.localWrites),
        ...(changed ? { changed } : {}), notes, records, keys,
      };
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
        watchers.notify(notesChange(commit));
      }
    },
    watch: watchers.add,
    written: written.add,
    nudge() {},
  };
}
