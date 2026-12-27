// Web storage: IndexedDB. React Native resolves storage.native.ts instead.
import { recoverEdits } from './recovery';
import { StaleWrite, type Backend, type Loaded, type WriteBatch } from './backend';

const DB_NAME = 'listy';
const DB_VERSION = 1;
const NOTES = 'notes';
const META = 'meta';
const UI_KEY = 'ui';
const INIT_KEY = 'initialized';
const REVISION_KEY = 'revision';

function request<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('IndexedDB request failed'));
  });
}

function done(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed'));
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'));
  });
}

export function indexedDbBackend(name: string = DB_NAME, factory?: IDBFactory): Backend {
  let db: Promise<IDBDatabase> | null = null;

  function open(): Promise<IDBDatabase> {
    if (db) return db;
    const idb = factory ?? (globalThis as { indexedDB?: IDBFactory }).indexedDB;
    if (!idb) return Promise.reject(new Error('IndexedDB is not available'));
    const opening = new Promise<IDBDatabase>((resolve, reject) => {
      let settled = false;
      // A database written by a newer app version fails with VersionError and is left untouched.
      const req = idb.open(name, DB_VERSION);
      req.onupgradeneeded = () => {
        const d = req.result;
        if (!d.objectStoreNames.contains(NOTES)) d.createObjectStore(NOTES);
        if (!d.objectStoreNames.contains(META)) d.createObjectStore(META);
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
    for (const id of keys) {
      try {
        const raw = journal.getItem(id);
        if (!raw) continue;
        let batches: WriteBatch[];
        try {
          batches = JSON.parse(raw);
          if (!Array.isArray(batches) || !batches.length || batches.some(b =>
            typeof b?.revision !== 'string' || typeof b.nextRevision !== 'string' ||
            !Array.isArray(b.put) || !Array.isArray(b.remove))) throw new Error('Invalid journal');
        } catch {
          unreadableJournals.push([id, raw]);
          continue;
        }
        const db = await open();
        const receipt = await request(db.transaction(META).objectStore(META).get(id));
        const applied = batches.findLastIndex(b => b.nextRevision === receipt || b.nextRevision === data.revision);
        if (applied < batches.length - 1) {
          let recovered: WriteBatch;
          try {
            recovered = recoverEdits(batches.slice(applied + 1), data);
          } catch {
            // Preserve invalid input for manual recovery, without blocking
            // writes to the database when the remaining records are sound.
            unreadableJournals.push([id, raw]);
            continue;
          }
          await write(recovered, id);
        }
        data = await read();
        if (journal.getItem(id) === raw) journal.removeItem(id);
      } catch {
        // Leave this journal intact, including when another tab won the race.
        // Still show the notebook successfully read before the failed replay.
        failed = true;
      }
    }
    return { ...data, recoveryFailed: failed, unreadableJournals };
  }

  async function write(batch: WriteBatch, replayKey?: string): Promise<void> {
    const d = await open();
    const tx = d.transaction([NOTES, META], 'readwrite');
    const notes = tx.objectStore(NOTES);
    const meta = tx.objectStore(META);
    let stale = false;
    const check = meta.get(REVISION_KEY);
    check.onsuccess = () => {
      // Stay inside the transaction callback, including on WebKit.
      if (batch.revision !== undefined && batch.revision !== (check.result ?? '')) {
        stale = true;
        return;
      }
      for (const [id, json] of batch.put) notes.put(json, id);
      for (const id of batch.remove) notes.delete(id);
      if (batch.ui !== undefined) meta.put(batch.ui, UI_KEY);
      if (batch.initialize) meta.put(true, INIT_KEY);
      if (batch.nextRevision) {
        meta.put(batch.nextRevision, REVISION_KEY);
        // Keep one receipt per journal, atomically with its contents. This
        // prevents a second replay after a crash between commit and cleanup.
        if (replayKey || backedUp) meta.put(batch.nextRevision, replayKey ?? key);
      }
    };
    await done(tx);
    if (stale) throw new StaleWrite();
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

  return {
    checkpoint,
    write,
    async load() {
      // A failed read must leave storage untouched, even when a journal exists.
      const data = await read();
      return recover(data);
    },
  };
}

export function createBackend(): Backend {
  return indexedDbBackend();
}
