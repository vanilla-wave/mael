/** What a storage backend holds: one record per note, plus one UI record and an "initialized" flag. */
export type Loaded = {
  /** True once a seed was written; a store never seeds an initialized database again. */
  initialized: boolean;
  /** Raw note records as stored, keyed by note id. Values are normally JSON strings. */
  notes: Array<[string, unknown]>;
  /** Raw UI record (selection and expanded notes), or null. */
  ui: unknown;
};

export type WriteBatch = {
  /** Note records to insert or replace: [id, JSON]. */
  put: Array<[string, string]>;
  /** Note ids to delete. */
  remove: string[];
  /** UI record JSON, when it changed. */
  ui?: string;
  /** Marks the database initialized. */
  initialize?: boolean;
};

/**
 * Persistence used by the store. `write` must apply a batch atomically or fail without
 * applying it. Both methods may reject; the store keeps working in memory and retries.
 */
export type Backend = {
  load(): Promise<Loaded>;
  write(batch: WriteBatch): Promise<void>;
};

/** A backend kept in memory, for tests and for platforms without storage. */
export function memoryBackend(initial?: Partial<Loaded>): Backend & {
  data: { initialized: boolean; notes: Map<string, unknown>; ui: unknown };
  writes: WriteBatch[];
} {
  const data = {
    initialized: initial?.initialized ?? false,
    notes: new Map<string, unknown>(initial?.notes ?? []),
    ui: initial?.ui ?? null,
  };
  const writes: WriteBatch[] = [];
  return {
    data,
    writes,
    async load() {
      return { initialized: data.initialized, notes: [...data.notes], ui: data.ui };
    },
    async write(batch) {
      writes.push(batch);
      for (const [id, json] of batch.put) data.notes.set(id, json);
      for (const id of batch.remove) data.notes.delete(id);
      if (batch.ui !== undefined) data.ui = batch.ui;
      if (batch.initialize) data.initialized = true;
    },
  };
}
