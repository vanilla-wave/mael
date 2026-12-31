import type { Snapshot, Store } from './types';
import { openStoreWith, type StoreOptions } from './store';
import { createBackend } from './storage';

export type { Block, BlockType, Note, NotePatch, SaveStatus, Snapshot, Store } from './types';
export type { Backend, Loaded, SyncBackend, SyncCommit, SyncRead, WriteBatch } from './backend';
export { StaleWrite } from './backend';
export type { StoreOptions } from './store';
export { memoryBackend } from './backend';
export { openStoreWith, newId, readNote } from './store';
export { isId, validBlock } from './archive';
export { navigationKey, ancestors, children, descendantIds, favorites, isWithin, parentOf, trashed } from './tree';

/**
 * Opens the notebook on this device's storage: IndexedDB on the web, SQLite (expo-sqlite) on
 * iOS and Android. `seed` is used only when the storage is empty and was never initialized.
 * Never rejects; when storage cannot be read the store runs in memory, status() is 'error' and
 * nothing is written until a load succeeds.
 */
export function openStore(seed: Snapshot, options?: StoreOptions): Promise<Store> {
  let backend;
  try {
    backend = createBackend();
  } catch (e) {
    backend = {
      load: () => Promise.reject(e),
      write: () => Promise.reject(e),
    };
  }
  return openStoreWith(seed, backend, options);
}
