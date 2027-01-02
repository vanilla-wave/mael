// A seeded simulation of the engine itself: several devices (one with two tabs) over one cloud,
// a fake clock and fake timers; random edits, restarts, kills at awaits, disconnects, lost, late
// and rate-limited answers, expired cursors, files that go missing and come back, files and the whole
// folder deleted for good, a device away while that happens, and devices copied at any moment into a place
// of their own (a restored backup, a copied profile) that go on beside the original. Every device but one judges a
// debt by a listing and cleans the folder, in short rounds; one runs as by default, with neither. After every
// step the status may say "synced" only when storage agrees, no request goes out before the
// cloud's retryAfter, and what a device applied never goes back. At the end, with faults off and
// a flaky read left on, all devices agree, everything is uploaded, idle devices only check, and a
// brand-new device that joins then has every note.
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
function webLocks(refuse: () => boolean = () => false) {
  let taken = false;
  const queue: Array<() => void> = [];
  return {
    request(_name: string, options: { ifAvailable?: boolean; signal?: AbortSignal }, run: (lock: object | null) => unknown) {
      return new Promise((resolve, reject) => {
        // Now and then a request is refused, not granted and not aborted.
        if (refuse()) return setImmediate(() => reject(new Error('Lock refused')));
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

type Tab = {
  engine: SyncEngine; notBefore: number; killAt: number; dead: boolean; calls: number;
  lateRead?: boolean; hang?: boolean; future?: boolean; stuck?: number; hung?: number; checks?: number; refused?: number; creates?: number; refuseRead?: boolean; seen?: Set<string>; 
};
type Device = {
  backend: ReturnType<typeof memoryBackend>; store: Store; tabs: Tab[]; locks: LockManager | null; clock: Record<string, number>; id: string;
  /** Its cloud takes no snapshot while faults are on. */
  refusesSnapshots: boolean;
  /** Away: every request fails as offline until this step. */
  awayUntil: number;
  /** Packets after which it writes a snapshot as housekeeping: only one device does, so the others pay what they owe. */
  snapshotEvery: number;
  /** Commits on their way: storage may show them before the other tabs are told. */
  committing: number;
  /** Where it runs: a copy runs in another place; null: unknown. Tabs started from now on take it. */
  place: string | null;
  /** As by default: no cleanup, no judging of a debt by a listing. */
  plain?: boolean;
};

async function simulate(seed: number, steps: number, slow: boolean) {
  const rnd = random(seed);
  // Device ids and note ids from the seed too, so a seed replays the same run.
  const ids = random(seed ^ 0x5bd1e995);
  const hex = () => Math.floor(ids() * 2 ** 32).toString(16).padStart(8, '0');
  const uuid = () => `${hex()}-${hex().slice(0, 4)}-${hex().slice(0, 4)}-${hex().slice(0, 4)}-${hex()}${hex().slice(0, 4)}`;
  // The engine cuts long work into slices of a few ms of the real clock: a machine's speed and load would
  // choose where it pauses, and so the run. Here each look at the clock is 0-20 ms later, drawn from the
  // seed: the pauses fall anywhere, and the same seed puts them in the same places.
  const step = random(seed ^ 0x2545f491);
  let ms = 0;
  const patches = [[globalThis.crypto, 'randomUUID', uuid], [globalThis.performance, 'now', () => (ms += Math.floor(step() * 21))]] as const;
  const saved = patches.map(([target, key]) => Object.getOwnPropertyDescriptor(target, key));
  try {
    for (const [target, key, value] of patches) Object.defineProperty(target, key, { value, configurable: true, writable: true });
    await run(seed, steps, rnd, slow);
  } finally {
    patches.forEach(([target, key], i) => {
      const was = saved[i];
      if (was) Object.defineProperty(target, key, was);
      else delete (target as unknown as Record<string, unknown>)[key];
    });
  }
}

async function run(seed: number, steps: number, rnd: () => number, slow: boolean) {
  // Slow storage: each call waits a few turns before and after, one at a time per device.
  const lat = random(seed ^ 0x1234567);
  /** Devices whose storage is between two states: typing inside a commit. */
  const typing = new Set<Device>();
  const pick = <T>(list: T[]) => list[Math.floor(rnd() * list.length)];
  const clock = { now: 1e12 };
  const timers = new Map<object, { run: () => void; at: number }>();
  const fire = () => {
    for (const [t, { run, at }] of [...timers]) if (at <= clock.now) {
      timers.delete(t);
      run();
    }
  };
  const inner = memoryProvider({ pageSize: 4, now: () => clock.now });
  /** The cloud as it is: file id → name and text. */
  const cloud = new Map<string, { name: string; text: string }>();
  const gone = new Map<string, { name: string; data: Uint8Array }>();
  const missingOnce = new Set<string>();
  const expired = new Set<string>();
  const late: Array<() => void> = [];
  /** Every packet name ever uploaded: a snapshot may cover only those; and with its bytes. */
  const ever = new Set<string>();
  const uploaded = new Set<string>();
  const problems: string[] = [];
  let faults = true;
  let label = 'connect';
  let flaky = 0;
  let reads = 0;
  /** Files whose reads fail with an error about that file only, until the end. */
  const unreadable = new Set<string>();
  /** The next full listing misses a file while another is deleted. */
  let racy = false;

  let step = 0;
  let places = 0;
  /** What each packet or snapshot name was uploaded with: one name never holds two contents. */
  const contents = new Map<string, string>();
  /** Files deleted for good, and when: the end check holds the devices to what is left. */
  let deletions = 0;
  /** What cleanup removed; whether the person deleted a snapshot, which may take the cover of those. */
  const cleaned: Array<{ name: string; text: string }> = [];
  let snapshotsDeleted = false;

  function providerFor(tab: Tab, d: Pick<Device, 'refusesSnapshots' | 'awayUntil'>): CloudProvider {
    async function call<T>(op: string, run: () => Promise<T>, signal?: AbortSignal): Promise<T> {
      if (tab.dead) return new Promise<T>(() => {});
      if (signal?.aborted) problems.push(`${label}: ${op} by a job that was aborted`);
      // A request that never answers, and stops on abort as every provider does.
      if (tab.stuck && tab.stuck-- > 0) {
        tab.hung = (tab.hung ?? 0) + 1;
        return new Promise<T>((_, reject) => signal?.addEventListener('abort', () => {
          tab.hung!--;
          reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
        }));
      }
      tab.calls++;
      if (op === 'changes') tab.checks = (tab.checks ?? 0) + 1;
      if (op === 'create') tab.creates = (tab.creates ?? 0) + 1;
      if (faults && step < d.awayUntil) throw new CloudError('offline', 'Away');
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
        if (r < 0.095) throw new CloudError('auth', 'Expired');
        if (r < 0.1) throw new CloudError('full', 'Full');
        if (r < 0.14) await new Promise<void>((resolve) => late.push(resolve));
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
        // An app of an older version sees the file of a newer format that the others skip.
        if (tab.future) return { ...page, files: [...page.files, { id: 'future', name: 'p.Future.1.json', size: 60 }] };
        const packets = page.files.filter((f) => f.name.startsWith('p.'));
        if (racy && cursor === null && packets.length) {
          racy = false;
          const missed = pick(packets).id;
          return { ...page, files: page.files.filter((f) => f.id !== missed), removed: ['ghost'] };
        }
        return page;
      }, signal),
      read: (id, signal) => call('read', async () => {
        // The file of a newer format: an old app cannot read it; an updated one reads its packet.
        if (id === 'future') {
          return new TextEncoder().encode(tab.future
            ? '{"format":2,"kind":"packet","device":"Future","seq":1,"pages":[]}'
            : '{"format":1,"kind":"packet","device":"Future","seq":1,"pages":[]}');
        }
        if (missingOnce.delete(id)) throw new CloudError('missing', 'Not found');
        if (faults && unreadable.has(id)) throw new CloudError('other', 'Forbidden for this file');
        return inner.read(id, signal);
      }, signal),
      create: (name, data, signal) => call('create', async () => {
        if (d.refusesSnapshots && faults && name.startsWith('s.')) {
          tab.refused = (tab.refused ?? 0) + 1;
          throw new CloudError('other', 'Too large');
        }
        const file = await inner.create(name, data, signal);
        cloud.set(file.id, { name, text: new TextDecoder().decode(data) });
        if (/^[psr]\./.test(name) && (contents.get(name) ?? new TextDecoder().decode(data)) !== new TextDecoder().decode(data)) problems.push(`${label}: ${name} uploaded with other content`);
        contents.set(name, contents.get(name) ?? new TextDecoder().decode(data));
        ever.add(name);
        uploaded.add(name + '\n' + new TextDecoder().decode(data));
        if (/^[sr]\./.test(name)) {
          for (const [dev, top] of Object.entries((JSON.parse(new TextDecoder().decode(data)) as { clock: Record<string, number> }).clock)) {
            for (let i = 1; i <= top; i++) if (!ever.has(`p.${dev}.${i}.json`)) problems.push(`${label}: snapshot ${name} covers p.${dev}.${i}, never uploaded`);
          }
        }
        return file;
      }, signal),
      remove: (id, signal) => call('remove', async () => {
        await inner.remove(id, signal);
        const f = cloud.get(id);
        if (f) {
          cloud.delete(id);
          cleaned.push(f);
        }
      }, signal),
    };
  }

  function backendFor(tab: Tab, d: Device): SyncBackend {
    const backend = d.backend;
    const wrap = <A extends unknown[], R>(fn: (...args: A) => Promise<R>) => async (...args: A): Promise<R> => {
      if (tab.dead) return new Promise<R>(() => {});
      if (tab.killAt > 0 && --tab.killAt === 0) {
        tab.dead = true;
        if (rnd() < 0.5) await fn(...args).catch(() => {});
        return new Promise<R>(() => {});
      }
      return fn(...args);
    };
    // Typing lands between a read and its commit.
    const commitSync: SyncBackend['commitSync'] = async (commit) => {
      d.committing++;
      try {
        await commitAndAnnounce(commit);
      } finally {
        d.committing--;
      }
    };
    const commitAndAnnounce = async (commit: Parameters<SyncBackend['commitSync']>[0]) => {
      await hold();
      if (faults && rnd() < 0.08) {
        typing.add(d);
        const ids = Object.keys(d.store.getSnapshot().notes);
        d.store.update(pick(ids), { title: 'набрано ' + Math.floor(rnd() * 100) });
        await d.store.flush();
        announce(d, pick(live(d)));
        typing.delete(d);
      }
      await backend.commitSync(commit);
      // Storage tells the device's other tabs of a write, and the app calls start() on them: the
      // wiring PR does that.
      for (const t of d.tabs) if (t !== tab && !t.dead) t.engine.start();
    };
    // A read whose answer comes long after, or a storage call that hangs until the late answers are
    // released: the next one of this tab, when asked to.
    const hold = async () => {
      if (!tab.hang) return;
      tab.hang = false;
      await new Promise<void>((resolve) => late.push(resolve));
    };
    const readSync: SyncBackend['readSync'] = async (ids, query) => {
      const slowly = tab.lateRead;
      tab.lateRead = false;
      await hold();
      if (tab.refuseRead) {
        tab.refuseRead = false;
        throw new Error('Storage busy');
      }
      // Now and then storage does not answer a read.
      if (faults && rnd() < 0.03) throw new Error('Storage busy');
      const read = await backend.readSync(ids, query);
      if (slowly) await ticks(80);
      return read;
    };
    return { ...backend, readSync: wrap(readSync), commitSync: wrap(commitSync) };
  }

  function tabFor(d: Device): Tab {
    const tab: Tab = { engine: null as never, notBefore: 0, killAt: 0, dead: false, calls: 0 };
    tab.engine = new SyncEngine({
      backend: backendFor(tab, d), provider: providerFor(tab, d), account: 'google:1', locks: d.locks, place: d.place,
      random: rnd, editDelay: EDIT, interval: INTERVAL, snapshotEvery: d.snapshotEvery, now: () => clock.now,
      ...(d.plain ? {} : { cleanup: { above: 3, rest: 3600_000, most: 8 }, judgeByListing: true, linger: 3 * 3600_000 }),
      setTimer: (run, ms) => {
        const t = {};
        timers.set(t, { run, at: clock.now + ms });
        return t;
      },
      clearTimer: (t) => void timers.delete(t as object),
      pause: () => new Promise<void>((resolve) => setImmediate(resolve)),
    });
    // What this tab's pulls brought from the cloud: listed to read, or read. "synced" must have applied it.
    const engine = tab.engine as unknown as { pull: (...a: unknown[]) => Promise<{ files: Record<string, { ids: string[] }> }> };
    const pull = engine.pull.bind(engine);
    engine.pull = async (...a) => {
      const pulled = await pull(...a);
      for (const f of Object.values(pulled.files)) for (const id of f.ids) (tab.seen ??= new Set()).add(id);
      return pulled;
    };
    return tab;
  }

  async function makeDevice(tabs: number, refusesSnapshots = false, snapshotEvery = 1e9, plain = false): Promise<Device> {
    const backend = memoryBackend();
    if (slow) {
      let turn: Promise<unknown> = Promise.resolve();
      const delayed = <A extends unknown[], R>(fn: (...a: A) => Promise<R>, reads = false) => (...a: A): Promise<R> => {
        const call = turn.then(async () => {
          await ticks(Math.floor(lat() * 4));
          const out = await fn(...a);
          await ticks(Math.floor(lat() * 3));
          return out;
        });
        turn = call.catch(() => {});
        // Now and then a read's answer comes long after later calls answered.
        if (reads && lat() < 0.1) return call.then(async (out) => (await ticks(20 + Math.floor(lat() * 60)), out));
        return call;
      };
      Object.assign(backend, { readSync: delayed(backend.readSync, true), commitSync: delayed(backend.commitSync), write: delayed(backend.write) });
    }
    const store = await openStoreWith({ notes: seedNotes(clock.now), selectedId: null, expanded: [] }, backend, { saveDelay: 1e9 });
    await store.flush();
    const d: Device = { backend, store, tabs: [], locks: tabs > 1 ? webLocks(() => faults && rnd() < 0.03) : null, clock: {}, id: '', refusesSnapshots, awayUntil: 0, snapshotEvery, committing: 0, place: `place${places++}`, plain };
    for (let i = 0; i < tabs; i++) d.tabs.push(tabFor(d));
    return d;
  }

  const devices = [await makeDevice(1, false, 5), await makeDevice(2), await makeDevice(1, true, 1e9, true)];
  const stateOf = (d: Device) => {
    const raw = d.backend.data.records.get('state');
    return raw ? (JSON.parse(raw) as { device: string; clock: Record<string, number>; waiting: unknown[]; files: object }) : null;
  };
  const live = (d: Device) => d.tabs.filter((t) => !t.dead);
  const bg = (p: Promise<unknown>) => void p.catch(() => {});

  /** A save in one tab: that tab calls edited(); storage announces it to the others, which call start(). */
  function announce(d: Device, saver: Tab | undefined) {
    for (const t of live(d)) {
      if (t === saver) t.engine.edited();
      else t.engine.start();
    }
  }

  /** The tab that exchanges for a device: the only one, or the one holding the lock. */
  const holder = (d: Device) => live(d).find((t) => t.engine['held'] as boolean);

  function check(when: string) {
    // Every packet cleanup removed is covered by a recovery snapshot still in the cloud, and every snapshot it
    // removed by one too, unless the person deleted snapshots.
    if (!snapshotsDeleted) {
      const recs = [...cloud.values()].filter((f) => f.name.startsWith('r.')).map((f) => (JSON.parse(f.text) as { clock: Record<string, number> }).clock);
      for (const c of cleaned) {
        const m = /^p\.([^.]+)\.(\d+)\.json$/.exec(c.name);
        const clock: Record<string, number> = m ? { [m[1]]: Number(m[2]) } : (JSON.parse(c.text) as { clock: Record<string, number> }).clock;
        if (!recs.some((r) => Object.entries(clock).every(([k, v]) => (r[k] ?? 0) >= v))) problems.push(`${when}: cleanup removed ${c.name}, nothing covers it`);
      }
    }
    for (const d of devices) {
      if (typing.has(d)) continue;
      // On, connected, not halted: a job, a timer, or a wait for the lock. Otherwise nobody calls again.
      for (const t of d.committing ? [] : live(d)) {
        const e = t.engine;
        // Halted for another account counts once storage is this account's again.
        const bound = (stateOf(d) as { account?: string } | null)?.account === 'google:1';
        if (!e['on'] || !bound || (e['halt'] && e['halt'] !== 'account') || (e['jobs'] as { busy?: boolean } | undefined)?.busy || e['timer'] !== undefined) continue;
        if (e['held'] || !e['lock']) problems.push(`${when}: device ${devices.indexOf(d)} tab ${d.tabs.indexOf(t)} has no next step`);
      }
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
      // The count matches storage whenever no exchange or connect runs, also right after an error or a stop:
      // pending pages plus packets whose upload this engine has not seen confirmed. Edits since the
      // last read count as one: never zero, never more than storage holds.
      const only = d.tabs.length === 1 ? d.tabs[0] : null;
      // Skipped while storage is empty: a disconnect that emptied it has not reported yet.
      if (state && only && !only.dead && !(only.engine['jobs'] as { busy?: boolean } | undefined)?.busy && !only.engine['joining'] && only.engine['facts']?.bound === 'this') {
        const sent = only.engine['sent'] as Set<string>;
        const expected = d.backend.data.pending.size + [...d.backend.data.records.keys()].filter((k) => k.startsWith('out:') && !sent.has(k)).length;
        const shown = only.engine.status().unsent;
        const ok = only.engine['dirty'] ? shown > 0 && shown <= expected + 1 : shown === expected;
        if (!ok) problems.push(`${when}: unsent ${shown}, storage ${expected}`);
      }
      // A tab that says synced (holding the lock or not) has applied every packet its pulls brought that is still
      // in the cloud and readable.
      for (const t of state ? live(d) : []) {
        if (t.engine.status().state !== 'synced') continue;
        const unapplied = [...(t.seen ?? [])].filter((id) => !unreadable.has(id)).map((id) => cloud.get(id)?.name ?? '').filter((name) => {
          const [, dev, seq] = /^p\.([^.]+)\.(\d+)\.json$/.exec(name) ?? [];
          return dev && Number(seq) > (state!.clock[dev] ?? 0);
        });
        if (unapplied.length) problems.push(`${when}: device ${devices.indexOf(d)} tab ${d.tabs.indexOf(t)} synced with ${unapplied[0]} seen and not applied`);
      }
      if (!tab || tab.engine.status().state !== 'synced') continue;
      // A disconnect that emptied storage and has not reported yet.
      if (!state) continue;
      // Uploaded, even if a step deleted the file later: the engine was right to count it sent.
      const out = [...d.backend.data.records].filter(([key]) => key.startsWith('out:'));
      const unsent = out.filter(([key, text]) => {
        const [dev, seq] = key.slice(4).split('.');
        return !uploaded.has(`p.${dev}.${seq}.json\n${text}`);
      });
      if (d.backend.data.pending.size) problems.push(`${when}: synced with ${d.backend.data.pending.size} pending`);
      if (unsent.length) problems.push(`${when}: device ${devices.indexOf(d)} synced with ${unsent.length} packets not in the cloud`);

      if (state && (state.waiting.length || Object.keys(state.files).length)) {
        problems.push(`${when}: synced with packets missing or unread`);
      }
    }
  }

  for (const d of devices) await Promise.race([d.tabs[0].engine.connect().catch(() => {}), ticks(200)]);
  for (const d of devices) for (const t of d.tabs.slice(1)) t.engine.start();
  await ticks();

  for (step = 0; step < steps; step++) {
    const d = pick(devices);
    const tab = pick(live(d).length ? live(d) : d.tabs);
    const roll = rnd();
    let what = '';
    label = `seed ${seed} step ${step}`;
    if (roll < 0.025 && devices.length < 6) {
      // Copy this device now: a restored backup or a copied profile, its storage as it is and nothing of its
      // memory, goes on beside it in a place of its own.
      what = 'copy';
      const backend = memoryBackend();
      Object.assign(backend.data, structuredClone({ ...d.backend.data }));
      const store = await openStoreWith(null as never, backend, { saveDelay: 1e9 });
      const twin: Device = { ...d, backend, store, tabs: [], locks: null, clock: { ...d.clock }, committing: 0, place: `place${places++}` };
      twin.tabs.push(tabFor(twin));
      devices.push(twin);
      twin.tabs[0].engine.start();
    } else if (roll < 0.03) {
      // The marker that held its place is lost, or the place cannot be found out for a while: tabs started
      // from now on take the new one.
      what = rnd() < 0.5 ? 'marker lost' : 'place unknown';
      d.place = what === 'marker lost' ? `place${places++}` : null;
    } else if (roll < 0.3) {
      what = 'edit';
      const ids = Object.keys(d.store.getSnapshot().notes).filter((id) => !d.store.getSnapshot().notes[id].deletedAt);
      const id = pick(ids);
      const r = rnd();
      if (r < 0.15 || !id) d.store.create(null);
      else if (r < 0.85) d.store.update(id, { title: 'т' + Math.floor(rnd() * 100) });
      else d.store.trash(id);
      await d.store.flush();
      announce(d, pick(live(d)));
    } else if (roll < 0.45) {
      what = 'time';
      clock.now += pick([500, EDIT, 30_000, INTERVAL]);
      fire();
    } else if (roll < 0.53) {
      what = 'sync';
      bg(tab.engine.sync());
      if (rnd() < 0.3) bg(tab.engine.sync());
    } else if (roll < 0.58) {
      what = rnd() < 0.7 ? 'wake' : 'preview';
      if (what === 'wake') tab.engine.wake();
      else bg(tab.engine.preview());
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
      // The other tab learns of it as of any write here: storage announcing writes is the wiring PR.
      const others = () => live(d).filter((t) => t !== tab);
      if (rnd() < 0.5) {
        // Connected to another account for a while: the other tabs halt for it.
        what = 'another account';
        const other = new SyncEngine({
          backend: d.backend, provider: memoryProvider(), account: 'google:2', locks: null, now: () => clock.now,
          setTimer: () => ({}), clearTimer: () => {}, pause: () => new Promise<void>((resolve) => setImmediate(resolve)),
        });
        await Promise.race([other.connect().catch(() => {}), ticks(100)]);
        other.stop();
        others().forEach((t) => t.engine.start());
        await ticks();
        await Promise.race([other.disconnect().catch(() => {}), ticks(100)]);
        // The look on the announcement of the way back cannot read.
        others().forEach((t) => (t.refuseRead = rnd() < 0.5));
      }
      await Promise.race([tab.engine.connect().catch(() => {}), ticks(100)]);
      others().forEach((t) => t.engine.start());
    } else if (roll < 0.8) {
      what = 'expire';
      const state = d.backend.data.records.get('state');
      if (state) expired.add((JSON.parse(state) as { cursor: string }).cursor);
    } else if (roll < 0.85) {
      what = 'missing once';
      const ids = [...cloud.keys()];
      if (ids.length) missingOnce.add(pick(ids));
    } else if (roll < 0.865) {
      // The person deletes files in Drive, or the whole folder: for good.
      what = rnd() < 0.3 ? 'folder deleted' : 'files deleted';
      const ids = [...cloud.keys()].filter(() => what === 'folder deleted' || rnd() < 0.3);
      for (const id of ids) {
        if (/^[sr]\./.test(cloud.get(id)!.name)) snapshotsDeleted = true;
        cloud.delete(id);
        await inner.remove(id);
      }
      deletions += ids.length;
      // Now and then a device is away meanwhile and for a while after.
      if (rnd() < 0.5) pick(devices).awayUntil = step + 2 + Math.floor(rnd() * 10);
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
    } else if (roll < 0.96) {
      what = 'flaky reads';
      flaky = flaky ? 0 : 7;
    } else if (roll < 0.98) {
      what = 'unreadable file';
      const ids = [...cloud.keys()].filter((id) => cloud.get(id)!.name.startsWith('p.'));
      if (ids.length) unreadable.add(pick(ids));
    } else if (roll < 0.985) {
      what = 'racy listing';
      racy = true;
    } else if (roll < 0.99) {
      // An old version of the app in one tab of a device with two: it halts for an update.
      what = 'old app';
      if (d.tabs.length > 1 && !d.tabs.some((t) => t.future)) pick(d.tabs).future = true;
      // That file is in the cloud for everyone: a snapshot may cover its packet.
      ever.add('p.Future.1.json');
    } else if (roll < 0.995 || d.tabs.length < 2) {
      // Calls on top of each other, none awaited, and a storage call that hangs for a while.
      what = 'storm';
      tab.hang = rnd() < 0.5;
      for (let i = 0, n = 2 + Math.floor(rnd() * 4); i < n; i++) {
        const call = pick(['connect', 'disconnect', 'preview', 'sync', 'stop', 'start'] as const);
        if (call === 'stop') tab.engine.stop();
        else if (call === 'start') tab.engine.start();
        else bg(tab.engine[call]());
      }
      // The app goes on running in that tab.
      tab.engine.start();
      // Now and then: two previews beside requests that never answer, then a connect().
      if (rnd() < 0.3) {
        tab.stuck = 2;
        bg(tab.engine.preview());
        bg(tab.engine.preview());
        await ticks(3);
        bg(tab.engine.connect());
      }
    } else {
      // The other tab disconnects; the exchanging tab's next read, of no connection, answers only after
      // the other tab connected again.
      what = 'reconnect beside a late read';
      const one = holder(d);
      const other = d.tabs.find((t) => t !== one && !t.dead);
      if (one && other) {
        await Promise.race([other.engine.disconnect().catch(() => {}), ticks(200)]);
        one.lateRead = true;
        // The late read is an exchange's, or the first read of a connect().
        bg(rnd() < 0.5 ? one.engine.sync() : one.engine.connect());
        await ticks(3);
        await Promise.race([other.engine.connect().catch(() => {}), ticks(200)]);
        // That tab is then closed, and later opened again as a new one.
        other.engine.stop();
        other.dead = true;
      }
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
    await ticks(slow ? Math.floor(lat() * 30) : 40);
    check(`seed ${seed} step ${step} (${what})`);
    if (problems.length) break;
  }

  // The end: faults off, files back, a flaky read left on; everyone catches up.
  faults = false;
  racy = false;
  flaky = 13;
  for (const [, f] of gone) {
    const file = await inner.create(f.name, f.data);
    cloud.set(file.id, { name: f.name, text: new TextDecoder().decode(f.data) });
  }
  gone.clear();
  for (const d of devices) {
    for (const t of d.tabs) {
      [t.killAt, t.hang, t.lateRead, t.stuck] = [0, false, false, 0];
      // A request that never answers ends when the app starts again.
      if (t.hung) {
        t.engine.stop();
        t.engine.start();
      }
    }
  }
  late.splice(0).forEach((release) => release());
  await ticks();
  for (const d of devices) {
    for (let i = 0; i < d.tabs.length; i++) {
      if (!d.tabs[i].dead) continue;
      d.tabs[i].engine.stop();
      d.tabs[i] = tabFor(d);
      d.tabs[i].engine.start();
    }
  }
  // A connect or disconnect that failed left a device with no tab on: the person presses "Connect" again.
  const off = (d: Device) => !stateOf(d) || !live(d).some((t) => t.engine['on']);
  for (const d of devices) {
    if (off(d)) {
      for (let i = 0; i < 20 && off(d); i++) {
        await Promise.race([(live(d).find((t) => !t.future) ?? live(d)[0]).engine.connect().catch(() => {}), ticks(2000)]);
        clock.now += INTERVAL;
      }
    }
  }
  /**
   * Per device id, the first packet deleted for good that nobody holds any more: neither a device (its
   * maker connected again under a new id) nor a snapshot in the cloud. What comes after it can never
   * apply; every device names it as damaged, and that is all anyone can do.
   */
  const orphans = () => {
    const out: Record<string, number> = {};
    const names = new Set([...cloud.values()].map((f) => f.name));
    const held = (dev: string, seq: number) => devices.some((d) => (stateOf(d)?.clock[dev] ?? 0) >= seq) ||
      [...cloud.values()].some((f) => /^[sr]\./.test(f.name) && ((JSON.parse(f.text) as { clock: Record<string, number> }).clock[dev] ?? 0) >= seq);
    for (const name of ever) {
      const m = /^p\.([^.]+)\.(\d+)\.json$/.exec(name);
      if (!m || names.has(name) || held(m[1], Number(m[2]))) continue;
      out[m[1]] = Math.min(out[m[1]] ?? Infinity, Number(m[2]));
    }
    return out;
  };
  const tops = () => {
    const top: Record<string, number> = {};
    const lost = orphans();
    // Packets built on one nobody holds wait on every device alike, for ever.
    const waits = (name: string) => Object.keys(lost).length > 0 && devices.every((d) =>
      (stateOf(d)?.waiting as Array<{ device: string; seq: number }> | undefined)?.some((p) => `p.${p.device}.${p.seq}.json` === name));
    for (const f of cloud.values()) {
      const m = /^p\.([^.]+)\.(\d+)\.json$/.exec(f.name);
      if (m && Number(m[2]) < (lost[m[1]] ?? Infinity) && !waits(f.name)) top[m[1]] = Math.max(top[m[1]] ?? 0, Number(m[2]));
    }
    return top;
  };
  /** Synced, or damaged only by a packet nobody holds, or one after it. */
  const done = (d: Device) => {
    const status = holder(d)?.engine.status();
    if (status?.state === 'synced') return true;
    const m = /^p\.([^.]+)\.(\d+)\.json$/.exec(status?.file ?? '');
    // A device may hold the orphan's successor, waiting: it names the next one missing.
    return status?.state === 'damaged' && !!m && orphans()[m[1]] <= Number(m[2]);
  };
  // Every device has seen every packet in the cloud: without a sync() at the end, the last upload
  // reaches the others on their next interval.
  const covered = () => devices.every((d) => Object.entries(tops()).every(([dev, seq]) => (stateOf(d)?.clock[dev] ?? 0) >= seq));
  let rounds = 0;
  for (let before = -1; ; rounds++) {
    if (rounds >= 60 || problems.length) break;
    label = `seed ${seed} end round ${rounds}`;
    late.splice(0).forEach((release) => release());
    clock.now += INTERVAL + 1;
    fire();
    await ticks();
    for (const d of devices) {
      // A disconnect that was still running when the faults stopped may have the last word.
      if (off(d)) await Promise.race([(live(d).find((t) => !t.future) ?? live(d)[0]).engine.connect().catch(() => {}), ticks(2000)]);
      // Signed in again: a halted tab asks for the lock again.
      for (const t of live(d)) if (t.engine.status().state === 'signin') await Promise.race([t.engine.sync(), ticks(400)]);
    }
    await ticks();
    check(`seed ${seed} end round ${rounds}`);
    const settled = devices.every(done);
    if (settled && cloud.size === before && covered()) break;
    before = cloud.size;
  }
  assert.deepEqual(problems, [], `seed ${seed}`);

  assert.ok(rounds < 60, `seed ${seed}: devices settle (${devices.map((d) => holder(d)?.engine.status().state).join(', ')})`);
  const notes = (d: Device) => JSON.stringify([...d.backend.data.notes].sort(([a], [b]) => (a < b ? -1 : 1)));
  const top = tops();
  for (const d of devices) {
    assert.equal(notes(d), notes(devices[0]), `seed ${seed}: devices hold the same notes`);
    assert.equal(d.backend.data.pending.size, 0, `seed ${seed}: nothing pending`);
    assert.ok(![...d.backend.data.records.keys()].some((k) => k.startsWith('out:')), `seed ${seed}: everything uploaded`);
    for (const [dev, seq] of Object.entries(top)) {
      assert.ok((stateOf(d)!.clock[dev] ?? 0) >= seq, `seed ${seed}: ${dev}.${seq} applied everywhere`);
    }
  }
  // Idle: in any window of one interval, one change check per device and nothing else. First an hour
  // goes by, so a snapshot held back after a failure (housekeeping, at most once an hour) is written.
  flaky = 0;
  for (let i = 0; i < 7; i++) {
    clock.now += INTERVAL;
    fire();
    await ticks(slow ? 400 : 40);
  }
  // A cleanup round under way ends first, and the debts its removals open are settled and read: its rest, its
  // removals and the recovery snapshots they bring are no idle exchange.
  // A round yet to begin (a listing that answers only now, the day after the last) is no idle exchange either: every
  // device that cleans has few packets to clean.
  const cleaning = () => devices.some((d) => {
    const state = stateOf(d) as { clean?: unknown; debt?: unknown } | null;
    const why = holder(d)?.engine.cleanupReport().why;
    return state?.clean || state?.debt || (why !== undefined && why !== 'few' && why !== 'off');
  });
  const settleCleaning = async () => {
    for (let i = 0, after = 0; i < 60 && after < 2; i++) {
      after = cleaning() ? 0 : after + 1;
      clock.now += INTERVAL;
      fire();
      await ticks(slow ? 400 : 40);
    }
  };
  await settleCleaning();
  for (const d of devices) for (const t of d.tabs) [t.calls, t.checks, t.refused, t.creates] = [0, 0, 0, 0];
  for (let i = 0; i < 10; i++) {
    clock.now += INTERVAL / 10;
    fire();
    // With slow storage a read may answer long after: give each exchange time to reach the cloud.
    await ticks(slow ? 400 : 40);
  }
  // Snapshots, owed ones included, are written by now: idle, nobody writes another or lists again.
  const sum = (d: Device, k: 'calls' | 'refused' | 'creates') => d.tabs.reduce((n, t) => n + (t[k] ?? 0), 0);
  // A device damaged by a packet nobody holds lists everything again now and then (at a delay that
  // doubles to hours), and writes nothing.
  const stuck = (d: Device) => holder(d)?.engine.status().state === 'damaged';
  assert.deepEqual(devices.map((d) => stuck(d) ? [sum(d, 'creates'), true] : [sum(d, 'calls') - sum(d, 'refused'), sum(d, 'refused') <= 1]),
    devices.map((d) => stuck(d) ? [0, true] : [1, true]), `seed ${seed}: one check per idle device`);
  // Typing in the other tab is announced on every save: the tab with the lock keeps the usual pace.
  const two = devices.find((d) => d.tabs.length > 1)!;
  const lead = holder(two);
  if (lead) {
    lead.checks = 0;
    for (let i = 0; i < 30; i++) {
      two.store.update('weekly', { title: 'набрано в другой вкладке ' + i });
      await two.store.flush();
      lead.engine.start();
      clock.now += 100;
      fire();
      await ticks(10);
    }
    clock.now += EDIT;
    fire();
    await ticks(slow ? 400 : 40);
    assert.ok((lead.checks ?? 0) <= 1, `seed ${seed}: ${lead.checks} exchanges for 30 announcements`);
  }
  // Whatever was deleted, the cloud serves a brand-new device every note the devices hold. The typing above may
  // have begun a round: it ends first.
  await settleCleaning();
  for (let i = 0; i < 2; i++) {
    clock.now += INTERVAL + 1;
    fire();
    await ticks(slow ? 400 : 40);
    for (const d of devices) await holder(d)?.engine.sync();
  }
  const fresh = memoryBackend();
  const store = await openStoreWith({ notes: {}, selectedId: null, expanded: [] }, fresh, { saveDelay: 1e9 });
  await store.flush();
  const tab: Tab = { engine: null as never, notBefore: 0, killAt: 0, dead: false, calls: 0 };
  tab.engine = new SyncEngine({
    backend: fresh, provider: providerFor(tab, { refusesSnapshots: false, awayUntil: 0 }), account: 'google:1', locks: null,
    random: rnd, now: () => clock.now, snapshotEvery: 1e9, setTimer: () => ({}), clearTimer: () => {},
    pause: () => new Promise<void>((resolve) => setImmediate(resolve)),
  });
  await tab.engine.connect();
  tab.engine.stop();
  for (const d of devices) {
    assert.equal(notes(d), notes(devices[0]), `seed ${seed}: devices hold the same notes at the very end`);
    assert.ok(done(d), `seed ${seed}: synced at the very end`);
  }
  const joined = JSON.stringify([...fresh.data.notes].sort(([a], [b]) => (a < b ? -1 : 1)));

  assert.equal(joined, notes(devices[0]), `seed ${seed}: a new device gets every note (${deletions} files deleted)`);
}

for (const slow of [false, true]) {
  const name = slow ? 'with slow storage' : 'random steps with faults keep the status true and converge';
  test(`the engine, simulated: ${name}`, async () => {
    // SIM_SLOW=1 runs only the slow variant, SIM_SLOW=0 only the other.
    if (process.env.SIM_SLOW !== undefined && process.env.SIM_SLOW !== (slow ? '1' : '0')) return;
    const seeds = Number(process.env.SIM_SEEDS ?? (slow ? 2 : 4));
    const first = Number(process.env.SIM_FIRST ?? 1);
    const failures: string[] = [];
    for (let seed = first; seed < first + seeds; seed++) {
      try {
        await simulate(seed, Number(process.env.SIM_STEPS ?? 80), slow);
      } catch (e) {
        if (!process.env.SIM_REPORT) throw e;
        failures.push((e as Error).message.split('\n').slice(0, 8).join(' ').replace(/\s+/g, ' ').slice(0, 300));
      }
    }
    if (failures.length) console.log(failures.join('\n'));
    assert.deepEqual(failures, []);
  });
}
