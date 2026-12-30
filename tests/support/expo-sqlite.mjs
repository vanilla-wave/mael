// The part of expo-sqlite that src/core uses, over Node's built-in SQLite engine.
// Tests resolve 'expo-sqlite' here, so storage.native.ts runs its real SQL.
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';

// Shared through globalThis: the test and storage.native.ts may load separate copies of this module.
export const control = (globalThis.expoSqliteShim ??= {
  directory: '',
  /** Number of statements left before one fails, simulating a crash inside a transaction. */
  failAfter: Infinity,
});

function step() {
  if (control.failAfter-- <= 0) {
    control.failAfter = Infinity;
    throw new Error('Simulated crash');
  }
}

function wrap(raw, file) {
  const params = (args) => args.map((x) => (x === undefined ? null : x));
  const db = {
    async getFirstAsync(sql, ...args) {
      step();
      return raw.prepare(sql).get(...params(args)) ?? null;
    },
    async getAllAsync(sql, ...args) {
      step();
      return raw.prepare(sql).all(...params(args));
    },
    async runAsync(sql, ...args) {
      step();
      return raw.prepare(sql).run(...params(args));
    },
    async execAsync(sql) {
      step();
      raw.exec(sql);
    },
    async prepareAsync(sql) {
      const statement = raw.prepare(sql);
      return {
        async executeAsync(...args) {
          step();
          return statement.run(...params(args));
        },
        async finalizeAsync() {},
      };
    },
    // Like expo-sqlite: a new connection per transaction and a deferred BEGIN, so two
    // transactions at once really contend for the file instead of being queued here.
    async withExclusiveTransactionAsync(task) {
      const connection = new DatabaseSync(file);
      const tx = wrap(connection, file);
      try {
        connection.exec('BEGIN');
        try {
          await task(tx);
          connection.exec('COMMIT');
        } catch (e) {
          connection.exec('ROLLBACK');
          throw e;
        }
      } finally {
        connection.close();
      }
    },
    async closeAsync() {
      raw.close();
    },
  };
  return db;
}

export async function openDatabaseAsync(name) {
  if (!control.directory) throw new Error('Set control.directory first');
  const file = path.join(control.directory, name);
  return wrap(new DatabaseSync(file), file);
}
