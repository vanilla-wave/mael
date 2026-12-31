// A seeded simulation of the engine itself: several devices (one with two tabs) over one cloud,
// a fake clock and fake timers; random edits, restarts, kills at awaits, disconnects, lost, late
// and rate-limited answers, expired cursors and files that go missing and come back. After every
// step the status may say "synced" only when storage agrees, no request goes out before the
// cloud's retryAfter, and what a device applied never goes back. At the end, with faults off and
// a flaky read left on, all devices agree, everything is uploaded and idle devices only check.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { memoryBackend, openStoreWith, type Note, type Store, type SyncBackend } from '../src/core';
import { SyncEngine } from '../src/sync/engine';
import { CloudError, memoryProvider, type CloudProvider } from '../src/sync/provider';
import { notes as seedNotes } from './sync-seed';

const INTERVAL = 600_000;
const EDIT = 3000;
const ticks = async (n = 40) => {
  for (let i = 0; i < n; i++) await new Promise<void>((resolve) => setImmediate(resolve));
};

function random(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), s | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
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
        options.signal?.addEventListener('abort', () => {
          if (queue.includes(grant)) queue.splice(queue.indexOf(grant), 1);
          reject(new Error('aborted'));
        });
      });
    },
  } as unknown as LockManager;
}

type Tab = { engine: SyncEngine; notBefore: number; killAt: number; dead: boolean; calls: number };
type Device = {
  backend: ReturnType<typeof memoryBackend>; store: Store; tabs: Tab[]; locks: LockManager | null; clock: Record<string, number>; id: string;
};

async function simulate(seed: number, steps: number) {
  const rnd = random(seed);
  const pick = <T>(list: T[]) => list[Math.floor(rnd() * list.length)];
  const clock = { now: 1e12 };
  const timers = new Map<object, { run: () => void; at: number }>();
  const fire = () => {
    for (const [t, { run, at }] of [...timers]) if (at <= clock.now) {
      timers.delete(t);
      run();
    }
  };
  const inner = memoryProvider({ pageSize: 4 });
  /** The cloud as it is: file id → name and text. */
  const cloud = new Map<string, { name: string; text: string }>();
  const gone = new Map<string, { name: string; data: Uint8Array }>();
  const missingOnce = new Set<string>();
  const expired = new Set<string>();
  const late: Array<() => void> = [];
  const problems: string[] = [];
  let faults = true;
  let label = 'connect';
  let flaky = 0;
  let reads = 0;

  function providerFor(tab: Tab): CloudProvider {
    async function call<T>(op: string, run: () => Promise<T>): Promise<T> {
      if (tab.dead) return new Promise<T>(() => {});
      tab.calls++;
      if (clock.now < tab.notBefore) problems.push(`${label}: ${op} ${tab.notBefore - clock.now} ms before retryAfter`);
      if (tab.killAt > 0 && --tab.killAt === 0) {
        tab.dead = true;
        if (rnd() < 0.5) await run().catch(() => {});
        return new Promise<T>(() => {});
      }
      if (op === 'read' && flaky && ++reads % flaky === 0) throw new CloudError('offline', 'Dropped');
      if (faults) {
        const r = rnd();
        if (r < 0.04) throw new CloudError('offline', 'Unreachable');
        if (r < 0.07) {
          await run();
          throw new CloudError('offline', 'Answer lost');
        }
        if (r < 0.09) {
          const after = pick([0, 0, 5, 120]);
          if (after) tab.notBefore = Math.max(tab.notBefore, clock.now + after * 1000);
          throw new CloudError('rate', 'Slow down', after || undefined);
        }
        if (r < 0.13) await new Promise<void>((resolve) => late.push(resolve));
        if (tab.dead) return new Promise<T>(() => {});
      }
      return run();
    }
    return {
      changes: (cursor, signal) => call('changes', async () => {
        if (cursor !== null && expired.has(cursor)) throw new CloudError('cursor', 'Expired');
        const page = await inner.changes(cursor, signal);
        // A new listing hands out cursors that work, even one that looks like an expired one.
        if (cursor === null || cursor.startsWith('["list"')) expired.delete(page.cursor);
        return page;
      }),
      read: (id, signal) => call('read', async () => {
        if (missingOnce.delete(id)) throw new CloudError('missing', 'Not found');
        return inner.read(id, signal);
      }),
      create: (name, data, signal) => call('create', async () => {
        const file = await inner.create(name, data, signal);
        cloud.set(file.id, { name, text: new TextDecoder().decode(data) });
        return file;
      }),
      remove: (id, signal) => call('remove', () => inner.remove(id, signal)),
    };
  }

  function backendFor(tab: Tab, backend: SyncBackend): SyncBackend {
    const wrap = <A extends unknown[], R>(fn: (...args: A) => Promise<R>) => async (...args: A): Promise<R> => {
      if (tab.dead) return new Promise<R>(() => {});
      if (tab.killAt > 0 && --tab.killAt === 0) {
        tab.dead = true;
        if (rnd() < 0.5) await fn(...args).catch(() => {});
        return new Promise<R>(() => {});
      }
      return fn(...args);
    };
    return { ...backend, readSync: wrap(backend.readSync), commitSync: wrap(backend.commitSync) };
  }

  function tabFor(d: Device): Tab {
    const tab: Tab = { engine: null as never, notBefore: 0, killAt: 0, dead: false, calls: 0 };
    tab.engine = new SyncEngine({
      backend: backendFor(tab, d.backend), provider: providerFor(tab), account: 'google:1', locks: d.locks,
      random: rnd, editDelay: EDIT, interval: INTERVAL, snapshotEvery: 5, now: () => clock.now,
      setTimer: (run, ms) => {
        const t = {};
        timers.set(t, { run, at: clock.now + ms });
        return t;
      },
      clearTimer: (t) => void timers.delete(t as object),
    });
    return tab;
  }

  async function makeDevice(tabs: number): Promise<Device> {
    const backend = memoryBackend();
    const store = await openStoreWith({ notes: seedNotes(clock.now), selectedId: null, expanded: [] }, backend, { saveDelay: 1e9 });
    await store.flush();
    const d: Device = { backend, store, tabs: [], locks: tabs > 1 ? webLocks() : null, clock: {}, id: '' };
    for (let i = 0; i < tabs; i++) d.tabs.push(tabFor(d));
    return d;
  }

  const devices = [await makeDevice(1), await makeDevice(2), await makeDevice(1)];
  const stateOf = (d: Device) => {
    const raw = d.backend.data.records.get('state');
    return raw ? (JSON.parse(raw) as { device: string; clock: Record<string, number>; waiting: unknown[]; files: object }) : null;
  };
  const live = (d: Device) => d.tabs.filter((t) => !t.dead);
  const bg = (p: Promise<unknown>) => void p.catch(() => {});

  /** The tab that exchanges for a device: the only one, or the one holding the lock. */
  const holder = (d: Device) => live(d).find((t) => t.engine['held'] as boolean);

  function check(when: string) {
    for (const d of devices) {
      const state = stateOf(d);
      // What a device applied never goes back. Connected again, or a new id after a restored
      // backup: a new device.
      if (state?.device !== d.id) d.clock = {};
      d.id = state?.device ?? '';
      if (state) {
        for (const [dev, seq] of Object.entries(d.clock)) {
          if ((state.clock[dev] ?? 0) < seq) problems.push(`${when}: applied ${dev} went back from ${seq}`);
        }
        d.clock = { ...state.clock };
      } else d.clock = {};
      const tab = holder(d);
      if (!tab || tab.engine.status().state !== 'synced') continue;
      const names = new Map([...cloud.values()].map((f) => [f.name + '\n' + f.text, true]));
      const out = [...d.backend.data.records].filter(([key]) => key.startsWith('out:'));
      const unsent = out.filter(([key, text]) => {
        const [dev, seq] = key.slice(4).split('.');
        return !names.has(`p.${dev}.${seq}.json\n${text}`);
      });
      if (d.backend.data.pending.size) problems.push(`${when}: synced with ${d.backend.data.pending.size} pending`);
      if (unsent.length) problems.push(`${when}: synced with ${unsent.length} packets not in the cloud`);
      if (state && (state.waiting.length || Object.keys(state.files).length)) {
        problems.push(`${when}: synced with packets missing or unread`);
      }
    }
  }

  for (const d of devices) await Promise.race([d.tabs[0].engine.connect().catch(() => {}), ticks(200)]);
  for (const d of devices) for (const t of d.tabs.slice(1)) t.engine.start();
  await ticks();

  for (let step = 0; step < steps; step++) {
    const d = pick(devices);
    const tab = pick(live(d).length ? live(d) : d.tabs);
    const roll = rnd();
    let what = '';
    label = `seed ${seed} step ${step}`;
    if (roll < 0.3) {
      what = 'edit';
      const ids = Object.keys(d.store.getSnapshot().notes).filter((id) => !d.store.getSnapshot().notes[id].deletedAt);
      const id = pick(ids);
      const r = rnd();
      if (r < 0.15 || !id) d.store.create(null);
      else if (r < 0.85) d.store.update(id, { title: 'т' + Math.floor(rnd() * 100) });
      else d.store.trash(id);
      await d.store.flush();
      // The app tells every tab of the device; storage announcing writes is another PR.
      for (const t of live(d)) t.engine.edited();
    } else if (roll < 0.45) {
      what = 'time';
      clock.now += pick([500, EDIT, 30_000, INTERVAL]);
      fire();
    } else if (roll < 0.53) {
      what = 'sync';
      bg(tab.engine.sync());
      if (rnd() < 0.3) bg(tab.engine.sync());
    } else if (roll < 0.58) {
      what = 'wake';
      tab.engine.wake();
    } else if (roll < 0.63) {
      what = 'release';
      late.splice(0).forEach((release) => release());
    } else if (roll < 0.67) {
      what = 'restart';
      tab.engine.stop();
      if (rnd() < 0.5) tab.engine.start();
      else {
        tab.dead = true;
        const fresh = tabFor(d);
        d.tabs[d.tabs.indexOf(tab)] = fresh;
        fresh.engine.start();
      }
    } else if (roll < 0.7) {
      what = 'kill';
      tab.killAt = 1 + Math.floor(rnd() * 6);
    } else if (roll < 0.73) {
      what = 'reconnect';
      // connect() on a connected notebook only starts: its status must be true at once.
      bg(tab.engine.connect());
    } else if (roll < 0.76) {
      what = 'disconnect';
      await Promise.race([tab.engine.disconnect().catch(() => {}), ticks(100)]);
      await Promise.race([tab.engine.connect().catch(() => {}), ticks(100)]);
      // The other tab learns of it as of any write here: storage announcing writes is the wiring PR.
      for (const t of live(d)) if (t !== tab) t.engine.edited();
    } else if (roll < 0.8) {
      what = 'expire';
      const state = d.backend.data.records.get('state');
      if (state) expired.add((JSON.parse(state) as { cursor: string }).cursor);
    } else if (roll < 0.85) {
      what = 'missing once';
      const ids = [...cloud.keys()];
      if (ids.length) missingOnce.add(pick(ids));
    } else if (roll < 0.9) {
      what = 'file gone';
      const ids = [...cloud.keys()].filter((id) => cloud.get(id)!.name.startsWith('p.'));
      if (ids.length && gone.size < 2) {
        const id = pick(ids);
        gone.set(id, { name: cloud.get(id)!.name, data: await inner.read(id) });
        cloud.delete(id);
        await inner.remove(id);
      }
    } else if (roll < 0.94) {
      what = 'file back';
      for (const [id, f] of gone) {
        gone.delete(id);
        const file = await inner.create(f.name, f.data);
        cloud.set(file.id, { name: f.name, text: new TextDecoder().decode(f.data) });
      }
    } else {
      what = 'flaky reads';
      flaky = flaky ? 0 : 7;
    }
    // A killed tab is gone, its lock too: the app starts again on the same storage.
    for (const dev of devices) {
      for (let i = 0; i < dev.tabs.length; i++) {
        if (!dev.tabs[i].dead) continue;
        dev.tabs[i].engine.stop();
        dev.tabs[i] = tabFor(dev);
        dev.tabs[i].engine.start();
      }
    }
    await ticks();
    check(`seed ${seed} step ${step} (${what})`);
    if (problems.length) break;
  }

  // The end: faults off, files back, a flaky read left on; everyone catches up.
  faults = false;
  flaky = 13;
  for (const [, f] of gone) {
    const file = await inner.create(f.name, f.data);
    cloud.set(file.id, { name: f.name, text: new TextDecoder().decode(f.data) });
  }
  gone.clear();
  late.splice(0).forEach((release) => release());
  for (const d of devices) for (const t of d.tabs) t.killAt = 0;
  await ticks();
  for (const d of devices) {
    for (let i = 0; i < d.tabs.length; i++) {
      if (!d.tabs[i].dead) continue;
      d.tabs[i].engine.stop();
      d.tabs[i] = tabFor(d);
    }
  }
  for (const d of devices) {
    if (!stateOf(d)) {
      for (let i = 0; i < 20 && !stateOf(d); i++) {
        await live(d)[0].engine.connect().catch(() => {});
        clock.now += INTERVAL;
      }
    }
    for (const t of live(d)) t.engine.start();
  }
  let rounds = 0;
  for (let before = -1; ; rounds++) {
    if (rounds >= 60 || problems.length) break;
    label = `seed ${seed} end round ${rounds}`;
    clock.now += INTERVAL + 1;
    fire();
    await ticks();
    for (const d of devices) {
      const tab = holder(d);
      if (tab) await Promise.race([tab.engine.sync(), ticks(400)]);
    }
    await ticks();
    check(`seed ${seed} end round ${rounds}`);
    const settled = devices.every((d) => holder(d)?.engine.status().state === 'synced');
    if (settled && cloud.size === before) break;
    before = cloud.size;
  }
  assert.deepEqual(problems, [], `seed ${seed}`);
  assert.ok(rounds < 60, `seed ${seed}: devices settle (${devices.map((d) => holder(d)?.engine.status().state).join(', ')})`);
  const notes = (d: Device) => JSON.stringify([...d.backend.data.notes].sort(([a], [b]) => (a < b ? -1 : 1)));
  const top: Record<string, number> = {};
  for (const f of cloud.values()) {
    const m = /^p\.([^.]+)\.(\d+)\.json$/.exec(f.name);
    if (m) top[m[1]] = Math.max(top[m[1]] ?? 0, Number(m[2]));
  }
  for (const d of devices) {
    assert.equal(notes(d), notes(devices[0]), `seed ${seed}: devices hold the same notes`);
    assert.equal(d.backend.data.pending.size, 0, `seed ${seed}: nothing pending`);
    assert.ok(![...d.backend.data.records.keys()].some((k) => k.startsWith('out:')), `seed ${seed}: everything uploaded`);
    for (const [dev, seq] of Object.entries(top)) assert.ok((stateOf(d)!.clock[dev] ?? 0) >= seq, `seed ${seed}: ${dev}.${seq} applied everywhere`);
  }
  // Idle: nothing before the interval, then one change check per device.
  flaky = 0;
  for (const d of devices) for (const t of d.tabs) t.calls = 0;
  clock.now += INTERVAL / 2;
  fire();
  await ticks();
  assert.equal(devices.flatMap((d) => d.tabs).reduce((n, t) => n + t.calls, 0), 0, `seed ${seed}: no request before the interval`);
  clock.now += INTERVAL / 2 + 1;
  fire();
  await ticks();
  assert.deepEqual(devices.map((d) => d.tabs.reduce((n, t) => n + t.calls, 0)), devices.map(() => 1), `seed ${seed}: one check per idle device`);
}

test('the engine, simulated: random steps with faults keep the status true and converge', async () => {
  const seeds = Number(process.env.SIM_SEEDS ?? 4);
  const first = Number(process.env.SIM_FIRST ?? 1);
  const failures: string[] = [];
  for (let seed = first; seed < first + seeds; seed++) {
    try {
      await simulate(seed, Number(process.env.SIM_STEPS ?? 80));
    } catch (e) {
      if (!process.env.SIM_REPORT) throw e;
      failures.push((e as Error).message.split('\n').slice(0, 8).join(' ').replace(/\s+/g, ' ').slice(0, 300));
    }
  }
  if (failures.length) console.log(failures.join('\n'));
  assert.deepEqual(failures, []);
});
