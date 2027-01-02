// Native storage (iOS, Android): expo-sqlite. Metro picks this file over storage.ts on native.
import * as SQLite from 'expo-sqlite';
import {
  StaleWrite, changesNotes, listeners, logged, notesChange, readLog, syncToken, touched, writtenSince, writtenToken, type Loaded,
  type LoadedNotes, type NotesChange, type SyncBackend, type SyncRead, type WriteBatch, type Written,
} from './backend';

const DB_FILE = 'listy.db';
// 2: pending marks and sync records. Version 1 code refuses it as newer.
const SCHEMA_VERSION = 2;
const UI_KEY = 'ui';
const INIT_KEY = 'initialized';
const REVISION_KEY = 'revision';
const SYNC_REVISION_KEY = 'syncRevision';
const LOCAL_WRITES_KEY = 'localWrites';
// The last local writes and what they marked (see WriteLog), as JSON; older versions leave it alone.
const LOG_KEY = 'writeLog';

type Row = { id: string; data: string };
type MetaRow = { key: string; value: string };
type Transaction = SQLite.SQLiteDatabase;

async function meta(tx: Transaction, key: string): Promise<string> {
  return (await tx.getFirstAsync<MetaRow>('SELECT value FROM meta WHERE key = ?', key))?.value ?? '';
}

const localWrites = async (tx: Transaction) => Number(await meta(tx, LOCAL_WRITES_KEY)) || 0;

/** The first key after every key that starts with `prefix`, in SQLite's order of text (UTF-8 bytes, so code points); null: none. */
function after(prefix: string): string | null {
  const points = [...prefix];
  for (let i = points.length - 1; i >= 0; i--) {
    const point = points[i].codePointAt(0)!;
    if (point < 0x10ffff) return points.slice(0, i).join('') + String.fromCodePoint(point === 0xd7ff ? 0xe000 : point + 1);
  }
  return null;
}

/** Rows read at a time from a range: each part comes in an answer of its own, so none holds the JS thread long. */
const PART = 200;

/** The sync records a pattern (see SyncQuery) matches: a key, or the range of keys a prefix begins, in parts. */
async function records(tx: Transaction, columns: 'key' | 'key, value', pattern: string): Promise<MetaRow[]> {
  if (!pattern.endsWith('*')) return tx.getAllAsync<MetaRow>(`SELECT ${columns} FROM sync WHERE key = ?`, pattern);
  const prefix = pattern.slice(0, -1);
  const end = after(prefix);
  const out: MetaRow[] = [];
  for (let from = prefix, first = true; ; first = false) {
    const part = await tx.getAllAsync<MetaRow>(
      `SELECT ${columns} FROM sync WHERE key ${first ? '>=' : '>'} ?${end === null ? '' : ' AND key < ?'} ORDER BY key LIMIT ${PART}`,
      ...(end === null ? [from] : [from, end]),
    );
    out.push(...part);
    if (part.length < PART) return out;
    from = part[part.length - 1].key;
  }
}

async function each(tx: Transaction, sql: string, rows: SQLite.SQLiteBindValue[][]): Promise<void> {
  if (!rows.length) return;
  const statement = await tx.prepareAsync(sql);
  try {
    for (const row of rows) await statement.executeAsync(...row);
  } finally {
    await statement.finalizeAsync();
  }
}

async function version(d: Transaction): Promise<number> {
  const row = await d.getFirstAsync<{ user_version: number }>('PRAGMA user_version');
  const found = row?.user_version ?? 0;
  // Written by a newer app version: never touch it.
  if (found > SCHEMA_VERSION) throw new Error(`Database schema ${found} is newer than ${SCHEMA_VERSION}`);
  return found;
}

// Per file, so a commit through any backend on a database reaches every store on it.
const watching = new Map<string, ReturnType<typeof listeners<[NotesChange?]>>>();

// expo-sqlite runs each transaction on a new connection with a deferred BEGIN: two at once fail
// with "database is locked" instead of waiting, and a revision read can go stale before the write.
// Every transaction on a file therefore takes its turn here.
const turns = new Map<string, Promise<unknown>>();
function transaction(file: string, d: SQLite.SQLiteDatabase, task: (tx: Transaction) => Promise<void>): Promise<void> {
  const run = (turns.get(file) ?? Promise.resolve()).then(() => d.withExclusiveTransactionAsync(task));
  turns.set(file, run.catch(() => {}));
  return run;
}

export function sqliteBackend(file: string = DB_FILE): SyncBackend {
  let db: Promise<SQLite.SQLiteDatabase> | null = null;
  const watchers = watching.get(file) ?? watching.set(file, listeners<[NotesChange?]>()).get(file)!;
  // One app process, no other tabs: only this backend's own saves.
  const written = listeners<[Written]>();

  async function setup(): Promise<SQLite.SQLiteDatabase> {
    const d = await SQLite.openDatabaseAsync(file);
    try {
      await version(d);
      await d.execAsync('PRAGMA journal_mode = WAL');
      // One transaction: an interrupted upgrade leaves version 1 as it was.
      await transaction(file, d, async (tx) => {
        if ((await version(tx)) === SCHEMA_VERSION) return;
        for (const sql of [
          'CREATE TABLE IF NOT EXISTS notes (id TEXT PRIMARY KEY NOT NULL, data TEXT NOT NULL)',
          'CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL)',
          'CREATE TABLE IF NOT EXISTS sync (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL)',
          'CREATE TABLE IF NOT EXISTS pending (id TEXT PRIMARY KEY NOT NULL) WITHOUT ROWID',
          // Nothing written before marks existed was ever sent, unreadable records included.
          'INSERT OR IGNORE INTO pending (id) SELECT id FROM notes',
          `PRAGMA user_version = ${SCHEMA_VERSION}`,
        ]) await tx.execAsync(sql);
      });
    } catch (e) {
      await d.closeAsync().catch(() => {});
      throw e;
    }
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
      const data: Loaded = { initialized: false, notes: [], ui: null, revision: '' };
      await transaction(file, d, async (tx) => {
        const rows = await tx.getAllAsync<Row>('SELECT id, data FROM notes');
        data.notes = rows.map((r) => [r.id, r.data]);
        for (const m of await tx.getAllAsync<MetaRow>('SELECT key, value FROM meta')) {
          if (m.key === UI_KEY) data.ui = m.value;
          if (m.key === INIT_KEY) data.initialized = m.value === 'true';
          if (m.key === REVISION_KEY) data.revision = m.value;
        }
      });
      return data;
    },

    async loadNotes(ids): Promise<LoadedNotes> {
      const d = await open();
      const read: LoadedNotes = { revision: '', notes: [] };
      await transaction(file, d, async (tx) => {
        read.revision = await meta(tx, REVISION_KEY);
        const rows = await tx.getAllAsync<Row>('SELECT id, data FROM notes WHERE id IN (SELECT value FROM json_each(?))', JSON.stringify(ids));
        read.notes = rows.map((r) => [r.id, r.data]);
      });
      return read;
    },

    async write(batch: WriteBatch): Promise<void> {
      const marks = touched(batch);
      const d = await open();
      await transaction(file, d, async (tx) => {
        // Like IndexedDB: an old revision is refused even when the write only changes the selection.
        if (batch.revision !== undefined && batch.revision !== (await meta(tx, REVISION_KEY))) throw new StaleWrite();
        if (batch.nextRevision) {
          await tx.runAsync('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)', REVISION_KEY, batch.nextRevision);
        }
        await each(tx, 'INSERT OR REPLACE INTO notes (id, data) VALUES (?, ?)', batch.put);
        await each(tx, 'DELETE FROM notes WHERE id = ?', batch.remove.map((id) => [id]));
        await each(tx, 'INSERT OR IGNORE INTO pending (id) VALUES (?)', marks.map((id) => [id]));
        if (marks.length) {
          const number = await localWrites(tx) + 1;
          await each(tx, 'INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)', [
            [LOCAL_WRITES_KEY, String(number)], [LOG_KEY, JSON.stringify(logged(await meta(tx, LOG_KEY), number, marks))],
          ]);
        }
        if (batch.ui !== undefined) {
          await tx.runAsync('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)', UI_KEY, batch.ui);
        }
        if (batch.initialize) {
          await tx.runAsync('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)', INIT_KEY, 'true');
        }
      });
      if (marks.length) written.notify('saved');
    },

    async readSync(ids = [], query = {}): Promise<SyncRead> {
      const d = await open();
      const read: SyncRead = { revision: '', syncRevision: '', pending: [], recent: [], written: '', notes: [], records: [], keys: [] };
      await transaction(file, d, async (tx) => {
        read.revision = await meta(tx, REVISION_KEY);
        const sync = await meta(tx, SYNC_REVISION_KEY);
        const writes = await localWrites(tx);
        const log = readLog(await meta(tx, LOG_KEY));
        read.syncRevision = syncToken(sync, writes);
        read.written = writtenToken(sync, writes);
        read.recent = log.map(([, marked]) => marked);
        // The marks the writes since `since` set, when the log holds them all; otherwise every mark.
        const since = writtenSince(query.since, sync, writes, log);
        if (since) {
          read.changed = read.pending = (await tx.getAllAsync<{ id: string }>('SELECT id FROM pending WHERE id IN (SELECT value FROM json_each(?))', JSON.stringify(since))).map((r) => r.id);
        } else read.pending = (await tx.getAllAsync<{ id: string }>('SELECT id FROM pending')).map((r) => r.id);
        const rows = ids === 'all'
          ? await tx.getAllAsync<Row>('SELECT id, data FROM notes')
          : await tx.getAllAsync<Row>(
            `SELECT id, data FROM notes WHERE id IN (${query.pendingNotes === false ? '' : since ? '' : 'SELECT id FROM pending UNION '}SELECT value FROM json_each(?))`,
            JSON.stringify([...(since && query.pendingNotes !== false ? read.pending : []), ...ids]),
          );
        read.notes = rows.map((r) => [r.id, r.data]);
        for (const pattern of query.records ?? ['*']) {
          for (const r of await records(tx, 'key, value', pattern)) read.records.push([r.key, r.value]);
        }
        for (const pattern of query.keys ?? []) for (const r of await records(tx, 'key', pattern)) read.keys.push(r.key);
      });
      return read;
    },

    async commitSync(commit): Promise<void> {
      const d = await open();
      await transaction(file, d, async (tx) => {
        if (commit.revision !== (await meta(tx, REVISION_KEY)) ||
          commit.syncRevision !== syncToken(await meta(tx, SYNC_REVISION_KEY), await localWrites(tx))) throw new StaleWrite();
        await each(tx, 'INSERT OR REPLACE INTO notes (id, data) VALUES (?, ?)', commit.put ?? []);
        await each(tx, 'DELETE FROM notes WHERE id = ?', (commit.remove ?? []).map((id) => [id]));
        await each(tx, 'INSERT OR REPLACE INTO sync (key, value) VALUES (?, ?)', commit.putRecords ?? []);
        await each(tx, 'DELETE FROM sync WHERE key = ?', (commit.removeRecords ?? []).map((key) => [key]));
        await each(tx, 'DELETE FROM pending WHERE id = ?', (commit.clear ?? []).map((id) => [id]));
        const revisions = changesNotes(commit) ? [SYNC_REVISION_KEY, REVISION_KEY] : [SYNC_REVISION_KEY];
        await each(tx, 'INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)', revisions.map((key) => [key, commit.nextRevision]));
      });
      if (changesNotes(commit)) watchers.notify(notesChange(commit));
    },

    watch: watchers.add,
    written: written.add,
    // No other tab.
    nudge() {},
  };
}

export function createBackend(): SyncBackend {
  return sqliteBackend();
}
