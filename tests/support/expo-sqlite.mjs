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

function wrap(raw, queue) {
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
    // expo-sqlite gives each exclusive transaction its own connection; serializing them is equivalent here.
    withExclusiveTransactionAsync(task) {
      const run = queue.then(async () => {
        raw.exec('BEGIN EXCLUSIVE');
        try {
          await task(db);
          raw.exec('COMMIT');
        } catch (e) {
          raw.exec('ROLLBACK');
          throw e;
        }
      });
      queue = run.catch(() => {});
      return run;
    },
    async closeAsync() {
      raw.close();
    },
  };
  return db;
}

export async function openDatabaseAsync(name) {
  if (!control.directory) throw new Error('Set control.directory first');
  return wrap(new DatabaseSync(path.join(control.directory, name)), Promise.resolve());
}
