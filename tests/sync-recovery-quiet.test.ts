// Recovery with makers that fall silent: they write only in the first phase; real engines run on their own
// timers, never sync(). Q_SEEDS and Q_FIRST choose the seeds; Q_DEL, Q_CUT, Q_LAG, Q_WF and Q_EXP the faults.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { memoryBackend, openStoreWith, type Note, type Store } from '../src/core';
import { SyncEngine } from '../src/sync/engine';
import { Replica, encodePacket, encodeSnapshot, type Packet } from '../src/sync/merge';
import { CloudError, memoryProvider, type CloudFile, type CloudProvider } from '../src/sync/provider';
import { notes as seedNotes } from './sync-seed';
import { waitingMismatch } from './support/waiting';
const E = (n: string, d: number) => Number(process.env[n] ?? d);
const DEL = E('Q_DEL', 0), CUT = E('Q_CUT', 0), LAGP = E('Q_LAG', 0), WF = E('Q_WF', 0.02), EXP = E('Q_EXP', 0.02), TRACE = !!process.env.Q_TRACE;
const MIN = 60_000, H = 60 * MIN;
function rng(seed: number) { let x = seed >>> 0 || 1; return () => ((x = (Math.imul(x ^ (x >>> 15), 0x2c1b3c6d) + 0x9e3779b9) >>> 0) / 2 ** 32); }
const plain = (id: string, title = id): Note => ({ ...seedNotes(1).weekly, id, title, parentId: null });
const imm = () => new Promise<void>((r) => setImmediate(r));
type T = { at: number; fn: () => void };
type Dev = { name: string; backend: ReturnType<typeof memoryBackend>; store: Store; engine: SyncEngine; timers: Set<T>; open: boolean; bad: number; mode: number };
const stat = { late: 0, sLate: 0, gap: 0, taken: 0 };

async function run(seed: number) {
  const rnd = rng(seed), idr = rng(seed * 7919 + 13);
  const hex = () => Math.floor(idr() * 65536).toString(16).padStart(4, '0');
  Object.defineProperty(globalThis.crypto, 'randomUUID', { configurable: true, value: () => `${hex()}${hex()}-${hex()}-4${hex().slice(1)}-a${hex().slice(1)}-${hex()}${hex()}${hex()}` });
  const pick = <X>(xs: X[]) => xs[Math.floor(rnd() * xs.length)];
  const clock = { now: 1e12 };
  let calls = 0, faults = true;
  const inner = memoryProvider({ pageSize: pick([3, 7, 100]) });
  const files = new Map<string, CloudFile>(), gone = new Map<string, CloudFile>();
  const shownFrom = new Map<string, number>(), ghosts = new Map<string, number>();
  const badUntil = new Map<string, number>();
  const log: string[] = [];
  const t0 = clock.now, L = (s: string) => { if (TRACE) log.push(`${((clock.now - t0) / MIN).toFixed(1)} ${s}`); };
  const create = async (name: string, data: Uint8Array) => {
    const f = await inner.create(name, data); files.set(f.id, f); gone.set(f.id, f);
    if (faults && rnd() < 0.35) badUntil.set(f.id, clock.now + pick([5 * MIN, 30 * MIN, 2 * H, 1e15]));
    if (faults && rnd() < LAGP) shownFrom.set(f.id, clock.now + rnd() * 30 * MIN);
    L('create ' + name.slice(0, 9) + ' ' + f.id.slice(-3)); return f;
  };
  const remove = async (id: string) => { if (!files.has(id)) return; L('remove ' + id.slice(-3)); files.delete(id); await inner.remove(id); if (rnd() < LAGP) ghosts.set(id, clock.now + rnd() * 30 * MIN); };
  const isList = (c: string | null) => c === null || (JSON.parse(c) as string[])[0] === 'list';
  const providerFor = (d: () => Dev): CloudProvider => ({
    async changes(cursor, s) {
      calls++; await imm();
      if (faults && rnd() < 0.03) throw new CloudError('offline', 'x');
      if (faults && cursor && !isList(cursor) && rnd() < EXP) throw new CloudError('cursor', 'x');
      const page = await inner.changes(cursor, s);
      if (!isList(cursor)) return page;
      const extra = cursor === null ? [...ghosts].filter(([, u]) => u > clock.now).map(([id]) => gone.get(id)!) : [];
      return { ...page, files: [...page.files.filter((f) => (shownFrom.get(f.id) ?? 0) <= clock.now), ...extra] };
    },
    async read(id, s) {
      calls++; await imm();
      const n = gone.get(id)?.name.slice(0, 7);
      if (faults) {
        if (d().bad > clock.now) { clock.now += pick([20, 1000, 20_000]); L(`${d().name} read ${n} ${id.slice(-3)} BADLINE`); throw new CloudError('offline', 'slow'); }
        if ((badUntil.get(id) ?? 0) > clock.now) { clock.now += pick([20, 1000, 20_000]); L(`${d().name} read ${n} ${id.slice(-3)} TIMEOUT`); throw new CloudError('offline', 'timeout'); }
        if (rnd() < 0.08) { L(`${d().name} read ${n} once`); throw new CloudError(rnd() < 0.8 ? 'offline' : 'other', 'once'); }
        if (rnd() < 0.01) throw new CloudError('rate', 'slow', pick([1, 60]));
      }
      const got = await inner.read(id, s);
      if (faults && rnd() < CUT) return got.slice(0, Math.floor(rnd() * got.length));
      L(`${d().name} read ${n} ${id.slice(-3)} ok`);
      return got;
    },
    async create(name, data, s) {
      calls++; await imm();
      if (faults && rnd() < 0.05) throw new CloudError('offline', 'x');
      const f = await create(name, data);
      if (faults && rnd() < 0.05) throw new CloudError('offline', 'lost answer');
      return f;
    },
    remove: (id, s) => inner.remove(id, s),
  });
  const engineFor = (d: Dev) => {
    d.timers.clear();
    return new SyncEngine({ backend: d.backend, provider: providerFor(() => d), account: 'google:1', locks: null, random: rnd, editDelay: 3000, interval: 10 * MIN,
      snapshotEvery: pick([2, 6, 200]), quiet: 60_000, now: () => clock.now,
      setTimer: (fn: () => void, ms: number) => { const t = { at: clock.now + ms, fn }; d.timers.add(t); return t; }, clearTimer: (t: any) => void d.timers.delete(t),
      pause: () => new Promise<void>((resolve) => setImmediate(resolve)) } as any);
  };
  const settle = async (p?: Promise<unknown>) => {
    let over = !p; p?.then(() => (over = true), () => (over = true));
    for (let quiet = 0, last = calls, n = 0; quiet < 5 || !over; n++) { await imm(); if (calls !== last || !over) quiet = 0; else quiet++; last = calls; if (n > 50000) throw new Error('HANG'); }
  };
  const devs: Dev[] = [];
  let fires = 0;
  const pass = async (ms: number) => {
    const end = clock.now + ms;
    for (;;) {
      let next: T | null = null, of: Dev | null = null;
      for (const d of devs) if (d.open) for (const t of d.timers) if (!next || t.at < next.at) [next, of] = [t, d];
      if (!next || next.at > end) break;
      clock.now = Math.max(clock.now, next.at); of!.timers.delete(next); next.fn(); fires++; await settle();
    }
    clock.now = Math.max(clock.now, end);
  };
  const start = async (name: string, note: boolean) => {
    const backend = memoryBackend(); const w = backend.commitSync.bind(backend);
    backend.commitSync = async (x) => { if (faults && rnd() < WF) throw new Error('disk'); return w(x); };
    const store = await openStoreWith({ notes: note ? { [name]: plain(name) } : {}, selectedId: null, expanded: [] }, backend, { saveDelay: 1e9 });
    await store.flush();
    const d: Dev = { name, backend, store, engine: null as any, timers: new Set(), open: true, bad: faults && rnd() < 0.6 ? clock.now + pick([2 * MIN, 20 * MIN, 2 * H]) : 0, mode: 0 };
    d.engine = engineFor(d); devs.push(d); L('join ' + name + (d.bad ? ' badline' : ''));
    for (let i = 0; i < 20 && !backend.data.records.has('state'); i++) { await settle(d.engine.connect().catch(() => {})); if (!backend.data.records.has('state')) clock.now += pick([2000, 30_000]); }
    if (!backend.data.records.has('state')) { devs.pop(); }
    return d;
  };
  const S = (d: Dev) => JSON.parse(d.backend.data.records.get('state')!);
  const names = (d: Dev) => [...d.backend.data.notes].map(([id, r]) => id.replace(/copy.*/, 'copy') + '=' + (JSON.parse(r as string) as Note).title).sort();
  // Makers: bare replicas, gone for good after phase 1.
  const makers = ['X', 'Y', 'Z', 'W'].slice(0, 1 + Math.floor(rnd() * 4)).map((n) => Replica.create(n));
  const packets: Packet[] = [], held = new Map<Replica, Set<Packet>>(makers.map((m) => [m, new Set()]));
  let v = 0;
  const makerStep = async () => {
    const m = pick(makers), r = rnd();
    if (r < 0.55) {
      const id = rnd() < 0.6 ? `n${v}` : `n${Math.floor(rnd() * (v + 1))}`;
      const p = m.commit({ [id]: plain(id, 't' + v++) }).packet; if (!p) return;
      packets.push(p); held.get(m)!.add(p);
      const put = () => create(`p.${p.device}.${p.seq}.json`, new TextEncoder().encode(encodePacket(p))); await put(); if (rnd() < 0.15) await put();
    } else if (r < 0.75) {
      const take = packets.filter((p) => !held.get(m)!.has(p) && rnd() < 0.8); take.forEach((p) => held.get(m)!.add(p));
      const made = m.receive(take).packet; if (made) { packets.push(made); held.get(m)!.add(made); await create(`p.${made.device}.${made.seq}.json`, new TextEncoder().encode(encodePacket(made))); }
    } else {
      const s = m.snapshot(); const tot = Object.values(s.clock).reduce((a, b) => a + b, 0); if (!tot) return;
      const k = rnd() < 0.85 ? 's' : 'r'; const put = () => create(`${k}.${tot}.${m.device}.json`, new TextEncoder().encode(encodeSnapshot(s))); await put(); if (rnd() < 0.25) await put();
    }
  };
  const chaos = async () => {
    const d = devs.length ? pick(devs) : null, r = rnd();
    if (!d) return;
    if (r < 0.12) { d.bad = clock.now + pick([2 * MIN, 30 * MIN, 2 * H]); L(d.name + ' badline'); }
    else if (r < 0.24) { if (d.open) { d.engine.stop(); await settle(); d.timers.clear(); d.open = false; L(d.name + ' closed'); } else { d.engine = engineFor(d); d.open = true; d.engine.start(); L(d.name + ' open'); await settle(); } }
    else if (r < 0.3 && d.open) { d.engine.wake(); await settle(); }
    else if (r < 0.36 && d.open) { const t = [...d.timers][0]; if (t) { d.timers.delete(t); t.fn(); for (let i = Math.floor(rnd() * 20); i > 0; i--) await imm(); } d.engine.stop(); await settle(); d.engine = engineFor(d); d.engine.start(); await settle(); }
    else if (DEL && r >= 0.36 && r < 0.36 + DEL) { const all = rnd() < 0.2; for (const id of [...files.keys()]) if (all || rnd() < 0.25) await remove(id); }
  };
  for (let i = 0, n = 4 + Math.floor(rnd() * 14); i < n; i++) {
    await makerStep();
    if (devs.length < 2 && rnd() < 0.15) await start('ab'[devs.length], rnd() < 0.5);
    if (rnd() < 0.3) await pass(pick([5000, MIN, 11 * MIN, H + MIN]));
    if (rnd() < 0.2) await chaos();
  }
  if (E('Q_LATEJOIN', 1) && rnd() < 0.7 && devs.length < 3) {
    // Joins on a bad line, open a while, closed for hours, open again.
    const d = await start('c', rnd() < 0.5);
    if (devs.includes(d)) { d.bad = clock.now + pick([2 * MIN, 30 * MIN, 2 * H]); await pass(pick([MIN, 5 * MIN, 20 * MIN]));
      if (rnd() < 0.5) await makerStep();
      if (rnd() < 0.7) { d.engine.stop(); await settle(); d.timers.clear(); d.open = false; await pass(pick([10 * MIN, H, 3 * H])); d.engine = engineFor(d); d.open = true; d.engine.start(); await settle(); } }
  }
  while (devs.length < 1) await start('a', rnd() < 0.5);
  L('--- makers silent');
  // Phase 2: nobody writes; faults go on.
  const complete = (d: Dev) => { const c = S(d).clock; return packets.every((p) => (c[p.device] ?? 0) >= p.seq); };
  const falseSync = (at: string) => { if (DEL || LAGP || EXP) return; for (const d of devs) if (d.open && d.engine.status().state === 'synced' && !complete(d)) assert.fail(`seed ${seed}: FALSE SYNCED ${at} ${d.name}`); };
  await pass(21 * MIN); falseSync('p2');
  for (let i = 0, n = Math.floor(rnd() * 16); i < n; i++) { await pass(pick([5000, MIN, 11 * MIN, H + MIN])); if (rnd() < 0.5) await chaos(); }
  for (const d of devs) if (!d.open) { d.engine = engineFor(d); d.open = true; d.engine.start(); await settle(); }
  await pass(11 * MIN); falseSync('p2 end');
  if (E('Q_HOLD', 0)) { // files that never read stay so
    for (const [id, u] of badUntil) if (u < 1e15) badUntil.delete(id);
  }
  L('--- faults over');
  for (const d of devs) for (const f of Object.values(S(d).files) as any[]) if (f.late) stat.late++;
  for (const d of devs) for (const [n, f] of Object.entries(S(d).files) as any) if (/^s/.test(n)) stat.sLate++;
  faults = false; ghosts.clear(); shownFrom.clear();
  const fail = async (why: string) => { if (TRACE) { console.log(log.join('\n')); for (const d of devs) console.log(d.name, d.engine.status(), JSON.stringify({ ...S(d), waiting: S(d).waiting.map((p: any) => p.device + p.seq) }), names(d).join(' ')); console.log([...files.values()].map((f) => f.name.slice(0, 9)).join(' ')); } assert.fail(`seed ${seed}: ${why}`); };
  const before = files.size, f0 = fires;
  for (let h = 0; h < 30; h++) { await pass(H); if (!DEL && h >= 1) for (const d of devs) if (d.engine.status().state === 'synced' && !complete(d)) await fail(`FALSE SYNCED after faults ${d.name} h${h}`); }
  const per = (fires - f0) / 30 / devs.length; if (per > 30) await fail(`BUSY ${per} exchanges an hour`);
  if (!DEL) for (const d of devs) { if (d.engine.status().state !== 'synced') await fail(`STATE ${d.engine.status().state} ${d.engine.status().file}`); if (!complete(d)) await fail('INCOMPLETE ' + d.name); }
  else for (const d of devs) {
    // What a live packet or recovery snapshot gives is here: closure from this device's clock.
    const c = S(d).clock;
    for (const f of files.values()) { const m = /^p\.(.+)\.(\d+)\.json$/.exec(f.name); if (m && Number(m[2]) === (c[m[1]] ?? 0) + 1 && !S(d).waiting.some((p: any) => p.device === m[1] && p.seq === Number(m[2]))) await fail(`UNREAD ${f.name}`); if (/^r/.test(f.name)) { const sc = JSON.parse(new TextDecoder().decode(await inner.read(f.id))).clock; for (const k in sc) if ((c[k] ?? 0) < sc[k]) await fail(`UNTAKEN ${f.name}`); } }
    if (!['synced', 'damaged'].includes(d.engine.status().state)) await fail(`STATE ${d.engine.status().state}`);
    if (d.engine.status().state === 'damaged') { const m = /^p\.(.+?)\.(\d+)(?:\.more)?\.json$/.exec(d.engine.status().file ?? ''); if (!m || [...files.values()].some((f) => f.name === d.engine.status().file) || devs.some((x) => (S(x).clock[m[1]] ?? 0) >= Number(m[2]))) await fail('DAMAGED ' + d.engine.status().file); }
  }
  for (const d of devs) { const odd = waitingMismatch(d.backend.data.records); if (odd) await fail(`RECORDS ${d.name} ${odd}`); }
  const same = async (w: string) => { for (const d of devs) if (names(d).join() !== names(devs[0]).join()) await fail(`${w} differ ${d.name}`); };
  await same('PRESENT'); 
  if (files.size - before > 6 * devs.length + 4) await fail(`WRITES ${files.size - before}`);
  await start('q', false); await pass(8 * H); await same('NEWCOMER');
  const n = files.size; await pass(24 * H); if (files.size > n + 1) await fail(`IDLE ${files.size - n}`); await same('END');
  for (const d of devs) { d.engine.stop(); }
  await settle();
}
test('quiet makers', async () => {
  const bad: string[] = [];
  for (let s = E('Q_FIRST', 1), n = E('Q_SEEDS', 20); n > 0; n--, s++) { try { await run(s); } catch (e) { bad.push((e as Error).message.split('\n')[0]); } }
  if (bad.length) console.log(bad.slice(0, 15).join('\n'));
  assert.equal(bad.length, 0);
});
