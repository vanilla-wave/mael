// Round 6c of review: a new copy of a deferred snapshot arrives as the original goes.
// Round 6b of review, Neon: late reads on the check listing, a clock ahead, copies of a snapshot.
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
  const makeDevice = async (notes: Record<string, Note> = {}, opts: { quiet?: number; snapshotEvery?: number } = {}) => {
    const backend = memoryBackend();
    const store = await openStoreWith({ notes, selectedId: null, expanded: [] }, backend, { saveDelay: 1e9 });
    await store.flush();
    const engine = new SyncEngine({
      backend, provider, account: 'google:1', locks: null,
      now: () => clock.now, quiet: opts.quiet ?? 0,
      snapshotEvery: opts.snapshotEvery ?? 200,
      setTimer: () => ({}), clearTimer: () => {},
    });
    return { backend, store, engine };
  };
  const titles = (d: Awaited<ReturnType<typeof makeDevice>>) =>
    [...d.backend.data.notes.values()].map((r) => (JSON.parse(r as string) as Note).title).sort();
  const putPacket = (p: Packet) => provider.create(`p.${p.device}.${p.seq}.json`, new TextEncoder().encode(encodePacket(p)));
  const putSnapshot = (r: Replica, prefix: 's' | 'r' = 's') => {
    const snap = r.snapshot();
    const total = Object.values(snap.clock).reduce((a, b) => a + b, 0);
    return provider.create(`${prefix}.${total}.${r.device}.json`, new TextEncoder().encode(encodeSnapshot(snap)));
  };
  return { inner, provider, clock, files, makeDevice, titles, putPacket, putSnapshot };
}

test('a new copy of a snapshot joining could not read is read when the feed removes the original', async () => {
  const { provider, makeDevice, files, clock, titles } = makeEnv(1);
  const owner = await makeDevice({ x: plain('x') }, { snapshotEvery: 1 });
  await owner.engine.connect();
  const old = [...files.values()].find(f => f.name.startsWith('s.'))!;
  const packet = [...files.values()].find(f => f.name.startsWith('p.'))!;
  const read = provider.read, snapshot = await read(old.id);
  const duplicate = async () => provider.create(old.name, snapshot);
  const d = await makeDevice();
  // The packet was read by another device before being lost.
  const peer = await makeDevice();
  provider.read = async (id, s) => {
    if (id === old.id) throw new CloudError('offline', 'timeout');
    return read(id, s);
  };
  await peer.engine.connect();
  assert.deepEqual(titles(peer), ['x']);
  owner.engine.stop();
  peer.engine.stop();
  await provider.remove(packet.id);
  await d.engine.connect();
  const afterJoin = JSON.parse(d.backend.data.records.get('state')!);
  assert.deepEqual(afterJoin.files[old.name].ids,[old.id]);
  const replacement = await duplicate();
  await provider.remove(old.id);
  const tried = new Set<string>();
  provider.read = async (id, s) => { tried.add(id); return read(id,s); };
  for (let i=0; i<48 * 6; i++) { clock.now += 600_000; await d.engine.sync(); }
  const attempted = tried.has(replacement.id);
  const preview = await (await makeDevice()).engine.preview();
  assert.deepEqual(titles(d), ['x']);
});
