// Random histories of three devices (example pages kept, edited, purged and moved, pages that do not read,
// shared ids, moves, trash, purges, edits on both sides before and after joining): whatever the size of a
// portion, of the joining device or of the first one, every device ends with the same notes and copies as
// with one packet each. Without snapshots: where one falls, in packets, changes which copies the merge makes.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as lib0 from '../src/core';
import * as engine0 from '../src/sync/engine';
import * as provider0 from '../src/sync/provider';
import { notes as seedNotes } from './sync-seed';
const lib: any = { ...lib0, ...engine0, ...provider0 };
const rng = (seed: number) => { let s = seed >>> 0; return () => { s = (s + 0x6d2b79f5) >>> 0; let t = Math.imul(s ^ (s >>> 15), s | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; };

const B = (seedNotes as any)(1).weekly;
const mk = (id: string, title: string, parentId: string | null, text: string, x: any = {}) => ({ ...B, id, title, parentId, order: 0, deletedAt: null, blocks: [{ ...B.blocks[0], id: 'b-' + id, text }], ...x });
const SEED: any = {}; for (const i of [1, 2, 3, 4]) SEED['e' + i] = mk('e' + i, 'Пример ' + i, i === 4 ? 'e1' : null, 'образец ' + i);
const EARLIER: any = { e1: [{ title: 'Старый 1', blocks: [{ ...B.blocks[0], id: 'b-e1', text: 'старый 1' }] }], e2: [{ title: 'Старый 2', blocks: SEED.e2.blocks }] };
const IDS = ['a', 'b', 'c', 'd', 'f', 'g', 'h', 'k', 'm', 'n', 'p', 'q', 'r', 's', 't', 'z'];
type N = Record<string, any>;
function notebook(r: () => number, who: string) {
  const pick = <T,>(l: T[]) => l[Math.floor(r() * l.length)];
  const notes: N = {}, purged: string[] = [];
  for (const id of IDS) if (r() < 0.6) {
    const common = r() < 0.35;
    notes[id] = mk(id, common ? 'Общая ' + id : who + pick(['1', '2']) + id, r() < 0.5 ? pick([...IDS, 'e1', 'e3']) : null, r() < 0.5 ? 'общий текст' : who + 'ж'.repeat(Math.floor(r() * 400)), r() < 0.15 ? { deletedAt: 5 } : {});
    if (notes[id].parentId === id) notes[id].parentId = null;
    if (r() < 0.04) notes[id] = { broken: 1 };
  }
  for (const id of Object.keys(SEED)) {
    const q = r();
    if (q < 0.15) purged.push(id);
    else if (q < 0.3) notes[id] = { ...SEED[id], title: who + ' пример' };
    else if (q < 0.4) notes[id] = { ...SEED[id], deletedAt: 7 };
    else if (q < 0.5) notes[id] = { ...SEED[id], parentId: pick(IDS) };
    else if (q < 0.6 && EARLIER[id]) notes[id] = { ...SEED[id], ...EARLIER[id][0] };
    else if (q < 0.95) notes[id] = { ...SEED[id] };
  }
  return { notes, purged };
}
const uuid0 = globalThis.crypto.randomUUID;
let prefix = '', count = 0;
Object.defineProperty(globalThis.crypto, 'randomUUID', { value: () => prefix ? `${prefix}${String(count++).padStart(7, '0')}-0000-4000-8000-000000000000` : uuid0.call(globalThis.crypto), configurable: true, writable: true });
const as = async (p: string, run: () => Promise<unknown>) => { [prefix, count] = [p, 0]; try { await run(); } finally { prefix = ''; } };
let clock = 1e12;
function dev(lib: any, provider: any, nb: { notes: N; purged: string[] }, portion: number, snapshotEvery = 1e9) {
  const backend = lib.memoryBackend({ notes: Object.entries(nb.notes).map(([k, v]) => [k, JSON.stringify(v)]), initialized: true });
  for (const id of nb.purged) backend.data.pending.add(id);
  const engine = new lib.SyncEngine({ backend, provider, account: 'g:1', locks: null, seed: SEED, earlier: EARLIER, portion, quiet: 0, snapshotEvery, now: () => clock, setTimer: () => ({}), clearTimer: () => {}, pause: () => new Promise((r) => setImmediate(r)) });
  return { backend, engine };
}
const names = async (p: any) => { const out: any[] = []; for (let c: any = null; ;) { const g = await p.changes(c); out.push(...g.files); c = g.cursor; if (!g.more) return out; } };
async function settle(p: any, ds: any[], tag: string) {
  for (let i = 0, was = -1; i < 300; i++) {
    for (const d of ds) await d.engine.sync();
    clock += 1000;
    const n = (await names(p)).length;
    // A device with an unreadable page stays "damaged", naming the page.
    const ok = (d: any) => { const s = d.engine.status(); return s.state === 'synced' || (s.state === 'damaged' && s.page && !s.file); };
    if (n === was && ds.every(ok)) return;
    was = n;
  }
  throw new Error(tag + ': never settled ' + ds.map((d) => JSON.stringify(d.engine.status())));
}
const norm = (d: any, broken: Set<string>) => [...d.backend.data.notes].filter(([k]: any) => !broken.has(k)).map(([k, v]: any) => JSON.stringify([k, JSON.parse(v)]).replace(/~([A-Za-z0-9_-]+?)\.\d+/g, '~$1').replace(/"order":[-0-9.e]+/g, (m) => m)).sort();
function edits(r: () => number, d: any, who: string, k: number) {
  // The same edits whatever the portion: chosen by page ids without copies.
  const pick = <T,>(l: T[]) => l[Math.floor(r() * l.length)];
  const put: any[] = [], remove: string[] = []; const seen = new Set<string>();
  for (let i = 0; i < k; i++) {
    const id = pick([...IDS, 'e1', 'e2', 'e3', 'e4']); const q = r(), v = Math.floor(r() * 3), par = pick([null, ...IDS]);
    if (seen.has(id)) continue; seen.add(id);
    const raw = d.backend.data.notes.get(id); const n = raw ? JSON.parse(raw) : null;
    if (n?.broken) continue;
    if (!n) { if (q < 0.4) put.push(mk(id, 'новая ' + who + v, par === id ? null : par, 'т'.repeat(v * 200))); continue; }
    if (q < 0.3) put.push({ ...n, title: who + ' правка ' + v }); else if (q < 0.55) put.push({ ...n, blocks: [{ ...B.blocks[0], id: 'b-' + id, text: who + v + 'ы'.repeat(v * 150) }] });
    else if (q < 0.7) put.push({ ...n, parentId: par === id ? null : par }); else if (q < 0.82) put.push({ ...n, deletedAt: n.deletedAt ? null : 9 }); else if (q < 0.92) remove.push(id);
    else put.push({ ...n, title: who + ' оба ' + v, blocks: [{ ...B.blocks[0], id: 'b-' + id, text: who + ' оба' }] });
  }
  return d.backend.write({ put: put.map((n) => [n.id, JSON.stringify(n)]), remove, nextRevision: uuid0.call(globalThis.crypto) });
}
async function history(seed: number, lib: any, portion: number, xPortion: number) {
  const r = rng(seed); clock = 1e12;
  const provider = lib.memoryProvider({ pageSize: 7 });
  const nx = notebook(r, 'X'), nw = notebook(r, 'W'), ny = notebook(r, 'Y');
  const order = r() < 0.5 ? ['aaaaa', 'bbbbb', 'ccccc'] : r() < 0.5 ? ['ccccc', 'aaaaa', 'bbbbb'] : ['bbbbb', 'ccccc', 'aaaaa'];
  // Without snapshots: where one falls, counted in packets, changes which copies the merge makes.
  const snap = (r(), 1e9), useW = r() < 0.6, edit = r() < 0.6, kx = 2 + Math.floor(r() * 12), ky = 2 + Math.floor(r() * 16), second = r() < 0.7;
  const rx = rng(seed ^ 77), ry = rng(seed ^ 99), rx2 = rng(seed ^ 177), ry2 = rng(seed ^ 199);
  const x = dev(lib, provider, nx, xPortion, snap); const ds = [x];
  await as(order[0], () => x.engine.connect()); await settle(provider, ds, 'x');
  let w: any;
  if (useW) { w = dev(lib, provider, nw, 1e9); await as(order[1], () => w.engine.connect()); ds.push(w); await settle(provider, ds, 'w'); }
  // Both sides moved on before the join: trash, purges, moves in the cloud.
  if (edit) { await edits(rx, x, 'X', kx); if (w) await edits(ry, w, 'W', 5); await settle(provider, ds, 'e'); }
  const y = dev(lib, provider, ny, portion); await as(order[2], () => y.engine.connect()); ds.push(y); await settle(provider, ds, 'y');
  const broken = new Set([nx, nw, ny].flatMap((n) => Object.keys(n.notes).filter((k) => n.notes[k].broken)));
  const ends = [ds.map((d) => norm(d, broken))];
  if (second) { // A large local change of a connected device against changes of the other.
    await edits(rx2, x, 'X', kx); await x.engine.sync(); await edits(ry2, y, 'Y', ky); await settle(provider, ds, 'z'); ends.push(ds.map((d) => norm(d, broken)));
  }
  const f = dev(lib, provider, { notes: {}, purged: [] }, 1500); await f.engine.connect(); await settle(provider, [f], 'f');
  const fresh = norm(f, broken);
  for (const e of ends) for (const d of e) if (JSON.stringify(d) !== JSON.stringify(e[0])) throw new Error(`devices differ`);
  // Ids with their numbers too: a new device holds the same as X.
  if (JSON.stringify(fresh) !== JSON.stringify(ends.at(-1)![0])) throw new Error('fresh differs');
  return ends.map((e) => e[0]);
}

test('random histories end alike with portions of one page, of some pages and of all, on either side', async () => {
  for (let seed = 1; seed <= 20; seed++) {
    const r = rng(seed ^ 0xabc);
    const some = 300 + Math.floor(r() * 2500);
    const all = await history(seed, lib, 1e9, 1e9);
    for (const [p, xp] of [[some, 1e9], [1, 1e9], [some, 1]]) assert.deepEqual(await history(seed, lib, p, xp), all, `seed ${seed}, portions ${p} and ${xp}`);
  }
});
