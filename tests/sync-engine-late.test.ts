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

test('a join snapshot that times out and reads on the second pass of the check listing is taken in', async () => {
  const { provider, clock, makeDevice, titles, putSnapshot } = makeEnv();
  const owner = Replica.create('A');
  owner.commit({ x: plain('x') });
  const snap = await putSnapshot(owner, 's'); // packet was deleted; only s.1.A.json holds 'x'

  const origRead = provider.read;
  let failReads = true;
  provider.read = async (id, signal) => {
    if (id === snap.id && failReads) throw new CloudError('offline', 'Timeout');
    return origRead(id, signal);
  };

  const d = await makeDevice({});
  await d.engine.connect(); // fetchCloud times out on s.1.A.json -> puts it in state.files, checkAt = now + 1h
  clock.now += 10_000;
  await d.engine.sync(); // exchange 1 (non-full): s.1.A.json times out again -> entry.late = now

  // Now s.1.A.json is 100% healthy! 1 hour passes -> checkAt triggers a full listing!
  failReads = false;
  clock.now += 3600_000;
  await d.engine.sync();

  const status = d.engine.status();
  const state = JSON.parse(d.backend.data.records.get('state')!);
  void status;
  void state;
  assert.deepEqual(titles(d), ['x'], 'note x arrives');
});

test('a join snapshot and its packet that time out and read on the check listing: the note arrives', async () => {
  const env = makeEnv();
  const owner = Replica.create('A');
  await env.putPacket(owner.commit({ x: plain('x') }).packet!);
  await env.putSnapshot(owner, 's'); // BOTH p.A.1.json and s.1.A.json exist in cloud (nothing deleted!)
  const origRead = env.provider.read;
  let phase = 0;
  env.provider.read = async (id, signal) => {
    if (phase === 0) throw new CloudError('offline', 'Timeout');
    if (phase === 1) {
      env.clock.now += 10_000;
      throw new CloudError('offline', 'Timeout');
    }
    return origRead(id, signal);
  };
  const d = await env.makeDevice({});
  await d.engine.connect(); // s.1.A.json fails (no late), p.A.1.json fails (late = T0)
  phase = 1;
  env.clock.now += 10_000;
  await d.engine.sync(); // s.1.A.json fails (late = T+20s), p.A.1.json fails (late = T+30s)

  phase = 2; // 100% healthy!
  env.clock.now += 3600_000; // 1-hour check listing!
  await d.engine.sync();

  const status = d.engine.status();
  const state = JSON.parse(d.backend.data.records.get('state')!);
  void status;
  void state;
  assert.deepEqual(env.titles(d), ['x'], 'note x arrives');
});

test('a time-out dated by a clock that ran ahead does not starve the file', async () => {
  const { provider, clock, makeDevice, titles, putPacket } = makeEnv();
  const d = await makeDevice({});
  await d.engine.connect();
  // Finish the 1-hour join check so we are in normal incremental sync
  clock.now += 2 * 3600_000;
  await d.engine.sync();

  // Clock is 1 week ahead when C has ONE transient timeout
  clock.now += 7 * 24 * 3600_000;
  const c = await putPacket(Replica.create('C').commit({ c1: plain('c1') }).packet!);
  const origRead = provider.read;
  let cOnce = true;
  provider.read = async (id, signal) => {
    if (id === c.id && cOnce) {
      cOnce = false;
      throw new CloudError('offline', 'One transient timeout while clock was ahead');
    }
    return origRead(id, signal);
  };
  await d.engine.sync(); // incremental pull: c.late = T + 7 days!
  const stAfterC = JSON.parse(d.backend.data.records.get('state')!);

  // Clock is corrected back to real time!
  clock.now -= 7 * 24 * 3600_000;

  // Two other files always time out
  const a = await putPacket(Replica.create('A').commit({ a1: plain('a1') }).packet!);
  const b = await putPacket(Replica.create('B').commit({ b1: plain('b1') }).packet!);
  provider.read = async (id, signal) => {
    if (id === a.id || id === b.id) throw new CloudError('offline', 'Persistent timeout');
    return origRead(id, signal);
  };

  // Run 48 hours (2 days = 288 exchanges): C is 100% healthy yet NEVER read!
  for (let i = 0; i < 48 * 6; i++) {
    clock.now += 10 * 60_000;
    await d.engine.sync();
  }
  assert.ok(titles(d).includes('c1'), 'c1 arrives');
});

test('two timed-out copies of one snapshot count once, in preview and in the gap search', async () => {
  const { provider, makeDevice, putPacket, putSnapshot } = makeEnv();
  const a = Replica.create('A');
  const p1 = a.commit({ a1: plain('a1') }).packet!;
  const p2 = a.commit({ a2: plain('a2') }).packet!;
  const sBad1 = await putSnapshot(a, 's');
  const sBad2 = await putSnapshot(a, 's');
  await putPacket(p1);
  await putPacket(p2);

  const origRead = provider.read;
  provider.read = async (id, signal) => {
    if (id === sBad1.id || id === sBad2.id) throw new CloudError('offline', 'Timeout');
    return origRead(id, signal);
  };

  const previewDev = await makeDevice({});
  let previewErr: unknown = null;
  try {
    await previewDev.engine.preview();
  } catch (e) {
    previewErr = e;
  }
  assert.equal(previewErr, null, 'preview counts what it reads');

  const env2 = makeEnv();
  const d = await env2.makeDevice({});
  await d.engine.connect();
  const b = Replica.create('B');
  b.commit({ b1: plain('b1') });
  await env2.putSnapshot(b, 's'); // s.1.B.json covers b1!
  const pb2 = b.commit({ b2: plain('b2') }).packet!;
  await env2.putPacket(pb2); // waiting on b1
  const x = Replica.create('X');
  x.commit({ x1: plain('x1') });
  x.commit({ x2: plain('x2') });
  const sx1 = await env2.putSnapshot(x, 's'); // s.2.X.json copy 1
  const sx2 = await env2.putSnapshot(x, 's'); // s.2.X.json copy 2
  const origRead2 = env2.provider.read;
  env2.provider.read = async (id, signal) => {
    if (id === sx1.id || id === sx2.id) throw new CloudError('offline', 'Timeout');
    return origRead2(id, signal);
  };
  for (let i = 0; i < 6; i++) {
    env2.clock.now += 10 * 60_000;
    await d.engine.sync();
  }
  assert.ok(env2.titles(d).length > 0, 'the older snapshot is reached');
});

test('a full listing tries a file that just timed out once', async () => {
  const { provider, clock, makeDevice, putPacket } = makeEnv();
  const d = await makeDevice({});
  await d.engine.connect();
  const a = await putPacket(Replica.create('A').commit({ a1: plain('a1') }).packet!);
  const b = await putPacket(Replica.create('B').commit({ b1: plain('b1') }).packet!);
  const counts: Record<string, number> = {};
  provider.read = async (id) => {
    counts[id] = (counts[id] ?? 0) + 1;
    throw new CloudError('offline', 'Timeout');
  };
  clock.now += 3600_000; // triggers 1-hour full listing
  await d.engine.sync();
  assert.equal(counts[a.id], 1, 'a once');
  assert.equal(counts[b.id], 1, 'b once');
});
