// Recovery after lost cloud files, as a property over real engines: files deleted at any moment (also in the
// middle of a pull), a listing that lags in both directions, failed and cut requests, failed storage writes,
// expired cursors, restarts, stopped exchanges, two tabs without a lock, devices away, devices that join,
// reconnect or leave for good, and housekeeping snapshots. Device ids are seeded, so a seed replays. Once all
// is quiet, every device here and a new one hold the same notes; a device may stay damaged only for a packet
// that no device here holds and no live snapshot covers.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { memoryBackend, openStoreWith, type Note, type Store } from '../src/core';
import { SyncEngine } from '../src/sync/engine';
import { CloudError, memoryProvider, type CloudFile, type CloudProvider } from '../src/sync/provider';
import { notes as seedNotes } from './sync-seed';
import { waitingMismatch } from './support/waiting';

const INTERVAL = 600_000;
const E = (n: string, d: number) => Number(process.env[n] ?? d);
const SNAP = E('H_SNAP', 6), WF = E('H_WF', 0.02), GONE = E('H_GONE', 0.01), JOIN = E('H_JOIN', 0.02), RECON = E('H_RECON', 0.01), STOP = E('H_STOP', 0.05), TABS = E('H_TABS', 0.3), TRACE = !!process.env.H_TRACE;

/** How long a listing may miss a new file or still show a removed one. */
const LAG = 30 * 60_000;

function rng(seed: number) {
  let x = seed >>> 0 || 1;
  return () => ((x = (Math.imul(x ^ (x >>> 15), 0x2c1b3c6d) + 0x9e3779b9) >>> 0) / 2 ** 32);
}
const plain = (id: string): Note => ({ ...seedNotes(1).weekly, id, title: id, parentId: null });
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

type Device = { backend: ReturnType<typeof memoryBackend>; store: Store; engine: SyncEngine; away: number; quiet: number };

async function run(seed: number, steps: number) {
  const rnd = rng(seed);
  const idr = rng(seed * 7919 + 13); // SEEDED ids
  const hex = () => Math.floor(idr() * 65536).toString(16).padStart(4, '0');
  Object.defineProperty(globalThis.crypto, 'randomUUID', { configurable: true, value: () => `${hex()}${hex()}-${hex()}-4${hex().slice(1)}-a${hex().slice(1)}-${hex()}${hex()}${hex()}` });
  const pick = <T>(xs: T[]) => xs[Math.floor(rnd() * xs.length)];
  const clock = { now: 1e12 };
  const devices: Device[] = [];
  const poke = () => {
    for (const d of devices) d.engine.wake();
  };
  const inner = memoryProvider({ pageSize: 7 });
  const files = new Map<string, CloudFile>();
  /** When a listing starts to show a file, and until when it still shows one removed. */
  const shownFrom = new Map<string, number>();
  const ghosts = new Map<string, number>();
  let faults = true;
  const maybe = (p: number) => faults && rnd() < p;
  const remove = async (id: string) => {
    const f = files.get(id);
    if (!f) return;
    files.delete(id);
    await inner.remove(id);
    if (maybe(0.5)) ghosts.set(id, clock.now + rnd() * LAG);
  };
  const removeSome = async () => {
    const all = rnd() < 0.3;
    for (const id of [...files.keys()]) if (all || rnd() < 0.3) await remove(id);
  };
  const listing = (cursor: string | null) => cursor === null || (JSON.parse(cursor) as string[])[0] === 'list';
  const gone = new Map<string, CloudFile>();
  const provider: CloudProvider = {
    async changes(cursor, signal) {
      await tick();
      if (maybe(0.05)) throw new CloudError('offline', 'No network');
      if (cursor !== null && !listing(cursor) && maybe(0.02)) throw new CloudError('cursor', 'Expired');
      if (maybe(0.03)) await removeSome();
      const page = await inner.changes(cursor, signal);
      if (!listing(cursor)) return page;
      const shown = page.files.filter((f) => (shownFrom.get(f.id) ?? 0) <= clock.now);
      const extra = cursor === null ? [...ghosts].filter(([, until]) => until > clock.now).map(([id]) => gone.get(id)!) : [];
      return { ...page, files: [...shown, ...extra] };
    },
    async read(id, signal) {
      await tick();
      // A read that fails offline; now and then a wake() of every device comes with it, as when the app returns.
      if (maybe(E('H_ROFF', 0.05))) {
        if (rnd() < E('H_POKE', 0)) poke();
        throw new CloudError('offline', 'No network');
      }
      if (maybe(0.03)) throw new CloudError('other', 'Refused');
      if (maybe(0.02)) await removeSome();
      return inner.read(id, signal);
    },
    async create(name, data, signal) {
      await tick();
      if (maybe(0.05)) throw new CloudError('offline', 'No network');
      const file = await inner.create(name, data, signal);
      files.set(file.id, file);
      gone.set(file.id, file);
      if (maybe(0.3)) shownFrom.set(file.id, clock.now + rnd() * LAG);
      // Written, but the answer is lost.
      if (maybe(0.03)) throw new CloudError('offline', 'Connection dropped');
      return file;
    },
    async remove(id, signal) {
      return inner.remove(id, signal);
    },
  };
  const engineFor = (backend: ReturnType<typeof memoryBackend>, quiet: number) => new SyncEngine({
    backend, provider, account: 'google:1', locks: null, random: rnd, editDelay: 3000, interval: INTERVAL,
    snapshotEvery: SNAP, quiet, now: () => clock.now, setTimer: () => ({}), clearTimer: () => {}, pause: tick,
  });
  const device = async (id: string | null): Promise<Device> => {
    const backend = memoryBackend();
    const write = backend.commitSync.bind(backend), load = backend.readSync.bind(backend);
    backend.commitSync = async (x) => { if (maybe(WF)) throw new Error('disk'); return write(x); };
    backend.readSync = async (x, q) => { if (maybe(0.3)) await tick(); return load(x, q); };
    const store = await openStoreWith({ notes: id ? { [id]: plain(id) } : {}, selectedId: null, expanded: [] }, backend, { saveDelay: 1e9 });
    await store.flush();
    const quiet = pick([0, 60_000]);
    const d = { backend, store, engine: engineFor(backend, quiet), away: 0, quiet };
    for (let i = 0; i < 20 && d.engine.status().state !== 'synced'; i++) {
      await d.engine.connect().catch(() => {});
      clock.now += 1000;
    }
    return d;
  };
  const stored = (d: Device) => JSON.stringify([...d.backend.data.notes].sort(([a], [b]) => (a < b ? -1 : 1)));

  devices.push(await device('a'), await device('b'), await device('c'));
  let made = 0;
  for (let step = 0; step < steps; step++) {
    const roll = rnd();
    const d = pick(devices);
    if (rnd() < STOP) { const x = pick(devices); void x.engine.sync().catch(() => {}); for (let i = Math.floor(rnd() * 12); i > 0; i--) await tick(); x.engine.stop(); x.engine.start(); }
    if (rnd() < GONE && devices.length > 2) { const [g] = devices.splice(Math.floor(rnd() * devices.length), 1); g.engine.stop(); if (g === d) continue; }
    if (rnd() < JOIN && devices.length < 6) devices.push(await device(rnd() < 0.5 ? null : 'j' + step));
    if (rnd() < RECON) { const x = pick(devices); try { await x.engine.disconnect(); await x.engine.connect(); } catch {} for (let i = 0; i < 9 && !x.backend.data.records.has('state'); i++) await x.engine.connect().catch(() => {}); x.engine.start(); }
    if (rnd() < TABS) { const x = pick(devices); const two = engineFor(x.backend, x.quiet); two.start(); void x.engine.sync(); await two.sync().catch(() => {}); two.stop(); for (let i = 0; i < 4; i++) await tick(); x.engine.start(); }
    if (roll < 0.3) {
      const ids = Object.keys(d.store.getSnapshot().notes);
      const id = rnd() < 0.3 || !ids.length ? d.store.create(null) : pick(ids);
      d.store.update(id, { title: `t${made++}` });
      await d.store.flush();
      d.engine.edited();
    } else if (roll < 0.7) {
      const here = devices.filter((x) => x.away <= step);
      await Promise.all((rnd() < 0.3 ? here : [pick(here)]).filter(Boolean).map((x) => x.engine.sync().catch(() => {})));
    } else if (roll < 0.85) {
      clock.now += pick([1000, 30_000, 70_000, 11 * 60_000, 2 * 3600_000]);
    } else if (roll < 0.92) {
      await removeSome();
    } else if (roll < 0.96) {
      // A restart: whatever the state holds, the next engine goes on from it.
      d.engine.stop();
      d.engine = engineFor(d.backend, d.quiet);
      d.engine.start();
    } else {
      d.away = step + 1 + Math.floor(rnd() * 20);
    }
  }

  faults = false;
  ghosts.clear();
  shownFrom.clear();
  // A listing with no old cursor (an expired one) is checked by another an hour later: until then it may
  // have missed a file search did not show yet, the accepted price of an expired cursor.
  const calm = clock.now;
  const S = (d: Device) => JSON.parse(d.backend.data.records.get('state')!);
  // Damaged for a packet that no present device applied or holds and no live snapshot covers: the accepted limit.
  const snaps = async () => { const out: Record<string, number>[] = []; for (const f of files.values()) if (/^[rs]\./.test(f.name)) out.push(JSON.parse(new TextDecoder().decode(await inner.read(f.id))).clock); return out; };
  let live: Record<string, number>[] = [];
  const lostForGood = (d: Device) => {
    const m = /^p\.(.+?)\.(\d+)(?:\.more)?\.json$/.exec(d.engine.status().file ?? '');
    if (d.engine.status().state !== 'damaged' || !m) return false;
    const seq = Number(m[2]);
    if ([...files.values()].some((f) => f.name === d.engine.status().file)) return false;
    return ![...devices.map((x) => S(x).clock), ...live].some((c) => (c[m[1]] ?? 0) >= seq);
  };
  let rounds = 0;
  for (let before = ''; rounds < 60; rounds++) {
    clock.now += INTERVAL + 1;
    for (const d of devices) await d.engine.sync().catch(() => {});
    for (const d of devices) assert.equal(waitingMismatch(d.backend.data.records), null, `seed ${seed}: waiting records`);
    const now = JSON.stringify([...files.keys()]); live = await snaps();
    if (now === before && clock.now > calm + 3600_000 && devices.every((d) => d.engine.status().state === 'synced' || lostForGood(d))) break;
    before = now;
  }
  const states = devices.map((d) => d.engine.status().state).join(', ');

  if (rounds >= 60 && TRACE) { for (const x of devices) console.log(x.engine.status(), x.backend.data.records.get('state')); console.log([...files.values()].map((f) => f.name)); }
  assert.ok(rounds < 60, `seed ${seed}: devices settle (${states})`);
  const dump = () => {
    const ids = new Map<string, string>(); const sh = (d: string) => d.slice(0, 4);
    const ck = (c: any) => Object.entries(c ?? {}).map(([d, n]) => sh(d) + ':' + n).sort().join(' ');
    for (const x of devices) { const q = S(x); console.log(sh(q.device), x.engine.status().state, x.engine.status().file ?? '', '| clock', ck(q.clock), '| wait', q.waiting.map((w: any) => sh(w.device) + w.seq).join(), '| debt', ck(q.debt), '| recs', Object.values(q.recs).map((r: any) => r.name.replace(/\.([^.]{4})[^.]*/, '.$1') + (r.clock ? '' : JSON.stringify(r))).join(' ')); }
    const all = new Set(devices.flatMap((x) => [...x.backend.data.notes.keys()]));
    for (const id of all) { const v = devices.map((x) => { const r = x.backend.data.notes.get(id); return r ? JSON.parse(r as string).title : 'NONE'; }); if (new Set(v).size > 1) console.log('  note', id.slice(0, 30), v.join(' | ')); }
    console.log([...files.values()].map((f) => f.name.replace(/\.([0-9a-f]{4})[0-9a-f]{20,}/, '.$1')).join(' ')); void ids;
    return Promise.all([...files.values()].filter((f) => /^[sr]/.test(f.name)).map(async (f) => console.log(f.name.slice(0, 12), ck(JSON.parse(new TextDecoder().decode(await inner.read(f.id))).clock))));
  };
  for (const [i, x] of devices.entries()) if (stored(x) !== stored(devices[0])) { if (TRACE) await dump(); assert.fail(`seed ${seed}: PRESENT differ ${i}`); }
  const fresh = await device(null);
  const many = files.size;
  for (let i = 0; i < 8; i++) { clock.now += 3600_000; await fresh.engine.sync(); for (const x of devices) await x.engine.sync(); }
  if (stored(fresh) !== stored(devices[0])) { devices.push(fresh); if (TRACE) await dump(); assert.fail(`seed ${seed}: NEWCOMER differs`); }
  assert.ok(files.size <= many + 1, `seed ${seed}: IDLE writes ${files.size - many}`);
  live = await snaps(); for (const x of devices) assert.ok(x.engine.status().state === 'synced' || lostForGood(x), `seed ${seed}: late state ${x.engine.status().state}`);

  for (const d of [...devices, fresh]) assert.equal(stored(d), stored(devices[0]), `seed ${seed}: every device and a new one hold the same notes`);
}

test('recovery: whatever is deleted when, and however the listing lags, every device and a new one end with every note', async () => {
  const seeds = Number(process.env.RECOVERY_SEEDS ?? 40);
  const first = Number(process.env.RECOVERY_FIRST ?? 1);
  const failures: string[] = [];
  // Seeds that once failed (a device that joined from a snapshot whose packets had gone) run always.
  const known = process.env.RECOVERY_FIRST ? [] : [101049, 200338, 300038, 300182, 300711, 301243, 401327, 165, 1017];
  for (const seed of [...known, ...Array.from({ length: seeds }, (_, i) => first + i)]) {
    try {
      await run(seed, Number(process.env.RECOVERY_STEPS ?? 120));
    } catch (e) {
      if (!process.env.RECOVERY_REPORT) throw e;
      failures.push((e as Error).message.split('\n')[0]);
    }
  }
  assert.deepEqual(failures, []);
});
