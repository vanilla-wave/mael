// What this device knows about the files in the cloud, apart from the loop that lists, reads and
// uploads them. Pure: no I/O; time comes in as a number. The state is plain data, stored in the
// engine's state record and written with every commit, so it keeps an entry only while something can
// still depend on it:
// - `packets[name]`: a packet listed and neither applied nor waiting here, with its copies and how
//   reading them went. It goes once applied or waiting, or when a full listing no longer shows it.
// - `snaps[id]`: a recovery snapshot while it is listed. An ordinary snapshot only as the newest one of
//   its maker that was read (what it covers rules out reading it or its older ones again), as one that
//   is no snapshot, or as a needed read that failed. It goes when no longer listed, or when a newer
//   one of the same maker was read.
// - `gone`: a file the feed reported removed, until a clean full listing no longer shows it.
// - `lost` and `held`: recomputed by every clean full listing.
// - `checkAt`: a device that joined lists everything once more an hour later. It has no feed from before it
//   came, so search may still have listed files removed by then.
// Applied packets have no entry.
//
// The rules:
// - A loss never deletes notes. A new device reads the newest snapshot, the recovery snapshots and the
//   packets listed.
// - Whatever this device applied that the last clean full listing did not show, beyond the recovery
//   snapshots, only this device can give back: it owes a recovery snapshot.
// - A device's snapshots only grow, so of each maker only the newest recovery snapshot that reads
//   counts. Every device reads it once and takes it in when it holds what the device lacks.
// - Ordinary snapshots are read only to join, before paying a loss, or for a packet still missing after
//   a clean full listing, against every such gap. With nothing lost, no snapshot is read after joining.
// - A snapshot counts as held only when this device's clock covers it.
// - Only a read that was needed leaves a failure mark, and a newer read of the same maker retires it.
// - A removal the feed reports brings a full listing at once, and stays out of every listing until a
//   clean full listing no longer shows it: search lags, and a file id never comes back.

import { isDevice, type Clock, type Packet, type SyncSnapshot } from './merge';
import type { CloudFile } from './provider';

export const PACKET = /^p\.([A-Za-z0-9_-]{1,64})\.([1-9]\d{0,14})\.json$/;
const SNAPSHOT = /^[sr]\.(\d{1,15})\.([A-Za-z0-9_-]{1,64})\.json$/;
const RECOVERY = /^r\./;
export const packetName = (device: string, seq: number) => `p.${device}.${seq}.json`;
export const snapshotName = (recovery: boolean, clock: Clock, device: string) => `${recovery ? 'r' : 's'}.${total(clock)}.${device}.json`;
const total = (clock: Clock) => Object.values(clock).reduce((a, b) => a + b, 0);
const FIRST_RELIST = 5000;
const MAX_RELIST = 4 * 3600_000;
const CHECK = 3600_000;

/** A packet name listed and not applied yet: its copies, and how reading them went if it failed. */
type Listed = { ids: string[]; failed?: 'missing' | 'broken' };
/** A snapshot file: what it covers once read, or that it is no snapshot, or that a needed read failed. */
type Snap = { name: string; clock?: Clock; broken?: true; failed?: true };

export type CloudFiles = {
  cursor: string | null;
  packets: Record<string, Listed>;
  snaps: Record<string, Snap>;
  gone: string[];
  /** Per device, the highest packet applied here that the last clean full listing did not show. */
  lost: Clock;
  /** Packets waiting here that the last clean full listing did not show: lost too, once applied. */
  held: string[];
  /** Something is missing or failed: list everything again at `relistAt`. */
  suspect: boolean;
  relistAt: number;
  relistDelay: number;
  /** The most packets a snapshot in the cloud covers, as last listed. */
  total: number;
  /** A full listing to check the one a new device joined from, or 0. */
  checkAt?: number;
};

/** What storage holds: applied, waiting, and the packets whose upload is not confirmed (`device.seq`). */
export type Holding = { clock: Clock; waiting: readonly Packet[]; outbox?: readonly string[] };
/** One drain of the feed: from the start (a full listing) or from a cursor. */
export type Feed = { start: boolean; files: CloudFile[]; removed: string[]; cursor: string };
export type Why = 'base' | 'recovery' | 'retry' | 'newest' | 'before-paying' | 'packet' | 'gap';
export type Read = { id: string; name: string; why: Why };
export type Result = { packet: Packet } | { snapshot: SyncSnapshot } | 'gone' | 'broken' | 'failed';

export const emptyFiles = (): CloudFiles => ({ cursor: null, packets: {}, snaps: {}, gone: [], lost: {}, held: [], suspect: false, relistAt: 0, relistDelay: 0, total: 0 });

/** The files part of a stored state; one from before losses were tracked lists everything once. */
export function storedFiles(raw: Record<string, unknown>): CloudFiles {
  if (raw.cloud) return raw.cloud as CloudFiles;
  return {
    ...emptyFiles(), cursor: (raw.cursor as string | null) ?? null, packets: (raw.files as CloudFiles['packets']) ?? {},
    total: (raw.snapshot as number) ?? 0, suspect: true, relistAt: 0, relistDelay: (raw.relistDelay as number) ?? 0,
  };
}

export const covers = (clock: Clock, other: Clock) => Object.entries(other).every(([d, s]) => (clock[d] ?? 0) >= s);
const raise = (clock: Clock, other: Clock) => Object.entries(other).forEach(([d, s]) => (clock[d] = Math.max(clock[d] ?? 0, s)));
const makerOf = (name: string) => SNAPSHOT.exec(name)![2];

/** Snapshots newest first: by the packets covered, then by name, then by file id. */
function byNewest(snaps: Record<string, Snap>) {
  const key = (name: string) => Number(SNAPSHOT.exec(name)![1]);
  const order = (a: string, b: string) => (a < b ? 1 : a > b ? -1 : 0);
  return Object.entries(snaps).map(([id, s]) => ({ id, name: s.name }))
    .sort((a, b) => key(b.name) - key(a.name) || order(a.name, b.name) || order(a.id, b.id));
}

/**
 * Per maker, the newest recovery snapshot that may read. `read`: those still to read and take in (one that
 * holds more than `applied`, or a failed one: until read, the cloud may hold more). `clock`: what they cover.
 */
function recoveries(snaps: Record<string, Snap>, applied?: Clock): { read: string[]; clock: Clock } {
  const read: string[] = [];
  const clock: Clock = {};
  const done = new Set<string>();
  /** Per maker, the newest snapshot of any kind that was read and is held here: it holds no less than older ones. */
  const held = new Set<string>();
  for (const { id, name } of byNewest(snaps)) {
    const snap = snaps[id];
    const maker = makerOf(name);
    const mine = !!applied && !!snap.clock && covers(applied, snap.clock);
    if (RECOVERY.test(name)) raise(clock, snap.clock ?? {});
    if (RECOVERY.test(name) && !done.has(maker) && !snap.broken) {
      done.add(maker);
      if (!held.has(maker) && !mine && (!snap.clock || applied)) read.push(id);
    }
    if (mine) held.add(maker);
  }
  return { read, clock };
}

/** Snapshots a needed read of which failed, unless a newer one of the same maker was read. */
function stuck(snaps: Record<string, Snap>): string[] {
  const read = new Set<string>();
  const out: string[] = [];
  for (const { id, name } of byNewest(snaps)) {
    if (snaps[id].clock) read.add(makerOf(name));
    else if (snaps[id].failed && !read.has(makerOf(name))) out.push(id);
  }
  return out;
}

/** Per device, the highest packet the given packets are or name as a base. */
export function tops(packets: readonly Packet[]): Clock {
  const top: Clock = {};
  for (const p of packets) {
    raise(top, { [p.device]: p.seq });
    for (const c of p.pages) raise(top, 'root' in c ? c.after ?? {} : c.base);
  }
  return top;
}

/** Per device, the first packet it is known to have made that is neither applied nor among `packets`. */
function holes(clock: Clock, packets: readonly Packet[]): string[] {
  const have = new Set(packets.map((p) => p.device + '.' + p.seq));
  const top = tops(packets);
  const out: string[] = [];
  for (const d of Object.keys(top).sort()) {
    let s = (clock[d] ?? 0) + 1;
    while (have.has(d + '.' + s)) s++;
    if (s <= top[d]) out.push(packetName(d, s));
  }
  return out;
}

/** Per device, the highest packet applied that the listing did not show and that is not on its way. */
function lostFrom(clock: Clock, present: Record<string, Set<number>>, outbox: readonly string[]): Clock {
  const sending = new Set(outbox);
  const lost: Clock = {};
  for (const [d, top] of Object.entries(clock)) {
    for (let s = top; s >= 1; s--) {
      if (present[d]?.has(s) || sending.has(d + '.' + s)) continue;
      lost[d] = s;
      break;
    }
  }
  return lost;
}

const unlisted = (present: Record<string, Set<number>>, waiting: readonly Packet[]) =>
  waiting.filter((p) => !present[p.device]?.has(p.seq)).map((p) => p.device + '.' + p.seq);

/** Whatever this device applied that the cloud lost and no recovery snapshot covers: only this device has it. */
function owes(files: CloudFiles, clock: Clock): boolean {
  const paid = recoveries(files.snaps).clock;
  const held = files.held.map((key) => key.split('.')).filter(([d, s]) => Number(s) <= (clock[d] ?? 0));
  return [...Object.entries(files.lost), ...held].some(([d, s]) => Number(s) > (paid[d] ?? 0));
}

/** For the status, the schedule and housekeeping. */
export function facts(files: CloudFiles, holding: Holding, now: number) {
  const gap = holes(holding.clock, holding.waiting)[0];
  const names = Object.keys(files.packets).sort();
  const unread = names.some((name) => !files.packets[name].failed);
  const owed = owes(files, holding.clock);
  return {
    owes: owed,
    /** A cloud file that cannot be read, or a packet that is missing. */
    file: names.find((name) => files.packets[name].failed) ?? (gap && !files.packets[gap] ? gap : undefined),
    /** Something to read, list or pay: this device does not hold what the cloud has, or the cloud cannot serve a new device yet. */
    open: files.suspect || owed || unread || recoveries(files.snaps, holding.clock).read.length > 0,
    /** In ms: 0 when packets wait to be read, the time to the next full listing, or null. */
    dueIn: unread ? 0 : files.suspect || files.checkAt ? Math.max(0, Math.min(files.suspect ? files.relistAt : Infinity, files.checkAt || Infinity) - now) : null,
    total: files.total,
    listed: (name: string) => !!files.packets[name],
  };
}

/** Where to drain the feed from next (null: from the start), or nothing: the listing is complete. */
export function nextListing(files: CloudFiles, feeds: readonly Feed[], now: number, joining: boolean): { from: string | null } | null {
  const last = feeds[feeds.length - 1];
  // A due time further away than the longest delay comes from a wrong clock: list now.
  const due = (files.suspect && (now >= files.relistAt || files.relistAt - now > MAX_RELIST)) || (!!files.checkAt && now >= files.checkAt);
  // The feed first, also before a full listing: only the feed reports what was removed since the cursor.
  if (!last) return { from: joining ? null : files.cursor };
  // Something was deleted: whatever it was, only a full listing tells what the cloud still holds.
  if (!last.start && (due || last.removed.length)) return { from: null };
  // A new device lists again while files go during its listing, at most three times.
  if (joining && last.removed.length && feeds.length < 3) return { from: null };
  return null;
}

export type Pull = ReturnType<typeof startPull>;

/** One pull, for an exchange, for joining or for a preview: what was listed, and what to read from it. */
export function startPull(files: CloudFiles, feeds: readonly Feed[], holding: Holding, options: { joining: boolean; limit: number }) {
  const listing = feeds[feeds.length - 1];
  const full = listing.start;
  const racy = full && listing.removed.length > 0;
  const removed = new Set([...files.gone, ...feeds.flatMap((f) => f.removed)]);
  const shown = new Set(listing.files.map((f) => f.id));
  const packets: Record<string, Listed> = {};
  if (!full) for (const [name, f] of Object.entries(files.packets)) {
    const ids = f.ids.filter((id) => !removed.has(id));
    if (ids.length) packets[name] = { ...f, ids };
  }
  const snaps: Record<string, Snap> = {};
  if (!full) for (const [id, snap] of Object.entries(files.snaps)) if (!removed.has(id)) snaps[id] = snap;
  let most = full ? 0 : files.total;
  const listed: Clock = {};
  const present: Record<string, Set<number>> = {};
  const seen: string[] = [];
  for (const f of listing.files) {
    if (removed.has(f.id)) continue;
    const s = SNAPSHOT.exec(f.name);
    if (s) {
      most = Math.max(most, Number(s[1]));
      snaps[f.id] = files.snaps[f.id] ?? { name: f.name };
    }
    const p = PACKET.exec(f.name);
    if (!p || !isDevice(p[1])) continue;
    const seq = Number(p[2]);
    raise(listed, { [p[1]]: seq });
    (present[p[1]] ??= new Set()).add(seq);
    if (seq <= (holding.clock[p[1]] ?? 0)) continue;
    const entry = (packets[f.name] ??= { ids: [] });
    // A new copy of a name that gave no packet is worth a try.
    if (!entry.ids.includes(f.id)) {
      entry.ids.push(f.id);
      delete entry.failed;
      seen.push(f.name);
    }
  }
  return {
    files, holding, ...options, full, racy, clean: full && !racy, cursor: listing.cursor, packets, snaps, total: most, listed, seen,
    // Only a clean full listing that no longer shows a removed file lets it go.
    gone: [...removed].filter((id) => !(full && !racy) || shown.has(id)).sort(),
    present: full && !racy ? present : null,
    stage: (options.joining ? 'base' : 'recovery') as 'base' | 'recovery' | 'newest' | 'packet' | 'gap' | 'before-paying' | 'done',
    tried: new Set<string>(),
    base: null as SyncSnapshot | null,
    read: [] as SyncSnapshot[],
    takes: [] as SyncSnapshot[],
    got: new Map<string, Packet>(),
    copies: new Map<string, { next: number; broken: boolean }>(),
    makers: new Set<string>(),
    paid: new Set<string>(),
    contents: new Map<string, SyncSnapshot>(),
    cut: false,
  };
}

/** What a pull has to take in: the snapshots and packets read, and the highest packet listed per device. */
export function pulled(p: Pull) {
  return { base: p.base, takes: p.takes, packets: [...p.got.values()], cursor: p.cursor, listed: p.listed, seen: p.seen, cut: p.cut };
}

/** Per device, the packets a clean full listing showed that a new device could read: a name that gave none does not count. */
function shown(p: Pull): Record<string, Set<number>> | null {
  if (!p.present) return null;
  const present = Object.fromEntries(Object.entries(p.present).map(([d, s]) => [d, new Set(s)]));
  for (const [name, f] of Object.entries(p.packets)) if (f.failed) present[PACKET.exec(name)![1]]?.delete(Number(PACKET.exec(name)![2]));
  return present;
}

/** What the pull knows it will hold: the clock before it, the base, and the snapshots it read to take in. */
function known(p: Pull): Clock {
  const clock = { ...p.holding.clock };
  if (p.base) raise(clock, p.base.clock);
  for (const t of [...p.read, ...p.takes]) raise(clock, t.clock);
  return clock;
}

/** Packets still missing: holes nobody listed, and names that gave no packet. */
function gaps(p: Pull) {
  const clock = known(p);
  return [
    ...holes(clock, [...p.holding.waiting, ...p.got.values()]).filter((gap) => !(p.packets[gap] && !p.packets[gap].failed)),
    ...Object.keys(p.packets).filter((name) => p.packets[name].failed),
  ].map((name) => PACKET.exec(name)!).filter((m) => Number(m[2]) > (clock[m[1]] ?? 0));
}
const fills = (p: Pull, clock: Clock) => gaps(p).some((m) => (clock[m[1]] ?? 0) >= Number(m[2]));

/**
 * The reads due now, by stage: the base to join from, recovery snapshots and failed ones, the newest snapshot,
 * packets, gaps, and last, before paying, what the pull ends up holding is judged.
 */
export function nextReads(p: Pull): Read[] {
  for (;;) {
    const reads = stageReads(p);
    if (reads.length || p.stage === 'done') return reads;
    p.stage = p.stage === 'base' ? 'recovery' : p.stage === 'recovery' ? 'newest' : p.stage === 'newest' ? 'packet'
      : p.stage === 'packet' ? 'gap' : p.stage === 'gap' ? 'before-paying' : 'done';
    // What holds more than this device and the base is taken in; what it covers needs no packet read.
    if (p.stage === 'packet') p.takes = p.read.filter((t) => !covers(p.holding.clock, t.clock) && !(p.base && covers(p.base.clock, t.clock)));
  }
}

function stageReads(p: Pull): Read[] {
  const untried = (id: string) => !p.tried.has(id);
  const snapshot = (id: string, why: Why): Read => ({ id, name: p.snaps[id].name, why });
  switch (p.stage) {
    case 'base': {
      // The newest snapshot that reads starts a new device's replica.
      if (p.base) return [];
      const next = byNewest(p.snaps).find(({ id }) => untried(id) && !p.snaps[id].broken);
      return next ? [snapshot(next.id, 'base')] : [];
    }
    case 'recovery': {
      const clock = { ...p.holding.clock };
      if (p.base) raise(clock, p.base.clock);
      const reads = recoveries(p.snaps, clock).read.filter((id) => untried(id) && !p.snaps[id].failed).map((id) => snapshot(id, 'recovery'));
      // A needed snapshot that failed to read is read again with each full listing, unless a newer one of
      // its maker, read first, holds no less.
      return reads.length || !p.full ? reads : stuck(p.snaps).filter(untried).map((id) => snapshot(id, 'retry'));
    }
    case 'newest': {
      // The newest snapshot, which a new device starts from, holds more than this device has applied: a
      // clean full listing reads it once, so that a device here holds what a new one would.
      if (!p.clean || p.joining) return [];
      const newest = byNewest(p.snaps).find(({ id }) => !p.snaps[id].broken);
      if (!newest || p.snaps[newest.id].clock || !untried(newest.id)) return [];
      return Number(SNAPSHOT.exec(newest.name)![1]) > total(known(p)) ? [snapshot(newest.id, 'newest')] : [];
    }
    case 'before-paying': {
      // Something this device holds is gone and no recovery snapshot has it: before paying, the newest
      // snapshot of every maker is read, so that what is paid holds all the cloud still has. A device that
      // joins judges what it holds the same way.
      const present = shown(p);
      if (!present) return [];
      const holds = known(p);
      const lost = [...Object.entries(lostFrom(holds, present, p.holding.outbox ?? [])),
        ...unlisted(present, p.holding.waiting).map((key) => key.split('.'))];
      const paid = recoveries(p.snaps).clock;
      if (!lost.some(([d, s]) => Number(s) > (paid[d] ?? 0))) return [];
      const reads: Read[] = [];
      const asked = new Set<string>();
      for (const { id, name } of byNewest(p.snaps)) {
        const maker = makerOf(name);
        const snap = p.snaps[id];
        if (p.paid.has(maker) || asked.has(maker) || snap.broken || snap.failed) continue;
        if (snap.clock && covers(holds, snap.clock)) p.paid.add(maker);
        // Read in this pull for something else: what it holds is taken in now.
        else if (p.contents.has(id)) p.takes.push(p.contents.get(id)!), p.paid.add(maker);
        else if (untried(id)) asked.add(maker), reads.push(snapshot(id, 'before-paying'));
        // A gap asked for it and the read failed: now it is needed, and is read again with the next listing.
        else if (!snap.clock) p.snaps[id] = { name, failed: true };
      }
      return reads;
    }
    case 'packet': {
      if (p.cut) return [];
      const clock = known(p);
      const skip = new Set(p.holding.waiting.map((w) => w.device + '.' + w.seq));
      const seq = (name: string) => Number(PACKET.exec(name)![2]);
      const reads: Read[] = [];
      for (const name of Object.keys(p.packets).sort((x, y) => seq(x) - seq(y))) {
        const m = PACKET.exec(name)!;
        const key = m[1] + '.' + m[2];
        const entry = p.packets[name];
        if (entry.failed || skip.has(key) || p.got.has(key) || Number(m[2]) <= (clock[m[1]] ?? 0)) continue;
        const copy = p.copies.get(name) ?? { next: 0, broken: false };
        if (copy.next >= entry.ids.length) continue;
        if (p.got.size + reads.length >= p.limit) break;
        reads.push({ id: entry.ids[copy.next], name, why: 'packet' });
      }
      return reads;
    }
    case 'gap': {
      // Packets still missing may be in other snapshots, whose makers may be gone: newest first. A maker's
      // older snapshots hold no more than its newer one, so the first known of a maker rules out the rest.
      if (!p.clean || p.cut || p.joining || !gaps(p).length) return [];
      for (const { id, name } of byNewest(p.snaps)) {
        const maker = makerOf(name);
        const snap = p.snaps[id];
        if (p.makers.has(maker) || snap.broken) continue;
        if (snap.clock && !fills(p, snap.clock)) {
          p.makers.add(maker);
          continue;
        }
        if (untried(id)) return [snapshot(id, 'gap')];
      }
      return [];
    }
    default:
      return [];
  }
}

/** The outcome of a read. */
export function done(p: Pull, read: Read, result: Result) {
  p.tried.add(read.id);
  if (read.why === 'packet') {
    const entry = p.packets[read.name];
    const copy = p.copies.get(read.name) ?? { next: 0, broken: false };
    copy.next++;
    const m = PACKET.exec(read.name)!;
    if (typeof result === 'object' && 'packet' in result && result.packet.device === m[1] && result.packet.seq === Number(m[2])) {
      p.got.set(m[1] + '.' + m[2], result.packet);
      return;
    }
    // This copy only: the next copy may read.
    if (result !== 'gone') copy.broken = true;
    p.copies.set(read.name, copy);
    if (copy.next >= entry.ids.length) entry.failed = copy.broken ? 'broken' : 'missing';
    return;
  }
  const { name } = p.snaps[read.id];
  if (typeof result === 'object' && 'snapshot' in result) {
    p.snaps[read.id] = { name, clock: result.snapshot.clock };
    p.contents.set(read.id, result.snapshot);
    if (read.why === 'base') p.base = result.snapshot;
    else if (read.why === 'gap') {
      p.makers.add(makerOf(name));
      if (fills(p, result.snapshot.clock)) p.takes.push(result.snapshot);
    } else if (read.why === 'before-paying') {
      p.paid.add(makerOf(name));
      if (!covers(known(p), result.snapshot.clock)) p.takes.push(result.snapshot);
    } else p.read.push(result.snapshot);
  } else if (result === 'broken') p.snaps[read.id] = { name, broken: true };
  // A request that failed says nothing of the file. Only a gap asked for this one: it asks again.
  else if (read.why !== 'gap') p.snaps[read.id] = { name, failed: true };
}

/** A request failed for want of a connection: what was read stays, the rest waits for the next pull. */
export function cut(p: Pull) {
  p.cut = true;
}

/** The files state once the pull is stored: `after` is what storage holds then. */
export function endPull(p: Pull, after: Holding, now: number): CloudFiles {
  const files = p.files;
  const waiting = new Set(after.waiting.map((w) => packetName(w.device, w.seq)));
  const packets = Object.fromEntries(Object.entries(p.packets).filter(([name]) => {
    const m = PACKET.exec(name)!;
    return Number(m[2]) > (after.clock[m[1]] ?? 0) && !waiting.has(name);
  }).map(([name, f]) => [name, { ids: f.ids, ...(f.failed ? { failed: f.failed } : {}) }]));
  let lost = files.lost;
  let held = files.held;
  const present = shown(p);
  if (present) {
    lost = lostFrom(after.clock, present, after.outbox ?? []);
    held = unlisted(present, after.waiting);
  }
  const snaps = keep(p.snaps);
  const gap = holes(after.clock, after.waiting)[0];
  // Only a full listing that finds nothing missing clears it.
  const suspect = (files.suspect && !p.full) || p.racy || (!!gap && !packets[gap]) || Object.values(packets).some((f) => f.failed) || stuck(snaps).length > 0;
  let { relistAt, relistDelay } = files;
  if (!suspect) relistAt = relistDelay = 0;
  else if (p.full || !files.suspect) {
    relistDelay = p.full && files.suspect ? Math.min(MAX_RELIST, relistDelay * 2) : FIRST_RELIST;
    relistAt = now + relistDelay;
  }
  // A snapshot may have filled what was missing: the listing that tells is due now.
  if (p.takes.length && suspect && !p.full) relistAt = now;
  const checkAt = p.joining ? now + CHECK : p.clean ? 0 : files.checkAt ?? 0;
  return { cursor: p.cursor, packets, snaps, gone: p.gone, lost, held, suspect, relistAt, relistDelay, total: p.total, ...(checkAt ? { checkAt } : {}) };
}

/** The snapshot entries worth keeping: recovery snapshots, and of ordinary ones what rules out a read. */
function keep(snaps: Record<string, Snap>): Record<string, Snap> {
  const out: Record<string, Snap> = {};
  const read = new Set<string>();
  for (const { id, name } of byNewest(snaps)) {
    const snap = snaps[id];
    const maker = makerOf(name);
    const newest = snap.clock && !read.has(maker);
    if (snap.clock) read.add(maker);
    if (RECOVERY.test(name) || snap.broken || newest || (snap.failed && !read.has(maker))) out[id] = snap;
  }
  return out;
}

/** This device wrote a snapshot: it covers `clock`. */
export function wrote(files: CloudFiles, file: CloudFile, clock: Clock): CloudFiles {
  return { ...files, total: Math.max(files.total, total(clock)), snaps: keep({ ...files.snaps, [file.id]: { name: file.name, clock } }) };
}
