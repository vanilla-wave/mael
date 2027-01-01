// Round 6 of review: timeouts, copies and clocks around the list of files still to read.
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

test('two files that always time out do not starve one that timed out once', async () => {
  const { provider, makeDevice, titles, hours, putPacket } = makeEnv();
  const d = await makeDevice({});
  await d.engine.connect();

  const a = Replica.create('A'), b = Replica.create('B'), c = Replica.create('C');
  const pa = await putPacket(a.commit({ a1: plain('a1') }).packet!);
  const pb = await putPacket(b.commit({ b1: plain('b1') }).packet!);
  const pc1 = await putPacket(c.commit({ c1: plain('c1') }).packet!);
  const pc2 = await putPacket(c.commit({ c2: plain('c2') }).packet!);

  const origRead = provider.read;
  let blip = true;
  provider.read = async (id, signal) => {
    if (id === pa.id || id === pb.id) throw new CloudError('offline', 'Timeout');
    if (id === pc2.id && blip) {
      blip = false;
      throw new CloudError('offline', 'Brief network blip');
    }
    return origRead(id, signal);
  };

  // Exchange 1: pa, pb fail offline (late=true, fail.down=true); pc1, pc2 not tried yet.
  await d.engine.sync();
  // Exchange 2: pc1 succeeds, pc2 hits one transient blip (late=true), pa hits offline (fail.down=true).
  await d.engine.sync();
  // Now pc2 is 100% healthy forever! Run 48 hours (288 exchanges):
  await hours(d, 48);
  assert.ok(titles(d).includes('c2'), 'c2 arrives');
});

test('two copies that time out do not hide a healthy third', async () => {
  const { provider, makeDevice, titles, hours, putRecovery } = makeEnv();
  const d = await makeDevice({});
  await d.engine.connect();

  const a = Replica.create('A');
  a.commit({ a1: plain('a1') });
  const r1 = await putRecovery(a);
  const r2 = await putRecovery(a);
  const r3 = await putRecovery(a); // 3rd copy of r.1.A.json is 100% healthy!

  const origRead = provider.read;
  provider.read = async (id, signal) => {
    if (id === r1.id || id === r2.id) throw new CloudError('offline', 'Timeout');
    return origRead(id, signal);
  };

  await hours(d, 48);
  assert.ok(titles(d).includes('a1'), 'the healthy copy is read');
});

test('a healthy copy added later beside one that times out is read', async () => {
  const { provider, makeDevice, titles, hours, putRecovery } = makeEnv();
  const d = await makeDevice({});
  await d.engine.connect();

  const x = Replica.create('X');
  x.commit({ x1: plain('x1') });
  x.commit({ x2: plain('x2') });
  const rx = await putRecovery(x); // r.2.X.json (ranks ahead of r.1.A.json)

  const a = Replica.create('A');
  a.commit({ a1: plain('a1') });
  const ra1 = await putRecovery(a); // r.1.A.json (bad copy)
  const ra2 = await putRecovery(a); // r.1.A.json (healthy copy)

  const origRead = provider.read;
  provider.read = async (id, signal) => {
    if (id === rx.id || id === ra1.id) throw new CloudError('offline', 'Timeout');
    return origRead(id, signal);
  };

  await hours(d, 48);
  assert.ok(titles(d).includes('a1'), 'the healthy copy is read');
});

test('a file made while joining lists is kept once, not twice', async () => {
  const { inner, provider, makeDevice } = makeEnv(1); // pageSize=1 so listing takes multiple pages
  const a = Replica.create('A'), b = Replica.create('B');
  await putPacketHelper(inner, a.commit({ a1: plain('a1') }).packet!);

  let createdMidList = false;
  let midId = '';
  const origChanges = provider.changes;
  provider.changes = async (cursor, signal) => {
    const page = await origChanges(cursor, signal);
    if (cursor === null && !createdMidList) {
      createdMidList = true;
      // Created mid-listing: appears in both list page 2 AND feed!
      const p2 = await putPacketHelper(inner, b.commit({ b1: plain('b1') }).packet!);
      midId = p2.id;
      await putPacketHelper(inner, b.commit({ b2: plain('b2') }).packet!);
    }
    return page;
  };
  const origRead = provider.read;
  let midReads = 0;
  provider.read = async (id, signal) => {
    if (id === midId) {
      midReads++;
      throw new CloudError('offline', 'Timeout');
    }
    return origRead(id, signal);
  };

  const d = await makeDevice({});
  await d.engine.connect();
  const state = JSON.parse(d.backend.data.records.get('state')!);
  assert.equal(state.files['p.B.1.json'].ids.length, 1, 'each id once');
  // One file that timed out once does not end the reading: p.B.2.json is read while joining.
  assert.ok(!('p.B.2.json' in state.files), 'p.B.2.json is read');
});

async function putPacketHelper(inner: CloudProvider, p: Packet) {
  return inner.create(`p.${p.device}.${p.seq}.json`, new TextEncoder().encode(encodePacket(p)));
}

test('a clock set back does not stretch the hour an unread own recovery snapshot holds off another', async () => {
  const { provider, clock, files, makeDevice, hours } = makeEnv();
  const a = await makeDevice({ a1: plain('a1') }, { quiet: 60_000 });
  await a.engine.connect();
  // Delete everything
  for (const id of [...files.keys()]) await provider.remove(id);
  // Clock is 1 week ahead when the loss and failed upload happen
  clock.now += 7 * 24 * 3600_000;
  await a.engine.sync();
  clock.now += 60_000;

  // Upload succeeds in cloud, answer is lost; read returns broken bytes (truncated)
  const origCreate = provider.create;
  const origRead = provider.read;
  let loseCreate = true;
  let brokenId = '';
  provider.create = async (name, data, signal) => {
    const f = await origCreate(name, data, signal);
    if (loseCreate && name.startsWith('r.')) {
      loseCreate = false;
      brokenId = f.id;
      throw new CloudError('offline', 'Answer lost');
    }
    return f;
  };
  provider.read = async (id, signal) => {
    if (id === brokenId) return (await origRead(id, signal)).slice(0, -5);
    return origRead(id, signal);
  };

  await a.engine.sync(); // writes r.1.A.json (answer lost)
  await a.engine.sync(); // sees r.1.A.json in feed with at = T + 7 days, reads as broken

  // Clock is corrected back to real time!
  clock.now -= 7 * 24 * 3600_000;
  const before = files.size;
  // Run 48 hours! Normally mine expires after 1 hour and writes a working r.1.A.json.
  await hours(a, 48);
  assert.ok(files.size > before, 'a recovery snapshot is written within 48 h');
});

test('a snapshot joining could not read is tried once a pass, not again by the gap search', async () => {
  const { provider, makeDevice, titles, hours, putPacket } = makeEnv();
  const a = Replica.create('A');
  const p1 = a.commit({ a1: plain('a1') }).packet!;
  await provider.create('s.1.A.json', new TextEncoder().encode(encodeSnapshot(a.snapshot())));
  const p2 = a.commit({ a2: plain('a2') }).packet!;
  const b = Replica.create('B');
  b.receive([p1, p2]); // b holds a1, a2 (total 2)
  const p3 = a.commit({ a3: plain('a3') }).packet!;
  const s3 = await provider.create('s.3.A.json', new TextEncoder().encode(encodeSnapshot(a.snapshot()))); // total 3, always times out
  const p4 = a.commit({ a4: plain('a4') }).packet!;
  await putPacket(p4); // waiting on a2/a3

  const origRead = provider.read;
  provider.read = async (id, signal) => {
    if (id === s3.id) throw new CloudError('offline', 'Timeout');
    return origRead(id, signal);
  };

  const c = await makeDevice({});
  await c.engine.connect(); // reads s.1.A.json (a1), puts s.3.A.json in state.files, p4 waits!
  // Later B comes online and writes a healthy housekeeping snapshot s.2.B.json (covers a1, a2)!
  await provider.create('s.2.B.json', new TextEncoder().encode(encodeSnapshot(b.snapshot())));
  // Run 48 hours of exchanges! Full listings run repeatedly for the gap, yet s.2.B.json is NEVER read!
  await hours(c, 48);
  assert.ok(titles(c).includes('a2'), 's.2.B.json is read');
});
