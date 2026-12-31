// What this device knows about the files in the cloud, apart from the loop that lists, reads and
// uploads them. Pure: no I/O; time comes in as a number. The state is plain data, stored in the
// engine's state record and written with every commit, so it keeps an entry only while something can
// still depend on it:
// - `packets[name]`: a packet listed and neither applied nor waiting here, with its copies and how
//   reading them went. It goes once applied or waiting, or when a full listing no longer shows it.
// - `snaps[id]`: every file the feed added that search has not shown yet; of each maker, the newest recovery
//   snapshot, and the newest ordinary one whose clock is known (what it covers rules out downloading it or its older ones again); a file newer than these that is
//   no snapshot; a needed read that failed while it is still needed. The others go: a maker's older snapshots
//   hold no more, and a full listing shows them again when a newer one goes. An entry goes when its file is
//   no longer listed.
// - `fed` on an entry: the feed added that file and no full listing has shown it yet. Such an entry stays
//   through full listings until the feed removes it; one that only a listing showed goes with the first full
//   listing that does not show it.
// - `gone`: a file the feed reported removed, with when, until a clean full listing an hour later or more no
//   longer shows it: search that has not shown a new file yet may still show it after it went. That listing
//   is due an hour after the removal; one that still shows the file starts the hour again.
// - `lost` and `held`: recomputed by every clean full listing.
// - `checkAt`: a full listing with no feed from an old cursor after it (on joining, or when the cursor
//   expired) is checked by another an hour later, and no listing before that hour clears it. Without a feed
//   from before, search may still have listed files removed by then.
// - `unswept`: a clean full listing whose pull was cut short before it judged a payment.
// Applied packets have no entry.
//
// The rules:
// - A listing may lag in both directions; the feed is complete and in order from its cursor on. So a full
//   listing never replaces the cursor: the feed is read after it, from the old cursor to its end. What is
//   in the cloud is what the listing showed or the feed added, minus everything the feed ever reported
//   removed. The listing's own cursor is used only without an old one: on joining, or when it expired.
// - A loss never deletes notes. A new device reads the newest snapshot, the recovery snapshots and the
//   packets listed.
// - Whatever this device applied that the last clean full listing did not show, beyond the recovery
//   snapshots, only this device can give back: it owes a recovery snapshot. It pays only after a pull
//   whose stages all ran to the end.
// - A device's snapshots only grow, so of each maker only the newest snapshot this device does not hold
//   can matter. One function says whether this device still needs a snapshot; having read one never
//   counts, it only saves downloading it again.
// - Every device takes in each maker's newest recovery snapshot. Ordinary snapshots are read only to
//   join, at a clean full listing when the newest one covers more by its name, for a packet still missing
//   after a clean full listing, or before paying a loss. With nothing lost, no snapshot is read after joining.
// - Only a read that was needed leaves a failure mark.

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
type Listed = { ids: string[]; failed?: 'missing' | 'broken'; fed?: string[] };
/** A snapshot file: what it covers once read, or that it is no snapshot, or that a needed read failed. */
type Snap = { name: string; clock?: Clock; broken?: true; failed?: true; fed?: true };

export type CloudFiles = {
  cursor: string | null;
  packets: Record<string, Listed>;
  snaps: Record<string, Snap>;
  /** Files the feed reported removed, by id: when it did. */
  gone: Record<string, number>;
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
  /** A full listing to check the one a new device joined from. */
  checkAt?: number;
  /** A clean full listing was cut short before it judged a payment: nothing is paid until one runs to the end. */
  unswept?: true;
};

/** What storage holds: applied, waiting, and the packets whose upload is not confirmed (`device.seq`). */
export type Holding = { clock: Clock; waiting: readonly Packet[]; outbox?: readonly string[] };
/** One drain of the feed: from the start (a full listing) or from a cursor. */
export type Feed = { start: boolean; files: CloudFile[]; removed: string[]; cursor: string; expired?: true };
export type Why = 'base' | 'recovery' | 'retry' | 'newest' | 'before-paying' | 'packet' | 'gap';
export type Read = { id: string; name: string; why: Why };
export type Result = { packet: Packet } | { snapshot: SyncSnapshot } | 'gone' | 'broken' | 'failed';

export const emptyFiles = (): CloudFiles => ({ cursor: null, packets: {}, snaps: {}, gone: {}, lost: {}, held: [], suspect: false, relistAt: 0, relistDelay: 0, total: 0 });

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
 * Whether this device still needs a snapshot: it is not broken, this device does not hold it (its clock does
 * not cover what the snapshot covers, or that is not known), and it holds no newer snapshot of the same
 * maker, which would hold no less.
 */
function needs(snaps: Record<string, Snap>, holds: Clock): (id: string) => boolean {
  const moot = new Set<string>();
  const held = new Set<string>();
  for (const { id, name } of byNewest(snaps)) {
    const maker = makerOf(name);
    const mine = !!snaps[id].clock && covers(holds, snaps[id].clock!);
    if (mine || held.has(maker)) moot.add(id);
    if (mine) held.add(maker);
  }
  return (id) => !snaps[id].broken && !moot.has(id);
}

/**
 * Per maker, the newest recovery snapshot that is no broken file, if this device still needs it, or if what
 * it covers is not known yet: every device reads it once, since it tells what the cloud gives back.
 */
function recoveries(snaps: Record<string, Snap>, holds: Clock): string[] {
  const need = needs(snaps, holds);
  const done = new Set<string>();
  const out: string[] = [];
  for (const { id, name } of byNewest(snaps)) {
    if (!RECOVERY.test(name) || snaps[id].broken || done.has(makerOf(name))) continue;
    done.add(makerOf(name));
    // Under a newer snapshot this device holds, it is read only for what it covers: if that read fails,
    // nothing is missing here, and at worst a loss is paid twice.
    if (need(id) || (!snaps[id].clock && !snaps[id].failed)) out.push(id);
  }
  return out;
}

/** What the recovery snapshots in the cloud are known to cover: what a new device gets from them. */
function paid(snaps: Record<string, Snap>): Clock {
  const clock: Clock = {};
  for (const snap of Object.values(snaps)) if (RECOVERY.test(snap.name)) raise(clock, snap.clock ?? {});
  return clock;
}

/** Snapshots a needed read of which failed, while this device still needs them. */
const stuck = (snaps: Record<string, Snap>, holds: Clock) => {
  const need = needs(snaps, holds);
  return Object.keys(snaps).filter((id) => snaps[id].failed && need(id));
};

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
  const covered = paid(files.snaps);
  const held = files.held.map((key) => key.split('.')).filter(([d, s]) => Number(s) <= (clock[d] ?? 0));
  return [...Object.entries(files.lost), ...held].some(([d, s]) => Number(s) > (covered[d] ?? 0));
}

/** When a full listing is due next: a relist, the check of a listing, or the hour after a removal. */
const due = (files: CloudFiles) => Math.min(files.suspect ? files.relistAt : Infinity, files.checkAt || Infinity,
  ...Object.values(files.gone).map((at) => at + CHECK));

/** For the status, the schedule and housekeeping. */
export function facts(files: CloudFiles, holding: Holding, now: number) {
  const gap = holes(holding.clock, holding.waiting)[0];
  const names = Object.keys(files.packets).sort();
  const unread = names.some((name) => !files.packets[name].failed);
  const owed = owes(files, holding.clock);
  return {
    owes: owed,
    /** Owed, and the last clean full listing judged it to the end. */
    pay: owed && !files.unswept,
    /** A cloud file that cannot be read, or a packet that is missing. */
    file: names.find((name) => files.packets[name].failed) ?? (gap && !files.packets[gap] ? gap : undefined),
    /** Something to read, list or pay: this device does not hold what the cloud has, or the cloud cannot serve a new device yet. */
    open: files.suspect || owed || unread || recoveries(files.snaps, holding.clock).length > 0,
    /** In ms: 0 when packets wait to be read, the time to the next full listing, or null. */
    dueIn: unread ? 0 : due(files) === Infinity ? null : Math.max(0, due(files) - now),
    total: files.total,
    listed: (name: string) => !!files.packets[name],
  };
}

/**
 * Where to drain the feed from next (null: a full listing), or nothing: the listing is complete. A full
 * listing comes first and the feed from the old cursor after it, so nothing falls between the two.
 */
export function nextListing(files: CloudFiles, feeds: readonly Feed[], now: number, joining: boolean): { from: string | null } | null {
  const old = joining ? null : files.cursor;
  const listed = feeds.findLastIndex((f) => f.start);
  if (listed < 0) {
    // A due time further away than the longest delay comes from a wrong clock: list now.
    const due = old === null || (files.suspect && (now >= files.relistAt || files.relistAt - now > MAX_RELIST)) ||
      (!!files.checkAt && (now >= files.checkAt || files.checkAt - now > CHECK)) ||
      Object.values(files.gone).some((at) => now >= at + CHECK || at - now > CHECK);
    if (!feeds.length) return { from: due ? null : old };
    // Something was deleted, or the cursor expired: only a full listing tells what the cloud still holds.
    const last = feeds[feeds.length - 1];
    return last.expired || last.removed.length ? { from: null } : null;
  }
  const after = feeds.slice(listed + 1);
  if (old !== null && !after.length && !feeds.some((f) => f.expired)) return { from: old };
  // Without an old cursor, files that went while the listing ran call for another, at most three in all.
  const fulls = feeds.filter((f) => f.start).length;
  return !after.some((f) => !f.expired) && feeds[listed].removed.length && fulls < 3 ? { from: null } : null;
}

export type Pull = ReturnType<typeof startPull>;

/** One pull, for an exchange, for joining or for a preview: what was listed, and what to read from it. */
export function startPull(files: CloudFiles, feeds: readonly Feed[], holding: Holding, options: { joining: boolean; limit: number; began: number }) {
  const at = feeds.findLastIndex((f) => f.start);
  const full = at >= 0;
  const listing = full ? feeds[at] : feeds[feeds.length - 1];
  // The feed from the old cursor, read after the listing: what was added or removed meanwhile.
  const tail = full ? feeds.slice(at + 1).filter((f) => !f.expired) : [];
  const racy = full && !tail.length && listing.removed.length > 0;
  const removed = new Set([...Object.keys(files.gone), ...feeds.flatMap((f) => f.removed)]);
  const shown = new Set(listing.files.map((f) => f.id));
  const seenIds = new Set<string>();
  const listedFiles = (full ? [listing, ...tail] : feeds.filter((f) => !f.expired)).flatMap((f) => f.files).filter((f) => !seenIds.has(f.id) && seenIds.add(f.id));
  const cursor = (tail.length ? tail[tail.length - 1] : listing).cursor;
  // In the cloud: what a listing shows or the feed added, minus what the feed removed. A full listing drops
  // only what an earlier listing alone showed; what the feed added stays (`fed`) while search does not show it
  // yet. Without an old cursor the listing is all there is.
  const known = !full || tail.length > 0;
  const fromFeed = new Set((full ? tail : feeds.filter((f) => !f.expired)).flatMap((f) => f.files.map((x) => x.id)));
  const fed = (id: string, before: boolean) => (before || fromFeed.has(id)) && !(full && shown.has(id));
  const stays = (id: string, before: boolean) => !removed.has(id) && (!full || shown.has(id) || fromFeed.has(id) || before);
  const packets: Record<string, Listed> = {};
  if (known) for (const [name, f] of Object.entries(files.packets)) {
    const ids = f.ids.filter((id) => stays(id, !!f.fed?.includes(id)));
    // A full listing tries every name again, those only the feed knows too.
    if (ids.length) packets[name] = { ids, ...(f.failed && !full ? { failed: f.failed } : {}), fed: ids.filter((id) => fed(id, !!f.fed?.includes(id))) };
  }
  const snaps: Record<string, Snap> = {};
  if (known) for (const [id, snap] of Object.entries(files.snaps)) if (stays(id, !!snap.fed)) snaps[id] = snap;
  let most = known ? files.total : 0;
  const listed: Clock = {};
  const present: Record<string, Set<number>> = {};
  const seen: string[] = [];
  // What the feed added and search does not show yet is in the cloud too.
  for (const [name, f] of Object.entries(packets)) if (f.fed?.length) {
    const m = PACKET.exec(name)!;
    (present[m[1]] ??= new Set()).add(Number(m[2]));
  }
  for (const f of listedFiles) {
    if (removed.has(f.id)) continue;
    const s = SNAPSHOT.exec(f.name);
    if (s) {
      most = Math.max(most, Number(s[1]));
      const { fed: _, ...snap } = snaps[f.id] ?? files.snaps[f.id] ?? { name: f.name };
      snaps[f.id] = fed(f.id, !!(snaps[f.id] ?? files.snaps[f.id])?.fed) ? { ...snap, fed: true } : snap;
    }
    const p = PACKET.exec(f.name);
    if (!p || !isDevice(p[1])) continue;
    const seq = Number(p[2]);
    raise(listed, { [p[1]]: seq });
    (present[p[1]] ??= new Set()).add(seq);
    if (seq <= (holding.clock[p[1]] ?? 0)) continue;
    const entry = (packets[f.name] ??= { ids: [] });
    // A new copy of a name that gave no packet is worth a try, and a full listing tries every name again.
    if (full) delete entry.failed;
    if (!entry.ids.includes(f.id)) {
      entry.ids.push(f.id);
      delete entry.failed;
      seen.push(f.name);
    }
    entry.fed = (entry.fed ?? []).filter((id) => id !== f.id);
    if (fed(f.id, false)) entry.fed.push(f.id);
  }
  return {
    files, holding, ...options, full, racy, clean: full && !racy, cursor, packets, snaps, listed, seen,
    // A full listing knows every snapshot left: the most packets one covers is counted again.
    total: full ? Math.max(0, ...Object.values(snaps).map((x) => Number(SNAPSHOT.exec(x.name)![1]))) : most,
    /** A full listing with no feed from an old cursor after it: on joining, or when the cursor expired. */
    unchecked: full && !tail.length,
    // Only a clean full listing that no longer shows a removed file lets it go, and only an hour after the
    // feed reported it: search may not have shown it yet, and show it later.
    gone: Object.fromEntries([...removed].sort().map((id) => [id, files.gone[id] ?? options.began] as const)
      .filter(([id, at]) => !(full && !racy) || shown.has(id) || options.began - at < CHECK)
      // Still shown after an hour, or dated by a wrong clock: the hour starts again.
      .map(([id, at]) => [id, full && !racy && (options.began - at >= CHECK || at - options.began > CHECK) ? options.began : at] as const)),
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
    /** A snapshot or packet read failed for the line: no more snapshot reads, and nothing is paid. */
    blind: false,
  };
}

/** The snapshots read so far that hold more than this device and the base. */
const taking = (p: Pull) => p.read.filter((t) => !covers(p.holding.clock, t.clock) && !(p.base && covers(p.base.clock, t.clock)));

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
    if (p.stage === 'packet') p.takes = taking(p);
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
      if (p.blind) return [];
      const clock = { ...p.holding.clock };
      if (p.base) raise(clock, p.base.clock);
      const reads = recoveries(p.snaps, clock).filter((id) => untried(id) && !p.snaps[id].failed).map((id) => snapshot(id, 'recovery'));
      // A needed snapshot that failed to read is read again with each full listing, while it is still needed.
      return reads.length || !p.full ? reads : stuck(p.snaps, known(p)).filter(untried).map((id) => snapshot(id, 'retry'));
    }
    case 'newest': {
      if (p.blind) return [];
      // The newest snapshot, which a new device starts from, holds more than this device has applied: a
      // clean full listing reads it once, so that a device here holds what a new one would.
      if (!p.clean || p.joining) return [];
      const newest = byNewest(p.snaps).find(({ id }) => !p.snaps[id].broken);
      if (!newest || !needs(p.snaps, known(p))(newest.id)) return [];
      const clock = p.snaps[newest.id].clock;
      if (clock && p.contents.has(newest.id)) return p.read.push(p.contents.get(newest.id)!), [];
      if (!untried(newest.id)) return [];
      return clock || Number(SNAPSHOT.exec(newest.name)![1]) > total(known(p)) ? [snapshot(newest.id, 'newest')] : [];
    }
    case 'before-paying': {
      // Something this device holds is gone and no recovery snapshot has it: before paying, the newest
      // snapshot of every maker is read, so that what is paid holds all the cloud still has. A device that
      // joins judges what it holds the same way.
      const present = shown(p);
      if (!present || p.blind) return [];
      // What the pull ends up holding, the packets it read included.
      const holds = known(p);
      for (const got of p.got.values()) raise(holds, { [got.device]: got.seq });
      const lost = [...Object.entries(lostFrom(holds, present, p.holding.outbox ?? [])),
        ...unlisted(present, p.holding.waiting).map((key) => key.split('.'))];
      const covered = paid(p.snaps);
      if (!lost.some(([d, s]) => Number(s) > (covered[d] ?? 0))) return [];
      const need = needs(p.snaps, holds);
      const reads: Read[] = [];
      const asked = new Set<string>();
      for (const { id, name } of byNewest(p.snaps)) {
        const maker = makerOf(name);
        const snap = p.snaps[id];
        if (p.paid.has(maker) || asked.has(maker) || snap.broken) continue;
        if (!need(id)) p.paid.add(maker);
        // Read in this pull for something else: what it holds is taken in now.
        else if (p.contents.has(id)) p.takes.push(p.contents.get(id)!), p.paid.add(maker);
        else if (untried(id) && !snap.failed) asked.add(maker), reads.push(snapshot(id, 'before-paying'));
        else {
          // The maker's newest could not be read: an older one may hold less, so the payment waits for it,
          // and it is read again with the next listing.
          p.snaps[id] = { ...snap, failed: true };
          asked.add(maker);
          p.blind = true;
        }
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
      if (!p.clean || p.blind || p.joining || !gaps(p).length) return [];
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
  const fed = p.snaps[read.id].fed ? { fed: true as const } : {};
  if (typeof result === 'object' && 'snapshot' in result) {
    p.snaps[read.id] = { name, clock: result.snapshot.clock, ...fed };
    p.contents.set(read.id, result.snapshot);
    if (read.why === 'base') p.base = result.snapshot;
    else if (read.why === 'gap') {
      p.makers.add(makerOf(name));
      if (fills(p, result.snapshot.clock)) p.takes.push(result.snapshot);
    } else if (read.why === 'before-paying') {
      p.paid.add(makerOf(name));
      if (!covers(known(p), result.snapshot.clock)) p.takes.push(result.snapshot);
    } else p.read.push(result.snapshot);
  } else if (result === 'broken') p.snaps[read.id] = { name, broken: true, ...fed };
  // A request that failed says nothing of the file. Only a gap asked for this one: it asks again.
  else if (read.why !== 'gap') p.snaps[read.id] = { name, failed: true, ...fed };
}

/** A request failed for want of a connection: what was read stays, the rest waits for the next pull. */
/**
 * A request failed for want of a connection. On a packet the reads end there; on a snapshot only the snapshot
 * reads end, what was read is taken in and the packets are still read. Either way nothing is paid.
 */
export function cut(p: Pull, read?: Read) {
  if (!read || read.why === 'packet') p.cut = true;
  p.blind = true;
  if (p.stage === 'base' || p.stage === 'recovery' || p.stage === 'newest') {
    p.takes = taking(p);
    p.stage = 'packet';
  }
}

/** The files state once the pull is stored: `after` is what storage holds then. */
export function endPull(p: Pull, after: Holding, now: number): CloudFiles {
  const files = p.files;
  const waiting = new Set(after.waiting.map((w) => packetName(w.device, w.seq)));
  const packets = Object.fromEntries(Object.entries(p.packets).filter(([name]) => {
    const m = PACKET.exec(name)!;
    return Number(m[2]) > (after.clock[m[1]] ?? 0) && !waiting.has(name);
  }).map(([name, f]) => [name, { ids: f.ids, ...(f.failed ? { failed: f.failed } : {}), ...(f.fed?.length ? { fed: f.fed } : {}) }]));
  let lost = files.lost;
  let held = files.held;
  const present = shown(p);
  if (present) {
    lost = lostFrom(after.clock, present, after.outbox ?? []);
    held = unlisted(present, after.waiting);
  }
  const snaps = keep(p.snaps, after.clock);
  const gap = holes(after.clock, after.waiting)[0];
  // A clean full listing judges a payment only when its pull ran every stage to the end.
  const unswept = present ? p.stage !== 'done' || p.blind : !!files.unswept;
  // Only a full listing that finds nothing missing clears it.
  const suspect = (files.suspect && !p.full) || p.racy || unswept || (!!gap && !packets[gap]) ||
    Object.values(packets).some((f) => f.failed) || stuck(snaps, after.clock).length > 0;
  let { relistAt, relistDelay } = files;
  if (!suspect) relistAt = relistDelay = 0;
  else if (p.full || !files.suspect) {
    // A pull cut short says nothing new: it does not stretch the delay.
    relistDelay = p.blind ? Math.max(FIRST_RELIST, relistDelay) : p.full && files.suspect ? Math.min(MAX_RELIST, Math.max(FIRST_RELIST, relistDelay * 2)) : FIRST_RELIST;
    relistAt = now + relistDelay;
  }
  // A snapshot may have filled what was missing: the listing that tells is due now.
  if (p.takes.length && suspect && !p.full) relistAt = now;
  // A listing with no feed after it is checked an hour later; that check stands on its own date.
  // A check date further away than the check itself comes from a wrong clock: this listing is the check.
  const due = (files.checkAt ?? 0) <= p.began || (files.checkAt ?? 0) - p.began > CHECK;
  const checkAt = p.unchecked ? now + CHECK : p.clean && !unswept && due ? 0 : files.checkAt ?? 0;
  return {
    cursor: p.cursor, packets, snaps, gone: p.gone, lost, held, suspect, relistAt, relistDelay, total: p.total,
    ...(checkAt ? { checkAt } : {}), ...(unswept ? { unswept: true as const } : {}),
  };
}

/**
 * The snapshot entries worth keeping, per maker: the newest recovery snapshot and the newest ordinary one
 * whose clock is known, recovery snapshots newer than that not read yet, broken files newer than these,
 * failed reads still needed, and whatever the feed added and search does not show yet. A maker's older snapshots hold no more; a full listing shows them again if needed.
 */
function keep(snaps: Record<string, Snap>, holds: Clock): Record<string, Snap> {
  const need = needs(snaps, holds);
  const out: Record<string, Snap> = {};
  const settled = new Set<string>();
  for (const { id, name } of byNewest(snaps)) {
    const snap = snaps[id];
    const kind = makerOf(name) + name[0];
    // What the feed added and search does not show yet is kept: a full listing could not tell it again.
    if (snap.fed) out[id] = snap;
    else if (snap.failed) {
      if (need(id)) out[id] = snap;
    } else if (!settled.has(kind)) {
      if (snap.broken) out[id] = snap;
      // A recovery snapshot not read yet is kept to be read; only one whose clock is known rules out older ones,
      // since what they cover is what the cloud is known to give back.
      else if (snap.clock) (out[id] = snap), settled.add(kind);
      else if (RECOVERY.test(name)) out[id] = snap;
    }
    if (snap.fed && snap.clock) settled.add(kind);
  }
  return out;
}

/** This device wrote a snapshot: it covers `clock`. */
export function wrote(files: CloudFiles, file: CloudFile, clock: Clock): CloudFiles {
  return { ...files, total: Math.max(files.total, total(clock)), snaps: keep({ ...files.snaps, [file.id]: { name: file.name, clock } }, clock) };
}
