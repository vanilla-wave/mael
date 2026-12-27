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
  load(): Promise<Loaded>;
  write(batch: WriteBatch): Promise<void>;
  /** Best-effort synchronous backup when the host may exit before flush resolves. */
  checkpoint?(batches: WriteBatch[]): boolean | void;
};

/** A backend kept in memory, for tests and for platforms without storage. */
export function memoryBackend(initial?: Partial<Loaded>): Backend & {
  data: { initialized: boolean; notes: Map<string, unknown>; ui: unknown };
  writes: WriteBatch[];
} {
  const data = {
    revision: initial?.revision ?? '',
    initialized: initial?.initialized ?? false,
    notes: new Map<string, unknown>(initial?.notes ?? []),
    ui: initial?.ui ?? null,
  };
  const writes: WriteBatch[] = [];
  return {
    data,
    writes,
    async load() {
      return { revision: data.revision, initialized: data.initialized, notes: [...data.notes], ui: data.ui };
    },
    async write(batch) {
      if (batch.revision !== undefined && batch.revision !== data.revision) throw new StaleWrite();
      if (batch.nextRevision) data.revision = batch.nextRevision;
      writes.push(batch);
      for (const [id, json] of batch.put) data.notes.set(id, json);
      for (const id of batch.remove) data.notes.delete(id);
      if (batch.ui !== undefined) data.ui = batch.ui;
      if (batch.initialize) data.initialized = true;
    },
  };
}
