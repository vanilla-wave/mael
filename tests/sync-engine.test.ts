// The sync engine over real stores and backends, a cloud in memory or the fake Drive, with faults.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mock, test } from 'node:test';
import { StaleWrite, memoryBackend, openStoreWith, type Note, type Store, type SyncBackend, type SyncCommit } from '../src/core';
import { SyncEngine, UpdateNeeded, exampleSeed, type SyncOptions } from '../src/sync/engine';
import { Replica, encodePacket, encodeSnapshot, parsePacket, parseSnapshot, type Packet } from '../src/sync/merge';
import { CloudError, abortError, memoryProvider, type CloudFile, type CloudProvider } from '../src/sync/provider';
import { googleDriveProvider } from '../src/sync/google/drive';
import { FakeDrive } from './fake-drive';
import { notes as seedNotes } from './sync-seed';

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
const bytes = (text: string) => new TextEncoder().encode(text);
const INTERVAL = 600_000;
const EDIT = 3000;

type Call = { op: 'changes' | 'read' | 'create' | 'remove'; name?: string };
type Fault = (call: Call) => 'lose' | 'reject' | CloudError | Promise<void> | undefined;

/** A cloud that counts requests and can lose, reject or delay the next matching one. */
/** The last cloud made: the own activity of the folder that `follow` makes there, so that the cloud's time runs. */
let lastInner: CloudProvider | null = null;
function cloud(inner: CloudProvider = memoryProvider({ pageSize: 50, now: () => clock.now })) {
  lastInner = inner;
  const calls: Call[] = [];
  let faults: Fault[] = [];
  const names = new Map<string, string>();
  async function call<T>(c: Call, run: () => Promise<T>): Promise<T> {
    calls.push(c);
    for (const f of faults) {
      const action = f(c);
      if (!action) continue;
      faults = faults.filter((x) => x !== f);
      if (action instanceof CloudError) throw action;
      if (action === 'reject') throw new CloudError('offline', 'Network unreachable');
      if (action === 'lose') {
        await run();
        throw new CloudError('offline', 'Connection dropped');
      }
      await action;
      break;
    }
    return run();
  }
  const provider: CloudProvider = {
    changes: (cursor, signal) => call({ op: 'changes', name: cursor === null ? 'start' : undefined }, () => inner.changes(cursor, signal)),
    read: (id, signal) => call({ op: 'read', name: names.get(id) }, () => inner.read(id, signal)),
    create: (name, data, signal) => call({ op: 'create', name }, async () => {
      const file = await inner.create(name, data, signal);
      names.set(file.id, name);
      return file;
    }),
    remove: (id, signal) => call({ op: 'remove' }, () => inner.remove(id, signal)),
  };
  return {
    provider,
    inner,
    calls,
    fault(f: Fault) {
      faults.push(f);
    },
    /** Every file in the cloud with its text. */
    async files(): Promise<Array<CloudFile & { text: string }>> {
      const out: Array<CloudFile & { text: string }> = [];
      let cursor: string | null = null;
      for (;;) {
        const page = await inner.changes(cursor);
        for (const f of page.files) out.push({ ...f, text: new TextDecoder().decode(await inner.read(f.id)) });
        cursor = page.cursor;
        if (!page.more) return out;
      }
    },
  };
}
type Cloud = ReturnType<typeof cloud>;

/** Files of one name, or packets of one id, never differ. */
async function assertImmutable(c: Cloud) {
  const byName = new Map<string, string>();
  const byPacket = new Map<string, string>();
  for (const f of await c.files()) {
    assert.equal(byName.get(f.name) ?? f.text, f.text, `${f.name} uploaded with different bytes`);
    byName.set(f.name, f.text);
    const p = parsePacket(f.text);
    if (!p.ok) continue;
    const key = p.value.device + '.' + p.value.seq;
    assert.equal(byPacket.get(key) ?? f.text, f.text, `packet ${key} exists with different bytes`);
    byPacket.set(key, f.text);
  }
}

type Device = { backend: ReturnType<typeof memoryBackend>; store: Store; engine: SyncEngine; timers: number[] };

/** The engines' clock; tests move it. */
const clock = { now: 1e12 };
/** Timers set and not cleared or fired, across engines. */
const live = new Map<object, { run: () => void; at: number }>();
/** Fires the timers due by now, as the host would. */
function fire() {
  for (const [t, { run, at }] of [...live]) if (at <= clock.now) {
    live.delete(t);
    run();
  }
}

function engineFor(backend: SyncBackend, provider: CloudProvider, extra: Partial<SyncOptions> = {}, timers: number[] = []) {
  return new SyncEngine({
    backend, provider, account: 'google:1', locks: null, random: () => 0.5, editDelay: EDIT, interval: INTERVAL, quiet: 0,
    now: () => clock.now,
    setTimer: (run, ms) => {
      timers.push(ms);
      const t = {};
      live.set(t, { run, at: clock.now + ms });
      return t;
    },
    clearTimer: (t) => void live.delete(t as object),
    // No real clock: a pause between slices is a turn that spin() takes.
    pause: tick,
    ...extra,
  });
}

/** Web Locks as browsers grant them: always later, never inside the request call. */
function webLocks() {
  let taken = false;
  const queue: Array<() => void> = [];
  return {
    request(_name: string, options: { ifAvailable?: boolean; signal?: AbortSignal }, run: (lock: object | null) => unknown) {
      return new Promise((resolve, reject) => {
        const grant = () => {
          taken = true;
          setImmediate(async () => {
            try {
              resolve(await run({}));
            } finally {
              taken = false;
              queue.shift()?.();
            }
          });
        };
        if (!taken) return grant();
        if (options.ifAvailable) return setImmediate(() => resolve(run(null)));
        queue.push(grant);
        // Only a request still waiting is taken out of the line: the signal of one granted since does nothing.
        options.signal?.addEventListener('abort', () => {
          if (!queue.includes(grant)) return;
          queue.splice(queue.indexOf(grant), 1);
          reject(new Error('aborted'));
        });
      });
    },
  } as unknown as LockManager;
}

async function device(c: Cloud, extra: Partial<SyncOptions> = {}, notes: Record<string, Note> = seedNotes(Date.now())): Promise<Device> {
  const backend = memoryBackend();
  const store = await openStoreWith({ notes, selectedId: null, expanded: [] }, backend, { saveDelay: 1e9 });
  await store.flush();
  const timers: number[] = [];
  return { backend, store, engine: engineFor(backend, c.provider, extra, timers), timers };
}

/** Notes as stored, keys sorted. */
function stored(backend: ReturnType<typeof memoryBackend>): string {
  const sort = (x: unknown): unknown => Array.isArray(x) ? x.map(sort) : x && typeof x === 'object'
    ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, sort((x as Record<string, unknown>)[k])])) : x;
  return JSON.stringify(sort(Object.fromEntries([...backend.data.notes].map(([id, raw]) => [id, JSON.parse(raw as string)]))));
}
const noteOf = (d: Device, id: string) => {
  const raw = d.backend.data.notes.get(id);
  return raw ? (JSON.parse(raw as string) as Note) : undefined;
};

async function edit(d: Device, run: (store: Store) => void) {
  run(d.store);
  await d.store.flush();
  d.engine.edited();
}

/** Exchanges until nothing changes, then checks the devices agree and an idle round is one change check each. */
async function settle(c: Cloud, devices: Device[]) {
  for (let round = 0; ; round++) {
    assert.ok(round < 12, 'devices settle');
    const before = (await c.files()).length;
    for (const d of devices) await d.engine.sync();
    if (round && (await c.files()).length === before && devices.every((d) => d.engine.status().state === 'synced')) break;
  }
  for (const d of devices) {
    assert.equal(stored(d.backend), stored(devices[0].backend), 'devices hold the same notes');
    assert.equal(d.engine.status().unsent, 0);
    assert.equal(d.backend.data.pending.size, 0);
  }
  c.calls.length = 0;
  for (const d of devices) await d.engine.sync();
  assert.deepEqual(c.calls.map((x) => x.op), devices.map(() => 'changes'), 'idle devices only check for changes');
  await assertImmutable(c);
  for (const d of devices) {
    await tick();
    const shown = d.store.getSnapshot().notes;
    for (const [id, raw] of d.backend.data.notes) assert.deepEqual(shown[id], JSON.parse(raw as string), 'the store shows what is stored');
  }
}

test('devices connect with their example pages and end with the same notes', async () => {
  const c = cloud();
  const [a, b, d] = [await device(c), await device(c), await device(c)];
  const preview = await a.engine.preview();
  assert.deepEqual(preview, { here: Object.keys(exampleSeed()).length, cloud: 0 });
  assert.deepEqual(await (await device(c)).engine.preview(), preview, 'preview writes nothing');
  await a.engine.connect();
  assert.deepEqual(await b.engine.preview(), { here: preview.here, cloud: preview.here });
  await b.engine.connect();
  await d.engine.connect();
  await edit(a, (s) => s.update('weekly', { title: 'План A' }));
  await edit(b, (s) => s.update('travel', { title: 'Поездки B' }));
  let created = '';
  await edit(d, (s) => (created = s.create(null)));
  await settle(c, [a, b, d]);
  const notes = JSON.parse(stored(a.backend)) as Record<string, Note>;
  assert.equal(Object.keys(notes).length, preview.here + 1, 'example pages are not doubled');
  assert.equal(notes.weekly.title, 'План A');
  assert.equal(notes.travel.title, 'Поездки B');
  assert.ok(notes[created]);
  // Stores reload what sync commits.
  assert.equal(b.store.getSnapshot().notes.weekly.title, 'План A');
});

test('concurrent edits of one page keep both texts and stop producing packets', async () => {
  const c = cloud();
  const [a, b] = [await device(c), await device(c)];
  await a.engine.connect();
  await b.engine.connect();
  await settle(c, [a, b]);
  await edit(a, (s) => s.update('weekly', { title: 'Из телефона' }));
  await edit(b, (s) => s.update('weekly', { title: 'С ноутбука' }));
  await settle(c, [a, b]);
  const titles = Object.values(JSON.parse(stored(a.backend)) as Record<string, Note>).map((n) => n.title);
  assert.ok(titles.includes('Из телефона') && titles.includes('С ноутбука'), 'neither text is lost');
});

test('joining with notes, disconnecting and joining again keeps every note and file', async () => {
  const c = cloud();
  const a = await device(c);
  const own: Record<string, Note> = { mine: { ...seedNotes(1).weekly, id: 'mine', title: 'Только здесь', favorite: false } };
  const b = await device(c, {}, own);
  await a.engine.connect();
  await b.engine.connect();
  await settle(c, [a, b]);
  assert.equal(noteOf(a, 'mine')?.title, 'Только здесь');
  const files = (await c.files()).length;
  await b.engine.disconnect();
  assert.equal(b.engine.status().state, 'off');
  assert.equal(b.backend.data.records.size, 0, 'sync records are gone');
  assert.equal(noteOf(b, 'mine')?.title, 'Только здесь', 'notes stay');
  assert.equal((await c.files()).length, files, 'files stay');
  // An edit made while disconnected meets the cloud's version as a concurrent one: both texts stay.
  await edit(b, (s) => s.update('mine', { title: 'Без связи' }));
  const devices = (await c.files()).map((f) => f.name.split('.')[1]);
  await b.engine.connect();
  await settle(c, [a, b]);
  const after = (await c.files()).map((f) => f.name.split('.')[1]);
  assert.ok(after.some((x) => !devices.includes(x)), 'a new device id after connecting again');
  const titles = Object.values(JSON.parse(stored(a.backend)) as Record<string, Note>).map((n) => n.title);
  assert.ok(titles.includes('Без связи') && titles.includes('Только здесь'));
  assert.equal(Object.keys(JSON.parse(stored(a.backend))).length, Object.keys(exampleSeed()).length + 2, 'joining twice doubles nothing else');
});

test('an edit made during every step of an exchange is kept and sent', async () => {
  const c = cloud();
  const [a, b] = [await device(c), await device(c)];
  await a.engine.connect();
  await b.engine.connect();
  await settle(c, [a, b]);
  await edit(b, (s) => s.update('travel', { title: 'От B' }));
  await b.engine.sync();
  // Typing lands between the engine's read and its commit, several times in a row.
  let typed = 0;
  const commit = a.backend.commitSync;
  a.backend.commitSync = async (x) => {
    if (typed < 5) {
      typed++;
      a.store.update('weekly', { title: 'Печатаю ' + typed });
      await a.store.flush();
    }
    return commit(x);
  };
  await edit(a, (s) => s.update('weekly', { title: 'Печатаю 0' }));
  await a.engine.sync();
  a.backend.commitSync = commit;
  assert.equal(typed, 5);
  await settle(c, [a, b]);
  assert.equal(noteOf(b, 'weekly')?.title, 'Печатаю 5');
  assert.equal(noteOf(a, 'travel')?.title, 'От B');
});

/** Calls to storage and cloud that hang forever from the k-th on: the app died there. */
function killer(at: number, after: boolean) {
  let count = 0;
  let dead = false;
  let died = () => {};
  const death = new Promise<void>((resolve) => (died = resolve));
  const wrap = <A extends unknown[], R>(fn: (...args: A) => Promise<R>) => async (...args: A): Promise<R> => {
    if (dead) return new Promise<R>(() => {});
    if (++count === at) {
      dead = true;
      if (after) await fn(...args).catch(() => {});
      died();
      return new Promise<R>(() => {});
    }
    return fn(...args);
  };
  return {
    death,
    get dead() {
      return dead;
    },
    backend: (b: SyncBackend): SyncBackend => ({ ...b, readSync: wrap(b.readSync), commitSync: wrap(b.commitSync) }),
    provider: (p: CloudProvider): CloudProvider => ({
      changes: wrap(p.changes), read: wrap(p.read), create: wrap(p.create), remove: wrap(p.remove),
    }),
  };
}

test('an app killed at any await of connecting or exchanging only repeats work', async () => {
  for (const phase of ['connect', 'exchange'] as const) {
    for (const after of [false, true]) {
      for (let at = 1; ; at++) {
        const c = cloud();
        const [a, b] = [await device(c), await device(c)];
        await b.engine.connect();
        if (phase === 'exchange') {
          await a.engine.connect();
          await settle(c, [a, b]);
          await edit(a, (s) => s.update('weekly', { title: 'Перед сбоем' }));
          await edit(b, (s) => s.update('travel', { title: 'Тем временем' }));
          await b.engine.sync();
        }
        const k = killer(at, after);
        const doomed = engineFor(k.backend(a.backend), k.provider(c.provider));
        const run = phase === 'connect' ? doomed.connect() : (doomed.start(), doomed.sync());
        await Promise.race([run, k.death]);
        if (!k.dead) {
          assert.ok(at > 3, `${phase} has awaits`);
          break;
        }
        doomed.stop();
        a.engine = engineFor(a.backend, c.provider, {}, a.timers);
        if (phase === 'connect') await a.engine.connect();
        else a.engine.start();
        if (phase === 'connect') await edit(a, (s) => s.update('weekly', { title: 'Перед сбоем' }));
        await settle(c, [a, b]).catch((e: Error) => {
          throw new Error(`${phase}, killed at await ${at}${after ? ' after it ran' : ''}: ${e.message}`, { cause: e });
        });
        assert.equal(noteOf(b, 'weekly')?.title, 'Перед сбоем');
        if (phase === 'exchange') assert.equal(noteOf(a, 'travel')?.title, 'Тем временем');
      }
    }
  }
});

test('lost, late and rejected answers only repeat work', async () => {
  for (const op of ['changes', 'read', 'create'] as const) {
    for (const how of ['lose', 'reject', 'late'] as const) {
      const c = cloud();
      const [a, b] = [await device(c), await device(c)];
      await a.engine.connect();
      await b.engine.connect();
      await settle(c, [a, b]);
      await edit(a, (s) => s.update('weekly', { title: 'A ' + op + how }));
      await edit(b, (s) => s.update('travel', { title: 'B ' + op + how }));
      await b.engine.sync();
      let release = () => {};
      c.fault((x) => x.op !== op ? undefined : how === 'late' ? new Promise<void>((r) => (release = r)) : how);
      const syncing = a.engine.sync();
      if (how === 'late') {
        await tick();
        a.engine.stop();
        release();
        await syncing;
        a.engine.start();
      } else {
        await syncing;
        if (op !== 'read' || how !== 'reject') assert.notEqual(a.engine.status().state, 'synced', `${op} ${how}`);
      }
      await settle(c, [a, b]);
      assert.equal(noteOf(b, 'weekly')?.title, 'A ' + op + how);
      assert.equal(noteOf(a, 'travel')?.title, 'B ' + op + how);
    }
  }
});

test('the cloud sets the pace: backoff with jitter, retryAfter, and a stop on sign-in', async () => {
  const c = cloud();
  const a = await device(c);
  await a.engine.connect();
  await a.engine.sync();
  a.timers.length = 0;
  c.fault((x) => (x.op === 'changes' ? new CloudError('rate', 'Slow down', 120) : undefined));
  await a.engine.sync();
  assert.ok(a.timers.at(-1)! >= 120_000, 'retryAfter is honoured');
  // Nothing cuts the cloud's wait short: not an edit, not coming back, not the person's own sync.
  c.calls.length = 0;
  await edit(a, (s) => s.update('weekly', { title: 'Пока ждём' }));
  a.engine.wake();
  await a.engine.sync();
  clock.now += 60_000;
  fire();
  await tick();
  assert.deepEqual(c.calls, [], 'no request before retryAfter');
  clock.now += 61_000;
  fire();
  await tick();
  assert.ok(c.calls.length > 0, 'the exchange runs once the wait is over');
  await a.engine.sync();
  assert.equal(a.engine.status().state, 'synced');
  // A backoff after a busy cloud holds against edits and wakes; the person's own sync() cuts it short.
  c.fault((x) => (x.op === 'changes' ? new CloudError('rate', 'Busy') : undefined));
  await a.engine.sync();
  c.calls.length = 0;
  await edit(a, (s) => s.update('weekly', { title: 'Занято' }));
  a.engine.wake();
  clock.now += 900;
  fire();
  await tick();
  assert.deepEqual(c.calls, [], 'no request during the backoff');
  await a.engine.sync();
  assert.equal(a.engine.status().state, 'synced');
  // Waiting for the network ends when the network or the app comes back.
  c.fault((x) => (x.op === 'changes' ? new CloudError('offline', 'No network') : undefined));
  await a.engine.sync();
  assert.equal(a.engine.status().state, 'offline');
  c.calls.length = 0;
  await edit(a, (s) => s.update('weekly', { title: 'Сеть вернулась' }));
  a.engine.wake();
  fire();
  await tick();
  assert.ok(c.calls.length > 0, 'a wake after going offline asks at once');
  await a.engine.sync();
  assert.equal(a.engine.status().state, 'synced');
  c.fault((x) => (x.op === 'changes' ? new CloudError('offline', 'No network') : undefined));
  await a.engine.sync();
  assert.equal(a.engine.status().state, 'offline');
  const offline = a.timers.at(-1)!;
  c.fault((x) => (x.op === 'changes' ? new CloudError('offline', 'No network') : undefined));
  await a.engine.sync();
  assert.ok(a.timers.at(-1)! > offline, 'waits grow');
  c.fault((x) => (x.op === 'changes' ? new CloudError('full', 'Full') : undefined));
  await a.engine.sync();
  assert.equal(a.engine.status().state, 'full');
  c.fault((x) => (x.op === 'changes' ? new CloudError('auth', 'Expired') : undefined));
  await a.engine.sync();
  assert.equal(a.engine.status().state, 'signin');
  // An edit saved while the request that expires is on its way sets no request going either.
  await a.engine.sync();
  let expire = () => {};
  c.fault((x) => (x.op === 'changes' ? new Promise<void>((_, reject) => (expire = () => reject(new CloudError('auth', 'Expired')))) : undefined));
  const expiring = a.engine.sync();
  await tick();
  await edit(a, (s) => s.update('travel', { title: 'До истечения' }));
  expire();
  await expiring;
  assert.equal(a.engine.status().state, 'signin');
  c.calls.length = 0;
  clock.now += EDIT;
  fire();
  await tick();
  const timers = a.timers.length;
  await edit(a, (s) => s.update('weekly', { title: 'Без входа' }));
  a.engine.wake();
  assert.equal(a.timers.length, timers, 'no retry is scheduled');
  assert.deepEqual(c.calls, [], 'nothing happens until told to go on');
  assert.equal(a.engine.status().state, 'signin');
  await a.engine.sync();
  assert.equal(a.engine.status().state, 'synced');
  // Jitter: two engines with different luck wait differently.
  const waits = [0, 1].map(async (luck) => {
    const d = await device(c, { random: () => luck });
    await d.engine.connect();
    c.fault((x) => (x.op === 'changes' ? new CloudError('offline', 'No network') : undefined));
    await d.engine.sync();
    return d.timers.at(-1);
  });
  const [x, y] = await Promise.all(waits);
  assert.notEqual(x, y);
});

test('retryAfter holds against a timer set before it and against a second sync() waiting', async () => {
  const c = cloud();
  const a = await device(c);
  await a.engine.connect();
  await a.engine.sync();
  for (const second of [false, true]) {
    let refuse = () => {};
    c.fault((x) => (x.op === 'changes' ? new Promise<void>((_, reject) => (refuse = () => reject(new CloudError('rate', 'Slow down', 120)))) : undefined));
    const first = a.engine.sync();
    await tick();
    const waiting = second ? a.engine.sync() : edit(a, (s) => s.update('weekly', { title: 'Во время запроса' }));
    await tick();
    c.calls.length = 0;
    refuse();
    await Promise.all([first, waiting]);
    clock.now += EDIT;
    fire();
    await tick();
    assert.deepEqual(c.calls, [], second ? 'a waiting sync() does not ask again' : 'the edit timer does not fire before retryAfter');
    clock.now += 120_000;
    fire();
    await a.engine.sync();
  }
});

test('"up to date" never while something is unsent', async () => {
  const c = cloud();
  const a = await device(c);
  await a.engine.connect();
  await a.engine.sync();
  assert.equal(a.engine.status().state, 'synced');
  assert.ok(a.engine.status().synced);
  await edit(a, (s) => s.update('weekly', { title: 'Новое' }));
  assert.equal(a.engine.status().state, 'working');
  c.fault((x) => (x.op === 'create' ? 'reject' : undefined));
  await a.engine.sync();
  assert.deepEqual([a.engine.status().state, a.engine.status().unsent], ['offline', 1]);
  // An edit saved during an exchange is noticed at its end.
  const commit = a.backend.commitSync;
  let once = true;
  a.backend.commitSync = async (x) => {
    await commit(x);
    if (once) {
      once = false;
      a.store.update('travel', { title: 'Во время обмена' });
      await a.store.flush();
      a.engine.edited();
    }
  };
  await a.engine.sync();
  a.backend.commitSync = commit;
  assert.equal(a.engine.status().state, 'working');
  assert.equal(a.timers.at(-1), EDIT);
  await a.engine.sync();
  assert.deepEqual([a.engine.status().state, a.engine.status().unsent], ['synced', 0]);
});

test('a malformed file is named and the rest goes on; a newer format stops applying and sending', async () => {
  const c = cloud();
  const [a, b] = [await device(c), await device(c)];
  await a.engine.connect();
  await b.engine.connect();
  await settle(c, [a, b]);
  await c.inner.create('p.Stranger.1.json', bytes('{"format":1,"kind":"packet"'));
  await edit(a, (s) => s.update('weekly', { title: 'Дошло' }));
  await a.engine.sync();
  await b.engine.sync();
  assert.deepEqual([b.engine.status().state, b.engine.status().file], ['damaged', 'p.Stranger.1.json']);
  assert.equal(noteOf(b, 'weekly')?.title, 'Дошло');
  c.calls.length = 0;
  await b.engine.sync();
  assert.ok(!c.calls.some((x) => x.op === 'read'), 'a damaged file is not read again');

  for (const content of ['{"format":2,"kind":"packet","device":"Future","seq":1,"pages":[]}', '\x1f\x8b compressed']) {
    const c2 = cloud();
    const [x, y] = [await device(c2), await device(c2)];
    await x.engine.connect();
    await y.engine.connect();
    await settle(c2, [x, y]);
    await c2.inner.create('p.Future.1.json', bytes(content));
    await edit(x, (s) => s.update('weekly', { title: 'Локально' }));
    await edit(y, (s) => s.update('travel', { title: 'Не придёт' }));
    await y.engine.sync();
    await x.engine.sync();
    assert.equal(x.engine.status().state, 'update');
    assert.notEqual(noteOf(x, 'travel')?.title, 'Не придёт', 'nothing is applied');
    assert.equal(noteOf(x, 'weekly')?.title, 'Локально', 'local work goes on');
    c2.calls.length = 0;
    x.engine.wake();
    await x.engine.sync();
    assert.deepEqual(c2.calls, [], 'nothing is sent until the app is updated');
    assert.ok(x.backend.data.pending.has('weekly'));
  }
});

test('a lost packet file is a sync problem: listings start over at growing intervals, notes stay', async () => {
  const c = cloud();
  const [a, b] = [await device(c), await device(c)];
  await a.engine.connect();
  await b.engine.connect();
  await settle(c, [a, b]);
  for (const title of ['один', 'два', 'три']) {
    await edit(a, (s) => s.update('weekly', { title }));
    await a.engine.sync();
  }
  const files = await c.files();
  const lost = files.filter((f) => f.name.startsWith('p.')).sort((x, y) => x.id < y.id ? -1 : 1).at(-2)!;
  await c.inner.remove(lost.id);
  const before = stored(b.backend);
  await b.engine.sync();
  assert.deepEqual([b.engine.status().state, b.engine.status().file], ['damaged', lost.name]);
  assert.equal(noteOf(b, 'weekly')?.title, 'один', 'what came before the hole is applied, nothing after it');
  assert.equal(Object.keys(JSON.parse(stored(b.backend))).length, Object.keys(JSON.parse(before)).length, 'nothing deleted');
  // The listing starts over later, each time later still; between, one change check per exchange.
  const starts: number[] = [];
  for (let i = 0; i < 8; i++) {
    c.calls.length = 0;
    clock.now += 5000;
    await b.engine.sync();
    if (c.calls.some((x) => x.name === 'start')) starts.push(i);
    else assert.deepEqual(c.calls.map((x) => x.op), ['changes']);
  }
  assert.deepEqual(starts, [0, 2, 6], 'after 5, 10, 20 seconds');
  // The same packet comes back (a device still has it): the hole heals, and the next full listing
  // that finds nothing missing ends the suspicion.
  await c.inner.create(lost.name, bytes(lost.text));
  await b.engine.sync();
  assert.equal(noteOf(b, 'weekly')?.title, 'три');
  assert.equal(b.engine.status().state, 'working');
  clock.now += 40_000;
  await b.engine.sync();
  assert.equal(b.engine.status().state, 'synced');
});

test('rejected pages stay pending without a tight retry; marks for pages never stored are skipped', async () => {
  const c = cloud();
  const a = await device(c);
  await a.engine.connect();
  await a.engine.sync();
  await a.backend.write({ put: [['broken', JSON.stringify({ id: 'broken', title: 7 })]], remove: [] });
  await a.backend.write({ put: [], remove: ['ghost'] });
  a.timers.length = 0;
  await a.engine.sync();
  assert.deepEqual([...a.backend.data.pending], ['broken']);
  assert.deepEqual([a.engine.status().state, a.engine.status().page], ['damaged', 'broken']);
  assert.deepEqual(a.timers, [INTERVAL], 'the next try is the slow one');
  assert.ok(!(await c.files()).some((f) => f.text.includes('ghost')));
});

test('a restored backup or copied profile never reuses a packet number', async () => {
  const c = cloud();
  const [a, b] = [await device(c), await device(c)];
  await a.engine.connect();
  await b.engine.connect();
  await settle(c, [a, b]);
  const backup = memoryBackend();
  const copy = (from: ReturnType<typeof memoryBackend>, to: ReturnType<typeof memoryBackend>) => {
    Object.assign(to.data, structuredClone({ ...from.data }));
    (to.data as { revision?: string }).revision = (from.data as { revision?: string }).revision;
  };
  copy(a.backend, backup);
  await edit(a, (s) => s.update('weekly', { title: 'После копии' }));
  await a.engine.sync();
  a.engine.stop();
  // The old phone is restored from the copy and edits before it syncs.
  const restored = { ...a, backend: backup, store: await openStoreWith(null as never, backup, { saveDelay: 1e9 }) };
  restored.engine = engineFor(backup, c.provider, {}, restored.timers);
  restored.engine.start();
  await edit(restored, (s) => s.update('travel', { title: 'Из копии' }));
  await settle(c, [restored, b]);
  assert.equal(noteOf(b, 'travel')?.title, 'Из копии');
  assert.equal(noteOf(restored, 'weekly')?.title, 'После копии');
});

test('a second tab waits for the lock; without a lock two engines still never clash', async () => {
  const c = cloud();
  const a = await device(c);
  const locks = webLocks();
  const first = engineFor(a.backend, c.provider, { locks });
  await first.connect();
  assert.ok((await c.files()).length > 0, 'connect() resolves after the first exchange, though the lock comes later');
  assert.equal(first.status().state, 'synced');
  const second = engineFor(a.backend, c.provider, { locks });
  second.start();
  c.calls.length = 0;
  await second.sync();
  assert.deepEqual(c.calls, [], 'the second tab does nothing while the first holds the lock');
  first.stop();
  for (let i = 0; i < 4; i++) await tick();
  await second.sync();
  assert.ok(c.calls.length > 0, 'it takes over when the first one closes');
  second.stop();

  const b = await device(c);
  await b.engine.connect();
  const twin = engineFor(b.backend, c.provider);
  twin.start();
  await edit(b, (s) => s.update('weekly', { title: 'Две вкладки' }));
  await Promise.all([b.engine.sync(), twin.sync()]);
  await edit(b, (s) => s.update('travel', { title: 'Ещё' }));
  await Promise.all([twin.sync(), b.engine.sync()]);
  const x = await device(c);
  await x.engine.connect();
  twin.stop();
  await settle(c, [b, x]);
  assert.equal(noteOf(x, 'travel')?.title, 'Ещё');
});

test('a connecting engine is in the tab lock before its binding is stored, and lets it go when the commit fails', async () => {
  const c = cloud();
  const a = await device(c);
  const locks = webLocks();
  const writesBinding = (commit: SyncCommit) => !!commit.putRecords?.some(([key]) => key === 'state');
  const commitSync = a.backend.commitSync;
  // The binding cannot be stored: the lock goes with the attempt.
  a.backend.commitSync = (commit) => (writesBinding(commit) ? Promise.reject(new Error('disk full')) : commitSync(commit));
  const failing = engineFor(a.backend, c.provider, { locks });
  await assert.rejects(failing.connect(), /disk full/);
  // Stored: no other tab can take the lock before this one's first exchange.
  let free: boolean | null = null;
  a.backend.commitSync = async (commit) => {
    await commitSync(commit);
    if (writesBinding(commit) && free === null) await locks.request('mael-sync', { ifAvailable: true }, (lock) => void (free = !!lock));
  };
  const first = engineFor(a.backend, c.provider, { locks });
  await first.connect();
  a.backend.commitSync = commitSync;
  assert.equal(free, false, 'the lock is taken when the binding can be seen');
  assert.equal(first.status().state, 'synced');
  assert.ok((await c.files()).length > 0);
  first.stop();
  failing.stop();
});

test('another account is left alone, and answers after a disconnect are ignored', async () => {
  const c = cloud();
  const a = await device(c);
  await a.engine.connect();
  await a.engine.sync();
  const other = engineFor(a.backend, c.provider, { account: 'google:2' });
  c.calls.length = 0;
  await other.connect();
  other.start();
  await other.sync();
  assert.equal(other.status().state, 'account');
  assert.deepEqual(c.calls, []);

  let release = () => {};
  c.fault((x) => (x.op === 'changes' ? new Promise<void>((r) => (release = r)) : undefined));
  await edit(a, (s) => s.update('weekly', { title: 'Перед отключением' }));
  const syncing = a.engine.sync();
  await tick();
  const disconnecting = a.engine.disconnect();
  release();
  await Promise.all([syncing, disconnecting]);
  assert.equal(a.backend.data.records.size, 0);
  assert.equal(a.engine.status().state, 'off');
  assert.ok(!(await c.files()).some((f) => f.text.includes('Перед отключением')));
});

test('a disconnect meant for another account than the one bound removes nothing; meant for it, everything', async () => {
  const c = cloud();
  const a = await device(c);
  await a.engine.connect();
  await a.engine.sync();
  const records = a.backend.data.records.size;
  // Another engine of this notebook, as a tab that joined another account and lost: storage shows google:1.
  const other = engineFor(a.backend, c.provider, { account: 'google:2' });
  assert.equal(await other.disconnect('google:2'), false);
  assert.equal(await a.engine.disconnect('google:2'), false);
  assert.equal(a.backend.data.records.size, records, 'the binding stays');
  assert.equal(await a.engine.disconnect('google:1'), true);
  assert.equal(a.backend.data.records.size, 0);
});

test('a state record that does not read never blocks a disconnect, meant for an account or not', async () => {
  for (const only of [undefined, 'google:1']) {
    const c = cloud();
    const a = await device(c);
    await a.engine.connect();
    await a.engine.sync();
    a.backend.data.records.set('state', '{broken');
    assert.equal(await a.engine.disconnect(only), true, String(only));
    assert.equal(a.backend.data.records.size, 0, String(only));
  }
});

test('a new device starts from the newest snapshot plus the packets it does not cover', async () => {
  const c = cloud();
  const a = await device(c, { snapshotEvery: 4 });
  await a.engine.connect();
  for (let i = 0; i < 6; i++) {
    await edit(a, (s) => s.update('weekly', { title: 'Правка ' + i }));
    await a.engine.sync();
  }
  await edit(a, (s) => s.update('travel', { title: 'После снимка' }));
  await a.engine.sync();
  const snapshots = (await c.files()).filter((f) => f.name.startsWith('s.'));
  assert.ok(snapshots.length >= 1);
  const b = await device(c);
  c.calls.length = 0;
  await b.engine.connect();
  const reads = c.calls.filter((x) => x.op === 'read').map((x) => x.name!);
  const newest = snapshots.map((f) => f.name).sort((x, y) => Number(y.split('.')[1]) - Number(x.split('.')[1]))[0];
  assert.equal(reads[0], newest);
  const covered = Number(newest.split('.')[1]);
  assert.ok(reads.length - 1 < (await c.files()).filter((f) => f.name.startsWith('p.')).length - covered + 1, 'covered packets are not read');
  await settle(c, [a, b]);
  assert.equal(noteOf(b, 'travel')?.title, 'После снимка');
});

test('a broken newest snapshot is skipped: a join that gets everything else is up to date', async () => {
  const c = cloud();
  const a = await device(c, { snapshotEvery: 3 });
  await a.engine.connect();
  for (let i = 0; i < 4; i++) {
    await edit(a, (s) => s.update('weekly', { title: 'Правка ' + i }));
    await a.engine.sync();
  }
  assert.ok((await c.files()).some((f) => f.name.startsWith('s.')));
  await c.inner.create('s.999.Broken.json', bytes('{"format":1,"kind":"snapshot"'));
  const b = await device(c);
  await b.engine.connect();
  assert.equal(noteOf(b, 'weekly')?.title, 'Правка 3');
  assert.equal(b.engine.status().state, 'synced');
  assert.ok(b.engine.status().synced);
  await settle(c, [a, b]);
});

test('an ordinary edit among 10 000 pages neither rebuilds the merge state nor rewrites other records', async () => {
  const c = cloud(memoryProvider({ pageSize: 1000 }));
  const base = seedNotes(1).weekly;
  const many: Record<string, Note> = {};
  for (let i = 0; i < 10_000; i++) many['n' + i] = { ...base, id: 'n' + i, title: 'Страница ' + i, favorite: false, order: i };
  const a = await device(c, {}, many);
  await a.engine.connect();
  await a.engine.sync();
  const restore = mock.method(Replica, 'restoring');
  const writes: number[] = [];
  const commit = a.backend.commitSync;
  a.backend.commitSync = (x) => {
    writes.push(x.putRecords?.length ?? 0);
    return commit(x);
  };
  await edit(a, (s) => s.update('n42', { title: 'Изменено' }));
  await a.engine.sync();
  assert.equal(restore.mock.callCount(), 0, 'the replica stays in memory');
  assert.deepEqual(writes, [3, 1], 'the page, the packet and the state; then the state');
  // Another engine committed: storage moved, so the state is rebuilt once.
  const twin = engineFor(a.backend, c.provider);
  twin.start();
  await edit(a, (s) => s.update('n7', { title: 'Из другой вкладки' }));
  await twin.sync();
  twin.stop();
  await edit(a, (s) => s.update('n8', { title: 'Снова здесь' }));
  await a.engine.sync();
  assert.equal(restore.mock.callCount(), 2, 'one rebuild in each engine after the other committed');
  restore.mock.restore();
  a.backend.commitSync = commit;
});

test('the fake Drive: duplicates after lost uploads, 429 with Retry-After, expired access', async () => {
  const drive = await new FakeDrive().start();
  try {
    const c = cloud(googleDriveProvider({ fetch: drive.fetch, pageSize: 20 }));
    const [a, b] = [await device(c), await device(c)];
    await a.engine.connect();
    await b.engine.connect();
    await settle(c, [a, b]);
    const upload = (r: { method: string; path: string }) => r.method === 'POST' && r.path === '/upload/drive/v3/files';
    drive.lose(upload);
    await edit(a, (s) => s.update('weekly', { title: 'Через Drive' }));
    await a.engine.sync();
    assert.equal(a.engine.status().state, 'offline');
    drive.fail((r) => r.path === '/drive/v3/changes', {
      status: 429, headers: { 'retry-after': '30' },
      body: { error: { errors: [{ reason: 'rateLimitExceeded' }], code: 429, message: 'Slow down' } },
    });
    await b.engine.sync();
    assert.ok(b.timers.at(-1)! >= 30_000);
    // The wait is the cloud's: every engine on this provider keeps it.
    clock.now += 31_000;
    drive.fail((r) => r.path === '/drive/v3/changes', {
      status: 401, body: { error: { errors: [{ reason: 'authError' }], code: 401, message: 'Invalid Credentials' } },
    });
    await a.engine.sync();
    assert.equal(a.engine.status().state, 'signin');
    clock.now += 31_000;
    await settle(c, [a, b]);
    assert.equal(noteOf(b, 'weekly')?.title, 'Через Drive');
    // A deleted folder is a sync problem: nobody's notes go.
    for (const f of drive.tagged('sync-folder')) drive.destroy(f.id);
    const before = stored(a.backend);
    await a.engine.sync();
    await b.engine.sync();
    assert.equal(stored(a.backend), before);
    assert.equal(stored(b.backend), before);
  } finally {
    await drive.stop();
  }
});

test('the status follows the facts: never "synced" with anything unsent, missing or damaged', async () => {
  const c = cloud();
  const [a, b] = [await device(c), await device(c)];
  const seen: Array<{ state: string; unsent: number }> = [];
  for (const d of [a, b]) d.engine.subscribe(() => seen.push({ ...d.engine.status() }));
  await a.engine.connect();
  await b.engine.connect();
  await settle(c, [a, b]);
  // Concurrent versions make a conflict copy on arrival: it is unsent until uploaded.
  await edit(a, (s) => s.update('weekly', { title: 'Первый' }));
  await edit(b, (s) => s.update('weekly', { title: 'Второй' }));
  await a.engine.sync();
  await b.engine.sync();
  await settle(c, [a, b]);
  // A save, then no network: still unsent.
  await edit(a, (s) => s.update('travel', { title: 'Офлайн' }));
  c.fault((x) => (x.op === 'changes' ? 'reject' : undefined));
  await a.engine.sync();
  assert.deepEqual([a.engine.status().state, a.engine.status().unsent], ['offline', 1]);
  await settle(c, [a, b]);
  // A save lands while this engine uploads, and nobody tells it.
  const commit = a.backend.commitSync;
  let once = true;
  a.backend.commitSync = async (x) => {
    await commit(x);
    if (once) {
      once = false;
      a.store.update('travel', { title: 'Тихо' });
      await a.store.flush();
    }
  };
  await edit(a, (s) => s.update('weekly', { title: 'Отсюда' }));
  await a.engine.sync();
  a.backend.commitSync = commit;
  assert.deepEqual([a.engine.status().state, a.engine.status().unsent], ['working', 1]);
  await settle(c, [a, b]);
  assert.ok(!seen.some((x) => x.state === 'synced' && x.unsent > 0), 'never synced with something unsent');
  // A damaged file stays named across a restart, and the time of the last full exchange stays.
  const last = b.engine.status().synced;
  clock.now += 1000;
  await c.inner.create('p.Stranger.1.json', bytes('{"format":1,"kind":"packet"'));
  await b.engine.sync();
  assert.deepEqual([b.engine.status().state, b.engine.status().file, b.engine.status().synced], ['damaged', 'p.Stranger.1.json', last]);
  b.engine.stop();
  b.engine = engineFor(b.backend, c.provider, {}, b.timers);
  b.engine.start();
  await b.engine.sync();
  assert.deepEqual([b.engine.status().state, b.engine.status().file], ['damaged', 'p.Stranger.1.json'], 'damage survives a restart');
  // Another account found in the middle of an exchange is named as such.
  let release = () => {};
  c.fault((x) => (x.op === 'changes' ? new Promise<void>((r) => (release = r)) : undefined));
  const syncing = a.engine.sync();
  await tick();
  await engineFor(a.backend, c.provider).disconnect();
  await engineFor(a.backend, { ...c.provider }, { account: 'google:2' }).connect();
  release();
  await syncing;
  assert.equal(a.engine.status().state, 'account');
  // A connect that fails leaves nothing that looks busy.
  const x = await device(c);
  c.fault((call) => (call.op === 'changes' ? 'reject' : undefined));
  await assert.rejects(x.engine.connect());
  assert.equal(x.engine.status().state, 'off');
});

test('a restart during a dying exchange leaves a live engine', async () => {
  const c = cloud();
  const [a, b] = [await device(c), await device(c)];
  await a.engine.connect();
  await b.engine.connect();
  await settle(c, [a, b]);
  await edit(b, (s) => s.update('weekly', { title: 'Пришло' }));
  await b.engine.sync();
  let release = () => {};
  c.fault((x) => (x.op === 'changes' ? new Promise<void>((r) => (release = r)) : undefined));
  const dying = a.engine.sync();
  await tick();
  a.engine.stop();
  a.engine.start();
  const again = a.engine.sync();
  release();
  await Promise.all([dying, again]);
  assert.equal(noteOf(a, 'weekly')?.title, 'Пришло', 'the new connection ran its exchange');
});

test('a packet counts as delivered only by a confirmed upload, and a copy that is gone means listing again', async () => {
  const c = cloud();
  const [a, b] = [await device(c), await device(c)];
  await a.engine.connect();
  await b.engine.connect();
  await settle(c, [a, b]);
  c.fault((x) => (x.op === 'create' ? 'reject' : undefined));
  await edit(a, (s) => s.update('weekly', { title: 'Своё' }));
  await a.engine.sync();
  const key = [...a.backend.data.records.keys()].find((k) => k.startsWith('out:'))!;
  const [device_, seq] = key.slice(4).split('.');
  const name = `p.${device_}.${seq}.json`;
  // A file of that name with other bytes is not this packet arriving.
  await c.inner.create(name, bytes(encodePacket({ format: 1, kind: 'packet', device: device_, seq: Number(seq), pages: [] })));
  c.calls.length = 0;
  await a.engine.sync();
  assert.ok(c.calls.some((x) => x.op === 'create' && x.name === name), 'its own bytes are uploaded');
  assert.equal(a.engine.status().state, 'synced');
  // b lists the packet, but the copy it reads is gone for a moment: the name stays listed and the
  // next full listing reads it, instead of dropping it.
  await edit(a, (s) => s.update('travel', { title: 'Со второй попытки' }));
  await a.engine.sync();
  const last = (await c.files()).find((f) => f.text.includes('Со второй попытки'))!.name;
  c.fault((x) => (x.op === 'read' && x.name === last ? new CloudError('missing', 'Gone') : undefined));
  await b.engine.sync();
  assert.notEqual(b.engine.status().state, 'synced');
  clock.now += 5000;
  await b.engine.sync();
  assert.equal(noteOf(b, 'travel')?.title, 'Со второй попытки');
  assert.equal(b.engine.status().state, 'synced');
});

test('progress is stored while catching up, also when reads fail and when joining', async () => {
  const c = cloud();
  const [a, b] = [await device(c), await device(c)];
  await a.engine.connect();
  await b.engine.connect();
  await settle(c, [a, b]);
  for (let i = 0; i < 60; i++) {
    await edit(a, (s) => s.update('weekly', { title: 'Правка ' + i }));
    await a.engine.sync();
  }
  // One read in 41 fails: what was read before it is kept.
  let reads = 0;
  const flaky: CloudProvider = { ...c.provider, read: (id, signal) => (++reads % 41 ? c.provider.read(id, signal) : Promise.reject(new CloudError('offline', 'Dropped'))) };
  b.engine.stop();
  b.engine = engineFor(b.backend, flaky, {}, b.timers);
  b.engine.start();
  const applied = () => (JSON.parse(b.backend.data.records.get('state')!) as { clock: Record<string, number> }).clock;
  let before = 0;
  for (let i = 0; i < 6 && noteOf(b, 'weekly')?.title !== 'Правка 59'; i++) {
    await b.engine.sync();
    const now = Object.values(applied()).reduce((x, y) => x + y, 0);
    assert.ok(now >= before, 'progress never goes back');
    before = now;
  }
  assert.equal(noteOf(b, 'weekly')?.title, 'Правка 59');
  // Joining: listing and snapshot succeed, a read fails; connect() keeps what it read and the
  // exchanges after it read the rest.
  reads = 30;
  const late = await device(c);
  late.engine = engineFor(late.backend, flaky, {}, late.timers);
  await late.engine.connect();
  assert.ok(late.backend.data.records.has('state'), 'connected');
  assert.notEqual(late.engine.status().state, 'synced');
  clock.now += 60_000;
  for (let i = 0; i < 4; i++) await late.engine.sync();
  assert.equal(noteOf(late, 'weekly')?.title, 'Правка 59');
});

test('a halted tab lets go of the lock; signing in again asks for it again', async () => {
  const c = cloud();
  const a = await device(c);
  const locks = webLocks();
  const one = engineFor(a.backend, c.provider, { locks });
  await one.connect();
  const two = engineFor(a.backend, c.provider, { locks });
  two.start();
  await tick();
  c.fault((x) => (x.op === 'changes' ? new CloudError('auth', 'Expired') : undefined));
  await one.sync();
  assert.equal(one.status().state, 'signin');
  for (let i = 0; i < 4; i++) await tick();
  a.store.update('weekly', { title: 'Из второй вкладки' });
  await a.store.flush();
  two.edited();
  await two.sync();
  assert.ok((await c.files()).some((f) => f.text.includes('Из второй вкладки')), 'the other tab took over');
  two.stop();
  await one.sync();
  assert.equal(one.status().state, 'synced', 'signed in again, it has the lock again');
});

test('damage is what storage lists: a broken file the person deletes is no longer named', async () => {
  const c = cloud();
  const [a, b] = [await device(c), await device(c)];
  await a.engine.connect();
  await b.engine.connect();
  await settle(c, [a, b]);
  const broken = await c.inner.create('p.Stranger.1.json', bytes('{"format":1,"kind":"packet"'));
  await b.engine.sync();
  assert.deepEqual([b.engine.status().state, b.engine.status().file], ['damaged', 'p.Stranger.1.json']);
  await c.inner.remove(broken.id);
  await b.engine.sync();
  assert.equal(b.engine.status().state, 'working', 'gone from the listing; a full listing still owed');
  clock.now += 5000;
  await b.engine.sync();
  assert.equal(b.engine.status().state, 'synced');
});

test('a restored backup sees its own numbers taken also where others built on them', async () => {
  const c = cloud();
  const [a, b] = [await device(c), await device(c)];
  await a.engine.connect();
  await b.engine.connect();
  await settle(c, [a, b]);
  const backup = memoryBackend();
  Object.assign(backup.data, structuredClone({ ...a.backend.data }));
  await edit(a, (s) => s.update('weekly', { title: 'После копии' }));
  await a.engine.sync();
  const own = (JSON.parse(a.backend.data.records.get('state')!) as { device: string }).device;
  await b.engine.sync();
  await edit(b, (s) => s.update('weekly', { title: 'Поверх неё' }));
  await b.engine.sync();
  a.engine.stop();
  // Its packet is gone; only b's, made on it, is left.
  const files = await c.files();
  for (const f of files.filter((f) => f.name.startsWith(`p.${own}.`))) await c.inner.remove(f.id);
  const restored = { ...a, backend: backup, store: await openStoreWith(null as never, backup, { saveDelay: 1e9 }) };
  restored.engine = engineFor(backup, c.provider, {}, restored.timers);
  restored.engine.start();
  await edit(restored, (s) => s.update('travel', { title: 'Из копии' }));
  c.calls.length = 0;
  await restored.engine.sync();
  assert.ok(!c.calls.some((x) => x.op === 'create' && x.name?.startsWith(`p.${own}.`)), 'no packet under the old id');
});

test('the last full exchange time survives a restart, also after quiet days', async () => {
  const c = cloud();
  const a = await device(c);
  await a.engine.connect();
  await a.engine.sync();
  clock.now += 5 * 86_400_000;
  await a.engine.sync();
  const last = a.engine.status().synced;
  a.engine.stop();
  a.engine = engineFor(a.backend, c.provider, {}, a.timers);
  a.engine.start();
  c.fault((x) => (x.op === 'changes' ? 'reject' : undefined));
  await a.engine.sync();
  assert.equal(a.engine.status().synced, last);
});

test('a snapshot that cannot be written holds nothing up', async () => {
  const c = cloud();
  const refusing: CloudProvider = { ...c.provider, create: (name, data, signal) => (name.startsWith('s.') ? Promise.reject(new CloudError('other', 'Too large')) : c.provider.create(name, data, signal)) };
  const a = await device(c, { snapshotEvery: 3 });
  a.engine = engineFor(a.backend, refusing, { snapshotEvery: 3 }, a.timers);
  await a.engine.connect();
  for (let i = 0; i < 5; i++) {
    await edit(a, (s) => s.update('weekly', { title: 'Правка ' + i }));
    await a.engine.sync();
  }
  assert.ok(![...a.backend.data.records.keys()].some((k) => k.startsWith('out:')), 'every packet uploaded and dropped');
  const names = (await c.files()).map((f) => f.name);
  assert.equal(names.length, new Set(names).size, 'nothing uploaded twice');
});

test('connect: stopped at any step it resolves; preview tells an update is needed', async () => {
  const c = cloud();
  const a = await device(c);
  await a.engine.connect();
  for (let at = 1; at <= 6; at++) {
    const d = await device(c);
    let n = 0;
    let release = () => {};
    const slow: CloudProvider = {
      ...c.provider,
      changes: async (cursor, signal) => {
        if (++n === at) await new Promise<void>((r) => (release = r));
        return c.provider.changes(cursor, signal);
      },
    };
    d.engine = engineFor(d.backend, slow, {}, d.timers);
    const joining = d.engine.connect();
    await tick();
    const leaving = d.engine.disconnect();
    release();
    await joining;
    await leaving;
    assert.equal(d.backend.data.records.size, 0, `stopped at step ${at}: nothing stays`);
    assert.equal(d.engine.status().state, 'off');
  }
  await c.inner.create('p.Future.1.json', bytes('{"format":2,"kind":"packet","device":"Future","seq":1,"pages":[]}'));
  await assert.rejects((await device(c)).engine.preview(), UpdateNeeded);
});

test('an expired cursor is replaced however often the listing fails meanwhile', async () => {
  const c = cloud();
  const [a, b] = [await device(c), await device(c)];
  await a.engine.connect();
  await b.engine.connect();
  await settle(c, [a, b]);
  const cursorOf = (d: Device) => (JSON.parse(d.backend.data.records.get('state')!) as { cursor: string }).cursor;
  const stale = cursorOf(a);
  const inner = c.provider;
  let failing = 3;
  a.engine = engineFor(a.backend, {
    ...inner,
    changes: (cursor, signal) => {
      if (cursor === stale) return Promise.reject(new CloudError('cursor', 'Expired'));
      if (cursor === null && failing-- > 0) return Promise.reject(new CloudError('offline', 'No network'));
      return inner.changes(cursor, signal);
    },
  }, {}, a.timers);
  a.engine.start();
  await edit(b, (s) => s.update('weekly', { title: 'Дойдёт' }));
  await b.engine.sync();
  for (let i = 0; i < 4; i++) await a.engine.sync();
  assert.equal(noteOf(a, 'weekly')?.title, 'Дойдёт');
  assert.notEqual(cursorOf(a), stale);
});

test('an unreadable note here is never a deletion and is never overwritten', async () => {
  const c = cloud();
  const [a, b] = [await device(c), await device(c)];
  await a.engine.connect();
  await b.engine.connect();
  await settle(c, [a, b]);
  await a.backend.write({ put: [['weekly', 'false'], ['travel', JSON.stringify({ id: 'travel', title: 7 })]], remove: [] });
  await edit(b, (s) => s.update('travel', { title: 'Из другого места' }));
  await b.engine.sync();
  await a.engine.sync();
  await b.engine.sync();
  assert.ok(noteOf(b, 'weekly'), 'the page stays on the other device');
  assert.equal(a.backend.data.notes.get('weekly'), 'false', 'and here as it was');
  assert.equal(a.backend.data.notes.get('travel'), JSON.stringify({ id: 'travel', title: 7 }), 'an arriving change does not overwrite it');
  assert.deepEqual([...a.backend.data.pending].sort(), ['travel', 'weekly']);
  assert.equal(a.engine.status().state, 'damaged');
});

/** A seeded run: random edits and exchanges on several devices, with faults and restarts. */
function random(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), s | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test("the cloud's wait holds for every request: connect, preview, and after an error nobody handled", async () => {
  const c = cloud();
  const a = await device(c);
  await a.engine.connect();
  // A read refused while joining: connect() goes on with what it got, and asks nothing before the wait ends.
  await edit(a, (s) => s.update('weekly', { title: 'Подождёт' }));
  await a.engine.sync();
  const b = await device(c);
  b.engine = engineFor(b.backend, { ...c.provider, read: () => Promise.reject(new CloudError('rate', 'Slow down', 120)) }, {}, b.timers);
  await b.engine.connect();
  const seen = c.calls.length;
  clock.now += 3000;
  fire();
  await tick();
  await b.engine.sync();
  assert.equal(c.calls.length, seen, 'nothing before retryAfter');
  // preview() and connect() keep it too.
  const d = await device(c);
  c.fault((x) => (x.op === 'changes' ? new CloudError('rate', 'Slow down', 60) : undefined));
  await assert.rejects(d.engine.preview());
  c.calls.length = 0;
  await assert.rejects(d.engine.connect());
  await assert.rejects(d.engine.preview());
  assert.deepEqual(c.calls, []);
  clock.now += 61_000;
  await d.engine.connect();
  assert.ok(d.backend.data.records.has('state'));
});

test('an exchange that fails after storing shows what storage holds', async () => {
  const c = cloud();
  const [a, b, x] = [await device(c), await device(c), await device(c)];
  for (const d of [a, b, x]) await d.engine.connect();
  await settle(c, [a, b, x]);
  await edit(a, (s) => s.update('weekly', { title: 'Первый' }));
  await edit(b, (s) => s.update('weekly', { title: 'Второй' }));
  // Both list before either uploads: neither sees the other's yet.
  await Promise.all([a.engine.sync(), b.engine.sync()]);
  // x makes a conflict copy on arrival and cannot upload it.
  c.fault((call) => (call.op === 'create' ? new CloudError('auth', 'Expired') : undefined));
  await x.engine.sync();
  const out = [...x.backend.data.records.keys()].filter((k) => k.startsWith('out:')).length;
  assert.ok(out > 0);
  assert.deepEqual([x.engine.status().state, x.engine.status().unsent], ['signin', out]);
  // Stopped during the upload: the same.
  await x.engine.sync();
  let release = () => {};
  await edit(x, (s) => s.update('travel', { title: 'Остановлено' }));
  c.fault((call) => (call.op === 'create' ? new Promise<void>((r) => (release = r)) : undefined));
  const syncing = x.engine.sync();
  for (let i = 0; i < 6; i++) await tick();
  x.engine.stop();
  release();
  await syncing;
  assert.ok(x.engine.status().unsent > 0);
  assert.notEqual(x.engine.status().state, 'synced');
});

test('a full listing that may have missed a file is owed until one finds nothing missing', async () => {
  const c = cloud();
  const [a, b] = [await device(c), await device(c)];
  await a.engine.connect();
  await b.engine.connect();
  await settle(c, [a, b]);
  await edit(a, (s) => s.update('weekly', { title: 'Пропущенное' }));
  await a.engine.sync();
  const hidden = (await c.files()).find((f) => f.text.includes('Пропущенное'))!.id;
  // b's cursor expires; its listing misses that file while another is deleted.
  let once = true;
  b.engine = engineFor(b.backend, {
    ...c.provider,
    changes: async (cursor, signal) => {
      if (cursor !== null && once) {
        once = false;
        throw new CloudError('cursor', 'Expired');
      }
      const page = await c.provider.changes(cursor, signal);
      return cursor === null ? { ...page, files: page.files.filter((f) => f.id !== hidden), removed: ['gone'] } : page;
    },
  }, {}, b.timers);
  b.engine.start();
  await b.engine.sync();
  clock.now += 3000;
  await b.engine.sync();
  assert.notEqual(b.engine.status().state, 'synced', 'an incremental pass does not end it');
  clock.now += 3000;
  b.engine.stop();
  b.engine = engineFor(b.backend, c.provider, {}, b.timers);
  b.engine.start();
  await b.engine.sync();
  assert.equal(noteOf(b, 'weekly')?.title, 'Пропущенное');
  assert.equal(b.engine.status().state, 'synced');
});

test('catching up reads in order of number, whatever order the cloud lists in', async () => {
  const c = cloud(memoryProvider({ pageSize: 500 }));
  const [a, b] = [await device(c), await device(c)];
  await a.engine.connect();
  await b.engine.connect();
  await settle(c, [a, b]);
  for (let i = 0; i < 120; i++) {
    await edit(a, (s) => s.update('weekly', { title: 'Правка ' + i }));
    await a.engine.sync();
  }
  b.engine = engineFor(b.backend, {
    ...c.provider,
    changes: async (cursor, signal) => {
      const page = await c.provider.changes(cursor, signal);
      return { ...page, files: [...page.files].reverse() };
    },
  }, {}, b.timers);
  b.engine.start();
  await b.engine.sync();
  const state = JSON.parse(b.backend.data.records.get('state')!) as { waiting: unknown[] };
  assert.equal(state.waiting.length, 0, 'each batch applies at once');
  assert.equal(noteOf(b, 'weekly')?.title, 'Правка 49');
});

test('one file that cannot be read stops nothing else', async () => {
  const c = cloud();
  const [a, b] = [await device(c), await device(c)];
  await a.engine.connect();
  await b.engine.connect();
  await settle(c, [a, b]);
  await edit(a, (s) => s.update('weekly', { title: 'Не прочесть' }));
  await a.engine.sync();
  await edit(a, (s) => s.update('travel', { title: 'Прочесть' }));
  await a.engine.sync();
  const bad = (await c.files()).find((f) => f.text.includes('Не прочесть'))!;
  b.engine = engineFor(b.backend, { ...c.provider, read: (id, signal) => (id === bad.id ? Promise.reject(new CloudError('other', '403 for this file')) : c.provider.read(id, signal)) }, {}, b.timers);
  b.engine.start();
  await edit(b, (s) => s.update('japan', { title: 'Своё' }));
  b.timers.length = 0;
  await b.engine.sync();
  assert.deepEqual([b.engine.status().state, b.engine.status().file], ['damaged', bad.name]);
  assert.ok((await c.files()).some((f) => f.text.includes('Своё')), 'its own edits go out');
  assert.ok(!b.timers.some((ms) => ms < EDIT && ms > 0), 'no backoff');
});

test('a snapshot that cannot be written is housekeeping: no backoff, tried again an hour later', async () => {
  const c = cloud();
  let tries = 0;
  const refusing: CloudProvider = { ...c.provider, create: (name, data, signal) => (name.startsWith('s.') ? (tries++, Promise.reject(new CloudError('other', 'Too large'))) : c.provider.create(name, data, signal)) };
  const a = await device(c, { snapshotEvery: 2 });
  a.engine = engineFor(a.backend, refusing, { snapshotEvery: 2 }, a.timers);
  await a.engine.connect();
  for (let i = 0; i < 4; i++) {
    await edit(a, (s) => s.update('weekly', { title: 'Правка ' + i }));
    await a.engine.sync();
    assert.equal(a.engine.status().state, 'synced');
    assert.equal(a.timers.at(-1), INTERVAL, 'the next exchange at the usual time');
  }
  assert.equal(tries, 1);
  clock.now += 3600_000;
  await edit(a, (s) => s.update('weekly', { title: 'Через час' }));
  await a.engine.sync();
  assert.equal(tries, 2);
});

test('joining from a listing that may have missed a file lists again', async () => {
  const c = cloud();
  const a = await device(c);
  await a.engine.connect();
  await edit(a, (s) => s.update('weekly', { title: 'Пропущенное при входе' }));
  await a.engine.sync();
  const hidden = (await c.files()).find((f) => f.text.includes('Пропущенное при входе'))!.id;
  let racy = true;
  const b = await device(c);
  b.engine = engineFor(b.backend, {
    ...c.provider,
    changes: async (cursor, signal) => {
      const page = await c.provider.changes(cursor, signal);
      return racy && cursor === null ? { ...page, files: page.files.filter((f) => f.id !== hidden), removed: ['gone'] } : page;
    },
  }, {}, b.timers);
  await b.engine.connect();
  racy = false;
  assert.notEqual(b.engine.status().state, 'synced');
  clock.now += 5000;
  await b.engine.sync();
  assert.equal(noteOf(b, 'weekly')?.title, 'Пропущенное при входе');
});

test('a new copy of a name that gave no packet is read at once', async () => {
  const c = cloud();
  const [a, b] = [await device(c), await device(c)];
  await a.engine.connect();
  await b.engine.connect();
  await settle(c, [a, b]);
  await edit(a, (s) => s.update('weekly', { title: 'Вторая копия' }));
  await a.engine.sync();
  const file = (await c.files()).find((f) => f.text.includes('Вторая копия'))!;
  c.fault((x) => (x.op === 'read' && x.name === file.name ? new CloudError('missing', 'Gone') : undefined));
  await b.engine.sync();
  assert.notEqual(noteOf(b, 'weekly')?.title, 'Вторая копия');
  // a repeated its upload after a lost answer: a second file of that name.
  await c.inner.create(file.name, bytes(file.text));
  await b.engine.sync();
  assert.equal(noteOf(b, 'weekly')?.title, 'Вторая копия', 'before the next full listing');
});

test('connect() removes what an interrupted disconnect left', async () => {
  const c = cloud();
  const a = await device(c);
  const read = await a.backend.readSync();
  await a.backend.commitSync({ revision: read.revision, syncRevision: read.syncRevision, nextRevision: 'left', putRecords: [['page:old', '[]'], ['out:Old.1', '{}']] });
  await a.engine.connect();
  assert.ok(!a.backend.data.records.has('page:old') && !a.backend.data.records.has('out:Old.1'));
});

test('disconnect() waits for a commit of connect() or of an exchange, and connect() for a disconnect', async () => {
  for (const during of ['connect', 'exchange'] as const) {
    const c = cloud();
    const a = await device(c);
    if (during === 'exchange') {
      await a.engine.connect();
      await edit(a, (s) => s.update('weekly', { title: 'Во время отключения' }));
    }
    let release = () => {};
    const commit = a.backend.commitSync;
    a.backend.commitSync = async (x) => {
      await new Promise<void>((r) => (release = r));
      return commit(x);
    };
    const running = during === 'connect' ? a.engine.connect() : a.engine.sync();
    for (let i = 0; i < 6; i++) await tick();
    const leaving = a.engine.disconnect();
    a.backend.commitSync = commit;
    release();
    await Promise.all([running, leaving]);
    assert.equal(a.backend.data.records.size, 0, `${during}: nothing stays`);
  }
  // connect() right after disconnect() starts once the records are gone.
  const c = cloud();
  const a = await device(c);
  await a.engine.connect();
  const first = (JSON.parse(a.backend.data.records.get('state')!) as { device: string }).device;
  const leaving = a.engine.disconnect();
  await a.engine.connect();
  await leaving;
  const state = a.backend.data.records.get('state');
  assert.ok(state && (JSON.parse(state) as { device: string }).device !== first, 'connected again as a new device');
});

test('an engine whose storage another engine moved starts again from storage before it commits', async () => {
  const c = cloud();
  const [a, x] = [await device(c), await device(c)];
  await a.engine.connect();
  await x.engine.connect();
  await settle(c, [a, x]);
  const id = () => (JSON.parse(a.backend.data.records.get('state')!) as { device: string }).device;
  const own = id();
  // Another tab: its own provider object, so its calls do not wait in this tab's line.
  const twin = engineFor(a.backend, { ...c.provider });
  twin.start();
  // The twin packages an edit under the shared device id; a must not take it for a restored backup.
  await edit(a, (s) => s.update('lisbon', { title: 'Из близнеца' }));
  await twin.sync();
  await edit(a, (s) => s.update('places', { title: 'Сразу после' }));
  await a.engine.sync();
  assert.equal(id(), own, 'the same device after the other engine committed');
  await edit(x, (s) => s.update('travel', { title: 'Издалека' }));
  await x.engine.sync();
  // The twin applies it; a's merge state in memory is now behind storage.
  await twin.sync();
  assert.equal(noteOf(a, 'travel')?.title, 'Издалека');
  await edit(a, (s) => s.update('weekly', { title: 'Отсюда' }));
  await a.engine.sync();
  // The same while a's own exchange runs: the twin commits between a's pull and a's store.
  await edit(x, (s) => s.update('japan', { title: 'Ещё издалека' }));
  await x.engine.sync();
  let release = () => {};
  c.fault((call) => (call.op === 'changes' ? new Promise<void>((r) => (release = r)) : undefined));
  await edit(a, (s) => s.update('packing', { title: 'Тоже отсюда' }));
  const syncing = a.engine.sync();
  await tick();
  await twin.sync();
  release();
  await syncing;
  assert.equal(id(), own, 'the same device after the other engine committed during the pull');
  twin.stop();
  await settle(c, [a, x]);
  assert.equal(noteOf(x, 'weekly')?.title, 'Отсюда');
  assert.equal(noteOf(x, 'packing')?.title, 'Тоже отсюда');
  assert.equal(noteOf(a, 'japan')?.title, 'Ещё издалека');
});

test('a pull during which another engine committed writes nothing: names that engine still has to read stay', async () => {
  const c = cloud();
  const [a, x] = [await device(c), await device(c)];
  await a.engine.connect();
  await x.engine.connect();
  await settle(c, [a, x]);
  a.engine.stop();
  // Two engines on one storage, no locks: `one` lists and holds the answer, `two` commits meanwhile.
  let hold: Promise<void> | null = null;
  let go = () => {};
  const one = engineFor(a.backend, {
    ...c.provider,
    changes: async (cursor, signal) => {
      const page = await c.provider.changes(cursor, signal);
      if (hold) await hold;
      return page;
    },
  });
  const two = engineFor(a.backend, { ...c.provider });
  one.start();
  two.start();
  await spin();
  hold = new Promise<void>((r) => (go = r));
  const syncing = one.sync();
  await spin();
  hold = null;
  await edit(x, (s) => s.update('travel', { title: 'Прочтётся потом' }));
  await x.engine.sync();
  // `two` lists the new packet, cannot read it yet, and stores its name to read later.
  c.fault((k) => (k.op === 'read' ? new CloudError('offline', 'Network unreachable') : undefined));
  await two.sync();
  const written = a.backend.data.records.get('state');
  assert.match(written!, new RegExp(Object.keys(JSON.parse(written!).files)[0] ?? 'no name'), 'a name to read later');
  go();
  await syncing;
  assert.equal(a.backend.data.records.get('state'), written, 'what the other engine wrote stays');
  for (let i = 0; i < 3; i++) await advance(INTERVAL);
  await Promise.all([one.sync(), two.sync()]);
  assert.equal(noteOf(a, 'travel')?.title, 'Прочтётся потом');
  one.stop();
  two.stop();
});

test('two engines without locks catching up at once both finish, also while typing', async () => {
  live.clear();
  const c = cloud();
  const [a, x] = [await device(c), await device(c)];
  await a.engine.connect();
  await x.engine.connect();
  await settle(c, [a, x]);
  a.engine.stop();
  for (let i = 0; i < 300; i++) {
    await edit(x, (s) => s.update('travel', { title: 'Издалека ' + i }));
    await x.engine.sync();
  }
  const one = engineFor(a.backend, { ...c.provider });
  const two = engineFor(a.backend, { ...c.provider });
  c.calls.length = 0;
  one.start();
  two.start();
  for (let i = 0; i < 40; i++) {
    if (i < 10) {
      a.store.update(i % 2 ? 'weekly' : 'places', { title: 'Здесь ' + i });
      await a.store.flush();
      (i % 2 ? one : two).edited();
    }
    await advance(EDIT);
  }
  assert.equal(noteOf(a, 'travel')?.title, 'Издалека 299', 'both caught up');
  assert.ok(await inCloud(c, 'Здесь 9') && await inCloud(c, 'Здесь 8'), 'and sent what was typed');
  assert.equal(one.status().state, 'synced');
  assert.equal(two.status().state, 'synced');
  // 300 packets: each read once by each engine at most, plus listings and uploads.
  assert.ok(c.calls.length < 2 * 300 + 120, `${c.calls.length} requests`);
  one.stop();
  two.stop();
});

test('typing during a pull is no move: the exchange stores what it pulled and goes on', async () => {
  const c = cloud();
  const [a, x] = [await device(c), await device(c)];
  await a.engine.connect();
  await x.engine.connect();
  await settle(c, [a, x]);
  await edit(x, (s) => s.update('travel', { title: 'Издалека' }));
  await x.engine.sync();
  // Typing lands while the pull is on its way, and again between store's read and its commit.
  let typed = 0;
  const commit = a.backend.commitSync;
  a.backend.commitSync = async (change) => {
    if (typed === 1) {
      typed++;
      a.store.update('weekly', { title: 'Набрано у самого коммита' });
      await a.store.flush();
    }
    return commit(change);
  };
  c.fault((k) => {
    if (k.op !== 'changes' || typed) return undefined;
    typed++;
    a.store.update('places', { title: 'Набрано во время тяги' });
    return a.store.flush();
  });
  c.calls.length = 0;
  await a.engine.sync();
  assert.equal(typed, 2);
  assert.equal(noteOf(a, 'travel')?.title, 'Издалека', 'what was pulled is stored');
  assert.equal(c.calls.filter((k) => k.op === 'changes').length, 1, 'one pull, not started again');
  assert.ok(await inCloud(c, 'Набрано во время тяги') && await inCloud(c, 'Набрано у самого коммита'));
  a.backend.commitSync = commit;
  a.engine.stop();
});

test('after another tab connected again, a pull starts from what storage holds, not from the old state', async () => {
  const c = cloud();
  const [a, x] = [await device(c), await device(c)];
  // a's cursor will expire once: its next pull is then a full listing.
  let expire = false;
  a.engine = engineFor(a.backend, {
    ...c.provider,
    changes: (cursor, signal) => {
      if (cursor === null || !expire) return c.provider.changes(cursor, signal);
      expire = false;
      return Promise.reject(new CloudError('cursor', 'Expired'));
    },
  }, {}, a.timers);
  await a.engine.connect();
  await x.engine.connect();
  await settle(c, [a, x]);
  await edit(x, (s) => s.update('weekly', { title: 'Первая' }));
  await x.engine.sync();
  await edit(x, (s) => s.update('weekly', { title: 'Вторая' }));
  await x.engine.sync();
  await a.engine.sync();
  assert.equal(noteOf(a, 'weekly')?.title, 'Вторая');
  // Another tab disconnects and connects again; its join cannot read the last packet yet.
  const last = (await c.files()).find((f) => f.text.includes('Вторая'))!;
  const tab = engineFor(a.backend, { ...c.provider, read: (id, signal) => (id === last.id ? Promise.reject(new CloudError('offline', 'Dropped')) : c.provider.read(id, signal)) });
  await tab.disconnect();
  await tab.connect();
  tab.stop();
  expire = true;
  await a.engine.sync();
  const applied = (JSON.parse(a.backend.data.records.get('state')!) as { clock: Record<string, number> }).clock;
  const [, dev, seq] = last.name.split('.');
  assert.ok(applied[dev] >= Number(seq), 'the last packet is applied again under the new connection');
});

test('a pull that began under a connection another tab replaced is dropped', async () => {
  const c = cloud();
  const [a, x] = [await device(c), await device(c)];
  await a.engine.connect();
  await x.engine.connect();
  await settle(c, [a, x]);
  await edit(x, (s) => s.update('weekly', { title: 'Последняя' }));
  await x.engine.sync();
  await a.engine.sync();
  const last = (await c.files()).find((f) => f.text.includes('Последняя'))!;
  // a's next pull waits; meanwhile another tab disconnects and connects again, and its join cannot
  // read that packet yet.
  let release = () => {};
  c.fault((call) => (call.op === 'changes' ? new Promise<void>((r) => (release = r)) : undefined));
  const syncing = a.engine.sync();
  await tick();
  const tab = engineFor(a.backend, { ...c.provider, read: (id, signal) => (id === last.id ? Promise.reject(new CloudError('offline', 'Dropped')) : c.provider.read(id, signal)) });
  await tab.disconnect();
  await tab.connect();
  tab.stop();
  release();
  await syncing;
  await a.engine.sync();
  const applied = (JSON.parse(a.backend.data.records.get('state')!) as { clock: Record<string, number> }).clock;
  const [, dev, seq] = last.name.split('.');
  assert.ok(applied[dev] >= Number(seq), 'the new connection still reads it');
});

test('an exchange whose storage moved ends there: no snapshot of the connection that is gone', async () => {
  const c = cloud();
  const locks = webLocks();
  const a = await device(c, { locks, snapshotEvery: 5 });
  const x = await device(c, { snapshotEvery: 1000 });
  await a.engine.connect();
  await x.engine.connect();
  const wait = async () => { for (let i = 0; i < 60; i++) await tick(); };
  const tab = engineFor(a.backend, { ...c.provider }, { locks, snapshotEvery: 5 });
  tab.start();
  await wait();
  for (const t of ['один', 'два', 'три', 'четыре', 'пять', 'шесть']) {
    await edit(x, (s) => s.update('weekly', { title: t }));
    await x.engine.sync();
  }
  // a packages an edit and cannot upload it; then, while a lists, the other tab disconnects and connects again.
  await edit(a, (s) => s.update('travel', { title: 'Не выложено' }));
  c.fault((k) => (k.op === 'create' ? 'reject' : undefined));
  await a.engine.sync();
  let release = () => {};
  c.fault((k) => (k.op === 'changes' ? new Promise<void>((r) => (release = r)) : undefined));
  const syncing = a.engine.sync();
  await wait();
  await tab.disconnect();
  await tab.connect();
  release();
  await syncing;
  const files = await c.files();
  const names = new Set(files.map((f) => f.name));
  for (const f of files.filter((f) => f.name.startsWith('s.'))) {
    const parsed = parseSnapshot(f.text);
    assert.ok(parsed.ok);
    for (const [d, top] of Object.entries(parsed.value.clock)) for (let i = 1; i <= top; i++) assert.ok(names.has(`p.${d}.${i}.json`), `${f.name} covers p.${d}.${i}, not in the cloud`);
  }
  for (const e of [a.engine, tab]) e.stop();
});

test('a connection replaced during an upload writes nothing more, not even a snapshot', async () => {
  const c = cloud();
  const locks = webLocks();
  const a = await device(c, { locks, snapshotEvery: 2 });
  await a.engine.connect();
  const old = (JSON.parse(a.backend.data.records.get('state')!) as { device: string }).device;
  const tab = engineFor(a.backend, { ...c.provider }, { locks, snapshotEvery: 2 });
  tab.start();
  for (let i = 0; i < 60; i++) await tick();
  await edit(a, (s) => s.update('weekly', { title: 'Перед заменой' }));
  let release = () => {};
  c.fault((k) => (k.op === 'create' ? new Promise<void>((r) => (release = r)) : undefined));
  const syncing = a.engine.sync();
  for (let i = 0; i < 60; i++) await tick();
  await tab.disconnect();
  await tab.connect();
  c.calls.length = 0;
  release();
  await syncing;
  assert.ok(!c.calls.some((x) => x.op === 'create' && x.name?.startsWith('s.') && x.name.endsWith(`.${old}.json`)), 'no snapshot under the old device');
  for (const e of [a.engine, tab]) e.stop();
});

test('a wait longer than a timer can hold comes back instead of spinning', async () => {
  const c = cloud();
  const a = await device(c);
  await a.engine.connect();
  c.fault((x) => (x.op === 'changes' ? new CloudError('rate', 'Slow down', 30 * 86_400) : undefined));
  await a.engine.sync();
  assert.ok(a.timers.every((ms) => ms <= 2 ** 31 - 1), 'every timer fits');
});

test('a listing due further away than the longest delay comes from a wrong clock and runs now', async () => {
  const c = cloud();
  const [a, b] = [await device(c), await device(c)];
  await a.engine.connect();
  await b.engine.connect();
  await settle(c, [a, b]);
  const broken = await c.inner.create('p.Stranger.1.json', bytes('{"format":1,"kind":"packet"'));
  clock.now += 30 * 86_400_000;
  await b.engine.sync();
  clock.now -= 30 * 86_400_000;
  await c.inner.remove(broken.id);
  c.calls.length = 0;
  await b.engine.sync();
  assert.ok(c.calls.some((x) => x.name === 'start'), 'a full listing');
  assert.equal(b.engine.status().state, 'synced');
});

test('an edit saved while a read is on its way stays news until a later read shows it', async () => {
  const c = cloud();
  const a = await device(c);
  await a.engine.connect();
  await a.engine.sync();
  // The exchange's last read starts, then the edit lands before that read answers.
  const read = a.backend.readSync;
  let reads = 0;
  a.backend.readSync = async (ids, query) => {
    const result = await read(ids, query);
    if (++reads === 3) await edit(a, (s) => s.update('weekly', { title: 'Посреди чтения' }));
    return result;
  };
  await a.engine.sync();
  a.backend.readSync = read;
  assert.ok(a.backend.data.pending.size > 0);
  assert.notEqual(a.engine.status().state, 'synced');
  assert.ok(a.engine.status().unsent > 0);
  assert.equal(a.timers.at(-1), EDIT, 'the next exchange comes soon');
});

test('one cloud call at a time per provider: a 429 holds the next call, an aborted wait settles, a failure frees the line', async () => {
  const c = cloud();
  const a = await device(c);
  await a.engine.connect();
  // preview() beside connect(): the first gets a 429 while the second waits for its turn.
  const d = await device(c);
  let answer = () => {};
  const held = new Promise<void>((r) => (answer = r));
  let first = true;
  const provider: CloudProvider = {
    ...c.provider,
    changes: async (cursor, signal) => {
      if (first) {
        first = false;
        await held;
        throw new CloudError('rate', 'Slow down', 120);
      }
      return c.provider.changes(cursor, signal);
    },
  };
  d.engine = engineFor(d.backend, provider, {}, d.timers);
  const joining = d.engine.connect().catch((e: CloudError) => e.kind);
  await tick();
  c.calls.length = 0;
  const previewing = d.engine.preview().catch((e: CloudError) => e.kind);
  answer();
  assert.deepEqual(await Promise.all([joining, previewing]), ['rate', 'rate']);
  assert.deepEqual(c.calls, [], 'the waiting call met the deadline at its turn');
  // A call waiting behind a slow one settles at once when its engine stops.
  clock.now += 121_000;
  await d.engine.connect();
  let slow = () => {};
  let hold = false;
  const slowProvider: CloudProvider = {
    ...c.provider,
    read: (id, signal) => (hold ? ((hold = false), new Promise((r) => (slow = () => r(c.provider.read(id, signal))))) : c.provider.read(id, signal)),
  };
  const e = await device(c);
  e.engine = engineFor(e.backend, slowProvider, {}, e.timers);
  await e.engine.connect();
  e.engine.stop();
  hold = true;
  const blocked = e.engine.preview().catch(() => 'stopped');
  await tick();
  e.engine.start();
  const waiting = e.engine.sync();
  await tick();
  e.engine.stop();
  await waiting;
  slow();
  await blocked;
  // A call after a failed one goes through.
  c.fault((x) => (x.op === 'changes' ? 'reject' : undefined));
  await d.engine.sync();
  await d.engine.sync();
  assert.equal(d.engine.status().state, 'synced');
});

test('two disconnects at once, then a connect: the new binding stays', async () => {
  const c = cloud();
  const a = await device(c);
  await a.engine.connect();
  let release = () => {};
  const commit = a.backend.commitSync;
  a.backend.commitSync = async (x) => {
    a.backend.commitSync = commit;
    await new Promise<void>((r) => (release = r));
    return commit(x);
  };
  const one = a.engine.disconnect();
  for (let i = 0; i < 4; i++) await tick();
  const two = a.engine.disconnect();
  const joining = a.engine.connect();
  for (let i = 0; i < 20; i++) await tick();
  release();
  await Promise.all([one, two, joining]);
  assert.ok(a.backend.data.records.has('state'), 'connected');
  await a.engine.sync();
  assert.equal(a.engine.status().state, 'synced');
});

test('a broken copy does not hide a good one of the same name', async () => {
  const c = cloud();
  const [a, b] = [await device(c), await device(c)];
  await a.engine.connect();
  await b.engine.connect();
  await settle(c, [a, b]);
  await edit(a, (s) => s.update('weekly', { title: 'Второй экземпляр' }));
  await a.engine.sync();
  const file = (await c.files()).find((f) => f.text.includes('Второй экземпляр'))!;
  await c.inner.create(file.name, bytes(file.text));
  b.engine = engineFor(b.backend, { ...c.provider, read: (id, signal) => (id === file.id ? Promise.reject(new CloudError('other', 'Forbidden')) : c.provider.read(id, signal)) }, {}, b.timers);
  b.engine.start();
  await b.engine.sync();
  assert.equal(noteOf(b, 'weekly')?.title, 'Второй экземпляр');
});

test('a halt shows even when the last read of storage fails', async () => {
  const c = cloud();
  const a = await device(c);
  await a.engine.connect();
  await a.engine.sync();
  c.fault((x) => (x.op === 'changes' ? new CloudError('auth', 'Expired') : undefined));
  const read = a.backend.readSync;
  let reads = 0;
  a.backend.readSync = async (ids, query) => (++reads === 2 ? Promise.reject(new Error('Storage busy')) : read(ids, query));
  await a.engine.sync();
  a.backend.readSync = read;
  assert.equal(a.engine.status().state, 'signin');
});

test('storage is read in one place only, so every read carries when it began', () => {
  const source = readFileSync('src/sync/engine.ts', 'utf8');
  assert.equal(source.match(/\.readSync\(/g)?.length, 1, 'readSync is called by load() alone');
});

test('a read that began earlier never replaces what a later one showed', async () => {
  const c = cloud();
  const [a, x] = [await device(c), await device(c)];
  await a.engine.connect();
  await x.engine.connect();
  await settle(c, [a, x]);
  a.engine.stop();
  await edit(x, (s) => s.update('travel', { title: 'Издалека' }));
  await x.engine.sync();
  // The startup read, of a storage with nothing pending, answers last of all.
  const read = a.backend.readSync;
  let first = true;
  let late = () => {};
  a.backend.readSync = async (ids, query) => {
    const result = await read(ids, query);
    if (first) {
      first = false;
      await new Promise<void>((r) => (late = r));
    }
    return result;
  };
  // An edit lands right after the exchange stored x's packet: the exchange's last read shows it pending.
  const commit = a.backend.commitSync;
  a.backend.commitSync = async (commitment) => {
    await commit(commitment);
    a.backend.commitSync = commit;
    await edit(a, (s) => s.update('weekly', { title: 'Между чтениями' }));
  };
  a.engine = engineFor(a.backend, c.provider, {}, a.timers);
  a.engine.start();
  // One job at a time: the exchange waits for the startup look, whose read answers late.
  const syncing = a.engine.sync();
  for (let i = 0; i < 4; i++) await tick();
  late();
  await syncing;
  assert.equal(a.engine.status().state, 'working');
  for (let i = 0; i < 4; i++) await tick();
  a.backend.readSync = read;
  assert.ok(a.backend.data.pending.size > 0);
  assert.notEqual(a.engine.status().state, 'synced', 'the old read changes nothing');
  assert.ok(a.engine.status().unsent > 0);
});

test('"not connected" from a read older than an announcement decides nothing', async () => {
  const c = cloud();
  const locks = webLocks();
  const a = await device(c, { locks });
  // Tab A runs on a notebook not connected yet; one exchange's read answers late.
  const read = a.backend.readSync;
  let arm = false;
  let late = () => {};
  a.backend.readSync = async (ids, query) => {
    const result = await read(ids, query);
    if (arm) {
      arm = false;
      await new Promise<void>((r) => (late = r));
    }
    return result;
  };
  a.engine.start();
  for (let i = 0; i < 10; i++) await tick();
  arm = true;
  const exchanging = a.engine.sync();
  for (let i = 0; i < 10; i++) await tick();
  // Tab B connects; storage announces it, and the app calls start() in A.
  const b = engineFor(a.backend, { ...c.provider }, { locks });
  await b.connect();
  b.stop();
  a.engine.start();
  late();
  await exchanging;
  for (let i = 0; i < 10; i++) await tick();
  a.backend.readSync = read;
  await edit(a, (s) => s.update('weekly', { title: 'После подключения в другой вкладке' }));
  a.engine.wake();
  await a.engine.sync();
  assert.ok((await c.files()).some((f) => f.text.includes('После подключения в другой вкладке')), 'A still exchanges');
  a.engine.stop();
});

test('an exchange that ends because storage moved still reports the error it met', async () => {
  const c = cloud();
  const [a, x] = [await device(c), await device(c)];
  await a.engine.connect();
  await x.engine.connect();
  await settle(c, [a, x]);
  await edit(x, (s) => s.update('weekly', { title: 'Прочтётся позже' }));
  await x.engine.sync();
  // a's packet read waits; meanwhile another tab connects again; then the read gets a 429.
  let refuse = () => {};
  c.fault((call) => (call.op === 'read' ? new Promise<void>((_, reject) => (refuse = () => reject(new CloudError('rate', 'Slow down', 120)))) : undefined));
  const syncing = a.engine.sync();
  for (let i = 0; i < 10; i++) await tick();
  const tab = engineFor(a.backend, { ...c.provider });
  await tab.disconnect();
  await tab.connect();
  tab.stop();
  refuse();
  await syncing;
  for (let i = 0; i < 10; i++) await tick();
  assert.notEqual(a.engine.status().state, 'synced');
  c.calls.length = 0;
  clock.now += 3000;
  fire();
  await tick();
  assert.deepEqual(c.calls, [], 'nothing before retryAfter');
});

test('a preview in progress is stopped by stop(), connect() and disconnect() and frees the line', async () => {
  const c = cloud();
  const a = await device(c);
  await a.engine.connect();
  const d = await device(c);
  let hold = true;
  // A request that never answers, but stops on abort as every provider does.
  const never = (signal?: AbortSignal) => new Promise<never>((_, reject) => signal?.addEventListener('abort', () => reject(abortError())));
  d.engine = engineFor(d.backend, { ...c.provider, changes: (cursor, signal) => (hold ? never(signal) : c.provider.changes(cursor, signal)) }, {}, d.timers);
  for (const stop of [() => d.engine.stop(), () => d.engine.disconnect()]) {
    const previewing = d.engine.preview().then(() => 'done', () => 'stopped');
    await tick();
    await stop();
    assert.equal(await previewing, 'stopped');
  }
  const previewing = d.engine.preview().then(() => 'done', () => 'stopped');
  await tick();
  hold = false;
  await d.engine.connect();
  assert.equal(await previewing, 'stopped');
  assert.ok(d.backend.data.records.has('state'), 'the line was free for connect()');
});

test("the engine's own refusal does not move the cloud's deadline; only sync() ends a wait for signing in", async () => {
  const c = cloud();
  const a = await device(c);
  await a.engine.connect();
  c.fault((x) => (x.op === 'changes' ? new CloudError('rate', 'Slow down', 1) : undefined));
  await a.engine.sync();
  clock.now += 999;
  await assert.rejects(a.engine.preview());
  clock.now += 1;
  await a.engine.preview();
  // An announcement from another tab (start()) does not resume after access expired.
  c.fault((x) => (x.op === 'changes' ? new CloudError('auth', 'Expired') : undefined));
  await a.engine.sync();
  assert.equal(a.engine.status().state, 'signin');
  c.calls.length = 0;
  a.engine.start();
  for (let i = 0; i < 6; i++) await tick();
  clock.now += EDIT;
  fire();
  await tick();
  assert.deepEqual(c.calls, []);
  assert.equal(a.engine.status().state, 'signin');
  // Nor after a newer format: only a new app version ends that.
  await a.engine.sync();
  await c.inner.create('p.Future.1.json', bytes('{"format":2,"kind":"packet","device":"Future","seq":1,"pages":[]}'));
  await a.engine.sync();
  assert.equal(a.engine.status().state, 'update');
  c.calls.length = 0;
  a.engine.start();
  clock.now += EDIT;
  fire();
  await tick();
  assert.deepEqual(c.calls, []);
  assert.equal(a.engine.status().state, 'update');
});

const spin = async (n = 60) => {
  for (let i = 0; i < n; i++) await tick();
};
const advance = async (ms: number) => {
  clock.now += ms;
  fire();
  await spin();
};
const inCloud = async (c: Cloud, text: string) => (await c.files()).some((f) => f.text.includes(text));
/** Holds the answer of the next read of this storage until go(). */
function lateReads(backend: SyncBackend) {
  let arm = false;
  let go = () => {};
  const wrapped: SyncBackend = {
    ...backend,
    readSync: async (ids) => {
      const mine = arm;
      arm = false;
      const read = await backend.readSync(ids);
      if (mine) await new Promise<void>((r) => (go = r));
      return read;
    },
  };
  return { backend: wrapped, arm: () => void (arm = true), go: () => go() };
}
/** The cloud as an updated app sees it: a file of the newer format is no obstacle. */
const updated = (p: CloudProvider): CloudProvider => ({
  ...p,
  changes: async (cursor, signal) => {
    const page = await p.changes(cursor, signal);
    return { ...page, files: page.files.filter((f) => !f.name.startsWith('p.Future.')) };
  },
});

for (const announced of [true, false]) {
  test(`a tab waiting for an app update never holds the lock (announced: ${announced})`, async () => {
    const c = cloud();
    const locks = webLocks();
    const a = await device(c, { locks });
    await a.engine.connect();
    const old = a.engine;
    await c.inner.create('p.Future.1.json', bytes('{"format":2,"kind":"packet","device":"Future","seq":1,"pages":[]}'));
    await old.sync();
    await advance(0);
    assert.equal(old.status().state, 'update');
    const fresh = engineFor(a.backend, updated({ ...c.provider }), { locks });
    fresh.start();
    await advance(0);
    await fresh.sync();
    if (announced) {
      old.start();
    }
    await advance(0);
    fresh.stop();
    await advance(0);
    // The updated tab is reloaded and edits.
    const reloaded = engineFor(a.backend, updated({ ...c.provider }), { locks });
    reloaded.start();
    await advance(0);
    a.store.update('weekly', { title: 'Правка после обновления' });
    await a.store.flush();
    reloaded.edited();
    old.edited();
    for (let i = 0; i < 5; i++) await advance(INTERVAL);
    await Promise.race([reloaded.sync(), spin(200)]);
    assert.ok(await inCloud(c, 'Правка после обновления'), 'the updated tab exchanges');
    assert.equal(old['held'], false);
    assert.equal(old.status().state, 'update');
    old.stop();
    reloaded.stop();
  });
}

test('a tab waiting for a sign-in never takes the lock from the tab where the person signed in', async () => {
  const c = cloud();
  const locks = webLocks();
  const a = await device(c, { locks });
  await a.engine.connect();
  a.engine.stop();
  await advance(0);
  let expired = true;
  const provider: CloudProvider = { ...c.provider, changes: async (cursor, signal) => (expired ? Promise.reject(new CloudError('auth', 'Expired')) : c.provider.changes(cursor, signal)) };
  const halted = engineFor(a.backend, provider, { locks });
  halted.start();
  await advance(0);
  await advance(0);
  assert.equal(halted.status().state, 'signin');
  halted.start();
  await advance(0);
  const other = engineFor(a.backend, { ...provider }, { locks });
  other.start();
  await advance(0);
  expired = false;
  a.store.update('weekly', { title: 'После входа' });
  await a.store.flush();
  halted.edited();
  other.edited();
  await Promise.race([other.sync(), spin(200)]);
  for (let i = 0; i < 3; i++) {
    halted.start();
    await advance(INTERVAL);
  }
  assert.ok(await inCloud(c, 'После входа'));
  assert.equal(halted['held'], false);
  halted.stop();
  other.stop();
});

test('a tab waiting for a sign-in shows the truth when the other tab connects again, and the other exchanges', async () => {
  const c = cloud();
  const locks = webLocks();
  const a = await device(c, { locks });
  await a.engine.connect();
  const halted = a.engine;
  c.fault((x) => (x.op === 'changes' ? new CloudError('auth', 'Expired') : undefined));
  await halted.sync();
  await advance(0);
  const other = engineFor(a.backend, { ...c.provider }, { locks });
  await other.disconnect();
  halted.start();
  await advance(0);
  assert.equal(halted.status().state, 'off');
  a.store.update('weekly', { title: 'Новое подключение' });
  await a.store.flush();
  halted.edited();
  await other.connect();
  halted.start();
  for (let i = 0; i < 3; i++) await advance(INTERVAL);
  await Promise.race([other.sync(), spin(200)]);
  assert.ok(await inCloud(c, 'Новое подключение'));
  assert.equal(halted['held'], false);
  halted.stop();
  other.stop();
});

for (const locked of [false, true]) {
  test(`connect() acting on a read from before another tab connected ends with an engine that runs (locks: ${locked})`, async () => {
    const c = cloud();
    const locks = locked ? webLocks() : null;
    const a = await device(c, { locks });
    const late = lateReads(a.backend);
    let offline = false;
    const engine = engineFor(late.backend, { ...c.provider, changes: (cursor, signal) => (offline ? Promise.reject(new CloudError('offline', 'Unreachable')) : c.provider.changes(cursor, signal)) }, { locks });
    late.arm();
    const joining = engine.connect().catch(() => {});
    await spin();
    const other = engineFor(a.backend, { ...c.provider }, { locks });
    await other.connect();
    await spin();
    engine.start();
    await spin();
    offline = true;
    late.go();
    await joining;
    await spin();
    offline = false;
    other.stop();
    a.store.update('weekly', { title: 'Осталась одна вкладка' });
    await a.store.flush();
    engine.edited();
    for (let i = 0; i < 5; i++) {
      engine.wake();
      await advance(INTERVAL);
    }
    await engine.sync();
    assert.ok(a.backend.data.records.has('state'));
    assert.ok(await inCloud(c, 'Осталась одна вкладка'));
    engine.stop();
  });
}

test('an error met before the exchange found the notebook gone still holds the pace', async () => {
  const c = cloud();
  const [a, x] = [await device(c), await device(c)];
  await a.engine.connect();
  await x.engine.connect();
  await settle(c, [a, x]);
  a.engine.stop();
  const late = lateReads(a.backend);
  const engine = engineFor(late.backend, c.provider);
  engine.start();
  await spin();
  await engine.sync();
  await edit(x, (s) => s.update('weekly', { title: 'Прочтётся позже' }));
  await x.engine.sync();
  let refuse = () => {};
  c.fault((k) => (k.op === 'read' ? new Promise<void>((_, reject) => (refuse = () => reject(new CloudError('rate', '503')))) : undefined));
  const syncing = engine.sync();
  await spin();
  const tab = engineFor(a.backend, { ...c.provider });
  await tab.disconnect();
  late.arm();
  refuse();
  await spin();
  await tab.connect();
  tab.stop();
  engine.start();
  c.calls.length = 0;
  late.go();
  await syncing;
  await spin();
  fire();
  await spin();
  assert.deepEqual(c.calls, [], 'the backoff holds');
  engine.stop();
});

test('two previews at once: stop() and connect() end both', async () => {
  const c = cloud();
  const d = await device(c);
  let hold = true;
  const never = (signal?: AbortSignal) => new Promise<never>((_, reject) => signal?.addEventListener('abort', () => reject(abortError())));
  const engine = engineFor(d.backend, { ...c.provider, changes: (cursor, signal) => (hold ? never(signal) : c.provider.changes(cursor, signal)) });
  const first = engine.preview().then(() => 'done', () => 'stopped');
  await tick();
  const second = engine.preview().then(() => 'done', () => 'stopped');
  await tick();
  hold = false;
  await engine.connect();
  assert.deepEqual([await first, await second], ['stopped', 'stopped']);
  assert.ok(d.backend.data.records.has('state'), 'connect() went through');
  engine.stop();
});

test('announcements during reads queue one look each at most, and a notebook not connected stays quiet', async () => {
  const c = cloud();
  const a = await device(c);
  let reads = 0;
  let left = 25;
  let engine: SyncEngine;
  const backend: SyncBackend = {
    ...a.backend,
    readSync: async (ids) => {
      reads++;
      const read = await a.backend.readSync(ids);
      if (left-- > 0) {
        engine.start();
      }
      await tick();
      return read;
    },
  };
  engine = engineFor(backend, c.provider);
  engine.start();
  for (let i = 0; i < 200; i++) await advance(0);
  assert.ok(reads <= 27, `${reads} reads for 25 announcements`);
  assert.deepEqual(c.calls, []);
  assert.equal(engine.status().state, 'off');
  engine.stop();
});

test("typing in another tab is announced on every save; the tab with the lock keeps the usual pace", async () => {
  const c = cloud();
  const locks = webLocks();
  const a = await device(c, { locks });
  await a.engine.connect();
  const holder = a.engine;
  const other = engineFor(a.backend, { ...c.provider }, { locks });
  other.start();
  await spin();
  await settle(c, [a]);
  c.calls.length = 0;
  // Thirty saves within three seconds in the other tab, each announced to the holder.
  for (let i = 0; i < 30; i++) {
    a.store.update('weekly', { title: 'Печатаю ' + i });
    await a.store.flush();
    holder.start();
    clock.now += 100;
    fire();
    await spin(10);
  }
  clock.now += EDIT;
  fire();
  await spin();
  assert.equal(c.calls.filter((x) => x.op === 'changes').length, 1, 'one exchange');
  assert.ok(await inCloud(c, 'Печатаю 29'));
  holder.stop();
  other.stop();
});

test("a retryAfter that answers a call nobody waits for any more still holds every later call", async () => {
  const c = cloud();
  const a = await device(c);
  await a.engine.connect();
  let refuse = () => {};
  c.fault((x) => (x.op === 'changes' ? new Promise<void>((_, reject) => (refuse = () => reject(new CloudError('rate', 'Slow down', 60)))) : undefined));
  const syncing = a.engine.sync();
  await spin(10);
  a.engine.stop();
  await syncing;
  refuse();
  await spin(10);
  a.engine.start();
  c.calls.length = 0;
  await spin();
  await a.engine.sync();
  assert.deepEqual(c.calls, [], 'nothing before the cloud said');
  clock.now += 61_000;
  await a.engine.sync();
  assert.ok(c.calls.length > 0);
});

test('an exchange cut short by connect() on a connected notebook shows nothing as synced before the next read', async () => {
  const c = cloud();
  const [a, x] = [await device(c), await device(c)];
  await a.engine.connect();
  await x.engine.connect();
  await settle(c, [a, x]);
  await edit(x, (s) => s.update('weekly', { title: 'Издалека' }));
  await x.engine.sync();
  // a's exchange stores x's packet; its upload waits, and connect() cuts it short there.
  let release = () => {};
  c.fault((call) => (call.op === 'create' ? new Promise<void>((r) => (release = r)) : undefined));
  const read = a.backend.readSync;
  let hold: Promise<void> | null = null;
  let go = () => {};
  a.backend.readSync = async (ids, query) => {
    const result = await read(ids, query);
    if (hold) await hold;
    return result;
  };
  const syncing = a.engine.sync();
  await spin();
  hold = new Promise<void>((r) => (go = r));
  const connecting = a.engine.connect();
  await syncing;
  await spin();
  assert.notEqual(a.engine.status().state, 'synced', 'its last read never came');
  hold = null;
  go();
  release();
  a.backend.readSync = read;
  await connecting;
  a.engine.stop();
});

/** An edit on x reaches a within a few intervals, by a's own steps only. */
async function arrives(c: Cloud, a: Device, x: Device, title: string) {
  await edit(x, (s) => s.update('weekly', { title }));
  await x.engine.sync();
  c.calls.length = 0;
  for (let i = 0; i < 3 && noteOf(a, 'weekly')?.title !== title; i++) await advance(INTERVAL);
  assert.equal(noteOf(a, 'weekly')?.title, title, 'it arrives');
}

for (const path of ['connect during an exchange', 'a look that cannot read', 'a refused lock', 'connect whose read fails'] as const) {
  test(`an engine that is on and connected always has a next step: ${path}`, async () => {
    live.clear();
    const c = cloud();
    const x = await device(c);
    await x.engine.connect();
    const inner = webLocks();
    let refuse = 0;
    // Locks that refuse the wait in line, `refuse` times.
    const locks = {
      request: (name: string, options: { ifAvailable?: boolean; signal?: AbortSignal }, run: (lock: object | null) => unknown) =>
        !options.ifAvailable && refuse > 0 ? (refuse--, Promise.reject(new Error('Lock refused'))) : inner.request(name, options, run as never),
    } as unknown as LockManager;
    const a = await device(c, path === 'a refused lock' ? { locks } : {});
    await a.engine.connect();
    await settle(c, [a, x]);
    const read = a.backend.readSync;
    if (path === 'connect during an exchange') {
      // A second tap on "Connect" while the first one's exchange runs.
      let go = () => {};
      c.fault((call) => (call.op === 'changes' ? new Promise<void>((r) => (go = r)) : undefined));
      const syncing = a.engine.sync();
      await spin();
      await a.engine.connect();
      go();
      await syncing;
      await spin();
    } else if (path === 'a look that cannot read') {
      // Started again, and its first look cannot read.
      a.engine.stop();
      await spin();
      a.backend.readSync = async () => {
        a.backend.readSync = read;
        throw new Error('Storage busy');
      };
      a.engine.start();
      await spin();
    } else if (path === 'a refused lock') {
      // Another tab holds the lock; this one stops and starts again, and its wait in line is refused.
      a.engine.stop();
      await spin();
      const other = engineFor(a.backend, c.provider, { locks });
      other.start();
      await spin();
      refuse = 1;
      a.engine.start();
      await spin();
      other.stop();
      await spin();
    } else {
      // connect() on the connected notebook cuts an exchange short; its own read fails.
      let go = () => {};
      c.fault((call) => (call.op === 'changes' ? new Promise<void>((r) => (go = r)) : undefined));
      const syncing = a.engine.sync();
      await spin();
      a.backend.readSync = async () => {
        a.backend.readSync = read;
        throw new Error('Storage busy');
      };
      await assert.rejects(a.engine.connect(), /Storage busy/);
      go();
      await syncing;
      await spin();
    }
    // After an abort at once; after a failed read or lock request at the first step of the backoff.
    const wait = { 'connect during an exchange': 0, 'a look that cannot read': 2000, 'a refused lock': 2000, 'connect whose read fails': 0 }[path];
    assert.ok(a.engine['timer'] !== undefined && a.engine['due'] - clock.now <= wait, `a next step within ${wait} ms`);
    await arrives(c, a, x, `Дошло: ${path}`);
    assert.ok(c.calls.length <= 8, 'at the usual pace');
    a.engine.stop();
    x.engine.stop();
  });
}

test('an announcement makes what the status shows old until the look has read', async () => {
  const c = cloud();
  const a = await device(c);
  await a.engine.connect();
  await settle(c, [a]);
  // Another tab saves and announces; this tab is told only by start().
  a.store.update('weekly', { title: 'Из другой вкладки' });
  await a.store.flush();
  a.engine.start();
  assert.notEqual(a.engine.status().state, 'synced', 'an edit may wait in storage');
  await spin();
  assert.equal(a.engine.status().unsent, 1);
  await advance(EDIT);
  assert.ok(await inCloud(c, 'Из другой вкладки'));
  assert.equal(a.engine.status().state, 'synced');
  a.engine.stop();
});

test('a read that began before an announcement never shows "synced"', async () => {
  const c = cloud();
  const a = await device(c);
  await a.engine.connect();
  await settle(c, [a]);
  // Every read of storage waits to be let through.
  const read = a.backend.readSync;
  const waiting: Array<() => void> = [];
  a.backend.readSync = async (ids, query) => {
    const r = await read(ids, query);
    await new Promise<void>((go) => waiting.push(go));
    return r;
  };
  a.engine.start();
  await spin();
  assert.equal(waiting.length, 1, 'a look reads');
  // Meanwhile another tab saves and announces it.
  a.store.update('weekly', { title: 'Из другой вкладки' });
  await a.store.flush();
  a.engine.start();
  waiting.shift()!();
  await spin();
  assert.equal(waiting.length, 1, 'the next look reads');
  assert.notEqual(a.engine.status().state, 'synced', 'the first read began before the save');
  a.backend.readSync = read;
  waiting.shift()!();
  await spin();
  assert.equal(a.engine.status().unsent, 1);
  a.engine.stop();
});

test('a read that began before a restart never shows "synced"', async () => {
  const c = cloud();
  const a = await device(c);
  await a.engine.connect();
  await settle(c, [a]);
  const read = a.backend.readSync;
  const waiting: Array<() => void> = [];
  a.backend.readSync = async (ids, query) => {
    const r = await read(ids, query);
    await new Promise<void>((go) => waiting.push(go));
    return r;
  };
  a.engine.stop();
  await spin();
  assert.equal(waiting.length, 1, "the stop's look reads");
  // While stopped, another tab saves; this tab starts again.
  a.store.update('weekly', { title: 'Пока стояла' });
  await a.store.flush();
  a.engine.start();
  waiting.shift()!();
  await spin();
  assert.notEqual(a.engine.status().state, 'synced', 'that read began before the start');
  a.backend.readSync = read;
  waiting.splice(0).forEach((go) => go());
  await spin();
  assert.equal(a.engine.status().unsent, 1);
  a.engine.stop();
});

test('a retryAfter recorded just before a request goes out holds that request', async () => {
  const c = cloud();
  const a = await device(c);
  await a.engine.connect();
  a.engine.stop();
  let fail = (_: unknown) => {};
  let n = 0;
  const provider: CloudProvider = {
    ...c.provider,
    changes: (cursor, signal) => {
      n++;
      if (n === 1) return new Promise((_, reject) => (fail = reject));
      return c.provider.changes(cursor, signal);
    },
  };
  const engine = engineFor(a.backend, provider);
  const first = engine.preview().catch(() => {});
  await spin();
  assert.equal(n, 1);
  engine.stop();
  await first;
  await spin();
  // The answer nobody waits for any more brings a retryAfter; a request asked for just before or just
  // after it arrives is held.
  for (const before of [true, false]) {
    n = 1;
    const second = before ? engine.preview() : null;
    fail(new CloudError('rate', '429', 60));
    await assert.rejects(second ?? engine.preview(), (e: unknown) => e instanceof CloudError && e.kind === 'rate');
    assert.equal(n, 1, `no request before retryAt (asked ${before ? 'before' : 'after'})`);
    engine.stop();
    await advance(61_000);
    // A new request that hangs, then is let go, for the next round.
    const again = engine.preview().catch(() => {});
    n = 0;
    await spin();
    engine.stop();
    await again;
    await spin();
  }
});

test('two engines on one provider: a 429 that arrives as the other asks holds the other', async () => {
  const c = cloud();
  const a = await device(c);
  await a.engine.connect();
  a.engine.stop();
  let fail = (_: unknown) => {};
  let n = 0;
  const provider: CloudProvider = {
    ...c.provider,
    changes: (cursor, signal) => {
      n++;
      if (n === 1) return new Promise((_, reject) => (fail = reject));
      return c.provider.changes(cursor, signal);
    },
  };
  const [one, two] = [engineFor(a.backend, provider), engineFor(a.backend, provider)];
  const first = one.preview().catch(() => {});
  await spin();
  const second = two.preview();
  fail(new CloudError('rate', '429', 60));
  await assert.rejects(second, (e: unknown) => e instanceof CloudError && e.kind === 'rate');
  await first;
  assert.equal(n, 1, 'no request before retryAt');
  one.stop();
  two.stop();
});

test('two engines without locks, a cursor new on every check: idle, they do not wake each other', async () => {
  live.clear();
  const c = cloud();
  const a = await device(c);
  await a.engine.connect();
  await settle(c, [a]);
  a.engine.stop();
  await spin();
  let checks = 0;
  let fresh = 0;
  // An opaque cursor that changes on every check, as the contract allows.
  const provider = (): CloudProvider => ({
    ...c.provider,
    changes: async (cursor, signal) => {
      checks++;
      const page = await c.provider.changes(cursor === null ? null : (JSON.parse(cursor) as [string])[0], signal);
      return { ...page, cursor: JSON.stringify([page.cursor, fresh++]) };
    },
  });
  const engines: SyncEngine[] = [];
  // Each commit lands at once and is announced to the other engine; its answer comes a little later.
  const backendOf = (i: number): SyncBackend => ({
    ...a.backend,
    commitSync: async (change) => {
      const r = await a.backend.commitSync(change);
      engines[1 - i]?.start();
      for (let k = 0; k < 6; k++) await tick();
      return r;
    },
  });
  engines.push(engineFor(backendOf(0), provider()), engineFor(backendOf(1), provider()));
  engines[0].start();
  await spin();
  engines[1].start();
  await spin();
  const turns = async (n: number) => {
    for (let i = 0; i < n; i++) {
      clock.now += 1;
      fire();
      await tick();
    }
  };
  // The first exchanges of both, then ten idle seconds.
  await turns(1000);
  checks = 0;
  await turns(10_000);
  assert.equal(checks, 0, 'no check before the interval');
  engines.forEach((e) => e.stop());
});

test('a tab halted for another account goes on when the notebook is back, even if that look cannot read', async () => {
  live.clear();
  const c = cloud();
  const x = await device(c);
  await x.engine.connect();
  const d = await device(c);
  await d.engine.connect();
  d.engine.stop();
  await spin();
  let fail = false;
  const tab = engineFor({
    ...d.backend,
    readSync: async (ids, query) => {
      if (fail) {
        fail = false;
        throw new Error('Storage busy');
      }
      return d.backend.readSync(ids, query);
    },
  }, c.provider);
  tab.start();
  await advance(0);
  // Another tab connects account 2, and later account 1 again.
  const other = engineFor(d.backend, cloud().provider, { account: 'google:2' });
  await other.disconnect();
  await other.connect();
  other.stop();
  tab.start();
  await spin();
  assert.equal(tab.status().state, 'account');
  await other.disconnect();
  const back = engineFor(d.backend, { ...c.provider });
  await back.connect();
  back.stop();
  await spin();
  // The look on that announcement cannot read.
  fail = true;
  tab.start();
  await spin();
  await edit(x, (s) => s.update('weekly', { title: 'Оттуда' }));
  await x.engine.sync();
  for (let i = 0; i < 3; i++) await advance(INTERVAL);
  assert.equal(noteOf(d, 'weekly')?.title, 'Оттуда', 'it exchanges again');
  tab.stop();
  x.engine.stop();
});

test('after a pull thrown away, "synced" waits for an exchange that stores one', async () => {
  live.clear();
  const c = cloud();
  const [a, x] = [await device(c), await device(c)];
  await a.engine.connect();
  await x.engine.connect();
  await settle(c, [a, x]);
  a.engine.stop();
  await spin();
  let hold: Promise<void> | null = null;
  let go = () => {};
  // `one` reads packets slowly.
  const one = engineFor(a.backend, {
    ...c.provider,
    read: async (id, signal) => {
      const r = await c.provider.read(id, signal);
      if (hold) await hold;
      return r;
    },
  });
  one.start();
  await advance(0);
  await edit(x, (s) => s.update('weekly', { title: 'Оттуда' }));
  a.store.update('travel', { title: 'Отсюда' });
  await a.store.flush();
  // `two` lists before x's packet is in the cloud, and its answer comes late.
  let list = () => {};
  const listed = new Promise<void>((r) => (list = r));
  const two = engineFor(a.backend, {
    ...c.provider,
    changes: async (cursor, signal) => {
      const page = await c.provider.changes(cursor, signal);
      await listed;
      return page;
    },
  });
  two.start();
  await spin();
  const twoSyncing = two.sync();
  await spin();
  await x.engine.sync();
  hold = new Promise<void>((r) => (go = r));
  const states: string[] = [];
  one.subscribe(() => states.push(one.status().state));
  const syncing = one.sync();
  await spin();
  // two commits the edit made here while one reads x's packet: one's pull is thrown away.
  list();
  await twoSyncing;
  await spin();
  // An announcement: its look reads storage, which knows nothing of x's packet.
  one.start();
  await spin();
  hold = null;
  go();
  await syncing;
  await spin();
  assert.notEqual(noteOf(a, 'weekly')?.title, 'Оттуда', 'not applied yet');
  assert.notEqual(one.status().state, 'synced', 'a packet seen and not applied');
  await advance(0);
  assert.equal(noteOf(a, 'weekly')?.title, 'Оттуда');
  assert.equal(one.status().state, 'synced');
  one.stop();
  two.stop();
  x.engine.stop();
});

test('a waiting tab whose pull saw a packet is synced once the tab with the lock has stored it', async () => {
  live.clear();
  const c = cloud();
  const locks = webLocks();
  const [a, x] = [await device(c, { locks }), await device(c)];
  await a.engine.connect();
  await x.engine.connect();
  await settle(c, [a, x]);
  await edit(x, (s) => s.update('weekly', { title: 'Оттуда' }));
  await x.engine.sync();
  // a's pull sees x's packet; a stops while reading it, and another tab takes the lock.
  let go = () => {};
  c.fault((k) => (k.op === 'read' ? new Promise<void>((r) => (go = r)) : undefined));
  const syncing = a.engine.sync();
  await spin();
  a.engine.stop();
  await syncing;
  const b = engineFor(a.backend, { ...c.provider }, { locks });
  b.start();
  await spin();
  a.engine.start();
  go();
  await b.sync();
  assert.equal(noteOf(a, 'weekly')?.title, 'Оттуда');
  // b's commit is announced to a.
  a.engine.start();
  await spin();
  assert.equal(a.engine['held'], false);
  assert.equal(a.engine.status().state, 'synced');
  a.engine.stop();
  b.stop();
  x.engine.stop();
});

test('after another engine committed during the upload, the next exchange follows what storage holds now', async () => {
  live.clear();
  const c = cloud();
  const a = await device(c);
  await a.engine.connect();
  await settle(c, [a]);
  await edit(a, (s) => s.update('travel', { title: 'Отсюда' }));
  let go = () => {};
  c.fault((k) => (k.op === 'create' ? new Promise<void>((r) => (go = r)) : undefined));
  const syncing = a.engine.sync();
  await spin();
  // Meanwhile another engine stores that a full listing is owed in 5 seconds.
  const read = await a.backend.readSync();
  const state = JSON.parse(read.records.find(([k]) => k === 'state')![1]);
  await a.backend.commitSync({
    revision: read.revision, syncRevision: read.syncRevision, nextRevision: 'other',
    putRecords: [['state', JSON.stringify({ ...state, gen: 'other', suspect: true, relistAt: clock.now + 5000, relistDelay: 5000 })]],
  });
  go();
  await syncing;
  assert.ok(a.engine['due'] - clock.now <= 5000, `next exchange in ${a.engine['due'] - clock.now} ms`);
  a.engine.stop();
});

test('a lock lost while held drops its timer: the next step asks for it again soon', async () => {
  live.clear();
  const c = cloud();
  let lose = () => {};
  // A lock that is granted, and later taken away (as with steal).
  const locks = {
    request: (_name: string, _options: unknown, run: (lock: object | null) => Promise<unknown>) => new Promise((resolve, reject) => {
      lose = () => reject(new Error('Lock stolen'));
      setImmediate(() => void run({}).then(resolve));
    }),
  } as unknown as LockManager;
  const a = await device(c, { locks });
  await a.engine.connect();
  await spin();
  assert.ok(a.engine['held']);
  assert.ok(a.engine['due'] - clock.now > 2000, 'the usual interval');
  lose();
  await spin();
  assert.equal(a.engine['held'], false);
  assert.ok(a.engine['timer'] !== undefined && a.engine['due'] - clock.now <= 2000, 'asked for again within the first backoff');
  a.engine.stop();
});

test('stopped while a commit runs, a job changes nothing more and calls no cloud', async () => {
  for (const which of ['store', 'finish'] as const) {
    const c = cloud();
    const [a, x] = [await device(c), await device(c)];
    await a.engine.connect();
    await x.engine.connect();
    await settle(c, [a, x]);
    await edit(x, (s) => s.update('weekly', { title: 'Оттуда' }));
    await x.engine.sync();
    await edit(a, (s) => s.update('travel', { title: 'Отсюда' }));
    const commit = a.backend.commitSync;
    let go = () => {};
    let held = false;
    // store: the commit of what was pulled; finish: the one after the upload.
    a.backend.commitSync = async (change) => {
      if (!held && (which === 'store' || c.calls.some((k) => k.op === 'create'))) {
        held = true;
        await new Promise<void>((r) => (go = r));
      }
      return commit(change);
    };
    c.calls.length = 0;
    const syncing = a.engine.sync();
    for (let i = 0; i < 20 && !held; i++) await spin(5);
    assert.ok(held, which);
    const before = { gen: a.engine['gen'], sent: [...a.engine['sent']], replica: a.engine['replica'] };
    const calls = c.calls.length;
    a.engine.stop();
    go();
    await syncing;
    await spin();
    assert.equal(c.calls.length, calls, `${which}: no cloud call after the stop`);
    assert.deepEqual({ gen: a.engine['gen'], sent: [...a.engine['sent']], replica: a.engine['replica'] }, before, `${which}: no field changed`);
    a.backend.commitSync = commit;
    a.engine.start();
    await settle(c, [a, x]);
    a.engine.stop();
    x.engine.stop();
  }
});

test('stopped while a commit fails, the merge state goes back to what storage holds', async () => {
  const c = cloud();
  const a = await device(c);
  await a.engine.connect();
  await settle(c, [a]);
  await edit(a, (s) => s.update('travel', { title: 'Не потерять' }));
  const commit = a.backend.commitSync;
  let fail = () => {};
  a.backend.commitSync = () => new Promise((_, reject) => (fail = () => reject(new Error('Disk full'))));
  const syncing = a.engine.sync();
  await spin();
  a.engine.stop();
  fail();
  await syncing;
  a.backend.commitSync = commit;
  a.engine.start();
  await spin();
  await a.engine.sync();
  assert.ok(await inCloud(c, 'Не потерять'), 'the edit is sent');
  assert.equal(a.backend.data.pending.size, 0);
  a.engine.stop();
});

test('stopped by a listener of the report that ends joining, connect() asks for nothing more', async () => {
  const c = cloud();
  const a = await device(c);
  let stopped = false;
  const off = a.engine.subscribe(() => {
    if (!stopped && a.engine['joining'] === false && a.backend.data.records.has('state')) {
      stopped = true;
      a.engine.stop();
    }
  });
  c.calls.length = 0;
  await a.engine.connect();
  off();
  const calls = c.calls.length;
  for (let i = 0; i < 3; i++) await advance(INTERVAL);
  assert.ok(stopped);
  assert.equal(a.engine['on'], false);
  assert.equal(a.engine['lock'], null);
  assert.equal(c.calls.length, calls, 'stopped');
});

test('connect() while another tab holds the lock shows the notebook connected', async () => {
  const c = cloud();
  const locks = webLocks();
  const a = await device(c, { locks });
  await a.engine.connect();
  const b = await device(c, { locks });
  await b.engine.connect();
  assert.equal(b.engine['held'], false);
  assert.notEqual(b.engine.status().state, 'off', 'connected, waiting for the lock');
  a.engine.stop();
  b.engine.stop();
});

test('a provider that throws at once is paced like one that rejects', async () => {
  const c = cloud();
  const a = await device(c);
  await a.engine.connect();
  let n = 0;
  const provider: CloudProvider = {
    ...c.provider,
    changes: (cursor, signal) => {
      n++;
      if (n === 1) throw new CloudError('rate', '429', 60);
      return c.provider.changes(cursor, signal);
    },
  };
  a.engine.stop();
  const engine = engineFor(a.backend, provider);
  engine.start();
  await spin();
  await engine.sync();
  assert.equal(n, 1);
  await engine.sync();
  assert.equal(n, 1, 'no call before retryAt');
  await advance(61_000);
  await engine.sync();
  assert.ok(n > 1);
  engine.stop();
});

test('a sign-in met on the way wins over a storage error after it', async () => {
  const c = cloud();
  const [a, x] = [await device(c), await device(c)];
  await a.engine.connect();
  await x.engine.connect();
  await settle(c, [a, x]);
  await edit(x, (s) => s.update('weekly', { title: 'Оттуда' }));
  await x.engine.sync();
  c.fault((k) => (k.op === 'read' ? new CloudError('auth', 'Sign in again') : undefined));
  const commit = a.backend.commitSync;
  a.backend.commitSync = async () => {
    a.backend.commitSync = commit;
    throw new Error('Disk full');
  };
  await a.engine.sync();
  assert.equal(a.engine.status().state, 'signin');
  a.engine.stop();
});

test('joining: a sign-in met on the way wins over a storage error after it', async () => {
  const c = cloud();
  const x = await device(c);
  await x.engine.connect();
  await edit(x, (s) => s.update('weekly', { title: 'Оттуда' }));
  await x.engine.sync();
  const a = await device(c);
  c.fault((k) => (k.op === 'read' ? new CloudError('auth', 'Sign in again') : undefined));
  const commit = a.backend.commitSync;
  a.backend.commitSync = async () => {
    a.backend.commitSync = commit;
    throw new Error('Disk full');
  };
  await assert.rejects(a.engine.connect(), (e: unknown) => e instanceof CloudError && e.kind === 'auth');
  a.engine.stop();
  x.engine.stop();
});

test('a connect() or disconnect() that fails shows storage as it is', async () => {
  const c = cloud();
  const a = await device(c);
  a.engine.start();
  await spin();
  c.fault((k) => (k.op === 'changes' ? new CloudError('offline', 'Network unreachable') : undefined));
  await assert.rejects(a.engine.connect());
  await spin();
  assert.equal(a.engine.status().state, 'off', 'not connected');
  await a.engine.connect();
  await spin();
  const read = a.backend.readSync;
  a.backend.readSync = async () => {
    a.backend.readSync = read;
    throw new Error('Storage busy');
  };
  await assert.rejects(a.engine.disconnect(), /Storage busy/);
  await spin();
  assert.equal(a.engine.status().state, 'synced', 'still connected, and nothing unsent');
  a.engine.stop();
});

test('random runs with faults and restarts converge', async () => {
  const runs = Number(process.env.ENGINE_RUNS ?? 12);
  for (let seed = 1; seed <= runs; seed++) {
    const rnd = random(seed);
    const pick = <T>(list: T[]) => list[Math.floor(rnd() * list.length)];
    const c = cloud(memoryProvider({ pageSize: 3 }));
    const devices: Device[] = [];
    for (let i = 0; i < 3; i++) devices.push(await device(c, { snapshotEvery: 5 }));
    try {
      // Connecting rejects while the cloud cannot be read; the person tries again.
      const join = async (d: Device) => {
        for (;;) if (await d.engine.connect().then(() => true, () => false)) return;
      };
      for (const d of devices) await join(d);
      for (let step = 0; step < 60; step++) {
        const d = pick(devices);
        const roll = rnd();
        if (roll < 0.45) {
          const ids = Object.keys(d.store.getSnapshot().notes).filter((id) => !d.store.getSnapshot().notes[id].deletedAt);
          const id = pick(ids);
          const r = rnd();
          await edit(d, (s) => {
            if (r < 0.15 || !id) s.create(rnd() < 0.5 ? id ?? null : null);
            else if (r < 0.7) s.update(id, { title: 'т' + Math.floor(rnd() * 100) });
            else if (r < 0.8) s.move(id, null);
            else if (r < 0.9) s.trash(id);
            else s.update(id, { favorite: rnd() < 0.5 });
          });
        } else if (roll < 0.85) {
          const f = rnd();
          if (f < 0.1) c.fault((x) => (x.op === 'create' ? 'lose' : undefined));
          else if (f < 0.15) c.fault((x) => (x.op === 'changes' ? 'reject' : undefined));
          else if (f < 0.2) c.fault((x) => (x.op === 'read' ? new CloudError('rate', 'Busy') : undefined));
          await d.engine.sync();
        } else if (roll < 0.95) {
          // Restart: a new engine on the same storage.
          d.engine.stop();
          d.engine = engineFor(d.backend, c.provider, { snapshotEvery: 5 }, d.timers);
          d.engine.start();
        } else if (devices.length < 5) {
          const late = await device(c, { snapshotEvery: 5 });
          await join(late);
          devices.push(late);
        }
      }
      await settle(c, devices);
    } catch (e) {
      throw new Error(`Engine run failed with seed ${seed}: ${(e as Error).message}`, { cause: e });
    }
  }
});

test('packets read back exactly as stored', () => {
  const p: Packet = { format: 1, kind: 'packet', device: 'D', seq: 1, pages: [] };
  assert.deepEqual(parsePacket(encodePacket(p)), { ok: true, value: p });
});

// ---- Files lost in the cloud ----

/** Deletes cloud files, as the person might in Drive: all of them, or those `which` picks. */
async function lose(c: Cloud, which: (f: CloudFile & { text: string }) => boolean = () => true) {
  for (const f of await c.files()) if (which(f)) await c.inner.remove(f.id);
}
/** Recovery snapshots in the cloud. */
const snapshotsIn = async (c: Cloud) => (await c.files()).filter((f) => f.name.startsWith('r.')).length;

/** A device that connects now, with no notes of its own, and what it ends with. */
async function newcomer(c: Cloud): Promise<Device> {
  const d = await device(c, {}, {});
  await d.engine.connect();
  return d;
}

test('the folder deleted: a device that has the notes puts them back, and says synced only once it has, also after a restart', async () => {
  const c = cloud();
  const [a, b] = [await device(c), await device(c)];
  await a.engine.connect();
  await b.engine.connect();
  await edit(a, (s) => s.update('weekly', { title: 'Важное' }));
  await settle(c, [a, b]);
  const notes = stored(a.backend);
  await lose(c);
  // The snapshot is refused at first: the status stays at working, through a restart too.
  c.fault((x) => (x.op === 'create' && x.name?.startsWith('r.') ? new CloudError('other', 'Too large') : undefined));
  await a.engine.sync();
  assert.equal(await snapshotsIn(c), 0);
  assert.equal(a.engine.status().state, 'working', 'the cloud cannot serve a new device');
  a.engine.stop();
  a.engine = engineFor(a.backend, c.provider, {}, a.timers);
  a.engine.start();
  for (let i = 0; i < 5; i++) await tick();
  assert.equal(a.engine.status().state, 'working', 'what is owed is stored');
  // The same engine waits an hour after a refusal; one started again tries at once.
  await a.engine.sync();
  assert.equal(await snapshotsIn(c), 1);
  assert.equal(a.engine.status().state, 'synced');
  // Nothing was read as a deletion.
  assert.equal(stored(a.backend), notes);
  await b.engine.sync();
  assert.equal(stored(b.backend), notes);
  const fresh = await newcomer(c);
  await settle(c, [a, b, fresh]);
  assert.equal(stored(fresh.backend), notes);
  assert.equal(await snapshotsIn(c), 1, 'one snapshot, by one device');
});

test('the folder deleted on Drive: create makes a new one, and a new device gets every note', async () => {
  const drive = await new FakeDrive().start();
  try {
    const c = cloud(googleDriveProvider({ fetch: drive.fetch }));
    const [a, b] = [await device(c), await device(c)];
    await a.engine.connect();
    await b.engine.connect();
    await edit(b, (s) => s.update('travel', { title: 'Поездки' }));
    await settle(c, [a, b]);
    const notes = stored(a.backend);
    drive.destroy(drive.tagged('sync-folder')[0].id, { linger: true });
    await a.engine.sync();
    await b.engine.sync();
    assert.deepEqual([a.engine.status().state, b.engine.status().state], ['synced', 'synced']);
    const fresh = { ...(await device(c, {}, {})) };
    fresh.engine = engineFor(fresh.backend, googleDriveProvider({ fetch: drive.fetch }), {}, fresh.timers);
    await fresh.engine.connect();
    assert.equal(stored(fresh.backend), notes);
    assert.equal(drive.tagged('sync-folder').length, 1);
  } finally {
    await drive.stop();
  }
});

test('some files deleted: a device waiting for a lost packet takes in the snapshot that covers it, its own edits kept', async () => {
  const c = cloud();
  const [a, b] = [await device(c), await device(c)];
  await a.engine.connect();
  await b.engine.connect();
  await settle(c, [a, b]);
  await edit(a, (s) => s.update('weekly', { title: 'Первая' }));
  await a.engine.sync();
  const own = (JSON.parse(a.backend.data.records.get('state')!) as { device: string }).device;
  const first = (await c.files()).find((f) => f.name.startsWith(`p.${own}.`) && f.text.includes('Первая'))!;
  await edit(a, (s) => s.update('travel', { title: 'Вторая' }));
  await a.engine.sync();
  await lose(c, (f) => f.id === first.id);
  // b has an edit of its own, committed and not sent yet, and another not even committed.
  await edit(b, (s) => s.update('weekly', { icon: 'Звезда' }));
  await b.engine.sync();
  assert.equal(b.engine.status().state, 'damaged', 'a packet is missing');
  await edit(b, (s) => s.update('travel', { favorite: true }));
  await a.engine.sync();
  // Each device that saw the loss pays what it has applied, once: b its own, a the packet b lacks.
  const paid = await snapshotsIn(c);
  assert.equal(paid, 2, 'the device that has the packet owes a snapshot and writes it');
  c.calls.length = 0;
  await b.engine.sync();
  assert.ok(c.calls.some((x) => x.op === 'read' && x.name?.startsWith('r.')), 'the snapshot is read');
  assert.deepEqual([noteOf(b, 'weekly')?.title, noteOf(b, 'weekly')?.icon], ['Первая', 'Звезда']);
  assert.deepEqual([noteOf(b, 'travel')?.title, noteOf(b, 'travel')?.favorite], ['Вторая', true]);
  // The full listing a missing packet made due finds nothing missing now.
  clock.now += 5000;
  await settle(c, [a, b]);
  assert.equal(await snapshotsIn(c), paid);
  const fresh = await newcomer(c);
  await settle(c, [a, b, fresh]);
});

test('a device away while packets vanish takes in the snapshot when it is back, and writes none', async () => {
  const c = cloud();
  const [a, b, away] = [await device(c), await device(c), await device(c)];
  for (const d of [a, b, away]) await d.engine.connect();
  await settle(c, [a, b, away]);
  away.engine.stop();
  await edit(a, (s) => s.update('weekly', { title: 'Пока его не было' }));
  await settle(c, [a, b]);
  await lose(c, (f) => f.name.startsWith('p.'));
  await a.engine.sync();
  await b.engine.sync();
  const written = await snapshotsIn(c);
  assert.ok(written >= 1 && written <= 2, `${written} snapshots`);
  away.engine.start();
  await tick();
  await away.engine.sync();
  assert.equal(noteOf(away, 'weekly')?.title, 'Пока его не было');
  assert.equal(away.engine.status().state, 'synced');
  assert.equal(await snapshotsIn(c), written, 'the device that was away writes none');
  const fresh = await newcomer(c);
  await settle(c, [a, b, away, fresh]);
  assert.equal(noteOf(fresh, 'weekly')?.title, 'Пока его не было');
});

test('devices that each hold what the other lacks recover at once and stop', async () => {
  const c = cloud();
  const [a, b, d] = [await device(c), await device(c), await device(c)];
  for (const x of [a, b, d]) await x.engine.connect();
  await settle(c, [a, b, d]);
  // Each one's edit reaches no other device before the whole folder goes.
  await edit(a, (s) => s.update('weekly', { title: 'От A' }));
  await edit(b, (s) => s.update('travel', { title: 'От B' }));
  await edit(d, (s) => s.update('weekly', { icon: 'От D' }));
  for (const x of [a, b, d]) await x.engine.sync();
  await lose(c);
  await Promise.all([a, b, d].map((x) => x.engine.sync()));
  await settle(c, [a, b, d]);
  const count = await snapshotsIn(c);
  assert.ok(count <= 6, `${count} snapshots`);
  // Idle: no more snapshots, only change checks (settle checked that), also an hour later.
  clock.now += 3600_000;
  await settle(c, [a, b, d]);
  assert.equal(await snapshotsIn(c), count);
  const fresh = await newcomer(c);
  await settle(c, [a, b, d, fresh]);
  assert.deepEqual([noteOf(fresh, 'weekly')?.title, noteOf(fresh, 'weekly')?.icon, noteOf(fresh, 'travel')?.title], ['От A', 'От D', 'От B']);
});

test('the only device with a note offline puts it back when it returns', async () => {
  const c = cloud();
  const [a, b] = [await device(c), await device(c)];
  await a.engine.connect();
  await b.engine.connect();
  await settle(c, [a, b]);
  await edit(a, (s) => s.update('weekly', { title: 'Только у A' }));
  await a.engine.sync();
  a.engine.stop();
  await lose(c, (f) => f.text.includes('Только у A'));
  await b.engine.sync();
  assert.notEqual(noteOf(b, 'weekly')?.title, 'Только у A');
  // b saw a removal: it pays what it holds, which is not the note, and reads nothing as a deletion.
  assert.equal(await snapshotsIn(c), 1);
  a.engine.start();
  await tick();
  await a.engine.sync();
  assert.equal(await snapshotsIn(c), 2);
  const fresh = await newcomer(c);
  await settle(c, [a, b, fresh]);
  assert.equal(noteOf(fresh, 'weekly')?.title, 'Только у A');
});

test('a packet only an older snapshot covers, its maker gone: a device that joins takes that snapshot in', async () => {
  const c = cloud();
  const page = (id: string, title: string): Note => ({ ...seedNotes(1).weekly, id, title, parentId: null });
  // Device G made three packets and a snapshot of them, then was never seen again.
  const g = Replica.create('G');
  const packets: Packet[] = [];
  for (const title of ['один', 'два', 'три']) packets.push(g.commit({ [`g-${title}`]: page(`g-${title}`, title) }).packet!);
  await c.inner.create('s.3.G.json', bytes(encodeSnapshot(g.snapshot())));
  // H saw only G's first packet, made five of its own and the newest snapshot.
  const h = Replica.create('H');
  h.receive([packets[0]]);
  for (let i = 1; i <= 5; i++) packets.push(h.commit({ [`h-${i}`]: page(`h-${i}`, 'H ' + i) }).packet!);
  await c.inner.create('s.6.H.json', bytes(encodeSnapshot(h.snapshot())));
  // G's second packet is deleted; its third is still there.
  for (const p of packets) if (!(p.device === 'G' && p.seq === 2)) await c.inner.create(`p.${p.device}.${p.seq}.json`, bytes(encodePacket(p)));
  // The newest snapshot leaves G.2 missing: the full listing that makes due reads the listed snapshots for it.
  const b = await newcomer(c);
  clock.now += 5000;
  await b.engine.sync();
  assert.deepEqual(['один', 'два', 'три'].map((t) => noteOf(b, `g-${t}`)?.title), ['один', 'два', 'три']);
  assert.equal(b.engine.status().state, 'synced');
  // G.2 is in no packet and no recovery snapshot: the device that took it in owes it, and pays.
  assert.equal(await snapshotsIn(c), 1);
  const fresh = await newcomer(c);
  clock.now += 5000;
  await fresh.engine.sync();
  assert.equal(stored(fresh.backend), stored(b.backend), 'a new device gets it the same way');
  await settle(c, [b, fresh]);
});

// ---- Losses that only the snapshots of every maker, or a careful listing, can heal ----

const plain = (id: string): Note => ({ ...seedNotes(1).weekly, id, title: id, parentId: null });
const namesOf = (d: Device) => [...d.backend.data.notes.keys()].sort();
/** Exchanges hours apart, so every listing and retry that is due runs. */
async function hours(d: Device, n = 6) {
  for (let i = 0; i < n; i++) {
    clock.now += 5 * 3600_000;
    await d.engine.sync();
  }
}
const total = (r: Replica) => Object.values(r.applied()).reduce((s, a) => s + a, 0);
const putSnapshot = (c: Cloud, r: Replica, kind: 'r' | 's' = 'r') => c.inner.create(`${kind}.${total(r)}.${r.device}.json`, bytes(encodeSnapshot(r.snapshot())));
const putPacket = (c: Cloud, p: Packet) => c.inner.create(`p.${p.device}.${p.seq}.json`, bytes(encodePacket(p)));
const made = (r: Replica, id: string) => r.commit({ [id]: plain(id) }).packet!;

test('a packet whose upload was confirmed while it was still stored, then deleted, is owed in a snapshot', async () => {
  const c = cloud();
  const a = await device(c, {}, { mine: plain('mine') });
  c.fault((x) => (x.op === 'create' ? 'reject' : undefined));
  await a.engine.connect();
  await edit(a, (s) => s.update('mine', { title: 'новое' }));
  // The first packet goes up, the second does not: both are still stored when the loss is listed.
  c.fault((x) => (x.op === 'create' && x.name?.endsWith('.2.json') ? 'reject' : undefined));
  await a.engine.sync();
  await lose(c);
  await hours(a);
  const fresh = await newcomer(c);
  assert.equal(stored(fresh.backend), stored(a.backend));
  await settle(c, [a, fresh]);
});

test('case 1: two devices that each pay their own loss read each other\'s recovery snapshot, also when one then goes away', async () => {
  const c = cloud();
  const a = await device(c, {}, { one: plain('one') });
  const b = await device(c, {}, { two: plain('two') });
  // They connect at once: neither has read the other's packet when the folder goes.
  await Promise.all([a.engine.connect(), b.engine.connect()]);
  await lose(c);
  await Promise.all([a.engine.sync(), b.engine.sync()]);
  assert.equal(await snapshotsIn(c), 2, 'each pays its own loss');
  // Both online: each takes in the other's.
  await a.engine.sync();
  assert.deepEqual(namesOf(a), ['one', 'two']);
  // b goes away before it has read a's: a and a new device still get b's note.
  b.engine.stop();
  await hours(a);
  const fresh = await newcomer(c);
  assert.deepEqual(namesOf(fresh), ['one', 'two']);
  assert.equal(fresh.engine.status().state, 'synced');
  await settle(c, [a, fresh]);
  assert.equal(await snapshotsIn(c), 2, 'and nobody writes another');
});

test('case 2: a packet lost before another device saw it reaches that device through the recovery snapshot', async () => {
  const c = cloud();
  const l = await device(c, {}, { mine: plain('mine') });
  const z = await device(c, {}, { other: plain('other') });
  await l.engine.connect();
  await z.engine.connect();
  await settle(c, [l, z]);
  // Only l's next packet is deleted, before z read it; l makes nothing after it. z misses nothing it knows of.
  await edit(l, (s) => s.update('mine', { title: 'только у l' }));
  await l.engine.sync();
  await lose(c, (f) => f.name.startsWith(`p.${JSON.parse(l.backend.data.records.get('state')!).device}.`) && f.name.endsWith('.2.json'));
  await hours(l, 2);
  assert.equal(await snapshotsIn(c), 1);
  await z.engine.sync();
  assert.equal(noteOf(z, 'mine')?.title, 'только у l');
  await settle(c, [l, z]);
});

test('case 3: a new device reads every recovery snapshot, not only the newest by total', async () => {
  const c = cloud();
  const [x, y] = [Replica.create('X'), Replica.create('Y')];
  made(x, 'x1');
  made(x, 'x2');
  made(y, 'y1');
  // The newest by total is X's; Y's holds what X's does not.
  await putSnapshot(c, x);
  await putSnapshot(c, y);
  const fresh = await newcomer(c);
  assert.deepEqual(namesOf(fresh), ['x1', 'x2', 'y1']);
  assert.equal(fresh.engine.status().state, 'synced');
});

/** A device's own view of the cloud: the snapshots it read, by name. */
function tapped(c: Cloud, names: Map<string, string>) {
  const reads: string[] = [];
  const provider: CloudProvider = {
    ...c.provider,
    read: (id, signal) => {
      reads.push(names.get(id) ?? id);
      return c.provider.read(id, signal);
    },
    create: async (name, data, signal) => {
      const file = await c.provider.create(name, data, signal);
      names.set(file.id, name);
      return file;
    },
  };
  return { cloud: { ...c, provider } as Cloud, snapshots: () => reads.filter((n) => /^[sr]\./.test(n)) };
}

test('three devices, 1000 packets, nothing lost: no snapshot is read after joining', async () => {
  const c = cloud(memoryProvider({ pageSize: 1000 }));
  const names = new Map<string, string>();
  const taps = ['a', 'b', 'c'].map(() => tapped(c, names));
  const devices = await Promise.all(taps.map((t, i) => device(t.cloud, {}, { ['n' + i]: plain('n' + i) })));
  const work = async (from: number, to: number, on: Device[]) => {
    for (let i = from; i < to; i++) {
      const d = on[i % on.length];
      await edit(d, (s) => s.update(Object.keys(JSON.parse(stored(d.backend)))[0], { title: 'правка ' + i }));
      await d.engine.sync();
    }
  };
  // The first device works alone long enough to write snapshots; the others join from one.
  await devices[0].engine.connect();
  await work(0, 300, devices.slice(0, 1));
  assert.ok((await c.files()).some((f) => f.name.startsWith('s.')));
  for (const d of devices.slice(1)) await d.engine.connect();
  assert.deepEqual(taps.map((t) => t.snapshots().length), [0, 1, 1], 'joining reads the newest snapshot');
  const joined = taps.map((t) => t.snapshots().length);
  await work(0, 1000, devices);
  await settle(c, devices);
  for (const d of devices) await hours(d, 4);
  assert.ok((await c.files()).filter((f) => f.name.startsWith('s.')).length >= 5, 'housekeeping snapshots were written');
  assert.deepEqual(taps.map((t) => t.snapshots().length), joined, 'no snapshot read after joining');
});

test('a device that joins between two snapshots of different makers serves both, and a new device gets both', async () => {
  const c = cloud();
  const [x, y] = [Replica.create('X'), Replica.create('Y')];
  made(x, 'one');
  made(y, 'two');
  await putSnapshot(c, x);
  const joining = await newcomer(c);
  await putSnapshot(c, y);
  await hours(joining);
  assert.deepEqual(namesOf(joining), ['one', 'two']);
  const fresh = await newcomer(c);
  assert.deepEqual(namesOf(fresh), ['one', 'two']);
});

test('a hole nobody can fill does not keep another device\'s snapshot from filling its own', async () => {
  const c = cloud();
  const [x, y, z] = [Replica.create('X'), Replica.create('Y'), Replica.create('Z')];
  made(x, 'x1');
  made(y, 'y1');
  made(z, 'z1');
  made(z, 'z2');
  await putSnapshot(c, y, 's');
  await putSnapshot(c, z, 's');
  await putPacket(c, made(x, 'x2'));
  await putPacket(c, made(y, 'y2'));
  const fresh = await newcomer(c);
  await hours(fresh);
  assert.deepEqual(namesOf(fresh), ['y1', 'y2', 'z1', 'z2']);
  assert.equal(fresh.engine.status().state, 'damaged');
  assert.equal(fresh.engine.status().file, 'p.X.1.json');
});

test('a snapshot whose read failed once is read again: the notes only it holds arrive', async () => {
  const c = cloud();
  const d = await newcomer(c);
  const x = Replica.create('X');
  made(x, 'one');
  await putSnapshot(c, x);
  c.fault((call) => (call.op === 'read' ? new CloudError('other', 'Refused once') : undefined));
  await d.engine.sync();
  // Refused like a packet: named as damaged until the full listing that tries it again.
  assert.equal(d.engine.status().state, 'damaged', 'a snapshot not read yet may hold more');
  await hours(d);
  assert.deepEqual(namesOf(d), ['one']);
  assert.equal(d.engine.status().state, 'synced');
});

test('a waiting packet deleted from the cloud is owed in a snapshot once it can be applied', async () => {
  const c = cloud();
  const x = Replica.create('X');
  await putPacket(c, made(x, 'one'));
  await putPacket(c, made(x, 'two'));
  // The first read fails: X.2 waits for X.1.
  c.fault((call) => (call.op === 'read' ? new CloudError('other', 'Refused once') : undefined));
  const d = await newcomer(c);
  await lose(c, (f) => f.name === 'p.X.2.json');
  c.fault((call) => (call.op === 'read' ? 'reject' : undefined));
  await d.engine.sync();
  await hours(d);
  assert.deepEqual(namesOf(d), ['one', 'two']);
  const fresh = await newcomer(c);
  assert.deepEqual(namesOf(fresh), ['one', 'two']);
});

test('a packet search still lists after the feed reported it removed is lost all the same', async () => {
  const drive = await new FakeDrive().start();
  try {
    const c = cloud(googleDriveProvider({ fetch: drive.fetch }));
    const d = await device(c, {}, { mine: plain('mine') });
    await d.engine.connect();
    await hours(d, 1);
    drive.destroy(drive.tagged('sync-file')[0].id, { linger: true });
    await d.engine.sync();
    drive.lingering.clear();
    await hours(d);
    const fresh = await newcomer(c);
    assert.deepEqual(namesOf(fresh), ['mine']);
  } finally {
    await drive.stop();
  }
});

test('a housekeeping snapshot that failed does not hold back a snapshot owed after a loss', async () => {
  const c = cloud();
  const a = await device(c, { snapshotEvery: 1 }, { mine: plain('mine') });
  c.fault((x) => (x.op === 'create' && x.name?.startsWith('s.') ? 'reject' : undefined));
  await a.engine.connect();
  assert.equal(await snapshotsIn(c), 0, 'housekeeping failed: tried again an hour later');
  clock.now += 10_000;
  await lose(c);
  await a.engine.sync();
  assert.equal(await snapshotsIn(c), 1, 'the owed snapshot goes up at once');
  assert.equal(a.engine.status().state, 'synced');
  const fresh = await newcomer(c);
  assert.deepEqual(namesOf(fresh), ['mine']);
});

/** Three devices in step, each with a note of its own, each seeing the cloud through its own tap. */
async function trio() {
  const c = cloud();
  const names = new Map<string, string>();
  const taps = ['a', 'b', 'c'].map(() => tapped(c, names));
  const devices = await Promise.all(taps.map((t, i) => device(t.cloud, {}, { ['n' + i]: plain('n' + i) })));
  for (const d of devices) await d.engine.connect();
  await settle(c, devices);
  return { c, taps, devices };
}

test('after a loss every device reads each recovery snapshot once, then none however long it idles; a second loss the same', async () => {
  const { c, taps, devices } = await trio();
  for (const loss of [1, 2]) {
    const before = taps.map((t) => t.snapshots().length);
    await lose(c);
    for (const d of devices) await d.engine.sync();
    await settle(c, devices);
    for (let i = 0; i < 10; i++) for (const d of devices) await hours(d, 1);
    // The first to look pays for all: the others hold nothing beyond it.
    assert.equal(await snapshotsIn(c), 1, `one recovery snapshot after loss ${loss}`);
    const written = (await c.files()).find((f) => f.name.startsWith('r.'))!.name;
    for (const [i, t] of taps.entries()) {
      const read = t.snapshots().slice(before[i]);
      const own = written.includes(JSON.parse(devices[i].backend.data.records.get('state')!).device);
      assert.deepEqual(read, own ? [] : [written], 'each other device reads it once, and reads nothing else');
    }
    const fresh = await newcomer(c);
    assert.equal(stored(fresh.backend), stored(devices[0].backend));
  }
});

test('a recovery snapshot that is deleted itself, before or after the others read it, is written again once', async () => {
  for (const when of ['before', 'after'] as const) {
    const { c, devices } = await trio();
    await lose(c);
    await devices[0].engine.sync();
    assert.equal(await snapshotsIn(c), 1);
    if (when === 'after') for (const d of devices.slice(1)) await d.engine.sync();
    await lose(c, (f) => f.name.startsWith('r.'));
    for (const d of devices) await d.engine.sync();
    await settle(c, devices);
    for (const d of devices) await hours(d, 3);
    assert.equal(await snapshotsIn(c), 1, `deleted ${when} the others read it: one again`);
    const fresh = await newcomer(c);
    assert.equal(stored(fresh.backend), stored(devices[0].backend));
  }
});

test('devices that pay at once, in answer to each other, write one recovery snapshot each and stop', async () => {
  const c = cloud();
  const devices = await Promise.all(['a', 'b', 'c'].map((n) => device(c, {}, { [n]: plain(n) })));
  // They connect at once and the folder goes: each holds a note nobody else has.
  await Promise.all(devices.map((d) => d.engine.connect()));
  await lose(c);
  await Promise.all(devices.map((d) => d.engine.sync()));
  for (let i = 0; i < 6; i++) await Promise.all(devices.map((d) => hours(d, 1)));
  await settle(c, devices);
  assert.deepEqual(namesOf(devices[0]), ['a', 'b', 'c']);
  assert.equal(await snapshotsIn(c), 3, 'at most one per device that held something nobody else had');
  const fresh = await newcomer(c);
  assert.deepEqual(namesOf(fresh), ['a', 'b', 'c']);
});

for (const kind of ['missing', 'other'] as const) {
  test(`a new device whose reads of the only snapshot fail (${kind}) is not synced until it has read it`, async () => {
    const c = cloud();
    const a = await device(c, {}, { mine: plain('mine') });
    await a.engine.connect();
    await lose(c);
    await a.engine.sync();
    assert.equal(await snapshotsIn(c), 1);
    a.engine.stop();
    // It fails on joining and on the exchanges after, then reads.
    for (let i = 0; i < 3; i++) c.fault((x) => (x.op === 'read' && x.name?.startsWith('r.') ? new CloudError(kind, 'Not now') : undefined));
    const fresh = await newcomer(c);
    for (let i = 0; i < 40 && c.calls.filter((x) => x.op === 'read' && x.name?.startsWith('r.')).length < 3; i++) {
      assert.notEqual(fresh.engine.status().state, 'synced', 'a snapshot it needs is not read yet');
      clock.now += 10_000;
      await fresh.engine.sync();
    }
    await hours(fresh);
    assert.deepEqual(namesOf(fresh), ['mine']);
    assert.equal(fresh.engine.status().state, 'synced');
  });
}

test('a hole nobody can fill costs each snapshot one read, however often it is looked for', async () => {
  const c = cloud();
  const h = Replica.create('H');
  for (let i = 1; i <= 10; i++) {
    await putPacket(c, made(h, 'h' + i));
    await putSnapshot(c, h, 's');
  }
  const x = Replica.create('X');
  made(x, 'x1');
  await putPacket(c, made(x, 'x2'));
  const b = await newcomer(c);
  c.calls.length = 0;
  for (let i = 0; i < 24 * 12; i++) {
    clock.now += 300_000;
    // Restarts change nothing: what was looked into is in the state.
    if (i % 50 === 25) {
      b.engine.stop();
      b.engine = engineFor(b.backend, c.provider);
      b.engine.start();
    }
    await b.engine.sync();
  }
  assert.ok(c.calls.filter((k) => k.op === 'read').length <= 10, 'each snapshot is read once at most');
  assert.equal(b.engine.status().file, 'p.X.1.json');
});

test('a device joining with notes of its own keeps them when the snapshots it takes in make copies', async () => {
  const c = cloud();
  const [x, y] = [Replica.create('X'), Replica.create('Y')];
  y.receive([made(x, 'shared')]);
  x.commit({ shared: { ...plain('shared'), title: 'слева' } });
  y.commit({ shared: { ...plain('shared'), title: 'справа' } });
  await putSnapshot(c, x);
  await putSnapshot(c, y);
  const d = await device(c, {}, { mine: plain('mine') });
  assert.equal((await d.engine.preview()).cloud, 2, 'the preview takes the recovery snapshots in too');
  await d.engine.connect();
  await hours(d);
  assert.ok(namesOf(d).includes('mine'));
  assert.ok(namesOf(d).some((id) => id.startsWith('shared~')), 'the conflict copy is made');
  const fresh = await newcomer(c);
  assert.equal(stored(fresh.backend), stored(d.backend));
});

test('a removal the feed reported stays heeded when the listing after it is cut short and search still lists the file', async () => {
  const drive = await new FakeDrive().start();
  try {
    const c = cloud(googleDriveProvider({ fetch: drive.fetch }));
    const d = await device(c, {}, { mine: plain('mine') });
    await d.engine.connect();
    await hours(d, 1);
    const other = drive.add({ name: 'unrelated' });
    drive.destroy(drive.tagged('sync-file')[0].id, { linger: true });
    // Another file goes while the listing that the removal brings runs: that listing does not count.
    drive.after((r) => r.path === '/drive/v3/files', () => drive.destroy(other.id));
    await d.engine.sync();
    clock.now += 5100;
    await d.engine.sync();
    drive.lingering.clear();
    await hours(d, 12);
    assert.deepEqual(namesOf(await newcomer(c)), ['mine']);
  } finally {
    await drive.stop();
  }
});

test('a state from before recovery snapshots is read as owing nothing', async () => {
  const c = cloud();
  const a = await device(c, {}, { mine: plain('mine') });
  await a.engine.connect();
  a.engine.stop();
  const { debt: _d, debtSince: _s, debtAt: _a, recs: _r, checkAt: _c, looked: _l, ...old } = JSON.parse(a.backend.data.records.get('state')!);
  a.backend.data.records.set('state', JSON.stringify(old));
  const again = engineFor(a.backend, c.provider);
  again.start();
  await again.sync();
  assert.equal(again.status().state, 'synced');
  assert.deepEqual(namesOf(await newcomer(c)), ['mine']);
});

test('a recovery snapshot that failed to read stops counting once a newer one of its maker reads', async () => {
  const c = cloud();
  const d = await newcomer(c);
  const x = Replica.create('X');
  made(x, 'x1');
  const first = await putSnapshot(c, x);
  let tries = 0;
  const read = c.provider.read;
  c.provider.read = (id, signal) => (id === first.id ? (tries++, Promise.reject(new CloudError('other', 'Refused'))) : read(id, signal));
  await d.engine.sync();
  assert.equal(tries, 1);
  made(x, 'x2');
  await putSnapshot(c, x);
  await hours(d, 12);
  assert.deepEqual(namesOf(d), ['x1', 'x2']);
  assert.equal(d.engine.status().state, 'synced');
  assert.equal(tries, 1, 'not read again');
});

test('a gap search reads an older snapshot of a maker once at most', async () => {
  const c = cloud();
  const [x, y] = [Replica.create('X'), Replica.create('Y')];
  const d = await newcomer(c);
  made(x, 'x1');
  const older = await putSnapshot(c, x, 's');
  made(x, 'x2');
  await putSnapshot(c, x, 's');
  await putPacket(c, made(x, 'x3'));
  made(y, 'y1');
  await putPacket(c, made(y, 'y2'));
  const read = c.provider.read;
  let reads = 0;
  c.provider.read = (id, signal) => ((reads += id === older.id ? 1 : 0), read(id, signal));
  await hours(d, 3);
  assert.ok(reads <= 1, 'the older X snapshot is read once at most');
  assert.deepEqual(namesOf(d), ['x1', 'x2', 'x3']);
  assert.equal(d.engine.status().file, 'p.Y.1.json');
});

test('a snapshot a gap search or a payment only looked into is still taken in where it counts', async () => {
  // A recovery snapshot looked into for a gap becomes its maker's newest once the newer one goes.
  {
    const c = cloud();
    const b = await newcomer(c);
    const a = Replica.create('A');
    made(a, 'a1');
    await putSnapshot(c, a);
    made(a, 'a2');
    const newer = await putSnapshot(c, a);
    const x = Replica.create('X');
    const x1 = made(x, 'x1');
    await putPacket(c, made(x, 'x2'));
    const read = c.provider.read;
    c.provider.read = (id, signal) => (id === newer.id ? Promise.reject(new CloudError('missing', 'Gone')) : read(id, signal));
    await b.engine.sync();
    clock.now += 10_000;
    await b.engine.sync();
    c.provider.read = read;
    await c.inner.remove(newer.id);
    await putPacket(c, x1);
    await hours(b, 2);
    assert.deepEqual(namesOf(b), ['a1', 'x1', 'x2']);
    assert.equal(b.engine.status().state, 'synced');
  }
  // A housekeeping snapshot looked into for a gap is taken in before this device pays a loss.
  {
    const c = cloud();
    const b = await device(c, {}, { b1: plain('b1') });
    await b.engine.connect();
    await edit(b, (s) => s.update('b1', { title: 'снова' }));
    await b.engine.sync();
    const m = Replica.create('M');
    made(m, 'm1');
    await putSnapshot(c, m, 's');
    const x = Replica.create('X');
    made(x, 'x1');
    await putPacket(c, made(x, 'x2'));
    await b.engine.sync();
    clock.now += 10_000;
    await b.engine.sync();
    await lose(c, (f) => f.name.startsWith('p.'));
    await b.engine.sync();
    const fresh = await newcomer(c);
    assert.ok(namesOf(fresh).includes('m1'));
  }
});

test('a device that has just paid a loss and has nothing else open says when it was complete', async () => {
  const c = cloud();
  const x = Replica.create('X');
  made(x, 'x1');
  await putSnapshot(c, x, 's');
  const n = await newcomer(c);
  assert.equal(n.engine.status().state, 'synced');
  assert.notEqual(n.engine.status().synced, null);
});

test('a full listing that is due reads the feed first: a removal reported there counts though search still lists the file', async () => {
  const inner = memoryProvider({ pageSize: 50, now: () => clock.now });
  let ghosts: CloudFile[] = [];
  const c = cloud({ ...inner, changes: async (cursor, signal) => {
    const page = await inner.changes(cursor, signal);
    return cursor === null ? { ...page, files: [...page.files, ...ghosts] } : page;
  } });
  const d = await device(c, {}, { mine: plain('mine') });
  await d.engine.connect();
  // A hole keeps a full listing due.
  const x = Replica.create('X');
  const x1 = made(x, 'x1');
  await putPacket(c, made(x, 'x2'));
  await d.engine.sync();
  assert.equal(d.engine.status().state, 'damaged');
  // Its own packet goes while the full listing is due, and search still lists it.
  ghosts = (await c.files()).filter((f) => f.name.startsWith('p.') && !f.name.includes('.X.')).map(({ text: _, ...f }) => f);
  for (const f of ghosts) await inner.remove(f.id);
  clock.now += 5 * 3600_000;
  await d.engine.sync();
  // The hole fills, and the listings that follow find nothing missing while search still lists the file.
  await putPacket(c, x1);
  await hours(d, 3);
  ghosts = [];
  await hours(d);
  assert.deepEqual(namesOf(await newcomer(c)), ['mine', 'x1', 'x2']);
});

test('a device that joined from a listing that still showed a deleted packet pays what it holds when the snapshot goes', async () => {
  const inner = memoryProvider({ pageSize: 50, now: () => clock.now });
  let ghosts: CloudFile[] = [];
  const c = cloud({ ...inner, changes: async (cursor, signal) => {
    const page = await inner.changes(cursor, signal);
    return cursor === null ? { ...page, files: [...page.files, ...ghosts] } : page;
  } });
  const x = Replica.create('X');
  const x1 = made(x, 'x1');
  const file = await putPacket(c, x1);
  await putSnapshot(c, x, 's');
  // The packet is deleted just before a device joins, and search still lists it.
  ghosts = [{ id: file.id, name: `p.X.1.json`, size: 1 }];
  await inner.remove(file.id);
  const a = await newcomer(c);
  ghosts = [];
  await hours(a, 2);
  // It holds x1, which only an ordinary snapshot of a gone device has: when that goes, it pays.
  await c.inner.remove((await c.files()).find((f) => f.name.startsWith('s.'))!.id);
  await hours(a, 2);
  assert.equal(await snapshotsIn(c), 1);
  assert.deepEqual(namesOf(await newcomer(c)), ['x1']);
});

// ---- A listing may lag in both directions; the feed is complete and in order from its cursor on ----

const filesOf = (d: Device) => JSON.parse(d.backend.data.records.get('state')!);
/** A cloud whose full listing can hide files and show removed ones, and run something just before it starts. */
function lagCloud() {
  const inner = memoryProvider({ now: () => clock.now });
  const ghosts: CloudFile[] = [];
  const hidden = new Set<string>();
  let beforeFull: undefined | (() => Promise<void>);
  const c = cloud({ ...inner, changes: async (cursor, signal) => {
    if (cursor === null && beforeFull) {
      const run = beforeFull;
      beforeFull = undefined;
      await run();
    }
    const page = await inner.changes(cursor, signal);
    return cursor === null ? { ...page, files: [...page.files.filter((f) => !hidden.has(f.id)), ...ghosts] } : page;
  } });
  return { inner, c, ghosts, hidden, onFull: (run: () => Promise<void>) => (beforeFull = run) };
}
/** A removal of something unrelated: it brings a full listing. */
async function unrelatedRemoval(c: Cloud) {
  const other = await c.inner.create('unrelated.json', bytes('{}'));
  await c.inner.remove(other.id);
}

for (const kind of ['r', 's'] as const) {
  test(`a file the feed added and the full listing after it does not show yet is still read (${kind === 'r' ? 'snapshot' : 'packet'})`, async () => {
    const { c, hidden } = lagCloud();
    const d = await newcomer(c);
    await hours(d, 2);
    const a = Replica.create('A');
    const packet = made(a, 'a1');
    const file = kind === 'r' ? await putSnapshot(c, a) : await putPacket(c, packet);
    hidden.add(file.id);
    await unrelatedRemoval(c);
    await d.engine.sync();
    hidden.clear();
    await hours(d, 10);
    assert.deepEqual(namesOf(d), ['a1']);
  });
}

test('a file deleted between the feed and the start of the full listing, still listed by search, counts as gone', async () => {
  const { c, inner, ghosts, onFull } = lagCloud();
  const d = await device(c, {}, { mine: plain('mine') });
  await d.engine.connect();
  await hours(d, 2);
  const [file] = await c.files();
  await unrelatedRemoval(c);
  onFull(async () => {
    await inner.remove(file.id);
    ghosts.push(file);
  });
  await d.engine.sync();
  ghosts.length = 0;
  await hours(d, 10);
  assert.deepEqual(namesOf(await newcomer(c)), ['mine']);
});

test('on Drive, a file deleted between the feed and the start token of the listing counts as gone', async () => {
  const drive = await new FakeDrive().start();
  try {
    const c = cloud(googleDriveProvider({ fetch: drive.fetch }));
    const d = await device(c, {}, { mine: plain('mine') });
    await d.engine.connect();
    await hours(d, 2);
    const [file] = drive.tagged('sync-file');
    drive.destroy(drive.add({ name: 'unrelated' }).id);
    drive.after((r) => r.path === '/drive/v3/changes', () => drive.destroy(file.id, { linger: true }));
    await d.engine.sync();
    drive.lingering.clear();
    await hours(d, 10);
    assert.deepEqual(namesOf(await newcomer(c)), ['mine']);
  } finally {
    await drive.stop();
  }
});

test('no listing before the hour clears the check of the listing a device joined from', async () => {
  const { inner, c, ghosts } = lagCloud();
  const x = Replica.create('X');
  const file = await putPacket(c, made(x, 'x1'));
  await putSnapshot(c, x, 's');
  await inner.remove(file.id);
  ghosts.push(file);
  const d = await newcomer(c);
  const deadline = filesOf(d).checkAt;
  clock.now += 60_000;
  await unrelatedRemoval(c);
  await d.engine.sync();
  assert.equal(filesOf(d).checkAt, deadline);
  ghosts.length = 0;
  await hours(d, 3);
  const y = Replica.create('Y');
  for (const id of ['y1', 'y2']) await putPacket(c, made(y, id));
  await putSnapshot(c, y, 's');
  await hours(d, 3);
  const n = await newcomer(c);
  await hours(n, 3);
  assert.deepEqual(namesOf(n), namesOf(d));
});

test('the newest snapshot whose clock a gap search learnt is still taken in when this device does not hold it', async () => {
  const c = cloud();
  const d = await newcomer(c);
  await hours(d, 2);
  const [m, l, x] = [Replica.create('M'), Replica.create('L'), Replica.create('X')];
  for (const id of ['m1', 'm2', 'm3']) made(m, id);
  for (const id of ['l1', 'l2', 'l3', 'l4']) made(l, id);
  await putSnapshot(c, m, 's');
  const large = await putSnapshot(c, l, 's');
  const x1 = made(x, 'x1');
  await putPacket(c, made(x, 'x2'));
  await d.engine.sync();
  const read = c.provider.read;
  c.provider.read = (id, signal) => (id === large.id ? Promise.reject(new CloudError('other', 'Refused')) : read(id, signal));
  await hours(d, 1);
  await c.inner.remove(large.id);
  await putPacket(c, x1);
  await hours(d, 10);
  assert.ok(namesOf(d).includes('m1'));
});

test('a debt is paid only after a pull whose stages all ran to the end', async () => {
  const c = cloud();
  const d = await device(c, {}, { mine: plain('mine') });
  await d.engine.connect();
  await hours(d, 2);
  await lose(c);
  const x = Replica.create('X');
  await putPacket(c, made(x, 'x1'));
  // The connection goes on the first read, before the payment is judged.
  c.fault((e) => (e.op === 'read' ? 'reject' : undefined));
  await d.engine.sync();
  await hours(d, 6);
  assert.deepEqual(namesOf(d), ['mine', 'x1']);
  assert.deepEqual(namesOf(await newcomer(c)), ['mine', 'x1']);
});

test('a failed recovery read is retried while this device does not hold the newer snapshot of its maker', async () => {
  const c = cloud();
  const k = Replica.create('K');
  for (const id of ['k1', 'k2', 'k3']) await putPacket(c, made(k, id));
  const d = await newcomer(c);
  await hours(d, 2);
  const m = Replica.create('M');
  made(m, 'm1');
  const recovery = await putSnapshot(c, m);
  made(m, 'm2');
  await putSnapshot(c, m, 's');
  const x = Replica.create('X');
  const x1 = made(x, 'x1');
  await putPacket(c, made(x, 'x2'));
  const read = c.provider.read;
  c.provider.read = (id, signal) => (id === recovery.id ? Promise.reject(new CloudError('other', 'Refused')) : read(id, signal));
  await d.engine.sync();
  await hours(d, 1);
  c.provider.read = read;
  await putPacket(c, x1);
  await hours(d, 10);
  assert.equal(d.engine.status().state, 'synced');
  assert.ok(namesOf(d).includes('m1'));
});

test('a recovery snapshot is read once for what it covers, also under a newer snapshot of its maker: no loss is paid twice', async () => {
  // Joining from the newer snapshot: the older recovery snapshot already gave back what is gone.
  {
    const c = cloud();
    const a = Replica.create('A');
    for (let i = 1; i <= 5; i++) made(a, 'a' + i);
    await putSnapshot(c, a);
    for (let i = 6; i <= 10; i++) await putPacket(c, made(a, 'a' + i));
    await putSnapshot(c, a, 's');
    const n = await newcomer(c);
    await hours(n, 2);
    assert.equal(await snapshotsIn(c), 1);
  }
  // A device here that holds the maker's housekeeping snapshot of the same total.
  {
    const c = cloud();
    const a = await device(c, { snapshotEvery: 1 }, { n1: plain('n1') });
    await a.engine.connect();
    const b = await newcomer(c);
    await lose(c, (f) => f.name.startsWith('p.'));
    await a.engine.sync();
    assert.equal(await snapshotsIn(c), 1);
    await b.engine.sync();
    await hours(b, 2);
    assert.equal(await snapshotsIn(c), 1, 'b reads what a paid and pays nothing');
  }
});

test('a device that joins and is cut short before judging a payment pays only after a pull that ran to the end', async () => {
  const c = cloud();
  const [x, y, z] = [Replica.create('X'), Replica.create('Y'), Replica.create('Z')];
  for (const n of ['x1', 'x2', 'x3', 'x4']) made(x, n);
  await putSnapshot(c, x, 's');
  // A packet of Y the newest snapshot does not cover, and one of Z.
  await putPacket(c, made(y, 'y1'));
  await putPacket(c, made(z, 'z1'));
  // The connection goes on the packet read while joining.
  const read = c.provider.read;
  let once = true;
  c.provider.read = async (id, signal) => {
    const name = (await c.files()).find((f) => f.id === id)?.name;
    if (once && name?.startsWith('p.')) {
      once = false;
      throw new CloudError('offline', 'Network unreachable');
    }
    return read(id, signal);
  };
  const n = await newcomer(c);
  // The network is back ten seconds later: an exchange that only follows the feed.
  clock.now += 10_000;
  await n.engine.sync();
  await hours(n);
  assert.deepEqual(namesOf(n), ['x1', 'x2', 'x3', 'x4', 'y1', 'z1']);
  assert.deepEqual(namesOf(await newcomer(c)), namesOf(n));
});

test('an expired cursor while search still lists the files that went: the device pays what it holds', async () => {
  for (const expired of [false, true]) {
    let ghosts: CloudFile[] = [];
    let refuse = false;
    const inner = memoryProvider({ pageSize: 50, now: () => clock.now });
    const c = cloud({ ...inner, changes: async (cursor, signal) => {
      if (cursor !== null && refuse) {
        refuse = false;
        throw new CloudError('cursor', 'Expired');
      }
      const page = await inner.changes(cursor, signal);
      return cursor === null ? { ...page, files: [...page.files, ...ghosts] } : page;
    } });
    const a = await device(c, {}, { mine: plain('mine') });
    await a.engine.connect();
    await hours(a, 2);
    ghosts = (await c.files()).map(({ text: _, ...f }) => f);
    await lose(c);
    refuse = expired;
    await a.engine.sync();
    ghosts = [];
    await hours(a, 20);
    assert.deepEqual(namesOf(await newcomer(c)), ['mine'], `expired=${expired}`);
  }
});

test('the check of a listing does not repeat itself while files keep going one by one', async () => {
  const inner = memoryProvider({ pageSize: 50, now: () => clock.now });
  let trickle = false;
  let fulls = 0;
  let n = 0;
  const c = cloud({ ...inner, changes: async (cursor, signal) => {
    const page = await inner.changes(cursor, signal);
    if (cursor === null) {
      fulls++;
      if (trickle) await inner.remove((await inner.create('junk' + n++, bytes('{}'))).id);
    }
    return page;
  } });
  const d = await device(c, {}, { mine: plain('mine') });
  await d.engine.connect();
  clock.now += 3600_000 + 1;
  trickle = true;
  fulls = 0;
  await d.engine.sync();
  for (let i = 0; i < 20; i++) {
    fire();
    for (let k = 0; k < 40; k++) await tick();
  }
  assert.ok(fulls <= 2, `${fulls} full listings with the clock standing still`);
});

test('a snapshot whose read always fails for the line does not hold back this device\'s own edits', async () => {
  const c = cloud();
  const b = await device(c, {}, { b1: plain('b1') });
  await b.engine.connect();
  await hours(b, 2);
  const m = Replica.create('M');
  made(m, 'm1');
  const r = await putSnapshot(c, m);
  const read = c.provider.read;
  c.provider.read = (id, signal) => (id === r.id ? Promise.reject(new CloudError('offline', 'Timed out')) : read(id, signal));
  await edit(b, (s) => s.update('b1', { title: 'ПРАВКА' }));
  for (let i = 0; i < 3; i++) {
    clock.now += 3600_000;
    await b.engine.sync();
  }
  assert.ok((await c.files()).some((f) => f.text.includes('ПРАВКА')), 'the edit is in the cloud');
  assert.equal(b.engine.status().unsent, 0);
  assert.notEqual(b.engine.status().state, 'synced', 'the snapshot it could not read is still due');
});

test('the files state stays small however many losses are paid', async () => {
  const c = cloud();
  const a = await device(c, {}, { mine: plain('mine') });
  await a.engine.connect();
  for (let i = 1; i <= 200; i++) {
    clock.now += 10 * 60_000;
    await edit(a, (s) => s.update('mine', { title: 't' + i }));
    await a.engine.sync();
    await lose(c, (f) => f.name.startsWith('p.'));
    await a.engine.sync();
  }
  await hours(a, 2);
  const size = a.backend.data.records.get('state')!.length;
  assert.ok(size < 1500, `${size} bytes after 200 losses`);
});

test('only a listing begun at the check date or later is the check', async () => {
  const inner = memoryProvider({ now: () => clock.now });
  let ghosts:CloudFile[]=[];
  let expire = false;
  const c = cloud({...inner, changes:async(cursor,signal)=>{
    if(expire && cursor!==null){expire=false;throw new CloudError('cursor','expired')}
    const page=await inner.changes(cursor,signal);
    return cursor===null ? {...page,files:[...page.files,...ghosts]}:page;
  }});
  const d = await device(c, {}, {mine:plain('mine')});
  await d.engine.connect();
  await hours(d,2);
  ghosts = await c.files();
  for(const f of ghosts) await inner.remove(f.id);
  expire=true;
  await d.engine.sync();
  const deadline = filesOf(d).checkAt;
  clock.now=deadline-10000;
  await unrelatedRemoval(c);
  const x=Replica.create('X');
  await putPacket(c,made(x,'new'));
  c.fault(q=>q.op==='read'?(async()=>{clock.now=deadline-5000; ghosts=[]; clock.now=deadline+1000})():undefined);
  await d.engine.sync();
  await hours(d,10);
  const m=await newcomer(c);
  assert.deepEqual(namesOf(m),namesOf(d));
});
test('a pull cut short later takes in the recovery snapshots it read before',async()=>{
  const c = cloud();
  const d = await newcomer(c);
  await hours(d,2);
  const a=Replica.create('A'), b=Replica.create('B');
  made(a,'first'); made(a,'second'); made(b,'third');
  const ok=await putSnapshot(c,a);
  const fail=await putSnapshot(c,b);
  const original=c.provider.read;
  let reads=0;
  c.provider.read=async(id,sig)=>{
    if(id===ok.id) reads++;
    if(id===fail.id) throw new CloudError('offline','timeout');
    return original(id,sig);
  };
  await hours(d,10);
  assert.deepEqual(namesOf(d),['first','second']);
});
test('a recovery snapshot read in a pull that was cut short is not lost with a second loss',async()=>{
  const c = cloud();
  const d = await newcomer(c);
  await hours(d,2);
  const a=Replica.create('A'), b=Replica.create('B');
  made(a,'first'); made(a,'second'); made(b,'third');
  const ok=await putSnapshot(c,a);
  const fail=await putSnapshot(c,b);
  const original=c.provider.read;
  const reads:string[] = [];
  c.provider.read=async(id,sig)=>{
    if(id===fail.id) throw new CloudError('offline','timeout');
    const result=await original(id,sig);
    reads.push(id);
    return result;
  };
  await d.engine.sync();
  assert.deepEqual(reads,[ok.id]);
  c.provider.read=original;
  await c.inner.remove(ok.id);
  await hours(d,10);
  assert.deepEqual(namesOf(d),['first','second','third']);
});
test('a deleted snapshot no longer counts for housekeeping after a full listing',async()=>{
  const c=cloud();
  const d=await device(c,{ snapshotEvery:1 }, {one:plain('one')});
  await d.engine.connect();
  await hours(d,2);
  await lose(c,f=>f.name.startsWith('s.'));
  await hours(d,10);
  // The recovery snapshot the loss brings serves as one too.
  assert.equal((await c.files()).filter(f=>/^[sr]\./.test(f.name)).length,1);
});
test('a recovery snapshot the feed added matters again when its successor goes',async()=>{
  const { c, inner, hidden } = lagCloud();
  const d = await newcomer(c);
  await hours(d,2);
  const a=Replica.create('A');
  made(a,'stillHere');
  const s1=await putSnapshot(c,a);
  hidden.add(s1.id);
  made(a,'gone');
  const s2=await putSnapshot(c,a);
  hidden.add(s2.id);
  c.fault(q=>q.op==='read'?'reject':undefined);
  await d.engine.sync();
  await inner.remove(s2.id);
  clock.now+=10000;
  await d.engine.sync();
  hidden.clear();
  await hours(d,10);
  assert.deepEqual(namesOf(d),['stillHere']);
});
test('a full listing retries a failed packet that only the feed knows',async()=>{
  const { c, hidden }=lagCloud();
  const d=await newcomer(c);
  await hours(d,2);
  const a=Replica.create('A');
  const f=await putPacket(c,made(a,'present'));
  hidden.add(f.id);
  c.fault(q=>q.op==='read'?new CloudError('other','once'):undefined);
  await d.engine.sync();
  c.calls.length=0;
  clock.now+=10000;
  await d.engine.sync();
  assert.deepEqual(namesOf(d),['present']);
});
test('a corrected clock does not bring a full listing with every exchange',async()=>{
  const c=cloud();
  const d=await newcomer(c);
  const original=clock.now;
  clock.now-=86400000*7;
  c.calls.length=0;
  for (let i=0;i<24;i++) {
    clock.now+=INTERVAL;
    await d.engine.sync();
  }
  const fulls=c.calls.filter(x=>x.name==='start').length;
  clock.now=original;
  assert.ok(fulls<=2);
});

// ---- The debt waits for the removals to be quiet, ten minutes at most, and survives a restart ----

test('a debt waits until removals are quiet for a minute, and is judged ten minutes after the first at most', async () => {
  const c = cloud();
  const a = await device(c, { quiet: 60_000 }, { mine: plain('mine') });
  await a.engine.connect();
  await hours(a, 2);
  const junk = async () => c.inner.remove((await c.inner.create('junk.json', bytes('{}'))).id);
  await lose(c, (f) => f.name.startsWith('p.'));
  const first = clock.now;
  await a.engine.sync();
  assert.equal(await snapshotsIn(c), 0, 'not while files may still be going');
  assert.notEqual(a.engine.status().state, 'synced', 'owed, not synced');
  // Removals go on dripping in, every fifty seconds.
  while (clock.now + 50_000 < first + 10 * 60_000) {
    clock.now += 50_000;
    await junk();
    await a.engine.sync();
    assert.equal(await snapshotsIn(c), 0);
  }
  clock.now = first + 10 * 60_000;
  await junk();
  await a.engine.sync();
  assert.equal(await snapshotsIn(c), 1, 'ten minutes after the first removal the debt is judged anyway');
  clock.now += 60_000;
  await a.engine.sync();
  assert.equal(a.engine.status().state, 'synced');
  assert.deepEqual(namesOf(await newcomer(c)), ['mine']);
});

test('the quiet window survives a restart: neither forgotten nor started anew', async () => {
  const c = cloud();
  const a = await device(c, { quiet: 60_000 }, { mine: plain('mine') });
  await a.engine.connect();
  await hours(a, 2);
  await lose(c);
  const removed = clock.now;
  await a.engine.sync();
  clock.now = removed + 30_000;
  a.engine.stop();
  a.engine = engineFor(a.backend, c.provider, { quiet: 60_000 });
  a.engine.start();
  await a.engine.sync();
  assert.notEqual(a.engine.status().state, 'synced', 'the debt is still owed');
  assert.equal(await snapshotsIn(c), 0);
  clock.now = removed + 61_000;
  await a.engine.sync();
  assert.equal(await snapshotsIn(c), 1, 'due a minute after the removal, not after the restart');
  assert.deepEqual(namesOf(await newcomer(c)), ['mine']);
});

test('a debt with a hole nobody fills: what is applied is paid once, the rest stays owed', async () => {
  const c = cloud();
  const a = await device(c, {}, { mine: plain('mine') });
  await a.engine.connect();
  // X.2 arrives, X.1 never does: it waits here.
  const x = Replica.create('X');
  made(x, 'x1');
  await putPacket(c, made(x, 'x2'));
  await a.engine.sync();
  assert.equal(a.engine.status().state, 'damaged');
  await lose(c, (f) => f.name.startsWith(`p.${JSON.parse(a.backend.data.records.get('state')!).device}.`));
  await hours(a, 6);
  assert.equal(await snapshotsIn(c), 1, 'its applied part, once');
  assert.ok(JSON.parse(a.backend.data.records.get('state')!).debt, 'the waiting part stays owed');
  assert.equal(a.engine.status().state, 'damaged');
  assert.ok(namesOf(await newcomer(c)).includes('mine'));
});

test('the folder deleted in ten parts while people edit: a few recovery snapshots, then quiet', async () => {
  const c = cloud();
  const devices = await Promise.all(['a', 'b', 'c'].map((n) => device(c, { quiet: 60_000 }, { [n]: plain(n) })));
  for (const d of devices) await d.engine.connect();
  // Enough files that each of the ten parts removes some.
  for (let i = 0; i < 7; i++) {
    await edit(devices[i % 3], (s) => s.update(['a', 'b', 'c'][i % 3], { title: 'vor ' + i }));
    await devices[i % 3].engine.sync();
  }
  await settle(c, devices);
  const files = await c.files();
  assert.ok(files.length >= 10);
  const part = Math.ceil(files.length / 10);
  for (let i = 0; i < 10; i++) {
    for (const f of files.slice(i * part, (i + 1) * part)) await c.inner.remove(f.id);
    const d = devices[i % 3];
    await edit(d, (s) => s.update(['a', 'b', 'c'][i % 3], { title: 'правка ' + i }));
    clock.now += 20_000;
    for (const x of devices) await x.engine.sync();
  }
  for (let i = 0; i < 6; i++) {
    clock.now += 5 * 60_000;
    for (const x of devices) await x.engine.sync();
  }
  clock.now += 5000;
  await settle(c, devices);
  const count = await snapshotsIn(c);
  assert.ok(count <= 6, `${count} recovery snapshots`);
  clock.now += 3 * 3600_000;
  await settle(c, devices);
  assert.equal(await snapshotsIn(c), count);
  assert.equal(stored((await newcomer(c)).backend), stored(devices[0].backend));
});

test('a snapshot a gap search took in is read again when storing it failed', async () => {
  const c = cloud();
  const d = await newcomer(c);
  const x = Replica.create('X');
  made(x, 'x1');
  await putSnapshot(c, x, 's');
  await putPacket(c, made(x, 'x2'));
  await d.engine.sync();
  assert.equal(d.engine.status().state, 'damaged');
  // The full listing the hole makes due reads the snapshot; storing what it gave fails once.
  const commit = d.backend.commitSync.bind(d.backend);
  let fail = true;
  d.backend.commitSync = async (change) => {
    if (fail) {
      fail = false;
      throw new Error('Disk full');
    }
    return commit(change);
  };
  clock.now += 10_000;
  await d.engine.sync().catch(() => {});
  await hours(d);
  assert.deepEqual(namesOf(d), ['x1', 'x2']);
  assert.equal(d.engine.status().state, 'synced');
});




test('a recovery snapshot that keeps timing out holds back neither the others nor the packets', async () => {
  const c = cloud();
  const d = await newcomer(c);
  const [a, b, x] = [Replica.create('A'), Replica.create('B'), Replica.create('X')];
  made(a, 'big1');
  made(a, 'big2');
  made(b, 'small');
  const slow = await putSnapshot(c, a);
  await putSnapshot(c, b);
  await putPacket(c, made(x, 'ordinary'));
  const read = c.provider.read;
  c.provider.read = (id, signal) => (id === slow.id ? Promise.reject(new CloudError('offline', 'Timeout')) : read(id, signal));
  await hours(d, 4);
  assert.deepEqual(namesOf(d), ['ordinary', 'small']);
  assert.notEqual(d.engine.status().state, 'synced');
});

test('a recovery snapshot that times out while joining: the device joins and its notes go up', async () => {
  const c = cloud();
  const d = await device(c, {}, { mine: plain('mine') });
  const x = Replica.create('X');
  made(x, 'one');
  const slow = await putSnapshot(c, x);
  const read = c.provider.read;
  c.provider.read = (id, signal) => (id === slow.id ? Promise.reject(new CloudError('offline', 'Timeout')) : read(id, signal));
  await d.engine.connect().catch(() => {});
  await hours(d, 2);
  assert.ok((await c.files()).some((f) => f.name.startsWith('p.')), 'its own packet is up');
  assert.notEqual(d.engine.status().state, 'synced');
  c.provider.read = read;
  await hours(d, 2);
  assert.deepEqual(namesOf(d), ['mine', 'one']);
  assert.equal(d.engine.status().state, 'synced');
});

test('a packet that keeps timing out does not hold back a debt that is due', async () => {
  const c = cloud();
  const d = await device(c, { quiet: 60_000 }, { mine: plain('mine') });
  await d.engine.connect();
  await lose(c);
  const x = Replica.create('X');
  const p = await putPacket(c, made(x, 'ordinary'));
  const read = c.provider.read;
  c.provider.read = (id, signal) => (id === p.id ? Promise.reject(new CloudError('offline', 'Timeout')) : read(id, signal));
  await hours(d, 2);
  c.provider.read = read;
  assert.equal(await snapshotsIn(c), 1);
  assert.ok(namesOf(await newcomer(c)).includes('mine'));
});

test('a clock set back a week does not strand a debt', async () => {
  const c = cloud();
  const d = await device(c, { quiet: 60_000 }, { mine: plain('mine') });
  await d.engine.connect();
  await lose(c);
  await d.engine.sync();
  const now = clock.now;
  clock.now -= 7 * 86_400_000;
  await hours(d, 2);
  clock.now = now;
  assert.equal(await snapshotsIn(c), 1);
});

test('what stays owed after a debt was judged neither rewrites storage nor skips the next quiet window', async () => {
  const c = cloud();
  const d = await device(c, { quiet: 60_000 }, { mine: plain('mine') });
  await d.engine.connect();
  const x = Replica.create('X');
  made(x, 'x1');
  await putPacket(c, made(x, 'x2'));
  await lose(c, (f) => f.name.startsWith(`p.${JSON.parse(d.backend.data.records.get('state')!).device}.`));
  await d.engine.sync();
  clock.now += 11 * 60_000;
  await d.engine.sync();
  assert.equal(await snapshotsIn(c), 1);
  // Until the full listings the hole makes due are hours apart.
  await hours(d, 13);
  const commit = d.backend.commitSync.bind(d.backend);
  let writes = 0;
  d.backend.commitSync = async (change) => (writes++, commit(change));
  for (let i = 0; i < 20; i++) {
    clock.now += 10_000;
    await d.engine.sync();
  }
  assert.equal(writes, 0, 'idle');
  d.backend.commitSync = commit;
  // A new deletion in ten parts while the person edits: one window, one recovery snapshot.
  const parts = await Promise.all(Array.from({ length: 10 }, (_, i) => c.inner.create('junk' + i, bytes('{}'))));
  await d.engine.sync();
  for (let i = 0; i < 10; i++) {
    clock.now += 10_000;
    await edit(d, (s) => s.update('mine', { title: 'новое ' + i }));
    await c.inner.remove(parts[i].id);
    await d.engine.sync();
  }
  assert.equal(await snapshotsIn(c), 1, 'not while the removals go on');
  clock.now += 61_000;
  await d.engine.sync();
  assert.equal(await snapshotsIn(c), 2);
});

test('a gap search reads a snapshot the feed added that the listing does not show yet', async () => {
  const { c, hidden } = lagCloud();
  const d = await newcomer(c);
  await hours(d, 2);
  const x = Replica.create('X');
  made(x, 'x1');
  await putPacket(c, made(x, 'x2'));
  await d.engine.sync();
  assert.equal(d.engine.status().state, 'damaged');
  hidden.add((await putSnapshot(c, x, 's')).id);
  clock.now += 10_000;
  await d.engine.sync();
  assert.deepEqual(namesOf(d), ['x1', 'x2']);
});

test('a debt that came while the clock ran a week ahead is judged once the clock is right', async () => {
  const c = cloud();
  const d = await device(c, { quiet: 60_000 }, { mine: plain('mine') });
  await d.engine.connect();
  const now = clock.now;
  clock.now += 7 * 86_400_000;
  await lose(c);
  await d.engine.sync();
  clock.now = now + 1000;
  await d.engine.sync();
  await hours(d, 1);
  assert.equal(await snapshotsIn(c), 1);
  assert.deepEqual(namesOf(await newcomer(c)), ['mine']);
});

test('a packet that keeps timing out holds back no other packet', async () => {
  const c = cloud();
  const d = await newcomer(c);
  const [x, y] = [Replica.create('X'), Replica.create('Y')];
  const slow = await putPacket(c, made(x, 'x1'));
  await putPacket(c, made(y, 'y1'));
  const read = c.provider.read;
  c.provider.read = (id, signal) => (id === slow.id ? Promise.reject(new CloudError('offline', 'Timeout')) : read(id, signal));
  await hours(d, 2);
  assert.deepEqual(namesOf(d), ['y1']);
  assert.notEqual(d.engine.status().state, 'synced');
  c.provider.read = read;
  await hours(d, 2);
  assert.deepEqual(namesOf(d), ['x1', 'y1']);
  assert.equal(d.engine.status().state, 'synced');
});

// ---- Round 5 of review: joining from a snapshot, refused and cut reads, a clock ahead ----

const stateOf = (d: Device) => JSON.parse(d.backend.data.records.get('state')!);

test('a device that joined from a snapshot whose packets went owes what only that snapshot holds', async () => {
  const c = cloud();
  const y = await device(c, {}, { y: plain('y') });
  await y.engine.connect();
  // X made three packets and a snapshot; the packets go before Y reads them, and X never comes back.
  const x = Replica.create('X');
  for (const t of ['x1', 'x2', 'x3']) await putPacket(c, made(x, t));
  await putSnapshot(c, x, 's');
  await lose(c, (f) => f.name.startsWith('p.X.'));
  const b = await device(c, {}, { b: plain('b') });
  await b.engine.connect();
  for (let i = 0; i < 4; i++) {
    await hours(y, 1);
    await hours(b, 1);
  }
  // Then a larger snapshot without X is the newest.
  const z = Replica.create('Z');
  for (let i = 0; i < 9; i++) await putPacket(c, made(z, 'z' + i));
  await putSnapshot(c, z, 's');
  for (let i = 0; i < 4; i++) {
    await hours(y, 1);
    await hours(b, 1);
  }
  for (const d of [y, b, await newcomer(c)]) for (const n of ['x1', 'x2', 'x3']) assert.ok(namesOf(d).includes(n), n);
  assert.equal(await snapshotsIn(c), 1);
});

for (const how of ['stopped', 'write fails', 'reconnect'] as const) {
  test(`a snapshot a gap search read is taken in however the exchange ends (${how})`, async () => {
    const c = cloud();
    const b = await device(c, {}, { b: plain('b') });
    await b.engine.connect();
    const x = Replica.create('X');
    const p = ['x1', 'x2', 'x3'].map((t) => made(x, t));
    await putSnapshot(c, x, 's');
    await putPacket(c, p[2]);
    await b.engine.sync();
    assert.equal(b.engine.status().state, 'damaged');
    clock.now += 6000;
    if (how === 'stopped') {
      const read = c.provider.read;
      c.provider.read = async (id, signal) => {
        const data = await read(id, signal);
        c.provider.read = read;
        b.engine.stop();
        return data;
      };
      await b.engine.sync().catch(() => {});
      b.engine.start();
    } else if (how === 'write fails') {
      const commit = b.backend.commitSync.bind(b.backend);
      let n = 0;
      b.backend.commitSync = (q) => (n++ === 0 ? Promise.reject(new Error('Quota')) : commit(q));
      await b.engine.sync().catch(() => {});
    } else {
      await b.engine.sync();
      await b.engine.disconnect();
      await b.engine.connect();
    }
    await hours(b, 6);
    for (const n of ['x1', 'x2', 'x3']) assert.ok(namesOf(b).includes(n), n);
  });
}

test('a clock a year ahead when the loss was seen does not hold off the payment', async () => {
  const c = cloud();
  const a = await device(c, { quiet: 60_000 }, { a: plain('a') });
  await a.engine.connect();
  await hours(a, 1);
  clock.now += 365 * 24 * 3600_000;
  await lose(c);
  await a.engine.sync();
  clock.now -= 365 * 24 * 3600_000;
  await hours(a, 2);
  assert.equal(await snapshotsIn(c), 1);
  assert.deepEqual(namesOf(await newcomer(c)), ['a']);
});

test('a recovery snapshot that always times out: the packets still arrive', async () => {
  const c = cloud();
  const b = await device(c, {}, { b: plain('b') });
  await b.engine.connect();
  await hours(b, 2);
  const m = Replica.create('M');
  await putPacket(c, made(m, 'm1'));
  const r = await putSnapshot(c, m);
  await putPacket(c, made(m, 'm2'));
  const o = Replica.create('O');
  await putPacket(c, made(o, 'o1'));
  const read = c.provider.read;
  c.provider.read = (id, signal) => (id === r.id ? Promise.reject(new CloudError('offline', 'Timed out')) : read(id, signal));
  await hours(b, 4);
  assert.deepEqual(namesOf(b), ['b', 'm1', 'm2', 'o1']);
  assert.notEqual(b.engine.status().state, 'synced');
});

test('a recovery snapshot the cloud always refuses covers nothing: the device pays its own loss', async () => {
  const c = cloud();
  const b = await device(c, {}, { b: plain('b') });
  await b.engine.connect();
  await hours(b, 2);
  const m = Replica.create('M');
  made(m, 'm1');
  const r = await putSnapshot(c, m);
  const read = c.provider.read;
  c.provider.read = (id, signal) => (id === r.id ? Promise.reject(new CloudError('other', 'Forbidden')) : read(id, signal));
  await lose(c, (f) => f.name.startsWith('p.'));
  await hours(b, 4);
  assert.notEqual(b.engine.status().state, 'synced', 'the refused one stays open');
  assert.ok(namesOf(await newcomer(c)).includes('b'));
});

test('a recovery snapshot cut short once is damage until a full listing reads it again', async () => {
  const c = cloud();
  const b = await device(c, {}, { b: plain('b') });
  const a = await device(c, {}, { a: plain('a') });
  await b.engine.connect();
  await hours(b, 2);
  await a.engine.connect();
  await lose(c);
  await a.engine.sync();
  const read = c.provider.read;
  let cut = true;
  c.provider.read = async (id, signal) => {
    const data = await read(id, signal);
    if (!cut) return data;
    cut = false;
    return data.slice(0, data.length - 5);
  };
  await b.engine.sync();
  assert.equal(b.engine.status().state, 'damaged');
  assert.match(b.engine.status().file ?? '', /^r\./);
  await hours(b, 3);
  await hours(a, 1);
  await hours(b, 1);
  assert.ok(namesOf(b).includes('a'));
  assert.equal(b.engine.status().state, 'synced');
});

test('reconnecting while a debt is open keeps the last text', async () => {
  const c = cloud();
  const a = await device(c, { quiet: 60_000 }, { a: plain('a') });
  const b = await device(c, { quiet: 60_000 }, { b: plain('b') });
  await a.engine.connect();
  await b.engine.connect();
  await hours(a, 1);
  await hours(b, 1);
  const own = stateOf(a).device;
  await edit(a, (s) => s.update('a', { title: 'two' }));
  await a.engine.sync();
  await lose(c, (f) => f.name === `p.${own}.2.json`);
  await edit(a, (s) => s.update('a', { title: 'three' }));
  await a.engine.sync();
  assert.ok(stateOf(a).debt);
  await a.engine.disconnect();
  await a.engine.connect();
  for (let i = 0; i < 4; i++) {
    await hours(a, 1);
    await hours(b, 1);
  }
  // The old id's packets are nobody's now: its last text comes back beside the page, as a copy.
  const titles = (d: Device) => [...d.backend.data.notes.values()].map((v) => (JSON.parse(v as string) as Note).title);
  for (const d of [a, b, await newcomer(c)]) assert.ok(titles(d).includes('three'));
});

test('a debt that never closes does not stop housekeeping snapshots', async () => {
  const c = cloud();
  const a = await device(c, { snapshotEvery: 3 }, { a: plain('a') });
  await a.engine.connect();
  const x = Replica.create('X');
  made(x, 'x1');
  await putPacket(c, made(x, 'x2'));
  await lose(c, (f) => f.name.startsWith(`p.${stateOf(a).device}.`));
  await hours(a, 2);
  assert.ok(stateOf(a).debt);
  for (let i = 0; i < 4; i++) {
    await edit(a, (s) => s.update('a', { title: 'v' + i }));
    await a.engine.sync();
  }
  assert.ok((await c.files()).some((f) => f.name.startsWith('s.')));
});

test('a removal a day of a file that is not ours, with an edit a day: one recovery snapshot a day at most', async () => {
  const c = cloud();
  const ds = await Promise.all(['a', 'b', 'c'].map((n) => device(c, { quiet: 60_000 }, { [n]: plain(n) })));
  for (const d of ds) await d.engine.connect();
  for (let day = 0; day < 30; day++) {
    await edit(ds[day % 3], (s) => s.update(['a', 'b', 'c'][day % 3], { title: 'day ' + day }));
    for (const d of ds) await d.engine.sync();
    const f = await c.inner.create('IMG.jpg', bytes('x'));
    await c.inner.remove(f.id);
    for (let i = 0; i < 3; i++) {
      clock.now += 8 * 3600_000;
      for (const d of ds) await d.engine.sync();
    }
  }
  assert.ok((await snapshotsIn(c)) <= 30);
});


// ---- Round 5b of review ----

test('a recovery snapshot cut short and then hidden by a lagging listing is still read again', async () => {
  const { c, hidden } = lagCloud();
  const d = await newcomer(c);
  await hours(d, 2);
  const x = Replica.create('X');
  made(x, 'x1');
  const f = await putSnapshot(c, x);
  hidden.add(f.id);
  const read = c.provider.read;
  c.provider.read = async (id, signal) => (await read(id, signal)).slice(0, -5);
  await d.engine.sync();
  assert.equal(d.engine.status().state, 'damaged');
  c.provider.read = read;
  clock.now += 6000;
  await d.engine.sync();
  hidden.clear();
  await hours(d, 10);
  const fresh = await newcomer(c);
  assert.deepEqual(namesOf(d), namesOf(fresh));
});

test('a packet copy that keeps timing out does not keep its other copy from being read', async () => {
  const c = cloud(), d = await newcomer(c);
  const p = made(Replica.create('X'), 'x1');
  const a = await putPacket(c,p), b = await putPacket(c,p);
  const read = c.provider.read;
  let second = 0;
  c.provider.read = async (id, signal) => {
    if (id === a.id) throw new CloudError('offline','Timeout');
    if (id === b.id) second++;
    return read(id, signal);
  };
  await hours(d, 10);
  assert.deepEqual(namesOf(d), ['x1']);
});

test('a packet that keeps timing out leaves its gap to a snapshot that covers it', async () => {
  const c = cloud(), d = await newcomer(c);
  const x = Replica.create('X');
  const a = await putPacket(c, made(x,'x1'));
  const snap = await putSnapshot(c,x,'s');
  await putPacket(c, made(x,'x2'));
  const read = c.provider.read;
  let attempts = 0;
  c.provider.read = async (id, signal) => {
    if (id === a.id) throw new CloudError('offline','Timeout');
    if (id === snap.id) attempts++;
    return read(id, signal);
  };
  await hours(d, 10);
  assert.deepEqual(namesOf(d), ['x1','x2']);
});

test('a snapshot a gap search takes in owes what only it holds, as when joining', async () => {
  const c = cloud();
  const x = Replica.create('X'), y = Replica.create('Y');
  const x1 = made(x,'x1'), y1 = made(y,'y1');
  await putPacket(c,x1);
  y.receive([x1]);
  await putPacket(c,made(x,'x2'));
  const z = await device(c,{snapshotEvery:4},{z1:plain('z1')});
  await z.engine.connect();
  await putPacket(c,y1);
  await putSnapshot(c,y,'s');
  await lose(c, f => ['p.X.1.json','p.Y.1.json'].includes(f.name));
  c.fault(k => k.op === 'read' ? 'reject' : undefined);
  const d = await newcomer(c);
  await hours(d, 3);
  assert.deepEqual(namesOf(d), ['x1','x2','y1','z1']);
  for (let i=0; i<6; i++) {
    await edit(z, s => s.update('z1',{title:'edited '+i}));
    await z.engine.sync();
  }
  await hours(z, 2);
  const fresh = await newcomer(c);
  await hours(d, 3);
  await hours(fresh, 3);
  assert.deepEqual(namesOf(d), namesOf(fresh));
});

test('a backoff set under a clock a year ahead waits no longer once the clock is right', async () => {
  const c = cloud();
  let run: (()=>void) | undefined, delay = 0;
  const d = await device(c, { quiet:60_000,
    setTimer(fn, ms) { run=fn; delay=ms; return fn; },
    clearTimer() { run=undefined; },
  }, {mine:plain('mine')});
  await d.engine.connect();
  const real = clock.now;
  clock.now += 365*86400000;
  await lose(c);
  await putPacket(c, made(Replica.create('X'),'x1'));
  c.fault(k => k.op === 'read' ? 'reject' : undefined);
  await d.engine.sync();
  assert.ok(stateOf(d).debt);
  const retry=delay;
  clock.now = real + retry;
  run!(); // The relative timer still fires on schedule.
  await spin();
  assert.ok(delay <= INTERVAL);
});

test('a housekeeping snapshot whose read fails while joining is read at the next full listing', async () => {
  const c = cloud();
  const x = Replica.create('X');
  for (const id of ['x1', 'x2', 'x3']) made(x, id);
  const snap = await putSnapshot(c, x, 's');
  c.fault((q) => (q.op === 'read' ? new CloudError('offline', 'Timeout') : undefined));
  const b = await newcomer(c);
  assert.notEqual(b.engine.status().state, 'synced', 'a snapshot is still to read');
  await hours(b, 2);
  assert.deepEqual(namesOf(b), ['x1', 'x2', 'x3']);
  assert.equal(b.engine.status().state, 'synced');
  // What only that snapshot held is owed and paid, as when joining.
  assert.equal(await snapshotsIn(c), 1);
  await c.inner.remove(snap.id);
  assert.deepEqual(namesOf(await newcomer(c)), ['x1', 'x2', 'x3']);
});

for (const kind of ['auth', 'rate'] as const) {
  test(`joining stops on ${kind} met reading a snapshot: no binding on a half picture`, async () => {
    const c = cloud();
    const x = Replica.create('X');
    made(x, 'x1');
    await putSnapshot(c, x, 's');
    c.fault((q) => (q.op === 'read' ? new CloudError(kind, 'No', kind === 'rate' ? 5 : undefined) : undefined));
    const b = await device(c, {}, {});
    await b.engine.connect().catch(() => {});
    assert.equal(b.backend.data.records.has('state'), false);
    clock.now += 10_000;
    await b.engine.connect();
    assert.deepEqual(namesOf(b), ['x1']);
  });
}

// ---- Round 5b of review, continued ----

for (const kind of ['offline', 'rate', 'other'] as const) {
  test(`one failed read of the only snapshot while joining (${kind}): it is read next and what only it held is paid`, async () => {
    const c = cloud();
    const x = Replica.create('X');
    for (const t of ['x1', 'x2', 'x3']) await putPacket(c, made(x, t));
    const s = await putSnapshot(c, x, 's');
    await lose(c, (f) => f.name.startsWith('p.X.'));
    const b = await device(c, {}, { b: plain('b') });
    const read = c.provider.read;
    let n = 0;
    c.provider.read = (id, signal) => (id === s.id && n++ === 0 ? Promise.reject(new CloudError(kind, 'Once')) : read(id, signal));
    await b.engine.connect().catch(() => {});
    if (!b.backend.data.records.has('state')) await b.engine.connect();
    await hours(b, 2);
    assert.deepEqual(namesOf(b), ['b', 'x1', 'x2', 'x3']);
    assert.equal(b.engine.status().state, 'synced');
    await c.inner.remove(s.id);
    assert.deepEqual(namesOf(await newcomer(c)), ['b', 'x1', 'x2', 'x3']);
  });
}

for (const join of [false, true]) {
  test(`with the line down, an exchange gives up reading after two files and still sends its own (${join ? 'joining' : 'connected'})`, async () => {
    const c = cloud(memoryProvider({ pageSize: 1000 }));
    const b = await device(c, {}, { b: plain('b') });
    if (!join) {
      await b.engine.connect();
      await hours(b, 2);
    }
    const x = Replica.create('X');
    for (let i = 0; i < 100; i++) await putPacket(c, made(x, 'x' + i));
    if (!join) await edit(b, (s) => s.update('b', { title: 'mine' }));
    let reads = 0;
    c.provider.read = async () => {
      reads++;
      throw new CloudError('offline', 'Timed out');
    };
    await (join ? b.engine.connect() : b.engine.sync()).catch(() => {});
    assert.ok(reads <= 2, `${reads} reads`);
    // Joining sends its own with the exchange after it.
    if (join) await b.engine.sync().catch(() => {});
    assert.ok(reads <= 4, `${reads} reads`);
    assert.ok((await c.files()).some((f) => f.name.startsWith(`p.${stateOf(b).device}.`)), 'its own packet is up');
  });
}

test('an expired cursor with a snapshot due: one file, not a recovery and a housekeeping snapshot of the same', async () => {
  const c = cloud();
  const a = await device(c, { snapshotEvery: 5 }, { a: plain('a') });
  await a.engine.connect();
  for (let i = 0; i < 8; i++) {
    await edit(a, (s) => s.update('a', { title: 'v' + i }));
    await a.engine.sync();
  }
  await hours(a, 2);
  await lose(c);
  const changes = c.provider.changes;
  let n = 0;
  c.provider.changes = (cursor, signal) => (cursor !== null && n++ === 0 ? Promise.reject(new CloudError('cursor', 'Expired')) : changes(cursor, signal));
  c.calls.length = 0;
  await a.engine.sync();
  await hours(a, 3);
  const made = c.calls.filter((q) => q.op === 'create').map((q) => q.name!.split('.')[1]);
  assert.equal(new Set(made).size, made.length, made.join(' '));
});

test('every upload answer of a recovery snapshot lost and its reads timing out: one file, not one an exchange', async () => {
  const c = cloud();
  const b = await device(c, { quiet: 60_000 }, { b: plain('b') });
  await b.engine.connect();
  await hours(b, 2);
  await lose(c);
  const create = c.provider.create;
  const read = c.provider.read;
  const written = new Set<string>();
  c.provider.create = async (name, data, signal) => {
    const f = await create(name, data, signal);
    if (!name.startsWith('r.')) return f;
    written.add(f.id);
    throw new CloudError('offline', 'Timed out');
  };
  c.provider.read = (id, signal) => (written.has(id) ? Promise.reject(new CloudError('offline', 'Timed out')) : read(id, signal));
  for (let i = 0; i < 144; i++) {
    clock.now += 600_000;
    await b.engine.sync();
  }
  // One that never reads holds off another for an hour: at most one an hour, not one an exchange.
  assert.ok(written.size <= 25, `${written.size} recovery snapshots`);
});

test('a device switched off for a month: one that joined with a timeout on its snapshot has its notes', async () => {
  const c = cloud();
  const x = await device(c, { snapshotEvery: 3 }, { x0: plain('x0') });
  await x.engine.connect();
  for (const t of ['x1', 'x2', 'x3']) {
    await edit(x, (s) => s.update(s.create(null), { title: t }));
    await x.engine.sync();
  }
  x.engine.stop();
  const s = (await c.files()).find((f) => f.name.startsWith('s.'))!;
  await lose(c, (f) => f.name.startsWith('p.'));
  const b = await device(c, {}, { b: plain('b') });
  const read = c.provider.read;
  let n = 0;
  c.provider.read = (id, signal) => (id === s.id && n++ === 0 ? Promise.reject(new CloudError('offline', 'Timed out')) : read(id, signal));
  await b.engine.connect().catch(() => {});
  await hours(b, 24);
  const titles = (d: Device) => [...d.backend.data.notes.values()].map((v) => (JSON.parse(v as string) as Note).title).sort();
  const held = (await c.files()).find((f) => f.id === s.id)!;
  const inSnapshot = ['x1', 'x2', 'x3'].filter((t) => held.text.includes(t));
  for (const t of inSnapshot) assert.ok(titles(b).includes(t), t);
  assert.equal(b.engine.status().state, 'synced');
  // X comes back and gives back the rest.
  x.engine.start();
  await hours(x, 3);
  await hours(b, 2);
  for (const t of ['x1', 'x2', 'x3']) assert.ok(titles(b).includes(t), t);
});

test('a read cut short by sync() lands at the end of the line: the next exchange reads the rest first', async () => {
  const c = cloud();
  const d = await newcomer(c);
  const x = Replica.create('X');
  for (const id of ['x1', 'x2', 'x3']) await putPacket(c, made(x, id));
  const read = c.provider.read;
  let reads = 0;
  // The first two reads are cut short by the person's sync(), as the connection does.
  c.provider.read = async (id, signal) => {
    if (++reads <= 2) {
      void d.engine.sync();
      throw new CloudError('offline', 'Cut short');
    }
    return read(id, signal);
  };
  await d.engine.sync();
  await d.engine.sync();
  assert.deepEqual(namesOf(d), ['x1', 'x2', 'x3']);
});


// ---- Round 5c of review ----

test('a snapshot joining could not read and then read cut short stays to read, and breaks nothing', async () => {
  const c = cloud(), x = Replica.create('X');
  made(x,'x1');
  await putSnapshot(c,x,'s');
  c.fault(q => q.op === 'read' ? 'reject' : undefined);
  const d = await newcomer(c);
  const read = c.provider.read;
  const fail = d.engine['fail'].bind(d.engine);
  d.engine['fail'] = (e) => {
    return fail(e);
  };
  c.provider.read = async (id,signal) => (await read(id,signal)).slice(0,-5);
  await d.engine.sync();
  c.provider.read = read;
  await putPacket(c,made(Replica.create('Z'),'z1'));
  await hours(d,2);
  assert.deepEqual(namesOf(d), ['x1','z1']);
});

test('a snapshot joining could not read survives an expired cursor', async () => {
  const c = cloud(), owner = await device(c,{snapshotEvery:1},{x1:plain('x1')});
  await owner.engine.connect();
  owner.engine.stop();
  await lose(c,f=>f.name.startsWith('p.'));
  c.fault(q => q.op === 'read' ? 'reject' : undefined);
  const d = await newcomer(c);
  c.fault(q => q.op === 'changes' && !q.name ? new CloudError('cursor','Expired') : undefined);
  await d.engine.sync(); await hours(d,6);
  assert.deepEqual(namesOf(d), ['x1']);
});

test('a packet that keeps timing out after the check makes a full listing due for its gap', async () => {
  const c = cloud(), d = await newcomer(c), x = Replica.create('X');
  await hours(d,2);
  c.calls.length = 0;
  const p = await putPacket(c,made(x,'x1'));
  await putSnapshot(c,x,'s');
  await putPacket(c,made(x,'x2'));
  const read = c.provider.read;
  c.provider.read = (id,s) => id === p.id ? Promise.reject(new CloudError('offline','Timeout')) : read(id,s);
  await hours(d,10);
  assert.deepEqual(namesOf(d), ['x1','x2']);
});

test('an expired cursor under the default quiet window writes no housekeeping snapshot beside the recovery one', async () => {
  const c = cloud(), d = await device(c,{quiet:60000,snapshotEvery:1},{a:plain('a')});
  await d.engine.connect();
  await hours(d,2);
  await lose(c);
  c.fault(q => q.op === 'changes' && !q.name ? new CloudError('cursor','Expired') : undefined);
  await hours(d,3);
  const files = await c.files();
  assert.equal(files.length,1);
});

test('lost upload answers and cut downloads of a recovery snapshot: not one an exchange', async () => {
  const c = cloud(), d = await device(c,{quiet:60000},{a:plain('a')});
  await d.engine.connect();
  await hours(d,2);
  await lose(c);
  const create = c.provider.create, read = c.provider.read;
  c.provider.create = async (...args) => {
    await create(...args);
    throw new CloudError('offline','Timeout');
  };
  c.provider.read = async (id,signal) => (await read(id,signal)).slice(0,-5);
  await hours(d,10);
  // One that never reads holds off another for an hour: at most one an hour, not one an exchange.
  assert.ok(await snapshotsIn(c) <= 11);
});

test('two files that keep timing out do not starve a readable one', async () => {
  const c = cloud(), d = await newcomer(c);
  const a = await putPacket(c,made(Replica.create('A'),'a1'));
  const b = await putPacket(c,made(Replica.create('B'),'b1'));
  const f = await putPacket(c,made(Replica.create('C'),'c1'));
  let tries = 0;
  const read = c.provider.read;
  c.provider.read = (id,s) => {
    if(id === f.id) tries++;
    return id === a.id || id === b.id ? Promise.reject(new CloudError('offline','Timeout')) : read(id,s);
  };
  await hours(d,10);
  assert.deepEqual(namesOf(d),['c1']);
});

test('a removed packet a stale listing shows is no cover for what a snapshot alone holds', async () => {
  const { c, inner, ghosts } = lagCloud();
  const d = await newcomer(c);
  const x = Replica.create('X'), y = Replica.create('Y');
  clock.now += 3599_000;
  const q = await putPacket(c,made(y,'y1'));
  await inner.remove(q.id);
  await d.engine.sync(); // D sees the removal before it has the note.
  clock.now += 1001;
  const p = made(x,'x1');
  const first = await putPacket(c,p);
  await putPacket(c,made(x,'x2'));
  y.receive([p]);
  await putSnapshot(c,y,'s');
  ghosts.push(q);
  const read = c.provider.read;
  c.provider.read = (id,s) => id === first.id ? Promise.reject(new CloudError('offline','Timeout')) : read(id,s);
  await d.engine.sync(); // The check sees X.1 time out and Y.1 return missing.
  c.provider.read = read;
  ghosts.length = 0;
  await putPacket(c,made(x,'x3'));
  await putSnapshot(c,x,'s');
  await hours(d,3);
  const fresh = await newcomer(c);
  await hours(fresh,3);
  await hours(d,3);
  assert.deepEqual(namesOf(d),namesOf(fresh));
});

test('its own recovery snapshot gone while a stale listing still shows it: written again', async () => {
  const { c, inner, ghosts } = lagCloud();
  const d = await device(c,{quiet:60_000}, {a:plain('a')});
  await d.engine.connect();
  await lose(c);
  await d.engine.sync();
  clock.now += 60_000;
  await d.engine.sync();
  const old = (await c.files()).find(f => f.name.startsWith('r.'))!;
  clock.now += 58*60_000;
  await inner.remove(old.id);
  await d.engine.sync(); // device sees removal, 1 minute before its one-hour check
  ghosts.push(old);
  clock.now += 60_000;
  await d.engine.sync();
  assert.equal((await inner.changes(null)).files.length,1);
});

// ---- Round 5c of review, Neon ----

test('a snapshot joining could not read survives the expired cursor of the next exchange', async () => {
  const c = cloud();
  const x = Replica.create('X');
  for (const t of ['x1', 'x2', 'x3']) await putPacket(c, made(x, t));
  const s = await putSnapshot(c, x, 's');
  await lose(c, (f) => f.name.startsWith('p.X.'));
  const read = c.provider.read;
  let n = 0;
  c.provider.read = (id, signal) => (id === s.id && n++ === 0 ? Promise.reject(new CloudError('offline', 'Timeout')) : read(id, signal));
  const b = await device(c, {}, { b: plain('b') });
  await b.engine.connect().catch(() => {});
  const changes = c.provider.changes;
  let once = true;
  c.provider.changes = (cursor, signal) => (cursor !== null && once ? ((once = false), Promise.reject(new CloudError('cursor', 'Expired'))) : changes(cursor, signal));
  await hours(b, 3);
  assert.deepEqual(namesOf(b), ['b', 'x1', 'x2', 'x3']);
});

test('on a device long connected, a packet that keeps timing out leaves its gap to the snapshot that covers it', async () => {
  const c = cloud();
  const d = await device(c, {}, { d: plain('d') });
  await d.engine.connect();
  await hours(d, 2);
  const x = Replica.create('X');
  const first = await putPacket(c, made(x, 'x1'));
  await putSnapshot(c, x, 's');
  await putPacket(c, made(x, 'x2'));
  const read = c.provider.read;
  c.provider.read = (id, signal) => (id === first.id ? Promise.reject(new CloudError('offline', 'Timeout')) : read(id, signal));
  await hours(d, 4);
  assert.deepEqual(namesOf(d), ['d', 'x1', 'x2']);
});

test('a snapshot taken in over packets that search lists and that read as missing: what only it holds is paid', async () => {
  const { c, ghosts } = lagCloud();
  const x = Replica.create('X');
  const y = Replica.create('Y');
  const x1 = made(x, 'x1');
  const y1 = made(y, 'y1');
  const px1 = await putPacket(c, x1);
  y.receive([x1]);
  await putPacket(c, made(x, 'x2'));
  const py1 = await putPacket(c, y1);
  await putSnapshot(c, y, 's');
  await lose(c, (f) => ['p.X.1.json', 'p.Y.1.json'].includes(f.name));
  const read = c.provider.read;
  let once = true;
  c.provider.read = (id, signal) => (once ? ((once = false), Promise.reject(new CloudError('offline', 'Once'))) : read(id, signal));
  const d = await newcomer(c);
  ghosts.push(px1, py1);
  await hours(d, 3);
  ghosts.length = 0;
  assert.deepEqual(namesOf(d), ['x1', 'x2', 'y1']);
  await c.inner.remove((await c.files()).find((f) => f.name.startsWith('s.'))!.id);
  assert.deepEqual(namesOf(await newcomer(c)), ['x1', 'x2', 'y1']);
});

test('a recovery snapshot that went while an expired cursor was replaced, the listing still showing it: the check listing finds it gone and it is paid again', async () => {
  const { c, inner, ghosts } = lagCloud();
  const a = await device(c, {}, { a: plain('a') });
  await a.engine.connect();
  await hours(a, 2);
  await lose(c);
  await a.engine.sync();
  const r = (await c.files()).find((f) => f.name.startsWith('r.'))!;
  // It goes, and the cursor expires before the feed tells; the listing that replaces it still shows it.
  await inner.remove(r.id);
  ghosts.push({ id: r.id, name: r.name, size: 1 });
  const changes = c.provider.changes;
  let once = true;
  c.provider.changes = (cursor, signal) => (cursor !== null && once ? ((once = false), Promise.reject(new CloudError('cursor', 'Expired'))) : changes(cursor, signal));
  await a.engine.sync();
  ghosts.length = 0;
  await hours(a, 2);
  assert.equal(await snapshotsIn(c), 1);
  assert.deepEqual(namesOf(await newcomer(c)), ['a']);
});

// ---- Round 6 of review ----

test('a file that times out once is retried after two persistent timeouts', async () => {
  const c = cloud(), d = await newcomer(c);
  for (const id of ['A','B']) await putPacket(c,made(Replica.create(id),id));
  const f = await putPacket(c,made(Replica.create('C'),'C'));
  const read = c.provider.read;
  let tries = 0;
  c.provider.read = async (id,s) => {
    if(id === f.id && ++tries > 1) return read(id,s);
    throw new CloudError('offline','Timeout');
  };
  await hours(d,20);
  assert.deepEqual(namesOf(d),['C']);
});

test('two timeouts cannot hide the snapshot that fills both gaps', async () => {
  const c = cloud(), d = await newcomer(c), x = Replica.create('X');
  await hours(d,2);
  const a = await putPacket(c,made(x,'x1'));
  const b = await putPacket(c,made(x,'x2'));
  const snap = await putSnapshot(c,x,'s');
  await putPacket(c,made(x,'x3'));
  const read = c.provider.read;
  let tries = 0;
  c.provider.read = async (id,s) => {
    if(id === a.id || id === b.id) throw new CloudError('offline','Timeout');
    if(id === snap.id) tries++;
    return read(id,s);
  };
  await hours(d,20);
  assert.deepEqual(namesOf(d),['x1','x2','x3']);
});

test('a stale packet after the batch limit cannot pay for a snapshot', async () => {
  const {c,inner,ghosts} = lagCloud(), d = await device(c,{quiet:60_000},{});
  await d.engine.connect();
  await hours(d,2);
  const z = Replica.create('Z'), a = Replica.create('A');
  for(let i=1;i<=50;i++) await putPacket(c,made(z,'z'+i));
  const ghost = await putPacket(c,made(z,'z51'));
  await putSnapshot(c,z,'s');
  const a1 = made(a,'a1');
  await inner.remove((await putPacket(c,a1)).id);
  await inner.remove(ghost.id);
  await d.engine.sync();
  clock.now+=61000;
  await d.engine.sync();
  await putPacket(c,made(a,'a2'));
  await d.engine.sync();
  const f=Replica.create('F');
  for(let i=1;i<=50;i++) await putPacket(c,made(f,'f'+i));
  ghosts.push(ghost);
  clock.now+=6000;
  await d.engine.sync();
  ghosts.length=0;
  const r=Replica.create('R');
  r.receive([a1]); await putSnapshot(c,r);
  for(let i=51;i<=52;i++) await putPacket(c,made(f,'f'+i));
  await putSnapshot(c,f,'s');
  await hours(d,8);
  const fresh = await newcomer(c);
  await hours(fresh,8);
  await hours(d,8);
  assert.equal(!!noteOf(fresh,'z51'),!!noteOf(d,'z51'));
});

test('a brief refusal reading a join snapshot does not leave a synced device missing a note', async () => {
  const c = cloud(), owner = await device(c,{snapshotEvery:1},{x:plain('x')});
  await owner.engine.connect();
  owner.engine.stop();
  await lose(c,f=>f.name.startsWith('p.'));
  const read=c.provider.read;
  let tries=0;
  c.provider.read=async (id,s)=>{
    ++tries;
    throw new CloudError('other','Refused');
  };
  const d=await newcomer(c);
  clock.now+=6000;
  await d.engine.sync();
  const first=tries;
  c.provider.read=async (id,s)=>{ ++tries; return read(id,s); };
  await hours(d,100);
  assert.deepEqual(namesOf(d),['x']);
});

test('a retry that produces a readable copy after two unreadable ones', async () => {
  const c=cloud(), d=await newcomer(c);
  const p=made(Replica.create('X'),'x');
  const a=await putPacket(c,p), b=await putPacket(c,p);
  const read=c.provider.read;
  let attempts=0;
  c.provider.read=async(id,s)=>{
    if(id===a.id || id===b.id) throw new CloudError('offline','Timeout');
    attempts++;
    return read(id,s);
  };
  await d.engine.sync();
  await putPacket(c,p);
  await hours(d,20);
  assert.deepEqual(namesOf(d),['x']);
});

test('two copies of one packet that time out count once: the next file is still read', async () => {
  const c = cloud();
  const d = await newcomer(c);
  await hours(d, 2);
  const x = Replica.create('X');
  const p = made(x, 'x1');
  const a = await putPacket(c, p);
  const b = await putPacket(c, p);
  await putPacket(c, made(Replica.create('Z'), 'z1'));
  const read = c.provider.read;
  c.provider.read = (id, signal) => ([a.id, b.id].includes(id) ? Promise.reject(new CloudError('offline', 'Timeout')) : read(id, signal));
  await d.engine.sync();
  assert.ok(namesOf(d).includes('z1'));
});

test('a preview counts what it can read: one snapshot that times out does not refuse it', async () => {
  const c = cloud();
  const x = Replica.create('X');
  for (const t of ['x1', 'x2']) await putPacket(c, made(x, t));
  const s = await putSnapshot(c, x, 's');
  const read = c.provider.read;
  c.provider.read = (id, signal) => (id === s.id ? Promise.reject(new CloudError('offline', 'Timeout')) : read(id, signal));
  const d = await device(c, {}, {});
  assert.deepEqual(await d.engine.preview(), { here: 0, cloud: 2, partial: true });
});

test('a preview whose listing lacks a packet another one waits for says the count is incomplete', async () => {
  const c = cloud();
  const x = Replica.create('X');
  const first = await putPacket(c, made(x, 'x1'));
  await putPacket(c, made(x, 'x2'));
  // A listing may lag: the first packet is not shown yet, and the second waits for it.
  const changes = c.provider.changes;
  c.provider.changes = async (cursor, signal) => {
    const got = await changes(cursor, signal);
    return { ...got, files: got.files.filter((f) => f.id !== first.id) };
  };
  const d = await device(c, {}, {});
  assert.deepEqual(await d.engine.preview(), { here: 0, cloud: 0, partial: true });
});

test('a preview says the count is incomplete when a snapshot does not read or the listing saw removals', async () => {
  // Only a snapshot, and it does not read: its pages are nowhere else to count.
  const c = cloud();
  await c.inner.create('s.5.X.json', bytes('{"not":"a snapshot"}'));
  assert.deepEqual(await (await device(c, {}, {})).engine.preview(), { here: 0, cloud: 0, partial: true });

  // Every full listing reports a removal: it may have missed files.
  const c2 = cloud();
  await putPacket(c2, made(Replica.create('X'), 'x1'));
  const changes = c2.provider.changes;
  c2.provider.changes = async (cursor, signal) => ({ ...(await changes(cursor, signal)), ...(cursor === null ? { removed: ['gone-file'] } : {}) });
  assert.deepEqual(await (await device(c2, {}, {})).engine.preview(), { here: 0, cloud: 1, partial: true });
});

test('a preview whose only snapshot is listed but not there says the count is incomplete; a copy that reads is enough', async () => {
  const c = cloud();
  const x = Replica.create('X');
  x.commit({ x1: plain('x1') });
  const s = await putSnapshot(c, x, 's');
  const read = c.provider.read;
  c.provider.read = (id, signal) => (id === s.id ? Promise.reject(new CloudError('missing', 'Not found')) : read(id, signal));
  assert.deepEqual(await (await device(c, {}, {})).engine.preview(), { here: 0, cloud: 0, partial: true });
  // A second copy of the same name reads: nothing is missing.
  await putSnapshot(c, x, 's');
  assert.deepEqual(await (await device(c, {}, {})).engine.preview(), { here: 0, cloud: 1 });
});

// ---- Round 6b of review, Opus: a bad line for a while on a device that joins, then a good one ----

for (const minutes of [1, 5, 20]) {
  test(`a device that joins on a bad line for ${minutes} min, closed 8 h, then open on a good one gets every note`, async () => {
    live.clear();
    const c = cloud();
    const x = Replica.create('X');
    for (const i of [1, 2, 3]) await putPacket(c, made(x, 'x' + i));
    const y = Replica.create('Y');
    const y1 = made(y, 'y1');
    await putPacket(c, y1);
    x.receive([y1]);
    await putSnapshot(c, x, 's');
    const d = await device(c, { quiet: 60_000 }, { d: plain('d') });
    const read = c.provider.read;
    let down = true;
    c.provider.read = (id, signal) => {
      if (!down) return read(id, signal);
      clock.now += 1000;
      return Promise.reject(new CloudError('offline', 'Timed out'));
    };
    await d.engine.connect().catch(() => {});
    for (const end = clock.now + minutes * 60_000; clock.now < end;) {
      clock.now += 1000;
      fire();
      await spin(8);
    }
    d.engine.stop();
    await spin();
    live.clear();
    down = false;
    clock.now += 8 * 3600_000;
    d.engine = engineFor(d.backend, c.provider, { quiet: 60_000 });
    d.engine.start();
    await spin();
    for (const end = clock.now + 48 * 3600_000; clock.now < end;) {
      clock.now += 30_000;
      fire();
      await spin(4);
    }
    assert.deepEqual(namesOf(d), ['d', 'x1', 'x2', 'x3', 'y1']);
    assert.equal(d.engine.status().state, 'synced');
  });
}

for (const locked of [true, false]) {
  test(`a tab that follows another tab's new binding forgets what it saw of the old one${locked ? '' : ', also without a lock manager'}: no "working" or old time for good`, async () => {
  const c = cloud();
  const locks = locked ? webLocks() : null;
  const x = await device(c);
  await x.engine.connect();
  const a = await device(c);
  let t!: SyncEngine;
  let heard = true;
  const d = engineFor({ ...a.backend, commitSync: async (commit) => {
    await a.backend.commitSync(commit);
    if (heard) t.start();
  } }, c.provider, { locks });
  // T stops in the read of a packet it listed.
  let hold = false;
  let entered = false;
  let go = () => {};
  t = engineFor(a.backend, { ...c.provider, read: async (id, signal) => {
    if (hold) {
      [hold, entered] = [false, true];
      await new Promise<void>((resolve) => (go = resolve));
    }
    return c.provider.read(id, signal);
  } }, { locks });
  await d.connect();
  t.start();
  await spin();
  // T takes over and completes an exchange: it keeps the time of it.
  d.stop();
  for (let i = 0; i < 5 && t['full'] === null; i++) await advance(0);
  assert.ok(t['full'] !== null, 'T completed an exchange');
  await edit(x, (s) => s.update('travel', { title: 'Пропадёт' }));
  await x.engine.sync();
  hold = true;
  void t.sync();
  for (let i = 0; i < 5 && !entered; i++) await advance(0);
  assert.ok(entered, 'T reads the packet');
  // The folder is emptied, and D connects again, unheard; the packet T saw listed is gone for good.
  for (const f of (await c.inner.changes(null)).files) await c.inner.remove(f.id);
  heard = false;
  await d.disconnect();
  const connected = d.connect();
  await spin();
  heard = true;
  go();
  await spin();
  // What T kept of the old binding is gone at once: the time of its own exchange, and the packet it saw listed.
  assert.equal(t['full'], null);
  assert.equal(t['behind'].size, 0);
  await connected;
  for (let i = 0; i < 6; i++) await advance(EDIT * 4);
  t.start();
  await spin();
  assert.equal(d.status().state, 'synced');
  assert.equal(t.status().state, 'synced');
  // With the lock, T has not exchanged since: nothing of it came back.
  if (locked) assert.equal(t['full'], null);
  d.stop();
  t.stop();
  x.engine.stop();
});
}

test('a tab waiting for an app update still waits for it after another tab connected again, unheard', async () => {
  const c = cloud();
  const locks = webLocks();
  const a = await device(c);
  const d = engineFor(a.backend, c.provider, { locks });
  let newer = false;
  const t = engineFor(a.backend, { ...c.provider, changes: (cursor, signal) => (newer ? Promise.reject(new UpdateNeeded()) : c.provider.changes(cursor, signal)) }, { locks });
  await d.connect();
  t.start();
  await spin();
  d.stop();
  newer = true;
  await spin();
  await t.sync();
  assert.equal(t.status().state, 'update');
  d.start();
  await spin();
  // D disconnects and connects again; T hears only of the new binding. The cloud still holds what T cannot read.
  await d.disconnect();
  void d.connect();
  await spin();
  t.start();
  for (let i = 0; i < 8; i++) await advance(5000);
  assert.equal(t.status().state, 'update');
  d.stop();
  t.stop();
});

test('a tab that follows another tab\'s new binding forgets its old backoff: once it holds the lock, it exchanges at once', async () => {
  const c = cloud();
  const locks = webLocks();
  const a = await device(c);
  let down = false;
  const t = engineFor(a.backend, { ...c.provider, changes: (cursor, signal) => (down ? Promise.reject(new CloudError('offline', 'Down')) : c.provider.changes(cursor, signal)) }, { locks });
  const d = engineFor(a.backend, c.provider, { locks });
  await d.connect();
  t.start();
  await spin();
  // T takes over and fails a few times: its backoff grows to minutes.
  d.stop();
  await spin();
  down = true;
  for (let i = 0; i < 8; i++) await t.sync();
  assert.ok(t['backoffAt'] - clock.now > 60_000, 'T waits minutes');
  // D connects again; T hears of it, follows, and D takes the lock. Then D closes, and the line is back.
  d.start();
  await d.disconnect();
  await d.connect();
  t.start();
  for (let i = 0; i < 3; i++) await advance(EDIT);
  assert.equal(d['held'], true);
  down = false;
  d.stop();
  c.calls.length = 0;
  for (let i = 0; i < 3; i++) await advance(0);
  assert.equal(t['held'], true);
  assert.ok(c.calls.some((call) => call.op === 'changes'), 'T exchanges at once');
  t.stop();
});

test('an exchange that halts a tab on "sign in" and cannot read storage after it reads again later', async () => {
  const c = cloud();
  const locks = webLocks();
  const a = await device(c);
  let [signed, fail, hold, entered] = [true, false, false, false];
  let go = () => {};
  const t = engineFor({ ...a.backend, readSync: (ids, query) => {
    if (!fail) return a.backend.readSync(ids, query);
    fail = false;
    return Promise.reject(new Error('Storage busy'));
  } }, { ...c.provider, changes: async (cursor, signal) => {
    if (hold) {
      [hold, entered] = [false, true];
      await new Promise<void>((resolve) => (go = resolve));
    }
    if (!signed) throw new CloudError('auth', 'No token');
    return c.provider.changes(cursor, signal);
  } }, { locks });
  const d = engineFor(a.backend, c.provider, { locks });
  await d.connect();
  t.start();
  await spin();
  [signed, hold] = [false, true];
  d.stop();
  for (let i = 0; i < 5 && !entered; i++) await advance(0);
  assert.ok(entered);
  // Meanwhile the notebook is disconnected, unheard, and T's read after the exchange fails once.
  await d.disconnect();
  fail = true;
  go();
  await spin();
  for (let i = 0; i < 4; i++) await advance(INTERVAL);
  assert.equal(t.status().state, 'off');
  t.stop();
});

for (const signed of [true, false]) for (const fails of [0, 1, 3]) {
  test(`another tab connects again while this one${signed ? '' : ', without a token,'} is in an exchange, and ${fails} of its looks after it fail: it follows by itself`, async () => {
    const c = cloud();
    const locks = webLocks();
    const a = await device(c);
    // T stops in its pull; once it goes on, its reads after the first fail `fails` times. Nobody announces.
    let [hold, entered, armed, reads, fail] = [false, false, false, 0, 0];
    let go = () => {};
    const t = engineFor({ ...a.backend, readSync: (ids, query) => {
      if (armed && ++reads > 1 && fail-- > 0) return Promise.reject(new Error('Storage busy'));
      return a.backend.readSync(ids, query);
    } }, { ...c.provider, changes: async (cursor, signal) => {
      if (hold) {
        [hold, entered] = [false, true];
        await new Promise<void>((resolve) => (go = resolve));
        armed = true;
      }
      if (!signed) throw new CloudError('auth', 'No token');
      return c.provider.changes(cursor, signal);
    } }, { locks });
    const d = engineFor(a.backend, c.provider, { locks });
    await d.connect();
    t.start();
    await spin();
    hold = true;
    d.stop();
    for (let i = 0; i < 5 && !entered; i++) await advance(EDIT);
    assert.ok(entered, 'T is in its exchange');
    await d.disconnect();
    const connected = d.connect();
    await spin();
    fail = fails;
    go();
    for (let i = 0; i < 40; i++) await advance(5000);
    await connected;
    assert.equal(d['held'], true, 'D, which connected, holds the lock');
    assert.equal(d.status().state, 'synced');
    assert.equal(t['held'], false);
    assert.ok(t['lock'] !== null, 'T has a place in line');
    assert.notEqual(t.status().state, 'signin');
    t.stop();
    d.stop();
  });
}

test('a sign-in error an exchange met on the old binding does not stay once another tab connected again', async () => {
  const c = cloud();
  const locks = webLocks();
  const x = await device(c);
  await x.engine.connect();
  const a = await device(c);
  // T's read of a packet waits, then its access has ended: the exchange meets the error and goes on.
  let [hold, entered] = [false, false];
  let go = () => {};
  const t = engineFor(a.backend, { ...c.provider, read: async (id, signal) => {
    if (hold) {
      [hold, entered] = [false, true];
      await new Promise<void>((resolve) => (go = resolve));
      throw new CloudError('auth', 'Expired');
    }
    return c.provider.read(id, signal);
  } }, { locks });
  const d = engineFor(a.backend, c.provider, { locks });
  await d.connect();
  t.start();
  await spin();
  await edit(x, (s) => s.update('travel', { title: 'Новый пакет' }));
  await x.engine.sync();
  hold = true;
  d.stop();
  for (let i = 0; i < 5 && !entered; i++) await advance(0);
  assert.ok(entered, 'T reads the packet');
  // D connects again, unheard.
  await d.disconnect();
  const connected = d.connect();
  await spin();
  go();
  for (let i = 0; i < 6; i++) await advance(EDIT * 4);
  await connected;
  assert.equal(d['held'], true);
  assert.notEqual(t.status().state, 'signin');
  assert.ok(t['lock'] !== null, 'T has a place in line');
  t.stop();
  d.stop();
  x.engine.stop();
});

test('a tab that was offline and then halts on "sign in" does not say "offline" once another tab signs in', async () => {
  const c = cloud();
  const locks = webLocks();
  const a = await device(c);
  let mode: 'offline' | 'auth' | null = null;
  const t = engineFor(a.backend, { ...c.provider, changes: (cursor, signal) => mode === 'offline'
    ? Promise.reject(new CloudError('offline', 'Down')) : mode === 'auth' ? Promise.reject(new CloudError('auth', 'Expired')) : c.provider.changes(cursor, signal) }, { locks });
  await t.connect();
  mode = 'offline';
  await t.sync();
  assert.equal(t.status().state, 'offline');
  mode = 'auth';
  await t.sync();
  assert.equal(t.status().state, 'signin');
  // Another tab, signed in, takes over.
  const d = engineFor(a.backend, c.provider, { locks });
  d.start();
  for (let i = 0; i < 3; i++) await advance(EDIT);
  await edit(a, (s) => s.update('weekly', { title: 'Через D' }));
  d.edited();
  for (let i = 0; i < 3; i++) await advance(EDIT);
  assert.ok(await inCloud(c, 'Через D'));
  // The sign-in in another tab asks this one to sync: its halt goes, and D exchanges.
  await t.sync();
  assert.equal(t.status().state, 'synced');
  t.stop();
  d.stop();
});

test('a tab in line whose look fails reads again by itself: not "working" for good', async () => {
  const c = cloud();
  const locks = webLocks();
  const a = await device(c);
  let fail = false;
  const t = engineFor({ ...a.backend, readSync: (ids, query) => {
    if (!fail) return a.backend.readSync(ids, query);
    fail = false;
    return Promise.reject(new Error('Storage busy'));
  } }, c.provider, { locks });
  const d = engineFor(a.backend, c.provider, { locks });
  await d.connect();
  t.start();
  await spin();
  assert.equal(t.status().state, 'synced');
  // D's next commit is announced; the look it brings fails, and nothing else happens.
  fail = true;
  t.start();
  await spin();
  for (let i = 0; i < 4; i++) await advance(INTERVAL);
  assert.equal(t.status().state, 'synced');
  t.stop();
  d.stop();
});

// Another tab connects the notebook again while this one stands anywhere, woken by anything, with a token of
// its own or without. At rest the tab that connected exchanges, alone; this one holds a place in line behind
// it, asks for no sign-in, and its edit travels. Each place is checked right before the new binding is stored.
// "In line": the disconnect hands it the lock, and its look has not read yet. "After its upload": at the read
// the rest of the exchange goes by. "In finish": in the commit that drops what went up. Not in the table, as they cannot happen: a tab without a token
// holding the lock idle (its first exchange halts it: "halted on sign-in"), in an upload or after one (no
// exchange without a token gets that far); a tab with a token halted on sign-in.
type Where = 'in line' | 'holding, idle' | 'in an exchange, before the store' | 'in the upload' | 'after its upload' | 'in finish' | 'halted on sign-in' | 'after a failed look';
const PLACES: Array<[Where, boolean]> = [
  ['in line', true], ['in line', false], ['holding, idle', true],
  ['in an exchange, before the store', true], ['in an exchange, before the store', false],
  ['in the upload', true], ['after its upload', true], ['in finish', true], ['halted on sign-in', false],
  ['after a failed look', true], ['after a failed look', false],
];
const WAKES = ['an announcement', 'wake()', 'an edit', 'sync now', 'the timer'] as const;
// Only these have a timer when they are woken: elsewhere nothing is scheduled, so no timer can wake them.
const TIMED: Where[] = ['holding, idle', 'in finish', 'after a failed look'];
// Here the step T stands in follows the new binding by itself, before anything wakes it; elsewhere the wake-up
// does, except where it reads nothing: wake() and an edit leave a halted tab as it is until it hears more.
const PENDING: Where[] = ['in line', 'in an exchange, before the store', 'in the upload', 'after its upload'];
const idle = (where: Where, wake: (typeof WAKES)[number]) => where === 'halted on sign-in' && (wake === 'wake()' || wake === 'an edit');

// An edit where a sooner timer is set already proves nothing of its own: those cells are left out.
const shown = (where: Where, wake: (typeof WAKES)[number]) =>
  (wake !== 'the timer' || TIMED.includes(where)) && !(wake === 'an edit' && (where === 'after a failed look' || where === 'in finish'));
for (const [where, signed] of PLACES) for (const wake of WAKES.filter((w) => shown(where, w))) {
  const how = PENDING.includes(where) ? `its step follows by itself, then ${wake}`
    : idle(where, wake) ? `${wake} leaves it halted until it hears more`
    : `woken by ${wake}`;
  test(`connected again while a tab ${signed ? 'with' : 'without'} a token is ${where}; ${how}: one tab exchanges, no false sign-in`, async () => {
    const c = cloud();
    const locks = webLocks();
    const a = await device(c);
    // T: the tab under test. Announcements to it can be held back, and arrive late, never lost.
    let muted = false;
    let owed = false;
    let t: SyncEngine;
    const announce = () => (muted ? (owed = true) : t.start());
    const dBackend: SyncBackend = { ...a.backend, commitSync: async (commit) => {
      await a.backend.commitSync(commit);
      if (phase === 'connect' && commit.putRecords?.some(([key]) => key === 'state')) changed = true;
      announce();
    } };
    let phase: 'before' | 'disconnect' | 'connect' | 'after' = 'before';
    let changed = false;
    let uploads = 0;
    // A request of T waits here once, at `hold`; `failRead`: that many of T's next storage reads fail.
    let hold: 'changes' | 'create' | 'finish' | 'read' | 'drop' | null = null;
    let entered = false;
    let created = false;
    let failRead = 0;
    let go = () => {};
    const stop = async (at: typeof hold) => {
      if (hold !== at) return;
      [hold, entered] = [null, true];
      await new Promise<void>((resolve) => (go = resolve));
    };
    const token = () => {
      if (!signed) throw new CloudError('auth', 'No token');
    };
    const mine: CloudProvider = {
      changes: async (cursor, signal) => (await stop('changes'), token(), c.provider.changes(cursor, signal)),
      read: async (id, signal) => (token(), c.provider.read(id, signal)),
      create: async (name, data, signal) => {
        if (changed) uploads++;
        await stop('create');
        token();
        const file = await c.provider.create(name, data, signal);
        created = true;
        return file;
      },
      remove: async (id, signal) => (token(), c.provider.remove(id, signal)),
    };
    const tBackend: SyncBackend = {
      ...a.backend,
      readSync: async (ids, query) => {
        if (failRead > 0) {
          failRead--;
          throw new Error('Storage busy');
        }
        await stop('read');
        if (created) await stop('finish');
        return a.backend.readSync(ids, query);
      },
      commitSync: async (commit) => {
        if (created) await stop('drop');
        await a.backend.commitSync(commit);
        d.start();
      },
    };
    const d = engineFor(dBackend, c.provider, { locks });
    t = engineFor(tBackend, mine, { locks });
    const rest = async () => {
      for (let i = 0; i < 6; i++) await advance(EDIT * 20);
    };
    // The first connection: D holds the lock, T follows in line.
    await d.connect();
    t.start();
    await spin();
    assert.equal(t['lock'] !== null && !t['held'], true, 'T in line');
    if (where !== 'in line' && where !== 'after a failed look') {
      // T takes the lock: it exchanges, or halts without a token; it is held where it is to stand.
      if (where === 'in the upload' || where === 'after its upload' || where === 'in finish') {
        a.store.update('weekly', { title: 'Из T, до' });
        await a.store.flush();
        t.edited();
      }
      hold = where === 'in an exchange, before the store' ? 'changes' : where === 'in the upload' ? 'create' : where === 'after its upload' ? 'finish' : where === 'in finish' ? 'drop' : null;
      const held = hold;
      d.stop();
      await spin();
      if (held) for (let i = 0; i < 20 && !entered; i++) await advance(EDIT);
      else await rest();
      assert.equal(entered, !!held, 'T stands there');
    }
    if (where === 'in line') hold = 'read';
    // D disconnects and connects again. T hears of the disconnect at once only after a failed look.
    phase = 'disconnect';
    // Both its looks fail: the one the disconnect brings, and the one the lock it then gets brings.
    if (where === 'after a failed look') failRead = 2;
    else muted = true;
    await d.disconnect();
    await spin();
    muted = true;
    // Where T stands as the new binding is stored.
    const at = {
      'in line': () => entered && t['held'] && t['facts']?.bound === 'this',
      'holding, idle': () => t['held'] && !t['jobs'].busy && t['halt'] === null,
      'in an exchange, before the store': () => entered && t['held'],
      'in the upload': () => entered && t['held'],
      'after its upload': () => entered && t['held'],
      'in finish': () => entered && t['held'],
      'halted on sign-in': () => t['halt'] === 'auth' && !t['lock'],
      'after a failed look': () => t['held'] && t['facts'] === null && t['timer'] !== undefined,
    }[where];
    assert.ok(at(), `T is ${where}`);
    phase = 'connect';
    const connected = d.connect();
    await spin();
    assert.ok(changed, 'the new binding is stored');
    phase = 'after';
    go();
    await advance(0);
    const now = (JSON.parse((await a.backend.readSync()).records.find(([key]) => key === 'state')![1]) as { device: string }).device;
    const followed = () => t['binding'] === now && !t['held'] && t['lock'] !== null && t['halt'] === null;
    if (PENDING.includes(where)) assert.ok(followed(), 'its step follows the new binding by itself');
    else assert.ok(!followed(), 'T has not followed yet');
    switch (wake) {
      case 'an announcement': t.start(); break;
      case 'wake()': t.wake(); break;
      case 'an edit':
        a.store.update('weekly', { title: 'Правка в T' });
        await a.store.flush();
        t.edited();
        break;
      case 'sync now': void t.sync(); break;
      case 'the timer':
        assert.ok(t['timer'] !== undefined, 'T has a timer to wake it');
        await advance(Math.max(0, t['due'] - clock.now));
        break;
    }
    // What it set off runs before the late announcement, and nothing else: an edit's exchange after its delay,
    // no other time.
    await advance(wake === 'an edit' ? EDIT : 0);
    if (idle(where, wake)) assert.ok(!followed() && t['halt'] === 'auth', 'a halted tab stays as it is');
    else assert.ok(followed(), 'T follows the new binding before it hears of it');
    // What T missed arrives late; after a failed look, the look it brings fails too. D's later commits are not
    // heard: it may not be able to make any (a full Drive), so T has to be right by itself.
    if (where === 'after a failed look') failRead = 1;
    if (owed) t.start();
    await connected;
    await rest();
    // T's edit goes out through D.
    a.store.update('travel', { title: `Из T: ${where}, ${wake}` });
    await a.store.flush();
    t.edited();
    d.start();
    await rest();
    assert.ok(await inCloud(c, `Из T: ${where}, ${wake}`), 'T\'s edit travels');
    assert.equal(d['held'], true, 'D, which connected, holds the lock');
    assert.equal(t['held'], false, 'T does not');
    assert.ok(t['lock'] !== null, 'T has a place in line');
    assert.equal(uploads, 0, 'T uploads nothing on the new binding');
    assert.equal(d.status().state, 'synced');
    assert.notEqual(t.status().state, 'signin');
    d.stop();
    t.stop();
  });
}

// ---- A debt is judged by one listing: a recovery snapshot only for what the cloud lacks ----

const DAY = 24 * 3600_000;
/** Full listings asked for. */
const listings = (c: Cloud) => c.calls.filter((q) => q.op === 'changes' && q.name === 'start').length;
/** Recovery snapshots written and read. */
const recoveryCalls = (c: Cloud, op: 'create' | 'read') => c.calls.filter((q) => q.op === op && q.name?.startsWith('r.')).length;

/**
 * `ms` pass with an exchange every four hours, each after a change in the folder (a file of no known kind), so that
 * the cloud's time (State.cloudNow) runs on.
 */
async function follow(ds: Device[], ms: number) {
  for (let left = ms; left > 0; left -= 4 * 3600_000) {
    clock.now += Math.min(left, 4 * 3600_000);
    await lastInner!.create('tick.json', bytes('{}'));
    for (const d of ds) await d.engine.sync();
  }
}

/** The ids the record of removals holds, whatever their batches. */
const goneOf = (d: Device) => (JSON.parse(d.backend.data.records.get('gone')!) as Array<[number, string[]]>).flatMap(([, ids]) => ids);

/** Devices that joined and followed their feed three days: a listing answers for them. */
async function dayOld(c: Cloud, names: string[]) {
  const ds: Device[] = [];
  for (const n of names) {
    const d = await device(c, { quiet: 60_000, judgeByListing: true }, { [n]: plain(n) });
    await d.engine.connect();
    ds.push(d);
  }
  await settle(c, ds);
  await follow(ds, 3 * DAY + 8 * 3600_000);
  return ds;
}

/** Removals reported, then the quiet minute: each device judges its debt. */
async function judge(ds: Device[]) {
  for (const d of ds) await d.engine.sync();
  clock.now += 61_000;
  for (const d of ds) await d.engine.sync();
}

test('a removal that takes nothing needed: one listing each, no recovery snapshot, every note still reaches a new device', async () => {
  const c = cloud();
  const ds = await dayOld(c, ['a', 'b', 'c']);
  for (const [i, d] of ds.entries()) {
    await edit(d, (s) => s.update(['a', 'b', 'c'][i], { title: 'после ' + i }));
    await d.engine.sync();
  }
  const before = listings(c);
  await unrelatedRemoval(c);
  await judge(ds);
  assert.equal(await snapshotsIn(c), 0);
  assert.equal(listings(c) - before, 3, 'one listing per device');
  for (const d of ds) {
    assert.equal(stateOf(d).debt, null);
    assert.equal(d.engine.status().state, 'synced');
  }
  for (let i = 0; i < 6; i++) {
    clock.now += 30 * 60_000;
    for (const d of ds) await d.engine.sync();
  }
  assert.equal(listings(c) - before, 3, 'and no more');
  assert.equal(stored((await newcomer(c)).backend), stored(ds[0].backend));
});

test('for three days of the cloud\'s time after joining the listing cannot answer; after them it does', async () => {
  const c = cloud();
  const d = await device(c, { quiet: 60_000, judgeByListing: true }, { mine: plain('mine') });
  await d.engine.connect();
  // A little under three days: no listing for the debt, the recovery snapshot as before.
  await follow([d], 3 * DAY - 2 * 3600_000);
  await edit(d, (s) => s.update('mine', { title: 'v2' }));
  await d.engine.sync();
  let before = listings(c);
  await unrelatedRemoval(c);
  await judge([d]);
  assert.equal(listings(c), before, 'not yet');
  assert.equal(await snapshotsIn(c), 1);
  // Past three days of the cloud's time since the memory began (at the first time the cloud told, four hours after
  // joining): the listing answers, and nothing is written.
  await follow([d], 8 * 3600_000);
  await edit(d, (s) => s.update('mine', { title: 'v3' }));
  await d.engine.sync();
  before = listings(c);
  await unrelatedRemoval(c);
  await judge([d]);
  assert.equal(listings(c) - before, 1);
  assert.equal(await snapshotsIn(c), 1);
});

test('a packet that went is missing for the listing: the recovery snapshot gives it back', async () => {
  const c = cloud();
  const [a, b] = await dayOld(c, ['a', 'b']);
  await lose(c, (f) => f.name.startsWith(`p.${stateOf(b).device}.`));
  await judge([a, b]);
  assert.ok(await snapshotsIn(c) >= 1);
  assert.equal(stored((await newcomer(c)).backend), stored(a.backend));
});

test('a removed packet the listing still shows counts as gone, also when the listing shows it again after the next loss', async () => {
  const { c, ghosts, inner } = lagCloud();
  const snapshotsIn = async () => (await cloud(inner).files()).filter((f) => f.name.startsWith('r.')).length;
  const [d] = await dayOld(c, ['mine']);
  // Its packets go, and the listing goes on showing them.
  for (const f of await c.files()) if (f.name.startsWith(`p.${stateOf(d).device}.`)) {
    await c.inner.remove(f.id);
    ghosts.push(f);
  }
  await judge([d]);
  assert.equal(await snapshotsIn(), 1);
  // The recovery snapshot goes too; the packets are still listed.
  await lose(cloud(inner), (f) => f.name.startsWith('r.'));
  clock.now += 3600_000;
  await judge([d]);
  assert.equal(await snapshotsIn(), 1, 'written again');
  ghosts.length = 0;
  assert.ok(namesOf(await newcomer(c)).includes('mine'));
});

test('a listing for a debt the line cut: the next start writes the recovery snapshot without another, as before', async () => {
  const c = cloud();
  const [d] = await dayOld(c, ['mine']);
  await edit(d, (s) => s.update('mine', { title: 'v2' }));
  await d.engine.sync();
  await unrelatedRemoval(c);
  await d.engine.sync();
  clock.now += 61_000;
  // The line goes down after the exchange has sent: the listing and the recovery snapshot both fail.
  let down = false;
  c.fault((x) => (x.op === 'changes' && x.name === 'start' ? ((down = true), 'reject') : undefined));
  c.fault((x) => (down && x.op === 'create' ? 'reject' : undefined));
  await d.engine.sync().catch(() => {});
  assert.equal(await snapshotsIn(c), 0);
  assert.equal(stateOf(d).listing, stateOf(d).debtAt, 'marked before it was made');
  // A new start in the same window: no listing, the recovery snapshot as before.
  d.engine.stop();
  d.engine = engineFor(d.backend, c.provider, { quiet: 60_000, judgeByListing: true }, d.timers);
  d.engine.start();
  const before = listings(c);
  await d.engine.sync();
  assert.equal(listings(c), before);
  assert.equal(await snapshotsIn(c), 1);
  assert.equal(stateOf(d).debt, null);
});

test('starts that end during the listing for a debt: the next one writes the recovery snapshot, and what went up is not sent again', async () => {
  const c = cloud();
  const [d] = await dayOld(c, ['mine']);
  await unrelatedRemoval(c);
  await d.engine.sync();
  clock.now += 61_000;
  await edit(d, (s) => s.update('mine', { title: 'v2' }));
  // The app is closed while the listing runs.
  const controller = { stop: () => d.engine.stop() };
  c.fault((x) => (x.op === 'changes' && x.name === 'start' ? Promise.resolve(controller.stop()) : undefined));
  await d.engine.sync().catch(() => {});
  const sent = c.calls.filter((q) => q.op === 'create' && q.name?.startsWith('p.')).length;
  assert.equal(sent, 1, 'its edit went up');
  assert.equal(Object.keys(JSON.parse(JSON.stringify(Object.fromEntries(d.backend.data.records)))).filter((k) => k.startsWith('out:')).length, 0, 'and left storage before the listing');
  d.engine = engineFor(d.backend, c.provider, { quiet: 60_000, judgeByListing: true }, d.timers);
  d.engine.start();
  const before = listings(c);
  await d.engine.sync();
  assert.equal(listings(c), before, 'no second listing');
  assert.equal(c.calls.filter((q) => q.op === 'create' && q.name?.startsWith('p.')).length, sent, 'not sent again');
  assert.equal(await snapshotsIn(c), 1);
  assert.equal(stateOf(d).debt, null);
});

test('an expired cursor, a state from before, a feed an older version read, a record lost or damaged: the memory of removals starts again, and for three days the listing cannot answer', async () => {
  for (const how of ['expired', 'state', 'older', 'lost', 'damaged'] as const) {
    const c = cloud();
    const [d] = await dayOld(c, ['mine']);
    if (how === 'expired') c.fault((x) => (x.op === 'changes' && x.name !== 'start' ? new CloudError('cursor', 'Expired') : undefined));
    if (how === 'state') {
      const { gone: _g, ...old } = stateOf(d);
      d.backend.data.records.set('state', JSON.stringify(old));
      d.engine.stop();
      d.engine = engineFor(d.backend, c.provider, { quiet: 60_000, judgeByListing: true }, d.timers);
      d.engine.start();
    }
    // An older version read the feed on: the memory runs to another cursor than the one stored.
    if (how === 'older') d.backend.data.records.set('state', JSON.stringify({ ...stateOf(d), gone: { ...stateOf(d).gone!, cursor: 'older' } }));
    if (how === 'lost') d.backend.data.records.delete('gone');
    if (how === 'damaged') d.backend.data.records.set('gone', '[[1,');
    await unrelatedRemoval(c);
    await judge([d]);
    assert.equal(await snapshotsIn(c), 1, how);
    // Three days later the listing answers again: an edit the recovery snapshot does not cover is there as a packet.
    await follow([d], 3 * DAY + 8 * 3600_000);
    await edit(d, (s) => s.update('mine', { title: 'v2' }));
    await d.engine.sync();
    const before = listings(c);
    await unrelatedRemoval(c);
    await judge([d]);
    assert.ok(listings(c) > before, `${how}: listed`);
    assert.equal(await snapshotsIn(c), 1, `${how}: answered three days later`);
  }
});

test("a device's clock set ahead again and again moves neither a listing's trust nor the removals remembered", async () => {
  let server = clock.now;
  const c = cloud(memoryProvider({ pageSize: 50, now: () => server }));
  const d = await device(c, { quiet: 60_000, judgeByListing: true }, { mine: plain('mine') });
  await d.engine.connect();
  const trusted = () => (d.engine as unknown as { trusted(s: unknown): boolean }).trusted(stateOf(d));
  // A removal is remembered; then, within minutes of the cloud's time, the device's clock goes twelve hours further
  // ahead at each of twelve exchanges, with a change in the cloud each time.
  const other = await c.inner.create('other.json', bytes('{}'));
  await d.engine.sync();
  await c.inner.remove(other.id);
  await d.engine.sync();
  for (let i = 0; i < 12; i++) {
    clock.now += 12 * 3600_000;
    server += 60_000;
    await edit(d, (s) => s.update('mine', { title: 'v' + i }));
    await d.engine.sync();
  }
  await unrelatedRemoval(c);
  await d.engine.sync();
  assert.ok(goneOf(d).includes(other.id), 'still remembered: twelve minutes of the cloud');
  assert.ok(!trusted(), "no trust from the device's clock");
  assert.ok(stateOf(d).cloudNow - stateOf(d).gone.since < 3600_000);
});

test('a packet removed before the memory began and still listed: no listing answers while it may be shown', async () => {
  for (const how of ['joining', 'expired'] as const) {
    const { c, ghosts, inner } = lagCloud();
    let d: Device;
    if (how === 'joining') {
      // It joins from a recovery snapshot; the packet it holds went before, and the listings still show it.
      const x = Replica.create('X');
      const f = await putPacket(c, made(x, 'x1'));
      await putSnapshot(c, x);
      await inner.remove(f.id);
      ghosts.push(f);
      d = await device(c, { quiet: 60_000, judgeByListing: true }, {});
      await d.engine.connect();
      await d.engine.sync();
    } else {
      [d] = await dayOld(c, ['mine']);
      const f = (await c.files()).find((g) => g.name.startsWith('p.'))!;
      await inner.remove(f.id);
      ghosts.push(f);
      c.fault((x) => (x.op === 'changes' && x.name !== 'start' ? new CloudError('cursor', 'Expired') : undefined));
      await judge([d]);
    }
    // The check an hour later still shows it.
    await follow([d], 3600_000);
    // A day after the memory began, far less than three days, the recovery snapshot goes.
    await follow([d], 23.1 * 3600_000);
    await lose(cloud(inner), (f) => f.name.startsWith('r.'));
    await judge([d]);
    assert.equal(await snapshotsIn(cloud(inner)), 1, `${how}: written again`);
    ghosts.length = 0;
    await hours(d, 10);
    assert.deepEqual(namesOf(await newcomer(c)), namesOf(d), how);
  }
});

test('a removed packet the listings keep showing for a day stays gone, also after a commit that failed', async () => {
  const { c, ghosts, inner } = lagCloud();
  const [d] = await dayOld(c, ['mine']);
  const f = (await c.files()).find((g) => g.name.startsWith('p.'))!;
  await inner.remove(f.id);
  ghosts.push(f);
  await judge([d]);
  assert.equal(await snapshotsIn(cloud(inner)), 1);
  // Another debt is judged by a listing that still shows the packet, and the commit after it fails.
  await follow([d], 20 * 3600_000);
  await edit(d, (s) => s.update('mine', { title: 'v2' }));
  await d.engine.sync();
  await unrelatedRemoval(c);
  await d.engine.sync();
  clock.now += 61_000;
  const commit = d.backend.commitSync;
  d.backend.commitSync = async () => {
    throw new Error('write failed');
  };
  await d.engine.sync();
  d.backend.commitSync = commit;
  await d.engine.sync();
  assert.ok(goneOf(d).includes(f.id), 'still remembered, a day after its removal');
  // Every recovery snapshot goes while the listing still shows the packet: it is written again.
  await lose(cloud(inner), (g) => g.name.startsWith('r.'));
  await judge([d]);
  assert.equal(await snapshotsIn(cloud(inner)), 1, 'written again');
  // A day after its removal no listing shows it; days on, the memory lets it go, and the listing tells the truth.
  ghosts.length = 0;
  await follow([d], 3 * DAY);
  await lose(cloud(inner), (g) => g.name.startsWith('r.'));
  await judge([d]);
  assert.equal(await snapshotsIn(cloud(inner)), 1, 'written again, days on');
  ghosts.length = 0;
  await hours(d, 10);
  assert.deepEqual(namesOf(await newcomer(c)), namesOf(d));
});

test('a debt that becomes due during an exchange is judged by a listing at its end', async () => {
  const c = cloud();
  const [d] = await dayOld(c, ['mine']);
  await unrelatedRemoval(c);
  await d.engine.sync();
  const before = listings(c);
  clock.now += 59_900;
  // Its feed takes 150 ms: the debt is due before the exchange ends.
  c.fault((x) => {
    if (x.op === 'changes') clock.now += 150;
    return undefined;
  });
  await d.engine.sync();
  assert.equal(listings(c) - before, 1);
  assert.equal(await snapshotsIn(c), 0);
  assert.equal(stateOf(d).debt, null);
});

test('a recovery snapshot whose removal was reported is not read again when a listing still shows it', async () => {
  const { c, ghosts, inner } = lagCloud();
  const [a, b] = await dayOld(c, ['a', 'b']);
  await lose(c, (f) => f.name.startsWith(`p.${stateOf(b).device}.`));
  await judge([a, b]);
  const r = (await c.files()).find((f) => f.name.startsWith('r.'))!;
  assert.ok(Object.values(stateOf(a).recs).length, 'a read it');
  await edit(a, (s) => s.update('a', { title: 'v2' }));
  await a.engine.sync();
  // It goes, and the listings go on showing it; a hole makes the pull list again and again.
  await inner.remove(r.id);
  ghosts.push(r);
  const x = Replica.create('X');
  made(x, 'x1');
  await putPacket(c, made(x, 'x2'));
  const reads = () => c.calls.filter((q) => q.op === 'read' && q.name === r.name).length;
  const [before, listed] = [reads(), listings(c)];
  await judge([a]);
  await hours(a, 10);
  assert.ok(listings(c) - listed >= 2, 'listed again');
  assert.equal(reads(), before, 'not read again');
  ghosts.length = 0;
});

test('a commit of the judgement that typing got in first is made again with a fresh read; one after another engine gives up', async () => {
  for (const other of [false, true]) {
    const c = cloud();
    const [d] = await dayOld(c, ['mine']);
    await edit(d, (s) => s.update('mine', { title: 'v2' }));
    await d.engine.sync();
    await unrelatedRemoval(c);
    await d.engine.sync();
    clock.now += 61_000;
    const commit = d.backend.commitSync.bind(d.backend);
    let stale = 0;
    d.backend.commitSync = async (change) => {
      const state = change.putRecords?.find(([key]) => key === 'state')?.[1];
      if (!stale && state && JSON.parse(state).debt === null && stateOf(d).debt) {
        stale++;
        // Typing, or another engine's commit (a new gen in the state).
        if (other) d.backend.data.records.set('state', JSON.stringify({ ...stateOf(d), gen: 'other' }));
        throw new StaleWrite();
      }
      return commit(change);
    };
    const before = listings(c);
    await d.engine.sync();
    d.backend.commitSync = commit;
    assert.equal(stale, 1);
    assert.equal(listings(c) - before, 1, `${other}: listed once`);
    if (!other) {
      assert.equal(stateOf(d).debt, null, 'settled in the same exchange');
      assert.equal(await snapshotsIn(c), 0);
    } else {
      assert.ok(stateOf(d).debt, 'given up');
      await d.engine.sync();
      await d.engine.sync();
      assert.equal(listings(c) - before, 1, 'the next exchange does not list again');
      assert.equal(stateOf(d).debt, null);
    }
  }
});

test('another engine that commits while the listing runs: the judgement gives up, nothing written on a picture that moved', async () => {
  const { c, hidden } = lagCloud();
  const [d] = await dayOld(c, ['mine']);
  await edit(d, (s) => s.update('mine', { title: 'v2' }));
  await d.engine.sync();
  await unrelatedRemoval(c);
  await d.engine.sync();
  clock.now += 61_000;
  // The listing misses the edit's packet, older than the stored cursor: something is missing for it. And while
  // it runs, another engine commits.
  const mine = (await c.files()).filter((f) => f.name.startsWith(`p.${stateOf(d).device}.`));
  hidden.add(mine[mine.length - 1].id);
  c.fault((x) =>
    x.op === 'changes' && x.name === 'start'
      ? Promise.resolve(void d.backend.data.records.set('state', JSON.stringify({ ...stateOf(d), gen: 'other' })))
      : undefined,
  );
  const before = listings(c);
  await d.engine.sync();
  assert.equal(listings(c) - before, 1);
  assert.equal(await snapshotsIn(c), 0, 'nothing written on a state that moved');
  hidden.clear();
  for (let i = 0; i < 2; i++) await d.engine.sync();
  assert.equal(listings(c) - before, 1, 'marked: no second listing');
  assert.equal(await snapshotsIn(c), 1);
  assert.equal(stateOf(d).debt, null);
});

test('a memory that begins with removals in the same pull holds them', async () => {
  const c = cloud();
  const [d] = await dayOld(c, ['mine']);
  const other = await c.inner.create('unrelated.json', bytes('{}'));
  await d.engine.sync();
  // A state from before the memory: it begins with this pull, which brings a removal.
  const { gone: _g, ...old } = stateOf(d);
  d.backend.data.records.set('state', JSON.stringify(old));
  d.backend.data.records.delete('gone');
  await c.inner.remove(other.id);
  await d.engine.sync();
  assert.deepEqual(JSON.parse(d.backend.data.records.get('gone')!), [[stateOf(d).cloudNow, [other.id]]]);
});

test('a packet this exchange uploaded before its listing is there', async () => {
  const c = cloud();
  const [d] = await dayOld(c, ['mine']);
  // Stored before the removal came, so the debt holds it; its upload meets the cloud's pace.
  await edit(d, (s) => s.update('mine', { title: 'v2' }));
  await unrelatedRemoval(c);
  c.fault((x) => (x.op === 'create' && x.name?.startsWith('p.') ? new CloudError('rate', 'Slow down') : undefined));
  await d.engine.sync().catch(() => {});
  clock.now += 61_000;
  // The listing cannot show it; the upload after the listing puts it there.
  const before = listings(c);
  await d.engine.sync();
  assert.equal(listings(c) - before, 1);
  assert.equal(await snapshotsIn(c), 0);
  assert.equal(stateOf(d).debt, null);
  assert.deepEqual(namesOf(await newcomer(c)), namesOf(d));
});

test('a debt judged after an error the exchange met still has its listing', async () => {
  const c = cloud();
  const [d] = await dayOld(c, ['mine']);
  await edit(d, (s) => s.update('mine', { title: 'v2' }));
  await d.engine.sync();
  await unrelatedRemoval(c);
  await d.engine.sync();
  clock.now += 61_000;
  // A packet of another device does not read for the line; the exchange goes on and reports it after.
  const x = Replica.create('X');
  await putPacket(c, made(x, 'x1'));
  c.fault((q) => (q.op === 'read' ? 'reject' : undefined));
  const before = listings(c);
  await d.engine.sync();
  assert.equal(listings(c) - before, 1);
  assert.equal(await snapshotsIn(c), 0);
  assert.equal(stateOf(d).debt, null);
});

test('removals that go on ten minutes: a packet the feed after the listing reports removed is not there', async () => {
  const c = cloud();
  const [d] = await dayOld(c, ['mine']);
  await edit(d, (s) => s.update('mine', { title: 'v2' }));
  await d.engine.sync();
  // A removal every 50 s: the debt is due ten minutes after it opened all the same.
  for (let i = 0; i < 12; i++) {
    await unrelatedRemoval(c);
    await d.engine.sync();
    clock.now += 50_000;
  }
  assert.ok(stateOf(d).debt);
  // Between the listing and the feed after it, the device's packets go.
  // In this small cloud the listing is two requests (its page and the changes during it); the third reads the
  // feed from the old cursor.
  assert.ok((await c.files()).length < 50);
  let calls = 0;
  c.fault((x) => {
    if (x.op === 'changes' && x.name === 'start') calls = 1;
    else if (calls && x.op === 'changes' && ++calls === 3) return lose(c, (f) => f.name.startsWith(`p.${stateOf(d).device}.`)).then(() => undefined);
    return undefined;
  });
  await d.engine.sync();
  assert.equal(calls, 3, 'judged by a listing, the feed read after it');
  assert.equal(await snapshotsIn(c), 1);
  assert.deepEqual(namesOf(await newcomer(c)), namesOf(d));
});

test('a record of removals lost while a debt waits: the listing cannot answer, and the memory begins anew with the next removal', async () => {
  const c = cloud();
  const [d] = await dayOld(c, ['mine']);
  await edit(d, (s) => s.update('mine', { title: 'v2' }));
  await d.engine.sync();
  await unrelatedRemoval(c);
  await d.engine.sync();
  d.backend.data.records.delete('gone');
  clock.now += 61_000;
  await d.engine.sync();
  assert.equal(await snapshotsIn(c), 1, 'the listing could not answer');
  await unrelatedRemoval(c);
  await d.engine.sync();
  assert.ok(d.backend.data.records.get('gone'), 'begun anew');
  // Three days on, the listing answers again.
  await follow([d], 3 * DAY + 8 * 3600_000);
  await edit(d, (s) => s.update('mine', { title: 'v3' }));
  await d.engine.sync();
  const before = listings(c);
  await unrelatedRemoval(c);
  await judge([d]);
  assert.equal(listings(c) - before, 1);
  assert.equal(await snapshotsIn(c), 1, 'the listing answers');
});

test('the memory that begins within an hour of a step counts that part of the hour: no listing answers before three days', async () => {
  // A device whose memory does not answer yet, so that its own time steps every hour.
  const c = cloud();
  const d = await device(c, { quiet: 60_000, judgeByListing: true }, { mine: plain('mine') });
  await d.engine.connect();
  await follow([d], DAY);
  await follow([d], 3600_000);
  // 55 minutes after the last step the record is found lost: the memory begins anew.
  clock.now += 55 * 60_000;
  d.backend.data.records.delete('gone');
  await unrelatedRemoval(c);
  await d.engine.sync();
  // 71 hours and a half on, exchanges every half hour: not three days yet.
  for (let i = 0; i < 143; i++) {
    clock.now += 30 * 60_000;
    await d.engine.sync();
  }
  await edit(d, (s) => s.update('mine', { title: 'v2' }));
  await d.engine.sync();
  const before = listings(c);
  await unrelatedRemoval(c);
  await judge([d]);
  assert.equal(listings(c), before, 'no listing');
  assert.equal(await snapshotsIn(c), 2, 'written as before');
});

test('a listing for a debt that fails: the edits went up first, and the recovery snapshot is written as before', async () => {
  const c = cloud();
  const [d] = await dayOld(c, ['mine']);
  await unrelatedRemoval(c);
  await d.engine.sync();
  clock.now += 61_000;
  await edit(d, (s) => s.update('mine', { title: 'v2' }));
  // Only the listing fails; the feed and the uploads go through.
  c.fault((x) => (x.op === 'changes' && x.name === 'start' ? new CloudError('other', 'Incomplete search') : undefined));
  await d.engine.sync();
  assert.equal(await snapshotsIn(c), 1);
  assert.equal(stateOf(d).debt, null);
  assert.equal(stored((await newcomer(c)).backend), stored(d.backend), 'its edit went up');
});

test('a packet the listing does not show yet, added by the feed after it, is there', async () => {
  const { c, hidden } = lagCloud();
  const [d] = await dayOld(c, ['mine']);
  // Stored before the removal came, so the debt holds it; its upload meets the cloud's pace.
  await edit(d, (s) => s.update('mine', { title: 'v2' }));
  await unrelatedRemoval(c);
  c.fault((x) => (x.op === 'create' && x.name?.startsWith('p.') ? new CloudError('rate', 'Slow down') : undefined));
  await d.engine.sync().catch(() => {});
  clock.now += 61_000;
  // The listing for the debt does not show the packet this exchange sends: a new file may lag.
  c.fault((q) =>
    q.op === 'changes' && q.name === 'start'
      ? c.files().then((fs) => {
          const mine = fs.filter((f) => f.name.startsWith(`p.${stateOf(d).device}.`));
          hidden.add(mine[mine.length - 1].id);
        })
      : undefined,
  );
  const before = listings(c);
  await d.engine.sync();
  assert.equal(listings(c) - before, 1);
  assert.equal(await snapshotsIn(c), 0);
  assert.equal(stateOf(d).debt, null);
});

test('a judgement that gave up after another engine committed: a new window after it is judged anew, and the loss healed', async () => {
  const c = cloud();
  const [d] = await dayOld(c, ['mine']);
  await edit(d, (s) => s.update('mine', { title: 'v2' }));
  await d.engine.sync();
  await unrelatedRemoval(c);
  await d.engine.sync();
  clock.now += 61_000;
  // The commit of the judgement meets another engine's commit: it gives up, the window stays marked.
  const commit = d.backend.commitSync.bind(d.backend);
  let stale = 0;
  d.backend.commitSync = async (change) => {
    const state = change.putRecords?.find(([key]) => key === 'state')?.[1];
    if (!stale && state && JSON.parse(state).debt === null && stateOf(d).debt) {
      stale++;
      d.backend.data.records.set('state', JSON.stringify({ ...stateOf(d), gen: 'other' }));
      throw new StaleWrite();
    }
    return commit(change);
  };
  await d.engine.sync();
  d.backend.commitSync = commit;
  assert.equal(stale, 1);
  assert.ok(stateOf(d).debt, 'given up: still owed');
  // Its packets go before it judges again: the clock owed stays the same, the window is new.
  await lose(c, (f) => f.name.startsWith(`p.${stateOf(d).device}.`));
  const before = listings(c);
  await judge([d]);
  assert.equal(listings(c) - before, 1, 'the new window is listed for');
  assert.equal(await snapshotsIn(c), 1);
  assert.equal(stored((await newcomer(c)).backend), stored(d.backend));
});
test("the cloud's time stands still while nothing changes there, whatever the device's clock says; a change brings its own time", async () => {
  let server = clock.now;
  const c = cloud(memoryProvider({ pageSize: 50, now: () => server }));
  const d = await device(c, { quiet: 60_000, judgeByListing: true }, { mine: plain('mine') });
  await d.engine.connect();
  await edit(d, (s) => s.update('mine', { title: 'v1' }));
  await d.engine.sync();
  const began = stateOf(d).cloudNow;
  assert.equal(began, server);
  // Days on the device's clock, with exchanges, nothing changing in the cloud; then its clock a year ahead.
  for (let i = 0; i < 20; i++) {
    clock.now += 6 * 3600_000;
    await d.engine.sync();
  }
  clock.now += 365 * DAY;
  await d.engine.sync();
  clock.now -= 365 * DAY;
  assert.equal(stateOf(d).cloudNow, began, 'the cloud told nothing new');
  // A change in the cloud: its time is now, whatever the device's clock.
  server += 3600_000;
  await c.inner.create('tick.json', bytes('{}'));
  await d.engine.sync();
  assert.equal(stateOf(d).cloudNow, server);
});

test('a recovery snapshot removed while the cursor had expired gives nothing to the listing that judges a later debt', async () => {
  const { c, inner, ghosts } = lagCloud();
  const x = Replica.create('X');
  const p = await putPacket(c, made(x, 'x1'));
  const r = await putSnapshot(c, x);
  const d = await device(c, { quiet: 60_000, judgeByListing: true }, {});
  await d.engine.connect();
  await follow([d], 4 * DAY);
  // The recovery snapshot goes while the cursor has expired; the listings after it still show it for a while.
  await inner.remove(r.id);
  ghosts.push(r);
  c.fault((q) => (q.op === 'changes' && q.name !== 'start' ? new CloudError('cursor', 'Expired') : undefined));
  await judge([d]);
  await follow([d], 2 * 3600_000);
  ghosts.length = 0;
  // Days on, the listing answers; a packet of X comes, and the first goes.
  await follow([d], 4 * DAY);
  await putPacket(c, made(x, 'x2'));
  await d.engine.sync();
  await inner.remove(p.id);
  await judge([d]);
  await hours(d, 20);
  assert.deepEqual(namesOf(await newcomer(c)), ['x1', 'x2']);
});

test('a debt judged later at the very same time is judged anew: nothing of the earlier listing stands for it', async () => {
  const c = cloud();
  const [d] = await dayOld(c, ['mine']);
  const t = clock.now;
  await unrelatedRemoval(c);
  await judge([d]);
  // The clock is set back to the same moment: the next debt has the same clock and the same time.
  await lose(c, (f) => f.name.startsWith('p.'));
  clock.now = t;
  await judge([d]);
  await hours(d, 20);
  assert.deepEqual(namesOf(await newcomer(c)), ['mine']);
});

test('with debts not judged by a listing (the default), the engine keeps no memory, own time or mark, and writes as before', async () => {
  const c = cloud();
  const d = await device(c, { quiet: 60_000 }, { mine: plain('mine') });
  await d.engine.connect();
  await follow([d], 4 * DAY);
  await edit(d, (s) => s.update('mine', { title: 'v2' }));
  await d.engine.sync();
  const before = listings(c);
  await unrelatedRemoval(c);
  await judge([d]);
  assert.equal(listings(c), before, 'no listing');
  assert.equal(await snapshotsIn(c), 1, 'the recovery snapshot as before');
  assert.equal(d.backend.data.records.get('gone'), undefined, 'no record of removals');
  const state = stateOf(d);
  for (const key of ['gone', 'followed', 'stepped', 'listing', 'later']) assert.ok(!(key in state), key);
  // A debt with a hole stays open, as before.
  const x = Replica.create('X');
  made(x, 'x1');
  await putPacket(c, made(x, 'x2'));
  await d.engine.sync();
  await lose(c, (f) => f.name === 'p.X.2.json');
  await judge([d]);
  assert.ok(stateOf(d).debt, 'the waiting part stays owed');
});

test('turned off again, a part waiting in later goes back into the debt: the packet it waited for reaches the cloud', async () => {
  const c = cloud();
  const [d] = await dayOld(c, ['mine']);
  const x = Replica.create('X');
  const x1 = made(x, 'x1');
  await putPacket(c, made(x, 'x2'));
  await d.engine.sync();
  await lose(c, (f) => f.name === 'p.X.2.json');
  await judge([d]);
  assert.deepEqual(stateOf(d).later, { X: 2 });
  // The app starts again with the option off; the packet X2 waited for comes.
  d.engine.stop();
  d.engine = engineFor(d.backend, c.provider, { quiet: 60_000 }, d.timers);
  d.engine.start();
  await d.engine.sync();
  assert.ok(!('later' in stateOf(d)), 'no later with the option off');
  assert.ok(stateOf(d).debt, 'owed again, as before');
  await putPacket(c, x1);
  await judge([d]);
  await hours(d, 3);
  assert.deepEqual(namesOf(await newcomer(c)), ['mine', 'x1', 'x2']);
});

test('a listing after an expired cursor takes out what the memory holds: a removed recovery snapshot it still shows is not read', async () => {
  const { c, ghosts, inner } = lagCloud();
  const [a, b] = await dayOld(c, ['a', 'b']);
  await lose(c, (f) => f.name.startsWith(`p.${stateOf(b).device}.`));
  await judge([a, b]);
  const r = (await c.files()).find((f) => f.name.startsWith('r.'))!;
  // It goes, the removal is remembered, and the listing after an expired cursor still shows it.
  await inner.remove(r.id);
  await a.engine.sync();
  assert.ok(goneOf(a).includes(r.id));
  ghosts.push(r);
  const reads = () => c.calls.filter((q) => q.op === 'read' && q.name === r.name).length;
  const before = reads();
  c.fault((q) => (q.op === 'changes' && q.name !== 'start' ? new CloudError('cursor', 'Expired') : undefined));
  await a.engine.sync();
  assert.equal(reads(), before, 'not read again');
  ghosts.length = 0;
});

test('a commit of the judgement that typing gets in before every time gives up after some attempts; a storage error goes on up', async () => {
  for (const how of ['typing', 'disk'] as const) {
    const c = cloud();
    const [d] = await dayOld(c, ['mine']);
    await edit(d, (s) => s.update('mine', { title: 'v2' }));
    await d.engine.sync();
    await unrelatedRemoval(c);
    await d.engine.sync();
    clock.now += 61_000;
    const commit = d.backend.commitSync.bind(d.backend);
    let tries = 0;
    d.backend.commitSync = async (change) => {
      const state = change.putRecords?.find(([key]) => key === 'state')?.[1];
      if (state && JSON.parse(state).debt === null && stateOf(d).debt) {
        tries++;
        throw how === 'typing' ? new StaleWrite() : new Error('Disk full');
      }
      return commit(change);
    };
    const failed = await d.engine.sync().then(() => false, () => true);
    d.backend.commitSync = commit;
    if (how === 'typing') assert.ok(tries > 1 && tries <= 8, `typing: ${tries} attempts`);
    else assert.equal(tries, 1, 'disk: not tried again');
    assert.ok(stateOf(d).debt, `${how}: still owed`);
    if (how === 'disk') assert.ok(failed || d.engine.status().state !== 'synced', 'disk: the error is reported');
    await d.engine.sync().catch(() => {});
    assert.equal(stateOf(d).debt, null, `${how}: judged the next time`);
  }
});

test('a debt a listing judges keeps its mark on the debt that stays, and its window ends', async () => {
  const c = cloud();
  const [d] = await dayOld(c, ['mine']);
  await lose(c, (f) => f.name.startsWith('p.'));
  c.fault((x) => (x.op === 'create' && x.name?.startsWith('r.') ? 'lose' : undefined));
  await judge([d]);
  for (let i = 0; i < 20; i++) c.fault((x) => (x.op === 'read' && x.name?.startsWith('r.') ? 'reject' : undefined));
  await edit(d, (s) => s.update('mine', { title: 'v2' }));
  await d.engine.sync();
  await lose(c, (f) => f.name.startsWith('p.'));
  await judge([d]);
  // Its own recovery snapshot is unread: the debt stays, its window closed; the next removal opens one of its own.
  assert.ok(stateOf(d).debt);
  assert.equal(stateOf(d).debtSince, 0);
  assert.equal(stateOf(d).debtAt, 0);
  assert.equal(stateOf(d).listing, 0);
});

test('a debt the live recovery snapshots cover needs no listing', async () => {
  const c = cloud();
  const [d] = await dayOld(c, ['mine']);
  await lose(c, (f) => f.name.startsWith('p.'));
  await judge([d]);
  assert.equal(await snapshotsIn(c), 1);
  const before = listings(c);
  await unrelatedRemoval(c);
  await judge([d]);
  assert.equal(listings(c), before);
  assert.equal(await snapshotsIn(c), 1);
  assert.equal(stateOf(d).debt, null);
});

test('what only waited is owed once applied: a packet uploaded after all closes it with the listing, no recovery snapshot', async () => {
  const c = cloud();
  const [a] = await dayOld(c, ['mine']);
  const x = Replica.create('X');
  const x1 = made(x, 'x1');
  await putPacket(c, made(x, 'x2'));
  await a.engine.sync();
  await lose(c, (f) => f.name.startsWith(`p.${stateOf(a).device}.`));
  await judge([a]);
  assert.equal(await snapshotsIn(c), 1);
  assert.deepEqual(stateOf(a).later, { X: 2 });
  assert.equal(a.engine.status().state, 'damaged');
  await putPacket(c, x1);
  await judge([a]);
  assert.deepEqual(namesOf(a), ['mine', 'x1', 'x2']);
  assert.equal(await snapshotsIn(c), 1, 'its packets are there');
  assert.equal(stateOf(a).debt, null);
  assert.equal(stateOf(a).later, null);
  assert.equal(a.engine.status().state, 'synced');
});

test('what only waited is owed once applied: its own file gone, a recovery snapshot gives it back once it applies', async () => {
  const c = cloud();
  const [a] = await dayOld(c, ['mine']);
  const x = Replica.create('X');
  const x1 = made(x, 'x1');
  await putPacket(c, made(x, 'x2'));
  await a.engine.sync();
  await lose(c, (f) => f.name === 'p.X.2.json');
  await judge([a]);
  assert.equal(await snapshotsIn(c), 0, 'nothing applied is missing');
  assert.deepEqual(stateOf(a).later, { X: 2 });
  await putPacket(c, x1);
  await judge([a]);
  assert.equal(await snapshotsIn(c), 1);
  assert.equal(stateOf(a).later, null);
  assert.deepEqual(namesOf(await newcomer(c)), ['mine', 'x1', 'x2']);
});

test('what only waited is owed once applied: a dead packet of a device some of whose packets are applied', async () => {
  const c = cloud();
  const [a] = await dayOld(c, ['mine']);
  const x = Replica.create('X');
  await putPacket(c, made(x, 'x1'));
  const x2 = made(x, 'x2');
  await putPacket(c, made(x, 'x3'));
  await a.engine.sync();
  assert.equal(stateOf(a).clock.X, 1);
  await lose(c, (f) => f.name === 'p.X.3.json');
  await judge([a]);
  assert.equal(await snapshotsIn(c), 0, 'nothing applied is missing');
  assert.deepEqual(stateOf(a).later, { X: 3 });
  // What it applied before does not open it again.
  await hours(a, 3);
  assert.equal(stateOf(a).debt, null);
  await putPacket(c, x2);
  await judge([a]);
  assert.equal(await snapshotsIn(c), 1, 'what of it now applies is written');
  assert.equal(stateOf(a).later, null);
  assert.deepEqual(namesOf(await newcomer(c)), ['mine', 'x1', 'x2', 'x3']);
});

test('what only waited is owed once applied: two dead packets of two devices, each owed when it applies', async () => {
  const c = cloud();
  const [a] = await dayOld(c, ['mine']);
  const [x, y] = [Replica.create('X'), Replica.create('Y')];
  const [x1, y1] = [made(x, 'x1'), made(y, 'y1')];
  await putPacket(c, made(x, 'x2'));
  await putPacket(c, made(y, 'y2'));
  await a.engine.sync();
  await lose(c, (f) => f.name === 'p.X.2.json' || f.name === 'p.Y.2.json');
  await judge([a]);
  assert.deepEqual(stateOf(a).later, { X: 2, Y: 2 });
  await putPacket(c, x1);
  await judge([a]);
  assert.equal(await snapshotsIn(c), 1);
  assert.deepEqual(stateOf(a).later, { Y: 2 });
  await putPacket(c, y1);
  await judge([a]);
  assert.equal(await snapshotsIn(c), 2);
  assert.equal(stateOf(a).later, null);
  assert.deepEqual(namesOf(await newcomer(c)), ['mine', 'x1', 'x2', 'y1', 'y2']);
});

test('an own recovery snapshot whose answer was lost does not settle a debt it does not cover', async () => {
  const c = cloud();
  const [d] = await dayOld(c, ['mine']);
  // The packets go; the recovery snapshot is made, its answer lost.
  await lose(c, (f) => f.name.startsWith('p.'));
  c.fault((x) => (x.op === 'create' && x.name?.startsWith('r.') ? 'lose' : undefined));
  await judge([d]);
  assert.equal(await snapshotsIn(c), 1);
  // It does not read for the line. Within the hour an edit, and its packet goes too: the unread one of its own
  // is not written again, and it does not cover the edit.
  let offline = true;
  c.fault((x) => (offline && x.op === 'read' && x.name?.startsWith('r.') ? 'reject' : undefined));
  const keep = () => c.fault((x) => (offline && x.op === 'read' && x.name?.startsWith('r.') ? 'reject' : undefined));
  for (let i = 0; i < 20; i++) keep();
  await edit(d, (s) => s.update('mine', { title: 'v2' }));
  await d.engine.sync();
  await lose(c, (f) => f.name.startsWith('p.'));
  const before = listings(c);
  await judge([d]);
  assert.ok(stateOf(d).debt, 'owed until it writes');
  for (let i = 0; i < 6; i++) {
    clock.now += 5 * 60_000;
    await d.engine.sync();
  }
  assert.equal(listings(c) - before, 1, 'one listing for the debt while it waits');
  offline = false;
  await hours(d, 3);
  assert.equal(stored((await newcomer(c)).backend), stored(d.backend), 'the edit reaches a new device');
});

test('what only waited is owed once applied: a recovery snapshot that brings it closes it at once', async () => {
  const c = cloud();
  const [a] = await dayOld(c, ['mine']);
  const x = Replica.create('X');
  made(x, 'x1');
  await putPacket(c, made(x, 'x2'));
  await a.engine.sync();
  await lose(c, (f) => f.name.startsWith(`p.${stateOf(a).device}.`));
  await judge([a]);
  assert.equal(await snapshotsIn(c), 1);
  await putSnapshot(c, x);
  await a.engine.sync();
  assert.deepEqual(namesOf(a), ['mine', 'x1', 'x2']);
  assert.equal(stateOf(a).debt, null, 'nothing reopened');
  assert.equal(stateOf(a).later, null);
  clock.now += 61_000;
  await a.engine.sync();
  assert.equal(await snapshotsIn(c), 2, 'none written');
  assert.equal(a.engine.status().state, 'synced');
});

test('two devices with the same dead packet settle once and do not reopen it for each other', async () => {
  const c = cloud();
  const ds = await dayOld(c, ['a', 'b']);
  const x = Replica.create('X');
  made(x, 'x1');
  await putPacket(c, made(x, 'x2'));
  for (const d of ds) await d.engine.sync();
  await lose(c, (f) => f.name.startsWith('p.') && !f.name.startsWith('p.X.'));
  await judge(ds);
  const count = await snapshotsIn(c);
  for (let i = 0; i < 12; i++) {
    clock.now += 2 * 3600_000;
    for (const d of ds) await d.engine.sync();
  }
  assert.equal(await snapshotsIn(c), count);
  for (const d of ds) {
    assert.equal(stateOf(d).debt, null);
    assert.deepEqual(stateOf(d).later, { X: 2 });
    assert.equal(d.engine.status().state, 'damaged');
  }
});

test("the removals remembered live in a record of their own, written only when removals come; a batch goes three days of the cloud's time after its report, no sooner", async () => {
  const c = cloud();
  const [d] = await dayOld(c, ['mine']);
  const junk = [];
  for (let i = 0; i < 2000; i++) junk.push(await c.inner.create(`junk${i}`, bytes('{}')));
  await d.engine.sync();
  for (const f of junk) await c.inner.remove(f.id);
  await d.engine.sync();
  const remembered = () => goneOf(d).length;
  assert.equal(remembered(), 2000);
  const dated = stateOf(d).cloudNow;
  assert.deepEqual((JSON.parse(d.backend.data.records.get('gone')!) as Array<[number, string[]]>).map(([at]) => at), [dated], 'one batch, dated by the cloud');
  assert.ok(d.backend.data.records.get('state')!.length < 2000, 'the state stays small');
  const commit = d.backend.commitSync.bind(d.backend);
  let writes = 0;
  d.backend.commitSync = async (change) => {
    if (change.putRecords?.some(([key]) => key === 'gone')) writes++;
    return commit(change);
  };
  for (let i = 0; i < 5; i++) {
    await edit(d, (s) => s.update('mine', { title: 'v' + i }));
    clock.now += 5000;
    await d.engine.sync();
  }
  // Two days on: a removal keeps the batch, two days old.
  await follow([d], 2 * DAY);
  assert.equal(writes, 0, 'not written for the time alone');
  await unrelatedRemoval(c);
  await judge([d]);
  assert.equal(writes, 1);
  assert.equal(await snapshotsIn(c), 0);
  assert.equal(remembered(), 2001);
  // A day and a half more: the next removal drops the batch three days old, in the same write.
  await follow([d], 36 * 3600_000);
  assert.equal(writes, 1, 'not written for the time alone');
  await unrelatedRemoval(c);
  await judge([d]);
  d.backend.commitSync = commit;
  assert.equal(writes, 2);
  assert.equal(remembered(), 2, 'the batch three days old went; the two later stay');
});

test("once a listing answers, the cloud's time makes no commit of its own, and a batch keeps the date of its report", async () => {
  const c = cloud();
  const [d] = await dayOld(c, ['mine']);
  const other = await c.inner.create('other.json', bytes('{}'));
  await d.engine.sync();
  await c.inner.remove(other.id);
  await judge([d]);
  const [[at]] = JSON.parse(d.backend.data.records.get('gone')!) as Array<[number, string[]]>;
  const commit = d.backend.commitSync.bind(d.backend);
  // A commit that changes nothing but the own time (and its revision) is one of its own.
  const rest = (state: string) => JSON.stringify({ ...JSON.parse(state), followed: 0, stepped: 0, gen: '' });
  let own = 0;
  d.backend.commitSync = async (change) => {
    const state = change.putRecords?.find(([key]) => key === 'state')?.[1];
    const only = state && change.putRecords!.length === 1 && !change.put?.length && !change.remove?.length && !change.clear?.length;
    if (only && rest(state) === rest(d.backend.data.records.get('state')!)) own++;
    return commit(change);
  };
  await follow([d], 2 * DAY);
  d.backend.commitSync = commit;
  assert.equal(own, 0, 'no commit for the time alone');
  await edit(d, (s) => s.update('mine', { title: 'later' }));
  clock.now += 12 * 3600_000;
  await d.engine.sync();
  // The feed reports the same removal again, beside a new one: the first report keeps its date.
  const changes = c.provider.changes;
  let again = true;
  c.provider.changes = async (cursor, signal) => {
    const page = await changes(cursor, signal);
    if (cursor === null || !again) return page;
    again = false;
    return { ...page, removed: [...page.removed, other.id] };
  };
  await unrelatedRemoval(c);
  await d.engine.sync();
  c.provider.changes = changes;
  assert.ok(!again, 'reported again');
  const batches = JSON.parse(d.backend.data.records.get('gone')!) as Array<[number, string[]]>;
  assert.equal(batches[0][0], at, 'the first batch keeps its date');
  assert.deepEqual(batches.map(([, ids]) => ids.includes(other.id)), [true, false], 'and the id is in it alone');
});

test("an app opened once a day trusts a listing three days of the cloud's time after its memory began", async () => {
  const c = cloud();
  const d = await device(c, { quiet: 60_000, judgeByListing: true }, { mine: plain('mine') });
  await d.engine.connect();
  const trusted = () => (d.engine as unknown as { trusted(s: unknown): boolean }).trusted(stateOf(d));
  let days = 0;
  for (; days < 12 && !trusted(); days++) {
    clock.now += DAY;
    await edit(d, (s) => s.update('mine', { title: 'day ' + days }));
    await d.engine.sync();
  }
  assert.ok(days >= 3 && days <= 4, `${days} days`);
});

test('above twenty thousand removals the memory begins anew: it drops none one by one, and for three days the listing cannot answer', async () => {
  const c = cloud();
  const [d] = await dayOld(c, ['mine']);
  d.backend.data.records.set('gone', JSON.stringify([[stateOf(d).cloudNow, Array.from({ length: 19_999 }, (_, i) => 'x' + i)]]));
  await unrelatedRemoval(c);
  await d.engine.sync();
  assert.equal(goneOf(d).length, 20_000, 'twenty thousand still');
  await edit(d, (s) => s.update('mine', { title: 'v2' }));
  await d.engine.sync();
  await unrelatedRemoval(c);
  await judge([d]);
  assert.equal(d.backend.data.records.get('gone'), '[]', 'begun anew');
  assert.equal(await snapshotsIn(c), 1, 'written as before');
});

test('three devices type while 2000 files are removed: no recovery snapshot written or read', async () => {
  const c = cloud();
  // What cleanup removes: old packets a recovery snapshot every device read covers.
  const m = Replica.create('M');
  const old = [];
  for (let i = 0; i < 2000; i++) old.push(await putPacket(c, m.commit({ ['m' + (i % 50)]: { ...plain('m' + (i % 50)), title: 'm' + i } }).packet!));
  // Through the provider, so that a read of it is counted by name.
  await c.provider.create(`r.${total(m)}.M.json`, bytes(encodeSnapshot(m.snapshot())));
  const ds = await dayOld(c, ['a', 'b', 'c']);
  const [written, read] = [recoveryCalls(c, 'create'), recoveryCalls(c, 'read')];
  for (let i = 0; i < 20; i++) {
    for (const f of old.slice(i * 100, (i + 1) * 100)) await c.inner.remove(f.id);
    const d = ds[i % 3];
    await edit(d, (s) => s.update(['a', 'b', 'c'][i % 3], { title: 'правка ' + i }));
    clock.now += 20_000;
    for (const x of ds) await x.engine.sync();
  }
  for (let i = 0; i < 12; i++) {
    clock.now += 5 * 60_000;
    for (const x of ds) await x.engine.sync();
  }
  const counts = { written: recoveryCalls(c, 'create') - written, read: recoveryCalls(c, 'read') - read };
  // settle() starts the count of calls again.
  await settle(c, ds);
  counts.written += recoveryCalls(c, 'create');
  counts.read += recoveryCalls(c, 'read');
  if (process.env.RECOVERY_COUNTS) console.log('2000 removals:', counts);
  assert.deepEqual(counts, { written: 0, read: 0 });
  for (const d of ds) assert.equal(stateOf(d).debt, null);
  assert.equal(stored((await newcomer(c)).backend), stored(ds[0].backend));
});

test('a debt with a hole nobody fills: what is applied is paid once, the debt is settled, the rest is owed once it applies, when a listing judges debts', async () => {
  const c = cloud();
  const a = await device(c, { judgeByListing: true }, { mine: plain('mine') });
  await a.engine.connect();
  // X.2 arrives, X.1 never does: it waits here.
  const x = Replica.create('X');
  made(x, 'x1');
  await putPacket(c, made(x, 'x2'));
  await a.engine.sync();
  assert.equal(a.engine.status().state, 'damaged');
  await lose(c, (f) => f.name.startsWith(`p.${JSON.parse(a.backend.data.records.get('state')!).device}.`));
  await hours(a, 6);
  assert.equal(await snapshotsIn(c), 1, 'its applied part, once');
  assert.equal(stateOf(a).debt, null, 'settled for what was applied');
  assert.deepEqual(stateOf(a).later, { X: 2 }, 'the waiting part is owed once it applies');
  assert.equal(a.engine.status().state, 'damaged');
  assert.ok(namesOf(await newcomer(c)).includes('mine'));
});


test('what stays owed after a debt was judged neither rewrites storage nor skips the next quiet window, when a listing judges debts', async () => {
  const c = cloud();
  const d = await device(c, { quiet: 60_000, judgeByListing: true }, { mine: plain('mine') });
  await d.engine.connect();
  const x = Replica.create('X');
  made(x, 'x1');
  await putPacket(c, made(x, 'x2'));
  await lose(c, (f) => f.name.startsWith(`p.${JSON.parse(d.backend.data.records.get('state')!).device}.`));
  await d.engine.sync();
  clock.now += 11 * 60_000;
  await d.engine.sync();
  assert.equal(await snapshotsIn(c), 1);
  // Until the full listings the hole makes due are hours apart.
  await hours(d, 13);
  const commit = d.backend.commitSync.bind(d.backend);
  let writes = 0;
  d.backend.commitSync = async (change) => (writes++, commit(change));
  for (let i = 0; i < 20; i++) {
    clock.now += 10_000;
    await d.engine.sync();
  }
  assert.equal(writes, 0, 'idle');
  d.backend.commitSync = commit;
  // A new deletion in ten parts while the person edits: one window, one recovery snapshot.
  const parts = await Promise.all(Array.from({ length: 10 }, (_, i) => c.inner.create('junk' + i, bytes('{}'))));
  await d.engine.sync();
  for (let i = 0; i < 10; i++) {
    clock.now += 10_000;
    await edit(d, (s) => s.update('mine', { title: 'новое ' + i }));
    await c.inner.remove(parts[i].id);
    // The first part takes this device's packets too: something is missing from the start of the window.
    if (i === 0) await lose(c, (f) => f.name.startsWith(`p.${stateOf(d).device}.`));
    await d.engine.sync();
  }
  assert.equal(await snapshotsIn(c), 1, 'not while the removals go on');
  clock.now += 61_000;
  await d.engine.sync();
  assert.equal(await snapshotsIn(c), 2);
});


test('a packet nobody can complete neither holds a debt open nor stops housekeeping snapshots, when a listing judges debts', async () => {
  const c = cloud();
  const a = await device(c, { snapshotEvery: 3, judgeByListing: true }, { a: plain('a') });
  await a.engine.connect();
  const x = Replica.create('X');
  made(x, 'x1');
  await putPacket(c, made(x, 'x2'));
  await lose(c, (f) => f.name.startsWith(`p.${stateOf(a).device}.`));
  await hours(a, 2);
  assert.equal(stateOf(a).debt, null);
  assert.deepEqual(stateOf(a).later, { X: 2 });
  for (let i = 0; i < 4; i++) {
    await edit(a, (s) => s.update('a', { title: 'v' + i }));
    await a.engine.sync();
  }
  assert.ok((await c.files()).some((f) => f.name.startsWith('s.')));
});

test("the cloud's time never goes back: a listing after an expired cursor shows only older files", async () => {
  const { c, hidden } = lagCloud();
  const [d] = await dayOld(c, ['mine']);
  const before = stateOf(d).cloudNow;
  // The listing does not show the newest files yet.
  let page = await c.inner.changes(null);
  const files = [...page.files];
  while (page.more) files.push(...(page = await c.inner.changes(page.cursor)).files);
  for (const f of files) if ((f.created ?? 0) >= before - 8 * 3600_000) hidden.add(f.id);
  c.fault((q) => (q.op === 'changes' && q.name !== 'start' ? new CloudError('cursor', 'Expired') : undefined));
  clock.now += 3600_000;
  await d.engine.sync();
  assert.equal(stateOf(d).gone.since, before, 'the memory began anew, at the time it had');
  assert.equal(stateOf(d).cloudNow, before);
});
