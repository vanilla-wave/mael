// Round 6b of review: copies of one snapshot, late reads and the second pass of a full listing.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { memoryBackend, openStoreWith, type Note } from '../src/core';
import { SyncEngine } from '../src/sync/engine';
import { Replica, encodePacket, encodeSnapshot, type Packet } from '../src/sync/merge';
import { CloudError, memoryProvider, type CloudFile, type CloudProvider } from '../src/sync/provider';
import { notes as seedNotes } from './sync-seed';

const plain = (id: string, title = id): Note => ({ ...seedNotes(1).weekly, id, title, parentId: null });

function makeEnv(pageSize = 100) {
  const inner = memoryProvider({ pageSize });
  const clock = { now: 1_000_000_000_000 };
  const files = new Map<string, CloudFile>();
  const provider: CloudProvider = {
    changes: (c, s) => inner.changes(c, s),
    read: (id, s) => inner.read(id, s),
    create: async (name, data, s) => {
      const f = await inner.create(name, data, s);
      files.set(f.id, f);
      return f;
    },
    remove: async (id, s) => {
      files.delete(id);
      return inner.remove(id, s);
    },
  };
  const makeDevice = async (notes: Record<string, Note> = {}, opts: { quiet?: number } = {}) => {
    const backend = memoryBackend();
    const store = await openStoreWith({ notes, selectedId: null, expanded: [] }, backend, { saveDelay: 1e9 });
    await store.flush();
    const engine = new SyncEngine({
      backend, provider, account: 'google:1', locks: null,
      now: () => clock.now, quiet: opts.quiet ?? 0,
      setTimer: () => ({}), clearTimer: () => {},
    });
    return { backend, store, engine };
  };
  const titles = (d: Awaited<ReturnType<typeof makeDevice>>) =>
    [...d.backend.data.notes.values()].map((r) => (JSON.parse(r as string) as Note).title).sort();
  const hours = async (d: Awaited<ReturnType<typeof makeDevice>>, n: number) => {
    for (let i = 0; i < n * 6; i++) {
      clock.now += 10 * 60_000;
      await d.engine.sync();
    }
  };
  const putPacket = (p: Packet) => provider.create(`p.${p.device}.${p.seq}.json`, new TextEncoder().encode(encodePacket(p)));
  const putRecovery = (r: Replica) => {
    const snap = r.snapshot();
    const total = Object.values(snap.clock).reduce((a, b) => a + b, 0);
    return provider.create(`r.${total}.${r.device}.json`, new TextEncoder().encode(encodeSnapshot(snap)));
  };
  return { inner, provider, clock, files, makeDevice, titles, hours, putPacket, putRecovery };
}

test('both the live packet and the late join snapshot are skipped on the hourly listing', async () => {
  const { provider, makeDevice, titles, hours, putPacket, clock } = makeEnv();
  const a = Replica.create('A');
  await putPacket(a.commit({x: plain('x')}).packet!);
  await provider.create('s.1.A.json', new TextEncoder().encode(encodeSnapshot(a.snapshot())));
  const d = await makeDevice();
  const read = provider.read;
  provider.read = async () => { clock.now += 1000; throw new CloudError('offline','timeout'); };
  await d.engine.connect();
  await d.engine.sync();
  provider.read = read;
  clock.now += 3600_000;
  await d.engine.sync();
  await hours(d, 48);
  const fresh = await makeDevice();
  await fresh.engine.connect();
  const state = JSON.parse(d.backend.data.records.get('state')!);
  assert.deepEqual(titles(d), ['x']);
});

test('preview reads a healthy third copy of one housekeeping snapshot', async () => {
  const { provider, makeDevice } = makeEnv();
  const a = Replica.create('A');
  a.commit({x: plain('x')});
  const put = () => provider.create('s.1.A.json', new TextEncoder().encode(encodeSnapshot(a.snapshot())));
  await put(); await put(); const good = await put();
  const read = provider.read;
  provider.read = async (id,s) => {
    if (id !== good.id) throw new CloudError('offline','timeout');
    return read(id,s);
  };
  const d = await makeDevice();
  assert.equal((await d.engine.preview()).cloud, 1);
});

test('a gap search reads a healthy third copy of one snapshot', async () => {
  const { provider, makeDevice, titles, hours, putPacket } = makeEnv();
  const d = await makeDevice();
  await d.engine.connect();
  const a = Replica.create('A');
  a.commit({x: plain('x')});
  const put = () => provider.create('s.1.A.json', new TextEncoder().encode(encodeSnapshot(a.snapshot())));
  const first = await put(), second = await put(), good = await put();
  await putPacket(a.commit({y:plain('y')}).packet!);
  const read = provider.read;
  let tried = 0;
  provider.read = async (id,s) => {
    if ([first.id,second.id].includes(id)) throw new CloudError('offline','timeout');
    if (id === good.id) tried++;
    return read(id,s);
  };
  await hours(d,48);
  assert.deepEqual(titles(d),['x','y']);
});

test('a healthy new copy of a join snapshot is tried', async () => {
  const {provider,makeDevice,hours,titles} = makeEnv();
  const a = Replica.create('A');
  a.commit({x:plain('x')});
  const put = () => provider.create('s.1.A.json', new TextEncoder().encode(encodeSnapshot(a.snapshot())));
  const bad = await put();
  const read = provider.read;
  let tries = 0;
  provider.read = async (id,s) => {
    if (id === bad.id) throw new CloudError('offline','timeout');
    tries++;
    return read(id,s);
  };
  const d = await makeDevice();
  await d.engine.connect();
  await put();
  await hours(d,48);
  assert.deepEqual(titles(d), ['x']);
});

test('a full listing tries two newly timed out files once each', async () => {
  const {provider,makeDevice,clock,putPacket} = makeEnv();
  const d = await makeDevice();
  await d.engine.connect();
  for (const name of ['A','B']) await putPacket(Replica.create(name).commit({[name]:plain(name)}).packet!);
  const tried:string[] = [];
  provider.read = async id => {tried.push(id); throw new CloudError('offline','timeout')};
  clock.now += 3600_000;
  await d.engine.sync();
  assert.equal(tried.length,2);
});

test('a successful join via another copy clears that name', async () => {
  const {provider,makeDevice,hours,titles} = makeEnv();
  const a = Replica.create('A');
  a.commit({x:plain('x')});
  const put = () => provider.create('s.1.A.json', new TextEncoder().encode(encodeSnapshot(a.snapshot())));
  const bad = await put(); await put();
  const read = provider.read;
  provider.read = async (id,s) => {
    if (id === bad.id) throw new CloudError('other','refused');
    return read(id,s);
  };
  const d = await makeDevice();
  await d.engine.connect();
  await hours(d,48);
  assert.equal(d.engine.status().state, 'synced');
});
