// Web storage: IndexedDB. React Native resolves storage.native.ts instead.
import type { Backend, Loaded, WriteBatch } from './backend';

const DB_NAME = 'listy';
const DB_VERSION = 1;
const NOTES = 'notes';
const META = 'meta';
const UI_KEY = 'ui';
const INIT_KEY = 'initialized';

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

  return {
    async load(): Promise<Loaded> {
      const d = await open();
      const tx = d.transaction([NOTES, META], 'readonly');
      const notesStore = tx.objectStore(NOTES);
      const meta = tx.objectStore(META);
      const [keys, values, ui, init] = await Promise.all([
        request(notesStore.getAllKeys()),
        request(notesStore.getAll()),
        request(meta.get(UI_KEY)),
        request(meta.get(INIT_KEY)),
      ]);
      await done(tx);
      const notes: Array<[string, unknown]> = [];
      for (let i = 0; i < keys.length; i++) notes.push([String(keys[i]), values[i]]);
      return { initialized: init === true, notes, ui: ui ?? null };
    },

    async write(batch: WriteBatch): Promise<void> {
      const d = await open();
      const tx = d.transaction([NOTES, META], 'readwrite');
      const finished = done(tx);
      const notesStore = tx.objectStore(NOTES);
      const meta = tx.objectStore(META);
      for (const [id, json] of batch.put) notesStore.put(json, id);
      for (const id of batch.remove) notesStore.delete(id);
      if (batch.ui !== undefined) meta.put(batch.ui, UI_KEY);
      if (batch.initialize) meta.put(true, INIT_KEY);
      await finished;
    },
  };
}

export function createBackend(): Backend {
  return indexedDbBackend();
}
