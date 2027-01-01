// Recovery after lost cloud files, as a property over real engines: files deleted at any moment (also in the
// middle of a pull), a listing that lags in both directions, failed and cut requests, expired cursors,
// restarts and devices away. Once all is quiet, every device here and a new one hold every note any device
// here holds. No device leaves for good and none writes housekeeping snapshots, so the accepted limit (a
// note only an ordinary snapshot of a device gone for good holds) never applies.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { memoryBackend, openStoreWith, type Note, type Store } from '../src/core';
import { SyncEngine } from '../src/sync/engine';
import { CloudError, memoryProvider, type CloudFile, type CloudProvider } from '../src/sync/provider';
import { notes as seedNotes } from './sync-seed';

const INTERVAL = 600_000;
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
  const pick = <T>(xs: T[]) => xs[Math.floor(rnd() * xs.length)];
  const clock = { now: 1e12 };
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
      if (maybe(0.05)) throw new CloudError('offline', 'No network');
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
    snapshotEvery: 1e9, quiet, now: () => clock.now, setTimer: () => ({}), clearTimer: () => {},
  });
  const device = async (id: string | null): Promise<Device> => {
    const backend = memoryBackend();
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

  const devices = [await device('a'), await device('b'), await device('c')];
  let made = 0;
  for (let step = 0; step < steps; step++) {
    const roll = rnd();
    const d = pick(devices);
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
  let rounds = 0;
  for (let before = ''; rounds < 40; rounds++) {
    clock.now += INTERVAL + 1;
    for (const d of devices) await d.engine.sync().catch(() => {});
    const now = JSON.stringify([...files.keys()]);
    if (now === before && clock.now > calm + 3600_000 && devices.every((d) => d.engine.status().state === 'synced')) break;
    before = now;
  }
  const states = devices.map((d) => d.engine.status().state).join(', ');

  assert.ok(rounds < 40, `seed ${seed}: devices settle (${states})`);
  const fresh = await device(null);

  for (const d of [...devices, fresh]) assert.equal(stored(d), stored(devices[0]), `seed ${seed}: every device and a new one hold the same notes`);
}

test('recovery: whatever is deleted when, and however the listing lags, every device and a new one end with every note', async () => {
  const seeds = Number(process.env.RECOVERY_SEEDS ?? 40);
  const first = Number(process.env.RECOVERY_FIRST ?? 1);
  const failures: string[] = [];
  for (let seed = first; seed < first + seeds; seed++) {
    try {
      await run(seed, Number(process.env.RECOVERY_STEPS ?? 120));
    } catch (e) {
      if (!process.env.RECOVERY_REPORT) throw e;
      failures.push((e as Error).message.split('\n')[0]);
    }
  }
  assert.deepEqual(failures, []);
});
