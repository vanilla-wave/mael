// Web storage: IndexedDB. React Native resolves storage.native.ts instead.
import { recoverEdits } from './recovery';
import {
  StaleWrite, changesNotes, listeners, logged, notesChange, readChange, readLog, syncToken, touched, writtenSince, writtenToken, type Loaded,
  type LoadedNotes, type NotesChange, type SyncBackend, type SyncQuery, type SyncRead, type WriteBatch, type Written,
} from './backend';

const DB_NAME = 'listy';
// 2: pending marks and sync records. Version 1 code refuses it with VersionError.
const DB_VERSION = 2;
const NOTES = 'notes';
const META = 'meta';
const PENDING = 'pending';
const SYNC = 'sync';
const UI_KEY = 'ui';
const INIT_KEY = 'initialized';
const REVISION_KEY = 'revision';
const SYNC_REVISION_KEY = 'syncRevision';
const LOCAL_WRITES_KEY = 'localWrites';
// The last local writes and what they marked (see WriteLog); older versions leave it alone.
const LOG_KEY = 'writeLog';

function request<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('IndexedDB request failed'));
  });
}

/** Names a journal's exact contents. */
function fingerprint(text: string): string {
  let hash = 5381;
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash, 33) ^ text.charCodeAt(i);
  return `${(hash >>> 0).toString(36)}.${text.length}`;
}

/** The first key after every key that starts with `prefix`, in IndexedDB's order of strings (by UTF-16 code units); null: none. */
function after(prefix: string): string | null {
  for (let i = prefix.length - 1; i >= 0; i--) {
    const unit = prefix.charCodeAt(i);
    if (unit < 0xffff) return prefix.slice(0, i) + String.fromCharCode(unit + 1);
  }
  return null;
}

/** Records read at a time from a range: each part arrives in a callback of its own, so none holds the page long. */
const PART = 200;

/**
 * Reads the records of `store` that `pattern` (see SyncQuery) matches, inside the transaction: into `values`
 * as [key, value], or only their keys into `keys`.
 */
function select(store: IDBObjectStore, range: typeof IDBKeyRange | undefined, pattern: string, values: Array<[string, unknown]> | null, keys?: string[]) {
  if (!pattern.endsWith('*')) {
    const found = values ? store.get(pattern) : store.getKey(pattern);
    found.onsuccess = () => {
      if (found.result === undefined) return;
      if (values) values.push([pattern, found.result]);
      else keys!.push(pattern);
    };
    return;
  }
  const prefix = pattern.slice(0, -1);
  const end = after(prefix);
  const part = (from: string, open: boolean) => {
    // Without IDBKeyRange (only a test's IndexedDB lacks it) the whole store is read at once, and filtered.
    const within = !range ? undefined : end === null ? range.lowerBound(from, open) : range.bound(from, end, open, true);
    const found = store.getAllKeys(within, range ? PART : undefined);
    const got = values && store.getAll(within, range ? PART : undefined);
    (got ?? found).onsuccess = () => {
      const list = found.result;
      for (let i = 0; i < list.length; i++) {
        const key = String(list[i]);
        if (range || key.startsWith(prefix)) {
          if (values) values.push([key, got!.result[i]]);
          else keys!.push(key);
        }
      }
      if (range && list.length === PART) part(String(list[list.length - 1]), true);
    };
  };
  part(prefix, false);
}

function done(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed'));
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'));
  });
}

/** `keyRange`: IDBKeyRange of the same implementation as `factory`, for reads of a range of records. */
export function indexedDbBackend(
  name: string = DB_NAME, factory?: IDBFactory, keyRange: typeof IDBKeyRange | undefined = (globalThis as { IDBKeyRange?: typeof IDBKeyRange }).IDBKeyRange,
): SyncBackend & { close(): void } {
  let db: Promise<IDBDatabase> | null = null;

  function open(): Promise<IDBDatabase> {
    if (db) return db;
    const idb = factory ?? (globalThis as { indexedDB?: IDBFactory }).indexedDB;
    if (!idb) return Promise.reject(new Error('IndexedDB is not available'));
    const opening = new Promise<IDBDatabase>((resolve, reject) => {
      let settled = false;
      // A database written by a newer app version fails with VersionError and is left untouched.
      const req = idb.open(name, DB_VERSION);
      // Runs in one versionchange transaction: an interrupted upgrade leaves version 1 as it was.
      req.onupgradeneeded = () => {
        const d = req.result;
        if (!d.objectStoreNames.contains(NOTES)) d.createObjectStore(NOTES);
        if (!d.objectStoreNames.contains(META)) d.createObjectStore(META);
        if (!d.objectStoreNames.contains(SYNC)) d.createObjectStore(SYNC);
        if (!d.objectStoreNames.contains(PENDING)) {
          // Nothing written before marks existed was ever sent, unreadable records included.
          const pending = d.createObjectStore(PENDING);
          const keys = req.transaction!.objectStore(NOTES).getAllKeys();
          keys.onsuccess = () => {
            for (const id of keys.result) pending.put(true, id);
          };
        }
      };
      req.onsuccess = () => {
        const d = req.result;
        if (settled) {
          d.close();
          return;
        }
        settled = true;
        const forget = () => {
          if (db === opening) db = null;
        };
        d.onversionchange = () => {
          d.close();
          forget();
        };
        d.onclose = forget;
        resolve(d);
      };
      req.onerror = () => {
        settled = true;
        reject(req.error ?? new Error('IndexedDB open failed'));
      };
      req.onblocked = () => {
        settled = true;
        reject(new Error('IndexedDB open blocked by another tab'));
      };
    });
    db = opening;
    opening.catch(() => {
      if (db === opening) db = null;
    });
    return opening;
  }

  // One temporary journal per tab. A completed transaction changes the revision,
  // making a journal left behind by a closed page safe to replay exactly once.
  const prefix = name + ':pending:';
  const key = prefix + Math.random().toString(36).slice(2);
  let journal: Storage | undefined;
  try {
    journal = globalThis.window?.localStorage;
  } catch {
    // Storage can be disabled independently of IndexedDB.
  }

  // Each tab holds a Web Lock named after its journal while it lives. A journal whose lock can be taken
  // belongs to a closed tab; taking it also makes exactly one tab replay that journal.
  // Without Web Locks a journal is replayed as before, even when its tab may still be open.
  const locks = (globalThis as { navigator?: { locks?: LockManager } }).navigator?.locks;
  let release: (() => void) | undefined;
  if (journal && locks) {
    locks.request(key, () => new Promise<void>((resolve) => (release = resolve))).catch(() => {});
  }

  let backedUp = false;
  function checkpoint(batches: WriteBatch[]): boolean {
    if (!journal) return false;
    try {
      if (batches.length) journal.setItem(key, JSON.stringify(batches));
      else if (backedUp) journal.removeItem(key);
      backedUp = batches.length > 0;
      return true;
    } catch {
      // The close handler must know whether an unsaved edit is protected.
      return false;
    }
  }

  /** Journals of other tabs the last full read could not read, with what they held then. */
  let unreadable = new Map<string, string>();
  /**
   * Whether journals of other tabs differ from what the last full read found, so that only another full read
   * shows them right: an unreadable one gone, emptied or changed (else its warning would stay), or one that
   * is neither unreadable nor awaited, such as one left by a tab closed since or rewritten after a replay. A
   * journal whose lock this tab awaits is heard of when the lock is freed. Without locks a journal is
   * replayed on every full read, as its tab may have closed any time.
   */
  function unseenJournal(): boolean {
    if (!journal) return false;
    const storage = journal;
    try {
      for (const [id, raw] of unreadable) if (storage.getItem(id) !== raw) return true;
      return Object.keys(storage).some((id) =>
        id.startsWith(prefix) && id !== key && !unreadable.has(id) && !(locks && awaited.has(id)) &&
        // An empty one holds nothing to replay, as in recover().
        !!storage.getItem(id));
    } catch {
      return false;
    }
  }

  const awaited = new Set<string>();
  function awaitLock(id: string) {
    if (!locks || awaited.has(id)) return;
    awaited.add(id);
    locks.request(id, () => {
      awaited.delete(id);
      if (journal?.getItem(id)) watchers.notify();
    }).catch(() => awaited.delete(id));
  }

  async function recover(data: Loaded): Promise<Loaded> {
    if (!journal) return data;
    let keys: string[];
    try {
      keys = Object.keys(journal).filter((id) => id.startsWith(prefix) && id !== key);
    } catch {
      return data;
    }
    let failed = false;
    const unreadableJournals: Array<[string, string]> = [];
    const storage = journal;
    async function replay(id: string): Promise<void> {
      const raw = storage.getItem(id);
      if (!raw) return;
      let batches: WriteBatch[];
      try {
        batches = JSON.parse(raw);
        if (!Array.isArray(batches) || !batches.length || batches.some(b =>
          typeof b?.revision !== 'string' || typeof b.nextRevision !== 'string' ||
          !Array.isArray(b.put) || !Array.isArray(b.remove))) throw new Error('Invalid journal');
      } catch {
        unreadableJournals.push([id, raw]);
        return;
      }
      const db = await open();
      const receipt = await request(db.transaction(META).objectStore(META).get(id));
      // A replay's receipt names the exact journal it replayed. Revisions can't: a tab, version 1 at least,
      // may reuse one for newer edits after its journal was replayed, and those must be replayed too.
      const replayed = 'replayed:' + fingerprint(raw);
      if (receipt === replayed) {
        if (storage.getItem(id) === raw) storage.removeItem(id);
        return;
      }
      const applied = batches.findLastIndex(b => b.nextRevision === receipt || b.nextRevision === data.revision);
      if (applied < batches.length - 1) {
        let recovered: WriteBatch;
        try {
          recovered = recoverEdits(batches.slice(applied + 1), data);
        } catch {
          // Preserve invalid input for manual recovery, without blocking
          // writes to the database when the remaining records are sound.
          unreadableJournals.push([id, raw]);
          return;
        }
        await write(recovered, { key: id, receipt: replayed });
        // A tab that found this journal locked by us shows the recovered edits too.
        announce(recovered.nextRevision!);
      }
      data = await read();
      if (storage.getItem(id) === raw) storage.removeItem(id);
    }
    for (const id of keys) {
      try {
        // A held lock: the tab is open and still saves its own edits, or another tab is replaying the
        // journal. Leave it alone, and reload once the lock is free, in case it is still there then.
        if (locks) await locks.request(id, { ifAvailable: true }, (lock) => lock ? replay(id) : awaitLock(id));
        else await replay(id);
      } catch {
        // Leave this journal intact, including when another tab won the race.
        // Still show the notebook successfully read before the failed replay.
        failed = true;
      }
    }
    // A read that failed leaves what this tab remembers as it was: the next commit finds the same difference.
    if (!failed) unreadable = new Map(unreadableJournals);
    return { ...data, recoveryFailed: failed, unreadableJournals };
  }

  async function write(batch: WriteBatch, replay?: { key: string; receipt: string }): Promise<void> {
    const marks = touched(batch);
    const d = await open();
    const tx = d.transaction([NOTES, META, PENDING], 'readwrite');
    const notes = tx.objectStore(NOTES);
    const meta = tx.objectStore(META);
    const pending = tx.objectStore(PENDING);
    let stale = false;
    const check = meta.get(REVISION_KEY);
    const log = meta.get(LOG_KEY);
    const count = meta.get(LOCAL_WRITES_KEY);
    count.onsuccess = () => {
      // Stay inside the transaction callback, including on WebKit.
      if (batch.revision !== undefined && batch.revision !== (check.result ?? '')) {
        stale = true;
        return;
      }
      for (const [id, json] of batch.put) notes.put(json, id);
      for (const id of batch.remove) notes.delete(id);
      for (const id of marks) pending.put(true, id);
      if (marks.length) {
        const number = (count.result ?? 0) + 1;
        meta.put(number, LOCAL_WRITES_KEY);
        meta.put(logged(log.result, number, marks), LOG_KEY);
      }
      if (batch.ui !== undefined) meta.put(batch.ui, UI_KEY);
      if (batch.initialize) meta.put(true, INIT_KEY);
      if (batch.nextRevision) {
        meta.put(batch.nextRevision, REVISION_KEY);
        // Keep one receipt per journal, atomically with its contents. This
        // prevents a second replay after a crash between commit and cleanup.
        if (replay) meta.put(replay.receipt, replay.key);
        else if (backedUp) meta.put(batch.nextRevision, key);
      }
    };
    await done(tx);
    if (stale) throw new StaleWrite();
    if (!marks.length) return;
    written.notify('saved');
    tell('edited');
  }

  async function read(): Promise<Loaded> {
    const d = await open();
    const tx = d.transaction([NOTES, META], 'readonly');
    const notesStore = tx.objectStore(NOTES);
    const meta = tx.objectStore(META);
    const [keys, values, ui, init, revision] = await Promise.all([
      request(notesStore.getAllKeys()),
      request(notesStore.getAll()),
      request(meta.get(UI_KEY)),
      request(meta.get(INIT_KEY)),
      request(meta.get(REVISION_KEY)),
      done(tx),
    ]);
    const notes: Array<[string, unknown]> = [];
    for (let i = 0; i < keys.length; i++) notes.push([String(keys[i]), values[i]]);
    return { revision: revision ?? '', initialized: init === true, notes, ui: ui ?? null };
  }

  async function readSync(ids: readonly string[] | 'all' = [], query: SyncQuery = {}): Promise<SyncRead> {
    const d = await open();
    const tx = d.transaction([NOTES, META, PENDING, SYNC], 'readonly');
    const notesStore = tx.objectStore(NOTES);
    const meta = tx.objectStore(META);
    const sync = tx.objectStore(SYNC);
    const revision = meta.get(REVISION_KEY);
    const syncRevision = meta.get(SYNC_REVISION_KEY);
    const localWrites = meta.get(LOCAL_WRITES_KEY);
    const log = meta.get(LOG_KEY);
    const records: Array<[string, unknown]> = [];
    const keys: string[] = [];
    for (const pattern of query.records ?? ['*']) select(sync, keyRange, pattern, records);
    for (const pattern of query.keys ?? []) select(sync, keyRange, pattern, null, keys);
    const all: Array<[string, unknown]> | null = ids === 'all' ? [] : null;
    if (all) select(notesStore, keyRange, '*', all);
    const some: Array<[string, IDBRequest]> = [];
    let pending: string[] = [];
    let changed: string[] | undefined;
    const notesOf = (marked: string[]) => {
      if (all) return;
      for (const id of new Set([...(query.pendingNotes === false ? [] : marked), ...ids])) some.push([id, notesStore.get(id)]);
    };
    // Once the log is known: the marks the writes since `since` set, when it holds them all, or every mark. Notes are
    // requested from inside the transaction, as soon as the marks are known.
    log.onsuccess = () => {
      const since = writtenSince(query.since, syncRevision.result ?? '', localWrites.result ?? 0, readLog(log.result));
      if (since) {
        const marked = since.map((id) => [id, tx.objectStore(PENDING).getKey(id)] as const);
        marked[marked.length - 1]?.[1].addEventListener('success', () => {
          changed = pending = marked.filter(([, req]) => req.result !== undefined).map(([id]) => id);
          notesOf(pending);
        });
        if (!marked.length) {
          changed = [];
          notesOf([]);
        }
        return;
      }
      const every = tx.objectStore(PENDING).getAllKeys();
      every.onsuccess = () => {
        pending = every.result.map(String);
        notesOf(pending);
      };
    };
    await done(tx);
    const notes: Array<[string, unknown]> = all
      ?? some.filter(([, req]) => req.result !== undefined).map(([id, req]) => [id, req.result]);
    return {
      revision: revision.result ?? '',
      syncRevision: syncToken(syncRevision.result ?? '', localWrites.result ?? 0),
      pending,
      recent: readLog(log.result).map(([, marked]) => marked),
      written: writtenToken(syncRevision.result ?? '', localWrites.result ?? 0),
      ...(changed ? { changed } : {}),
      notes,
      records: records as Array<[string, string]>,
      keys,
    };
  }

  async function loadNotes(ids: readonly string[]): Promise<LoadedNotes> {
    const d = await open();
    const tx = d.transaction([NOTES, META], 'readonly');
    const notesStore = tx.objectStore(NOTES);
    const revision = tx.objectStore(META).get(REVISION_KEY);
    const reads = [...new Set(ids)].map((id) => [id, notesStore.get(id)] as const);
    await done(tx);
    return {
      revision: revision.result ?? '',
      notes: reads.filter(([, req]) => req.result !== undefined).map(([id, req]) => [id, req.result]),
      stale: unseenJournal(),
    };
  }

  // Other tabs learn about sync commits here, and what they changed. Their own note writes reach a tab
  // as StaleWrite. A message that says no change (an older version's revision) means anything may have changed.
  const watchers = listeners<[NotesChange?]>();
  let channel: BroadcastChannel | null = null;
  function watch(changed: (change?: NotesChange) => void): () => void {
    if (!channel && typeof BroadcastChannel === 'function') {
      channel = new BroadcastChannel(name + ':sync');
      channel.onmessage = (event) => watchers.notify(readChange(event.data));
      (channel as { unref?: () => void }).unref?.();
    }
    const stop = watchers.add(changed);
    return () => {
      stop();
      if (!watchers.size) {
        channel?.close();
        channel = null;
      }
    };
  }

  const commitSync: SyncBackend['commitSync'] = async (commit) => {
    const d = await open();
    const tx = d.transaction([NOTES, META, PENDING, SYNC], 'readwrite');
    const notes = tx.objectStore(NOTES);
    const meta = tx.objectStore(META);
    const pending = tx.objectStore(PENDING);
    const sync = tx.objectStore(SYNC);
    let stale = false;
    const revision = meta.get(REVISION_KEY);
    const syncRevision = meta.get(SYNC_REVISION_KEY);
    const localWrites = meta.get(LOCAL_WRITES_KEY);
    localWrites.onsuccess = () => {
      if (commit.revision !== (revision.result ?? '') ||
        commit.syncRevision !== syncToken(syncRevision.result ?? '', localWrites.result ?? 0)) {
        stale = true;
        return;
      }
      for (const [id, json] of commit.put ?? []) notes.put(json, id);
      for (const id of commit.remove ?? []) notes.delete(id);
      for (const [key, value] of commit.putRecords ?? []) sync.put(value, key);
      for (const key of commit.removeRecords ?? []) sync.delete(key);
      for (const id of commit.clear ?? []) pending.delete(id);
      meta.put(commit.nextRevision, SYNC_REVISION_KEY);
      if (changesNotes(commit)) meta.put(commit.nextRevision, REVISION_KEY);
    };
    await done(tx);
    if (stale) throw new StaleWrite();
    tell('synced');
    if (!changesNotes(commit)) return;
    const change = notesChange(commit);
    watchers.notify(change);
    announce(change);
  };

  // Other tabs' engines learn about every write here, on a channel of its own: stores listen only to
  // the one above, and app versions before this one never hear this one. A tab never hears itself.
  const written = listeners<[Written]>();
  let writes: BroadcastChannel | null = null;
  function listen(listener: (what: Written) => void): () => void {
    if (!writes && typeof BroadcastChannel === 'function') {
      writes = new BroadcastChannel(name + ':writes');
      // Anything else might have moved the binding: a newer version's message counts as a commit.
      writes.onmessage = (event) => written.notify(event.data === 'edited' || event.data === 'wake' || event.data === 'sync' ? event.data : 'synced');
      (writes as { unref?: () => void }).unref?.();
    }
    const stop = written.add(listener);
    return () => {
      stop();
      if (!written.size) {
        writes?.close();
        writes = null;
      }
    };
  }
  function tell(what: Exclude<Written, 'saved'>) {
    try {
      const sender = writes ?? new BroadcastChannel(name + ':writes');
      sender.postMessage(what);
      if (sender !== writes) sender.close();
    } catch {
      // Without BroadcastChannel other tabs' engines see these writes at their next look.
    }
  }

  /** Tells other tabs that notes changed outside their own writes: what changed, or a bare revision when anything may have. */
  function announce(revision: string | NotesChange) {
    try {
      const sender = channel ?? new BroadcastChannel(name + ':sync');
      sender.postMessage(revision);
      if (sender !== channel) sender.close();
    } catch {
      // Without BroadcastChannel other tabs still reload on their next StaleWrite.
    }
  }

  return {
    checkpoint,
    write,
    readSync,
    commitSync,
    loadNotes,
    watch,
    written: listen,
    nudge: (what) => tell(what),
    async load() {
      // A failed read must leave storage untouched, even when a journal exists.
      const data = await read();
      return recover(data);
    },
    /** What closing the tab does to its journal: other tabs may replay it now. For tests. */
    close() {
      release?.();
    },
  };
}

export function createBackend(): SyncBackend {
  return indexedDbBackend();
}
