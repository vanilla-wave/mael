// Runs the sync engine inside a page of the built web app, on the app's own IndexedDB, against a
// cloud the test keeps in Node. Bundled by sync.ui.test.mjs; the app itself is not wired to it.
import { indexedDbBackend } from '../../src/core/storage';
import { SyncEngine } from '../../src/sync/engine';
import type { CloudProvider } from '../../src/sync/provider';

declare const cloudCall: (op: string, args: unknown[]) => Promise<unknown>;

const provider: CloudProvider = {
  changes: (cursor) => cloudCall('changes', [cursor]) as ReturnType<CloudProvider['changes']>,
  read: async (id) => new Uint8Array((await cloudCall('read', [id])) as number[]),
  create: (name, data) => cloudCall('create', [name, Array.from(data)]) as ReturnType<CloudProvider['create']>,
  remove: async (id) => void (await cloudCall('remove', [id])),
};

const engine = new SyncEngine({ backend: indexedDbBackend(), provider, account: 'test:1', interval: 1e9, editDelay: 1e9 });
(globalThis as { mael?: unknown }).mael = {
  connect: () => engine.connect(),
  sync: () => engine.sync(),
  status: () => engine.status(),
};
