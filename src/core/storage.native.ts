// Native storage (iOS, Android): expo-sqlite. Metro picks this file over storage.ts on native.
import * as SQLite from 'expo-sqlite';
import type { Backend, Loaded, WriteBatch } from './backend';

const DB_FILE = 'listy.db';
const SCHEMA_VERSION = 1;
const UI_KEY = 'ui';
const INIT_KEY = 'initialized';

type Row = { id: string; data: string };
type MetaRow = { key: string; value: string };

export function sqliteBackend(file: string = DB_FILE): Backend {
  let db: Promise<SQLite.SQLiteDatabase> | null = null;

  async function setup(): Promise<SQLite.SQLiteDatabase> {
    const d = await SQLite.openDatabaseAsync(file);
    const row = await d.getFirstAsync<{ user_version: number }>('PRAGMA user_version');
    const version = row?.user_version ?? 0;
    if (version > SCHEMA_VERSION) {
      // Written by a newer app version: never touch it.
      await d.closeAsync().catch(() => {});
      throw new Error(`Database schema ${version} is newer than ${SCHEMA_VERSION}`);
    }
    await d.execAsync(
      `PRAGMA journal_mode = WAL;
       CREATE TABLE IF NOT EXISTS notes (id TEXT PRIMARY KEY NOT NULL, data TEXT NOT NULL);
       CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL);
       PRAGMA user_version = ${SCHEMA_VERSION};`,
    );
    return d;
  }

  function open(): Promise<SQLite.SQLiteDatabase> {
    if (!db) {
      const opening = setup();
      db = opening;
      opening.catch(() => {
        if (db === opening) db = null;
      });
    }
    return db;
  }

  return {
    async load(): Promise<Loaded> {
      const d = await open();
      const rows = await d.getAllAsync<Row>('SELECT id, data FROM notes');
      const meta = await d.getAllAsync<MetaRow>('SELECT key, value FROM meta');
      let ui: unknown = null;
      let initialized = false;
      for (const m of meta) {
        if (m.key === UI_KEY) ui = m.value;
        if (m.key === INIT_KEY) initialized = m.value === 'true';
      }
      return { initialized, notes: rows.map((r) => [r.id, r.data]), ui };
    },

    async write(batch: WriteBatch): Promise<void> {
      const d = await open();
      await d.withExclusiveTransactionAsync(async (tx) => {
        if (batch.put.length) {
          const put = await tx.prepareAsync('INSERT OR REPLACE INTO notes (id, data) VALUES (?, ?)');
          try {
            for (const [id, json] of batch.put) await put.executeAsync(id, json);
          } finally {
            await put.finalizeAsync();
          }
        }
        for (const id of batch.remove) await tx.runAsync('DELETE FROM notes WHERE id = ?', id);
        if (batch.ui !== undefined) {
          await tx.runAsync('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)', UI_KEY, batch.ui);
        }
        if (batch.initialize) {
          await tx.runAsync('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)', INIT_KEY, 'true');
        }
      });
    },
  };
}

export function createBackend(): Backend {
  return sqliteBackend();
}
