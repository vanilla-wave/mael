// The sync loop. Local edits become packets, other devices' packets are merged in, and both are
// stored in one storage transaction; packets are uploaded after that, in order. Storage holds all
// the loop needs between runs, so a crash or a lost answer at any point only repeats work.
//
// Records (opaque to storage): 'state' (binding, clock, cursor, files still to read, packets waiting), 'page:<id>'
// (retained versions of a page), 'in:<device>.<seq>' (the bytes of a packet read and waiting) and
// 'out:<device>.<seq>' (the bytes of a packet not uploaded yet).
// Cloud files: 'p.<device>.<seq>.json' packets ('p.<device>.<seq>.more.json' when more packets of its group
// follow; a group is read only once its last packet is listed), 's.<total>.<device>.json' snapshots written to spare a
// new device the packets, and 'r.<total>.<device>.json' recovery snapshots, written to give back what
// the cloud lost or what only a housekeeping snapshot held; total is the number of packets a snapshot
// covers. Names only say which files to read; identity is what is inside, and a packet counts as
// delivered only once its upload was confirmed.
//
// Files in the cloud can be lost. Which file went is never asked (a listing may lag both ways; the feed is
// complete from its cursor on, and read after every listing from the old one). A debt comes from three
// sources: a removal in the feed, or an expired cursor, makes one of all this device holds; a recovery
// snapshot the check of a listing without an old cursor no longer shows counts as a removal; and a
// housekeeping snapshot taken in, when joining or for a gap, owes what neither a packet this device holds
// nor a recovery snapshot does. Once removals are quiet a minute (ten minutes at most) it writes a recovery
// snapshot if the live ones do not cover what of the debt it has applied. Every device reads each live
// recovery snapshot once and takes it in. Every file still to read is in one list, read by one reader.
//
// A restored backup or a copied profile would go on under the id of the original, and two devices under one
// id make versions nobody can tell apart. So a copy is recognised before it makes anything: the state keeps
// the place it was written in, and a device whose stored place is not the present one takes a new id first.
// What it packaged before keeps its id and bytes; the original sends the same. A place known before and unknown
// now counts as another one, and the other way round. A platform that never knows a place (the web) stays at
// null: only packets under its id that it did not make tell it, as after a backup restored once the original is gone.

import { StaleWrite, newId, type Note, type SyncBackend, type SyncCommit, type SyncQuery, type SyncRead } from '../core';
import { earlier as shippedBefore, seed as examples } from '../seed';
import {
  FORMAT, Replica, decodingUtf8, encodePacket, encodeSnapshot, isDevice, parsePacket, parseSnapshot, same, wireVersion,
  type Clock, type Packet, type ShippedText, type SyncSnapshot,
} from './merge';
import { Jobs } from './jobs';
import { CloudError, abortError, untilAborted, type CloudFile, type CloudProvider } from './provider';

/**
 * off: not connected. synced: everything here is in the cloud and everything there is here.
 * working: an exchange is due or running. offline: waiting for the network. signin: access
 * expired; nothing happens until sync() is called after signing in. full: the cloud is full.
 * account: the notebook is connected to another account. update: the cloud holds files of a newer
 * version; nothing is applied or sent until the app is updated. damaged: a cloud file cannot be
 * read or is missing (`file`), or a page here cannot be sent (`page`); the rest goes on.
 */
export type SyncState = 'off' | 'synced' | 'working' | 'offline' | 'signin' | 'full' | 'account' | 'update' | 'damaged';

export type SyncStatus = {
  state: SyncState;
  file?: string;
  page?: string;
  /** When this device last exchanged everything: read to the end, stored, uploaded, nothing missing. */
  synced: number | null;
  /** Local changes not in the cloud yet: pages not packaged plus packets not uploaded. */
  unsent: number;
};

/** Pages not in the trash, here and in the cloud, before connecting; `partial`: not everything listed could be taken in, so the cloud count may be off either way. */
export type SyncPreview = { here: number; cloud: number; partial?: true };

type Timer = unknown;

export type SyncOptions = {
  backend: SyncBackend;
  provider: CloudProvider;
  /** Names the cloud and the account in it. Nothing is exchanged for records bound to another account. */
  account: string;
  /** Where this installation runs, the same on every start there and another after a copy; null: unknown, which differs from any known place. */
  place?: string | null;
  /** The example pages every fresh install starts with, as every device derives them. */
  seed?: Record<string, Note>;
  /** Texts the example pages had in earlier versions: a page that still shows one is untouched. */
  earlier?: Record<string, readonly ShippedText[]>;
  /** After a local edit, in ms. Later edits never push an exchange further away. */
  editDelay?: number;
  /** Between exchanges when nothing happens, in ms. */
  interval?: number;
  /** Packets beyond the newest snapshot after which this device writes one. */
  snapshotEvery?: number;
  /** In ms: a debt waits for removals to be quiet this long, so that a deletion reported in parts is one loss. */
  quiet?: number;
  /**
   * In bytes, about 1 MB: joining packages the pages here in one step, cut into packets of about this much, one
   * group that readers take in whole, then stores everything in one commit. A long upload drops what arrived from
   * storage after about four times this much.
   */
  portion?: number;
  /** One engine per notebook across tabs. Null: no lock. */
  locks?: Pick<LockManager, 'request'> | null;
  lockName?: string;
  now?: () => number;
  random?: () => number;
  setTimer?: (run: () => void, ms: number) => Timer;
  clearTimer?: (timer: Timer) => void;
  /** The pause after each slice of work that grows with the notebook, to let the app run. Default: a timer of 0 ms. */
  pause?: () => Promise<void>;
};

/** A file still to read: its copies; what reading gave (a mark for the next full listing); when it last timed out, or as a part of a group failed (read last, the longest ago first); when a recovery snapshot was first listed. */
type Listed = { ids: string[]; failed?: 'missing' | 'broken'; late?: number; at?: number };

type State = {
  account: string;
  device: string;
  /** The place the device took this id in; absent in states written before places. */
  place?: string | null;
  clock: Clock;
  /** Packets read and waiting for a packet before them, a base, or the rest of their group; each one's bytes are its record. */
  waiting: Waiting[];
  cursor: string | null;
  files: Record<string, Listed>;
  /** The most packets a snapshot in the cloud covers, as last listed. */
  snapshot: number;
  /** Pending pages that are not valid pages: they stay here as they are. */
  rejected: string[];
  /** Something listed gave no packet, or a packet is missing: list everything again at `relistAt`. */
  suspect: boolean;
  relistAt: number;
  relistDelay: number;
  /** When this device last exchanged everything. */
  synced: number | null;
  /** The revision of the commit that wrote this state. */
  gen: string;
  /** What this device held when the cloud reported a removal, owed until the live recovery snapshots cover it. */
  debt: Clock | null;
  /** When the first and the latest removal behind the debt came. */
  debtSince: number;
  debtAt: number;
  /** The live recovery snapshots, by file id: what each covers once read, or that it is no snapshot. */
  recs: Record<string, Recovery>;
  /** A listing without an old cursor (joining, an expired cursor) is checked by another at this time, or 0. */
  checkAt: number;
  /** Listed snapshots a gap search read, all they hold in: not read again while the gap stays. */
  looked: string[];
};

/** What the state keeps of a packet that waits: enough for holes and groups. Its bytes are the record 'in:<device>.<seq>'. */
type Waiting = { device: string; seq: number; more?: true; base: Clock };

/** A live recovery snapshot that was read: what it covers. */
type Recovery = { name: string; clock: Clock };

/** What the reads of a pass gave: packets, recovery snapshots read (and their snapshots), housekeeping ones. */
type Got = { packets: Map<string, Packet>; recs: Record<string, Recovery>; takes: SyncSnapshot[]; based: SyncSnapshot[] };

type Pulled = {
  /** The device the pull began under: another one means another connection began meanwhile. */
  device: string;
  cursor: string | null;
  files: Record<string, Listed>;
  packets: Packet[];
  /** Highest sequence listed per device; `racy`: files were removed while a full listing ran. */
  listed: Clock;
  snapshot: number;
  full: boolean;
  racy: boolean;
  /** A read failed: what was read is stored first, then this goes through the gate. */
  error?: unknown;
  /** The live recovery snapshots; snapshots to take in; a removal or an expired cursor; the next check listing. */
  recs: Record<string, Recovery>;
  takes: SyncSnapshot[];
  loss: boolean;
  /** What snapshots taken in hold alone: owed as after a loss. */
  owed: Clock | null;
  checkAt: number;
  looked: string[];
};

/** `outbox`: the keys of the packets to upload; `made`: the bytes of those this exchange made. */
type Stored = { state: State; outbox: string[]; made: Map<string, string> };

/** What the status is derived from: one storage read, nothing else. */
type Facts = {
  bound: 'none' | 'this' | 'other';
  unsent: number;
  /** Pending pages that can be packaged, or packets not uploaded. */
  due: boolean;
  page?: string;
  file?: string;
  /** Names listed and not read yet, or a listing still owed. */
  open: boolean;
  synced: number | null;
};

/** The cloud holds files of a newer version: update the app. */
export class UpdateNeeded extends Error {}

/** Storage shows no connection to this account: the job ends there, off or halted. */
class Unbound extends Error {}



const STATE = 'state';
const PAGE = 'page:';
const OUT = 'out:';
const IN = 'in:';
const inKey = (w: { device: string; seq: number }) => `${IN}${w.device}.${w.seq}`;
const PACKET = /^p\.([A-Za-z0-9_-]{1,64})\.([1-9]\d{0,14})(\.more)?\.json$/;
const SNAPSHOT = /^s\.(\d{1,15})\.([A-Za-z0-9_-]{1,64})\.json$/;
const RECOVERY = /^r\.(\d{1,15})\.([A-Za-z0-9_-]{1,64})\.json$/;
const packetName = (device: string, seq: number, more = false) => `p.${device}.${seq}${more ? '.more' : ''}.json`;
/** The name a packet of `files` is listed under, with more of its group to follow or not; else the plain one. */
const listedName = (files: Record<string, Listed>, device: string, seq: number) =>
  files[packetName(device, seq, true)] ? packetName(device, seq, true) : packetName(device, seq);
const outKey = (p: Packet) => `${OUT}${p.device}.${p.seq}${p.more ? '.more' : ''}`;
/**
 * The outbox records of the packets one storage transaction stores, in the order they were made: one group, in
 * which every packet but the last says that more follow. Bytes given are those of the packet as given.
 */
function grouped(made: Array<{ packet: Packet; bytes?: string }>): Array<[string, string]> {
  return made.map(({ packet, bytes }, i) => {
    const p: Packet = i < made.length - 1 && !packet.more ? { ...packet, more: true } : packet;
    return [outKey(p), p === packet && bytes !== undefined ? bytes : encodePacket(p)];
  });
}
/** Every record key a read shows, with its value or without: a backend may return more than was asked for. */
const keysOf = (read: SyncRead) => [...new Set([...(read.keys ?? []), ...read.records.map(([key]) => key)])];
const outKeys = (read: SyncRead) => keysOf(read).filter((key) => key.startsWith(OUT));
// What reads ask storage for. Most need the state, the outbox by its keys and the pending ids: work that does
// not grow with the notebook. The pages' records are read only to rebuild the replica, and the notes only
// where they are merged.
const LOOK: SyncQuery = { records: [STATE], keys: [OUT + '*'], pendingNotes: false };
const MERGE: SyncQuery = { records: [STATE], keys: [OUT + '*', IN + '*'] };
const PAGES: SyncQuery = { records: [STATE, PAGE + '*', IN + '*'], pendingNotes: false };
const EVERY_KEY: SyncQuery = { records: [STATE], keys: ['*'], pendingNotes: false };
const total = (clock: Clock) => Object.values(clock).reduce((a, b) => a + b, 0);
const ATTEMPTS = 8;
/** Work that grows with the notebook goes in slices of this many ms, with a pause after each. */
const SLICE = 8;
const clock = () => globalThis.performance?.now() ?? Date.now();
/** A page nobody sees: browsers hold its timers back to once a second or a minute, and nobody waits for it. */
const hidden = () => (globalThis as { document?: { visibilityState?: string } }).document?.visibilityState === 'hidden';
const MAX_BACKOFF = 10 * 60_000;
/** Packets read per exchange, a group counting as one: what was read is stored before the next batch. */
const BATCH = 50;
const FIRST_RELIST = 5000;
const MAX_RELIST = 4 * 3600_000;
const HOUR = 3600_000;
/** A debt waits for the first removal behind it this long at most. */
const MAX_QUIET = 10 * 60_000;
/** Packets read from storage at a time to upload them. */
const UPLOAD_READ = 4;

/** The UTF-8 length of a text, without encoding it. */
function utf8Length(text: string): number {
  let n = text.length;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    // Two bytes below U+0800, three above, four for a surrogate pair (two units).
    if (c >= 0x80) n += c >= 0x800 && (c < 0xd800 || c > 0xdfff) ? 2 : 1;
  }
  return n;
}

/** The size of a stored note; a deletion has none to speak of. */
const size = (raw: unknown) => (raw === undefined ? 64 : utf8Length(typeof raw === 'string' ? raw : JSON.stringify(raw) ?? ''));

/** An unreadable note record: never a page, never a deletion. */
const INVALID = {};
/** Errors about the connection or the account end a run of reads; any other is about one file. */
const ofConnection = (e: unknown) => e instanceof CloudError && ['offline', 'rate', 'auth', 'full'].includes(e.kind);

/** Example pages as every device derives them: the same note whenever the app was installed. */
export function exampleSeed(): Record<string, Note> {
  return Object.fromEntries(Object.entries(examples.notes).map(([id, n]) => [id, { ...n, createdAt: 0, updatedAt: 0 }]));
}

/** A stored note as the merge rules see it: anything but an object is unreadable, never a deletion. */
function parseRaw(raw: unknown): unknown {
  let value = raw;
  if (typeof raw === 'string') {
    try {
      value = JSON.parse(raw);
    } catch {
      return INVALID;
    }
  }
  return value !== null && typeof value === 'object' ? value : INVALID;
}


function readState(read: SyncRead): State | null {
  const raw = read.records.find(([key]) => key === STATE)?.[1];
  if (!raw) return null;
  const state = { debt: null, debtSince: 0, debtAt: 0, recs: {}, checkAt: 0, looked: [], ...(JSON.parse(raw) as Partial<State>) } as State;
  // Whole packets, as states kept them before: their bytes have no record, so they are read again (rebuild()).
  state.waiting = state.waiting.map((w) => ('pages' in w ? waitingOf(w as unknown as Packet) : w));
  return state;
}

const covers = (clock: Clock, other: Clock) => Object.entries(other).every(([d, s]) => (clock[d] ?? 0) >= s);
const joined = (...clocks: Clock[]) => {
  const out: Clock = {};
  for (const c of clocks) for (const [d, s] of Object.entries(c)) out[d] = Math.max(out[d] ?? 0, s);
  return out;
};
/** What the live recovery snapshots are known to give back. */
const paid = (recs: Record<string, Recovery>) => joined(...Object.values(recs).map((r) => r.clock));
const isSnapshot = (read: SyncSnapshot | string | null): read is SyncSnapshot => !!read && typeof read === 'object';
const of = (r: Recovery) => RECOVERY.exec(r.name)!;
/** Drops the recovery snapshots a larger one of the same maker covers: a device's clock only grows. */
function dominated(recs: Record<string, Recovery>) {
  for (const id of Object.keys(recs)) if (Object.values(recs).some((r) => of(r)[2] === of(recs[id])[2] && Number(of(r)[1]) > Number(of(recs[id])[1]))) delete recs[id];
}
/** When a debt may be judged: the removals quiet for a while, or ten minutes after the first. */
const debtDue = (state: State, quiet: number) => Math.min(state.debtAt + quiet, state.debtSince + MAX_QUIET);

/** The account storage shows the notebook connected to, or null. */
export const boundAccount = (read: SyncRead): string | null => readState(read)?.account ?? null;
/** A read that is enough for boundAccount(): the state alone. */
export const BINDING: SyncQuery = { records: [STATE], pendingNotes: false };
/** The account bound, null also when the state record does not read. */
function boundOrNull(read: SyncRead): string | null {
  try {
    return boundAccount(read);
  } catch {
    return null;
  }
}

const bases = new WeakMap<Packet, Waiting>();
/** What the state keeps of a waiting packet: its place, and all it is made on in one clock. */
function waitingOf(p: Packet): Waiting {
  let w = bases.get(p);
  if (!w) {
    const base: Clock = {};
    for (const c of p.pages) for (const [d, s] of Object.entries('root' in c ? c.after ?? {} : c.base)) base[d] = Math.max(base[d] ?? 0, s);
    bases.set(p, (w = { device: p.device, seq: p.seq, ...(p.more ? { more: true as const } : {}), base }));
  }
  return w;
}
const waitingAll = (packets: Iterable<Packet>) => [...packets].map(waitingOf);

/** Per device, the highest packet the given packets are or name as a base. */
function tops(packets: readonly Waiting[]): Clock {
  const top: Clock = {};
  const raise = (d: string, s: number) => (top[d] = Math.max(top[d] ?? 0, s));
  for (const p of packets) {
    raise(p.device, p.seq);
    for (const [d, s] of Object.entries(p.base)) raise(d, s);
  }
  return top;
}

/** Per provider object, outliving engines and connections: the cloud's retry deadline. */
const deadlines = new WeakMap<CloudProvider, { at: number }>();

// The only way to the cloud: refuses every request before the cloud's retryAfter, and records a
// retryAfter the moment it arrives, whatever the caller then does with the error. Only time clears it.
// A call settles at once when its signal aborts, even if the provider never answers.
function paced(provider: CloudProvider, now: () => number, answered: () => void) {
  const deadline = deadlines.get(provider) ?? { at: 0 };
  deadlines.set(provider, deadline);
  const call = async <T>(run: () => Promise<T>, signal?: AbortSignal): Promise<T> => {
    // Checked when the request goes out, not before: a deadline recorded meanwhile holds it too.
    const answer = Promise.resolve().then(() => {
      if (signal?.aborted) throw abortError();
      const left = deadline.at - now();
      if (left > 0) throw new CloudError('rate', 'Waiting as the cloud asked', Math.ceil(left / 1000));
      let sent: Promise<T>;
      try {
        sent = Promise.resolve(run());
      } catch (e) {
        sent = Promise.reject(e);
      }
      // Recorded on the provider's own answer, the moment it arrives (also when the caller stopped waiting).
      sent.then(answered, (e: unknown) => {
        if (e instanceof CloudError && e.retryAfter) deadline.at = Math.max(deadline.at, now() + e.retryAfter * 1000);
      });
      return sent;
    });
    return untilAborted(answer, signal);
  };
  const cloud: CloudProvider = {
    changes: (cursor, signal) => call(() => provider.changes(cursor, signal), signal),
    read: (id, signal) => call(() => provider.read(id, signal), signal),
    create: (name, data, signal) => call(() => provider.create(name, data, signal), signal),
    remove: (id, signal) => call(() => provider.remove(id, signal), signal),
  };
  return { cloud, deadline };
}

/** A failed read that stops an exchange before its upload: access, or the cloud's pace. */
const stops = (e: unknown) => e instanceof CloudError && (e.kind === 'auth' || e.kind === 'rate');
/**
 * What failed for the line: the first error, whether it stops the exchange (access, the cloud's pace), whether
 * the line is down (two files in a row offline: the reader stops; a gap search counts afresh).
 */
/** `unread`: a snapshot newer than the one taken in did not read, or was not there to read. */
type Fail = { error?: unknown; stop?: boolean; at?: string; down?: boolean; offline?: number; unread?: boolean };
/**
 * What a housekeeping snapshot holds that neither a listed packet nor a read recovery snapshot does: whoever
 * takes it in owes it, as it never saw those packets go.
 */
function lone(clock: Clock, given: Clock, listed: (device: string, seq: number) => boolean): Clock | null {
  const out = Object.entries(clock).filter(([d, top]) => {
    for (let seq = (given[d] ?? 0) + 1; seq <= top; seq++) if (!listed(d, seq)) return true;
    return false;
  });
  return out.length ? Object.fromEntries(out) : null;
}

/** A failed read stops only that file, kept for the status; access and the cloud's pace stop the exchange. */
function onlyThisFile(e: unknown, fail: Fail, again = false): null {
  if (!ofConnection(e)) throw e;
  if (stops(e)) [fail.error, fail.stop] = [e, true];
  else fail.error ??= e;
  // Another copy of the same name counts once.
  if (!again && e instanceof CloudError && e.kind === 'offline' && (fail.offline = (fail.offline ?? 0) + 1) >= 2) fail.down = true;
  return null;
}

/** A replica of what the cloud serves a new device, for a count. */
function fromCloud(device: string, cloud: { snapshot: SyncSnapshot | null; takes: SyncSnapshot[]; packets: Packet[] }) {
  const replica = cloud.snapshot ? Replica.fromSnapshot(device, cloud.snapshot) : Replica.create(device);
  // The snapshots, then the packets they do not cover, which came after them.
  for (const t of cloud.takes) if (!covers(replica.applied(), t.clock)) replica.takeIn(t);
  replica.receive(cloud.packets);
  return replica;
}

/** An error that halts the engine (signing in, an app update): it wins over an error met after it. */
const halts = (e: unknown) => e instanceof UpdateNeeded || (e instanceof CloudError && e.kind === 'auth');

/**
 * Names of listed packets that are in no group all here, listed or read: not there yet, so neither read, nor a
 * sign that anything is missing, nor a timeout that counts. A part with more to follow is one until its group
 * is all listed; a packet that ends a group never is.
 */
function loose(names: Iterable<string>, waiting: readonly Waiting[]): Set<string> {
  const listed = [...names].filter((name) => PACKET.test(name));
  const grouped = new Set(groupsOf(new Set([...listed, ...waiting.map((p) => packetName(p.device, p.seq, !!p.more))])).flat());
  return new Set(listed.filter((name) => !grouped.has(name)));
}

/** Whether anything listed can be read: a snapshot, or a packet of a group all here that did not fail. */
function readable(files: Record<string, Listed>, waiting: readonly Waiting[], clock: Clock): boolean {
  if (Object.entries(files).some(([name, f]) => !PACKET.test(name) && !f.failed)) return true;
  return listedParts(files, waiting).some((names) => names.some((name) => {
    const m = PACKET.exec(name)!;
    return !files[name].failed && Number(m[2]) > (clock[m[1]] ?? 0);
  }));
}

/** Per group all here, listed or waiting (read before, as a listing may lag), the parts still to read. */
function listedParts(files: Record<string, Listed>, waiting: readonly Waiting[]): string[][] {
  const read = new Set(waiting.map((p) => packetName(p.device, p.seq, !!p.more)));
  return groupsOf(new Set([...Object.keys(files), ...read]))
    .map((names) => names.filter((name) => files[name] && !read.has(name))).filter((names) => names.length);
}

/**
 * The packets among `names` by group, as the names show them: a device's run of numbers without a gap, up to one
 * that ends a group. A run with a number missing, or not ended yet, is no group (yet).
 */
function groupsOf(names: Iterable<string>): string[][] {
  const devices = new Map<string, Array<[number, string, boolean]>>();
  for (const name of names) {
    const m = PACKET.exec(name);
    if (!m) continue;
    if (!devices.has(m[1])) devices.set(m[1], []);
    devices.get(m[1])!.push([Number(m[2]), name, !!m[3]]);
  }
  const out: string[][] = [];
  for (const list of devices.values()) {
    let run: string[] = [];
    let last = 0;
    for (const [seq, name, more] of list.sort((a, b) => a[0] - b[0])) {
      if (run.length && seq !== last + 1) run = [];
      run.push(name);
      last = seq;
      if (!more) [out[out.length], run] = [run, []];
    }
  }
  return out;
}

/**
 * The first packet a device is known to have made that is neither applied nor here, if any, as `files` lists it.
 * One listed that neither failed nor timed out is on its way: a part of a group waits for the rest of it, unless
 * what is needed ends in that group and the rest is not listed.
 */
function hole(clock: Clock, packets: readonly Waiting[], files: Record<string, Listed> = {}): string | undefined {
  const have = new Set(packets.map((p) => p.device + '.' + p.seq));
  const parts = new Set(packets.filter((p) => p.more).map((p) => p.device + '.' + p.seq));
  const top = tops(packets);
  const here = (d: string, s: number) => {
    const f = files[listedName(files, d, s)];
    return have.has(d + '.' + s) || (!!f && !f.failed && !f.late);
  };
  const more = (d: string, s: number) => parts.has(d + '.' + s) || !!files[packetName(d, s, true)];
  for (const d of Object.keys(top).sort()) {
    let s = (clock[d] ?? 0) + 1;
    while (s <= top[d] && here(d, s)) s++;
    if (s <= top[d]) return listedName(files, d, s);
    if (top[d] <= (clock[d] ?? 0)) continue;
    // What is needed ends in a group not all listed: the rest of it is missing. A later group is not needed.
    while (more(d, s - 1) && here(d, s)) s++;
    if (more(d, s - 1)) return listedName(files, d, s);
  }
  return undefined;
}

/**
 * Stored packets in an order readers can apply as they come: a packet after every one it names as a base.
 * Under one id that is the order of its numbers, and nothing is read; only ids it had before need the bases.
 */
export function inOrder(outbox: Array<[string, string]>, parse: typeof parsePacket = parsePacket) {
  const stored = outbox.map(([key, bytes]) => ({ key, bytes, device: key.slice(OUT.length).split('.')[0], seq: Number(key.split('.')[1]) }))
    .sort((x, y) => (x.device < y.device ? -1 : x.device > y.device ? 1 : x.seq - y.seq));
  if (new Set(stored.map((p) => p.device)).size < 2) return stored;
  const parts = new Set(stored.filter((p) => p.key.endsWith('.more')).map((p) => p.device + '.' + p.seq));
  const left = stored.map((p) => {
    const parsed = parse(p.bytes);
    // A page at a time: a packet may hold more pages than a call takes arguments.
    const needs: Clock = { [p.device]: p.seq - 1 };
    for (const c of parsed.ok ? parsed.value.pages : []) {
      for (const [d, s] of Object.entries('root' in c ? c.after ?? {} : c.base)) needs[d] = Math.max(needs[d] ?? 0, s);
    }
    // A packet of a group is taken in with all of it: one made on it goes after its last packet.
    for (const d of Object.keys(needs)) while (d !== p.device && parts.has(d + '.' + needs[d])) needs[d]++;
    return { ...p, needs };
  });
  const order: typeof left = [];
  while (left.length) {
    // The first whose bases none of the rest holds; by name when all wait (which a device cannot make).
    const i = Math.max(0, left.findIndex((p) => !left.some((q) => q !== p && (p.needs[q.device] ?? 0) >= q.seq)));
    order.push(...left.splice(i, 1));
  }
  return order;
}

/**
 * One job at a time: connect, disconnect, an exchange, a look (read storage and show it), a preview.
 * Only the running job reads storage, calls the cloud, and changes the merge state, the binding and
 * the facts. From outside come only flags and counters, scheduled or queued jobs, and aborts.
 */
export class SyncEngine {
  private readonly backend: SyncBackend;
  /** The cloud, behind its pace: the provider itself is kept nowhere else. */
  private readonly cloud: CloudProvider;
  private readonly deadline: { at: number };
  private readonly account: string;
  private readonly place: string | null;
  private readonly seed: Record<string, Note>;
  private readonly earlier: Record<string, readonly ShippedText[]>;
  private readonly editDelay: number;
  private readonly interval: number;
  private readonly snapshotEvery: number;
  private readonly quiet: number;
  private readonly portion: number;
  private readonly locks: Pick<LockManager, 'request'> | null;
  private readonly lockName: string;
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly setTimer: (run: () => void, ms: number) => Timer;
  private readonly clearTimer: (timer: Timer) => void;
  private readonly pause: () => Promise<void>;

  private current: SyncStatus = { state: 'off', synced: null, unsent: 0 };
  private readonly listeners = new Set<() => void>();
  /** The merge state as of the commit that wrote `gen`; rebuilt from records whenever they moved. */
  private replica: Replica | null = null;
  private gen = '';
  /** A waiting packet without its record, or the other way round: list everything, so that it is read again. */
  private relist = false;
  /** keep() stored packets the replica does not hold: until an exchange stores, the next one rebuilds. */
  private kept = false;
  /** Outbox keys whose upload was confirmed, maybe still stored. */
  private sent = new Set<string>();
  private failures = 0;

  // The status: storage facts from the last read, and what only this engine knows.
  private facts: Facts | null = null;
  /** Edits saved, and how many the last observed read can show: counted when that read began. */
  private edits = 0;
  private seen = 0;
  /** Likewise, times the facts became old (storage announced as moved, a job cut short) and how many a read can show. */
  private told = 0;
  private heard = 0;
  private readonly marks = new WeakMap<SyncRead, [edits: number, told: number]>();
  private get dirty() { return this.edits > this.seen; }
  private get stale() { return this.told > this.heard; }
  /** Packets a pull saw in the cloud that no storage read has shown yet: stored by an exchange or a join of
   * this engine, or found in a later read (another tab stored them). */
  private readonly behind = new Set<string>();
  private busy = false;
  private joining = false;
  private error: 'offline' | 'full' | 'other' | null = null;
  private halt: 'auth' | 'account' | 'update' | null = null;
  /** A full exchange not stored yet: the time is stored at most once an hour. */
  private full: number | null = null;
  private snapshotAt = 0; // No snapshot before this: one failed.
  private recoveryAt = 0; // No recovery snapshot before this: writing one failed other than for the line.

  /** One job at a time; at most one exchange and one look wait, asking again joins the waiting one. */
  private readonly jobs = new Jobs(() => this.next());
  /** What the next step after an empty queue follows: jobs were aborted, or a look or the lock failed. */
  private cut = false;
  private stumbled = false;
  /** The look that waits is to exchange at once: after a lock grant, or the first one of a start(). */
  private eager = false;

  // Pace: started by the app; the tab lock; kick() schedules, the gate in exchange() decides.
  private on = false;
  private lock: AbortController | null = null;
  private held = false;
  /**
   * The binding (its device id) the lock, its place in line and a sign-in halt belong to: the last one this
   * tab stored or followed; foreign() decides on any other. `storing`: the one a commit of this tab is about
   * to store, accepted as well until a read shows which of the two storage holds, as a commit may be applied
   * and still fail for the caller.
   */
  private binding: string | null = null;
  private storing: string | null = null;
  /** Settles once this tab knows whether it holds the lock. */
  private ready: Promise<void> = Promise.resolve();
  /** No exchange before this, after a failure; the cloud's own deadline is kept by paced(). */
  private backoffAt = 0;
  private timer: Timer | undefined;
  private due = Infinity;

  constructor(options: SyncOptions) {
    this.backend = options.backend;
    this.account = options.account;
    this.place = options.place || null;
    this.seed = options.seed ?? exampleSeed();
    this.earlier = options.earlier ?? (options.seed ? {} : shippedBefore);
    this.editDelay = options.editDelay ?? 3000;
    this.interval = options.interval ?? 10 * 60_000;
    this.snapshotEvery = options.snapshotEvery ?? 200;
    this.quiet = options.quiet ?? 60_000;
    this.portion = Math.max(1, options.portion ?? 1 << 20);
    const nav = (globalThis as { navigator?: { locks?: LockManager } }).navigator;
    this.locks = options.locks === undefined ? nav?.locks ?? null : options.locks;
    this.lockName = options.lockName ?? 'mael-sync';
    this.now = options.now ?? Date.now;
    ({ cloud: this.cloud, deadline: this.deadline } = paced(options.provider, this.now, () => this.answered()));
    this.random = options.random ?? Math.random;
    this.setTimer = options.setTimer ?? ((run, ms) => setTimeout(run, ms));
    this.clearTimer = options.clearTimer ?? ((t) => clearTimeout(t as ReturnType<typeof setTimeout>));
    this.pause = options.pause ?? (() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
  }

  status(): SyncStatus {
    return this.current;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }

  // Begins exchanging, if this notebook is connected to this account. The caller calls it again on
  // every write another tab announces (and only then; edited() is for this tab's own saves): each call
  // queues a look, and the look decides.
  start(): void {
    // Storage may have moved (an announcement, or while stopped): the facts are old until a read that
    // begins now. Reported last, so a listener that stops the engine has the last word.
    const first = !this.on;
    this.on = true;
    this.told++;
    void this.look(first);
    this.report();
  }

  /** Stops exchanging and ignores every answer still on its way. Records stay. */
  stop(): void {
    this.on = false;
    this.abort();
    this.release();
    // The status then shows storage as it is.
    void this.look();
  }

  /**
   * Stops as stop() does, but keeps the tab lock or its place in line: a connect cut short may have
   * written the binding, and no other tab exchanges before the caller decides, by start() or stop().
   */
  interrupt(): void {
    this.on = false;
    this.abort();
    this.clear();
  }

  /** A local edit was saved. */
  edited(): void {
    this.edits++;
    this.report();
    this.kick(this.editDelay);
  }

  /** The app came back to the foreground, or the network came back: a wait for the network ends. */
  wake(): void {
    if (this.error === 'offline') this.backoffAt = 0;
    this.kick(0);
  }

  /** Exchanges now, also after signing in again or during a backoff. Resolves when that exchange is over. */
  async sync(): Promise<void> {
    if (this.halt === 'auth') this.halt = null;
    this.backoffAt = 0;
    if (!this.on) return;
    if (!this.held) await this.look();
    await this.ready;
    if (!this.held || this.halt) return;
    this.clear();
    await this.exchange();
  }

  /** Counts pages here and in the cloud without writing anything. */
  async preview(): Promise<SyncPreview> {
    const counted = await this.jobs.add(async (signal) => {
      const cloud = await this.fetchCloud(signal);
      // A file that cannot be read now is not counted; the line down, access or the cloud's pace are an answer.
      if (cloud.error && (cloud.down || stops(cloud.error))) throw cloud.error;
      const replica = fromCloud('preview', cloud);
      // A group not all listed yet is not there yet.
      const parts = loose(Object.keys(cloud.files), waitingAll(replica.waiting()));
      const read = await this.load(signal, 'all', { records: [], pendingNotes: false });
      const live = (n: unknown) => !!n && typeof n === 'object' && (n as Note).deletedAt === null;
      return {
        here: read.notes.filter(([, raw]) => live(parseRaw(raw))).length,
        cloud: Object.values(replica.materialize()).filter(live).length,
        // Complete only when everything listed was taken in. A packet read stays listed until stored; any
        // other entry left was not read. A packet that waits for one not listed yet counts for nothing. A
        // snapshot that does not read may hold packets nobody lists any more, and a listing that saw
        // removals may have missed files.
        ...(cloud.error || cloud.racy || cloud.unread || replica.waiting().length
          || Object.entries(cloud.files).some(([n, f]) => !parts.has(n) && (f.failed || f.late || !PACKET.test(n))) ? { partial: true as const } : {}),
      };
    });
    if (!counted) throw abortError();
    return counted;
  }

  /**
   * Connects the notebook to this account with a new device id, merges the notes here with the cloud's,
   * starts and runs the first exchange. Already connected: just starts. Rejects when the cloud cannot be
   * listed, writing nothing; stopped meanwhile, resolves. It asks for the tab lock before the binding is
   * stored, as a disconnect keeps it until the records are gone; failed, it lets the lock go.
   */
  async connect(): Promise<void> {
    this.abort();
    const joined = await this.jobs.add((signal) => this.join(signal)).catch((e: unknown) => {
      // Failed: a look shows storage as it is.
      void this.look();
      throw e;
    });
    if (!joined) return;
    // The first exchange uploads this device's pages; with a lock, once the lock is granted.
    await this.ready;
    // Another tab has the lock: the status shows storage, and the grant brings the exchange.
    await (this.held ? this.exchange() : this.look());
  }

  /**
   * Stops, and forgets the connection: every note stays here and every file stays in the cloud. The tab
   * lock is let go only once the records are gone, so no other tab exchanges meanwhile. When it rejects,
   * the notebook is still connected and this engine stays stopped, still in the lock, until start() or
   * stop(): the caller decides whether it syncs on, shows the error and offers to try again; a caller
   * that does not start it again calls stop(), or no other tab exchanges.
   * `only`: the account the disconnect is meant for. When storage shows the notebook bound to another
   * one, nothing is removed (the check and the guarded write go by one read) and it resolves false; the
   * engine then stays stopped, still in the lock, as after a rejection. Without it, whatever binding
   * there is goes, read or not.
   */
  async disconnect(only?: string): Promise<boolean> {
    this.on = false;
    this.abort();
    // A scheduled exchange goes; the lock stays until the records are gone.
    this.clear();
    let removed = true;
    await this.jobs.add(async () => {
      for (let attempt = 1; ; attempt++) {
        const read = await this.load(undefined, undefined, EVERY_KEY);
        const keys = keysOf(read);
        if (!keys.length) break;
        if (only !== undefined && ![null, only].includes(boundOrNull(read))) {
          removed = false;
          return;
        }
        try {
          await this.write({
            revision: read.revision, syncRevision: read.syncRevision, nextRevision: newId(),
            removeRecords: keys,
          });
          break;
        } catch (e) {
          if (!(e instanceof StaleWrite) || attempt >= ATTEMPTS) throw e;
        }
      }
      this.release();
      this.reset();
      this.report();
    }, { lasting: true }).catch((e: unknown) => {
      void this.look();
      throw e;
    });
    if (!removed) void this.look();
    return removed;
  }


  /** Aborts the running and waiting jobs: the facts are then old until the next read, never "synced". */
  private abort() {
    if (this.jobs.abort()) this.cut = true;
    this.told++;
    this.report();
  }

  /**
   * The queue ran empty, whatever its last job did. An engine that is on, not halted and not known to
   * be unconnected always has a next step: a job, a timer, or a wait for the lock. If it has none, a
   * look that exchanges: at once after an abort, after a look or the lock failed at a growing delay,
   * otherwise at the usual interval. A halted one whose look failed looks again too: the binding its
   * halt rests on may be gone; and so does one in line for the lock, or its facts stay unknown.
   */
  private next() {
    if (this.jobs.busy) return;
    const [cut, stumbled] = [this.cut, this.stumbled];
    [this.cut, this.stumbled] = [false, false];
    if (!this.on || (this.halt && !stumbled) || this.timer !== undefined || (this.lock && !this.held && !stumbled)) return;
    if (this.facts && this.facts.bound !== 'this') return;
    const ms = cut ? 0 : stumbled ? this.delay() : this.interval;
    this.due = this.now() + ms;
    this.timer = this.setTimer(() => {
      this.clear();
      void this.look(true);
    }, ms);
  }

  /**
   * Queues a look, or joins the one waiting: read storage, show it, and decide. Bound and not halted:
   * the lock, and an exchange at once when `now` (after a lock grant, or the first of a start()); an
   * announcement in a tab that holds the lock only refreshes the facts, and keeps the usual pace.
   */
  private look(now = false): Promise<void> {
    this.eager ||= now;
    return this.jobs.add(async (signal) => {
      const eager = this.eager;
      this.eager = false;
      const read = await this.load(signal).catch((e: unknown) => {
        // Storage did not answer: the facts are unknown, and the next step tries again, later. A halt
        // for another account came from storage too, so it goes with them; signing in and updates stay.
        if (!signal.aborted) {
          [this.stumbled, this.facts] = [true, null];
          if (this.halt === 'account') this.halt = null;
          this.report();
        }
        throw e;
      });
      const state = readState(read);
      if (this.on && (!state || state.account !== this.account)) {
        // Not connected, or connected to another account: off, ready for the next announcement.
        this.release();
        if (state) this.halt = 'account';
        else this.reset();
      } else if (this.on && this.halt === 'account') this.halt = null;
      this.foreign(state);
      this.observe(read);
      // Waiting for a sign-in or an app update: the facts only, never the lock.
      if (!this.on || !state || state.account !== this.account || this.halt) return;
      this.ask();
      if (eager) this.kick(0);
      else if (this.dirty || this.facts?.due) this.kick(this.editDelay);
    }, { name: 'look' }).then(() => {}, () => {});
  }

  /** Queues an exchange, or joins the one waiting. The gate: the lock, no halt, the cloud's permission. */
  private exchange(): Promise<void> {
    return this.jobs.add(async (signal) => {
      if (!this.on || !this.held || this.halt) return;
      if (this.now() < Math.max(this.deadline.at, this.backoffAt)) return this.kick(0);
      this.busy = true;
      try {
        await this.cycle(signal);
      } finally {
        this.busy = false;
        this.report();
      }
    }, { name: 'exchange' }).then(() => {}, () => {});
  }

  /** Asks for the tab lock once; a second tab waits in line without holding up its callers. */
  private ask() {
    if (this.lock) return;
    const lock = (this.lock = new AbortController());
    let known = () => {};
    this.ready = new Promise<void>((resolve) => (known = resolve));
    const hold = () => new Promise<void>((release) => {
      known();
      if (lock.signal.aborted) return release();
      this.held = true;
      lock.signal.addEventListener('abort', () => release());
      // Granted: a fresh look decides, and exchanges at once.
      void this.look(true);
    });
    // Refused (not given up by release()): the next look asks again.
    const refused = () => {
      known();
      if (this.lock !== lock || lock.signal.aborted) return;
      [this.lock, this.held, this.stumbled] = [null, false, true];
      // A timer of the lost lock goes too: the next step asks for the lock again soon.
      this.clear();
      this.next();
    };
    const locks = this.locks;
    if (!locks) return void hold();
    // Granted later, as Web Locks are.
    locks.request(this.lockName, { ifAvailable: true }, (granted) => {
      if (granted) return hold();
      known();
      if (!lock.signal.aborted) locks.request(this.lockName, { signal: lock.signal }, hold).catch(refused);
    }).catch(refused);
  }

  /** Lets go of the lock (or the place in its line), and of a scheduled exchange. */
  private release() {
    this.lock?.abort();
    this.lock = null;
    this.held = false;
    this.clear();
  }


  /** A storage read for the running job, marked with the edits saved and the facts made old when it began. */
  private async load(signal?: AbortSignal, ids?: readonly string[] | 'all', query: SyncQuery = LOOK): Promise<SyncRead> {
    const mark: [number, number] = [this.edits, this.told];
    const read = await untilAborted(this.backend.readSync(ids, query), signal);
    this.marks.set(read, mark);
    return read;
  }

  /**
   * A commit is always waited for, also by an aborted job: storage answers, and what it wrote must be known.
   * Every state this tab stores goes through here: its binding is this tab's own from then on, a device id
   * taken here included, so a look that sees it keeps the lock.
   */
  private async write(commit: SyncCommit, state?: State) {
    const putRecords = state ? [...(commit.putRecords ?? []), [STATE, JSON.stringify(state)] as [string, string]] : commit.putRecords;
    if (state) this.storing = state.device;
    await this.backend.commitSync(putRecords ? { ...commit, putRecords } : commit);
    if (state) [this.binding, this.storing] = [state.device, null];
  }

  /**
   * Whether `state` is a binding of this account that is not this tab's: one another tab stored (a connect,
   * or a new id a copy took there), which this tab's lock or place in line was not asked for. Then they go,
   * with all this tab knew of the old binding, and the binding is followed: a look asks again, behind the tab that stored it. The
   * only place that decides it. In an exchange (`running`), the look that follows takes the binding over, so
   * that a sign-in halt from an error met on the old binding goes too.
   * It runs between this tab's requests, never during one: an upload is awaited before the next storage read,
   * and the exchange it ends makes no further request. So no file of this tab is on its way up once the lock
   * is free; one whose answer was lost may still land, and the next tab sends the same bytes under the same
   * name, a duplicate readers ignore.
   */
  private foreign(state: State | null, running = false): boolean {
    if (!this.on || !state || state.account !== this.account) return false;
    const mine = state.device === this.binding || state.device === this.storing;
    this.storing = null;
    if (mine) return (this.binding = state.device), false;
    // What this tab knew and met of the old binding goes, as after a disconnect; an app update it waits for
    // stays.
    const update = this.halt === 'update';
    this.reset();
    if (update) this.halt = 'update';
    // Without a lock manager no tab waits for another: the binding is followed, and an exchange goes on.
    if (!this.locks) return (this.binding = state.device), false;
    this.release();
    // In an exchange, the look that follows it takes the new binding over.
    if (running) void this.look();
    else this.binding = state.device;
    return true;
  }

  /** Replaces every storage fact from one read; none: they are unknown. */
  private observe(read: SyncRead | null) {
    const state = read && readState(read);
    // An edit, or an announcement, is news until a read that began after it shows it.
    const [edits, told] = (read && this.marks.get(read)) || [0, 0];
    [this.seen, this.heard] = [Math.max(this.seen, edits), Math.max(this.heard, told)];
    if (!read) this.facts = null;
    else if (!state || state.account !== this.account) {
      this.facts = { bound: state ? 'other' : 'none', unsent: 0, due: false, open: false, synced: null };
    } else {
      const names = Object.keys(state.files).sort();
      const gap = hole(state.clock, state.waiting, state.files);
      const parts = loose(names, state.waiting);
      // Seen by a pull and now in storage (applied, waiting, or listed to read), by whichever engine stored it.
      const waiting = new Set(state.waiting.map((p) => p.device + '.' + p.seq));
      for (const name of this.behind) {
        const m = PACKET.exec(name);
        if (!m || Number(m[2]) <= (state.clock[m[1]] ?? 0) || waiting.has(m[1] + '.' + m[2]) || state.files[name]) this.behind.delete(name);
      }
      const outbox = outKeys(read).filter((key) => !this.sent.has(key)).length;
      this.facts = {
        bound: 'this',
        unsent: read.pending.length + outbox,
        due: outbox > 0 || read.pending.some((id) => !state.rejected.includes(id)),
        page: read.pending.find((id) => state.rejected.includes(id)),
        file: names.find((name) => state.files[name].failed) ?? (gap && !state.files[gap] ? gap : undefined),
        // A debt: the cloud cannot serve a new device.
        open: state.suspect || !!state.debt || names.some((name) => !state.files[name].failed && !parts.has(name)),
        synced: state.synced,
      };
    }
    this.report();
  }

  /** Derives the whole status; "synced" only when storage holds nothing unsent, missing or damaged. */
  private report() {
    const f = this.facts;
    const bound = f?.bound === 'this';
    const unsent = bound ? f.unsent + (this.dirty ? 1 : 0) : 0;
    const state: SyncState = this.halt === 'update' ? 'update'
      : f?.bound === 'other' || (this.halt === 'account' && f?.bound !== 'none') ? 'account'
      : this.halt === 'auth' && f?.bound !== 'none' ? 'signin'
      : !bound ? (this.joining || (this.on && !f) ? 'working' : 'off')
      : this.error === 'full' || this.error === 'offline' ? this.error
      : f.file || f.page ? 'damaged'
      : unsent || f.open || this.busy || this.stale || this.behind.size || this.error ? 'working' : 'synced';
    const next: SyncStatus = { state, synced: bound ? Math.max(f.synced ?? 0, this.full ?? 0) || null : null, unsent };
    if (bound && f.file) next.file = f.file;
    if (bound && f.page) next.page = f.page;
    if (same(next, this.current)) return;
    this.current = next;
    for (const listener of [...this.listeners]) listener();
  }

  /**
   * Forgets all this tab knows of a binding: after a disconnect, and in foreign() for another tab's binding,
   * which is "disconnected, then connected". Whatever else is learned of a binding belongs here.
   */
  private reset() {
    this.replica = null;
    this.behind.clear();
    [this.binding, this.storing] = [null, null];
    this.gen = '';
    this.sent = new Set();
    this.failures = 0;
    this.facts = null;
    this.error = null;
    this.halt = null;
    this.full = null;
    this.backoffAt = 0;
    this.recoveryAt = 0;
  }

  private clear() {
    if (this.timer !== undefined) this.clearTimer(this.timer);
    this.timer = undefined;
    this.due = Infinity;
  }

  /** Schedules an exchange in `ms`, or when the cloud allows, unless one is due sooner. */
  private kick(ms: number) {
    if (!this.on || !this.held || this.halt) return;
    const now = this.now();
    // A backoff further away than the longest comes from a wrong clock.
    if (this.backoffAt - now > MAX_BACKOFF) this.backoffAt = 0;
    const at = Math.max(now + ms, this.deadline.at, this.backoffAt);
    if (this.timer !== undefined && this.due <= at) return;
    this.clear();
    this.due = at;
    // Timers hold at most 2^31-1 ms; a longer wait comes back here when that one fires.
    this.timer = this.setTimer(() => {
      this.clear();
      void this.exchange();
    }, Math.min(at - now, 2 ** 31 - 1));
  }

  /** A wait that grows with every failure in a row, with jitter. */
  private delay() {
    return Math.min(MAX_BACKOFF, 2000 * 2 ** Math.min(this.failures++, 12)) * (0.5 + this.random() / 2);
  }

  private backoff() {
    this.backoffAt = this.now() + this.delay();
    // Replaces any exchange scheduled sooner.
    this.clear();
    this.kick(0);
  }

  private fail(e: unknown) {
    if (e instanceof UpdateNeeded) this.halt = 'update';
    else if (halts(e)) this.halt = 'auth';
    else {
      const kind = e instanceof CloudError ? e.kind : 'other';
      this.error = kind === 'offline' || kind === 'full' ? kind : 'other';
      this.backoff();
    }
    // A halted tab lets go of the lock, so another tab, an updated one say, can go on; an earlier error is old.
    if (this.halt) {
      this.release();
      this.error = null;
    }
    this.report();
  }


  /**
   * The cloud answered: it is reachable, so 'offline' goes at once, not when the exchange ends (a long
   * file read after a cut one can take minutes). Still working until an exchange succeeds.
   */
  private answered() {
    if (this.error !== 'offline') return;
    this.error = 'other';
    this.report();
  }

  private alive(signal: AbortSignal) {
    if (signal.aborted) throw abortError();
  }

  /** The connect job. True when the first exchange should follow. */
  private async join(signal: AbortSignal): Promise<boolean> {
    let error: unknown;
    this.joining = true;
    try {
      // Nothing of this engine runs meanwhile: the job alone decides from what storage shows.
      const existing = readState(await this.load(signal));
      this.alive(signal);
      if (existing) return (this.start(), false);
      this.release();
      this.reset();
      this.report();
      const cloud = await this.fetchCloud(signal);
      error = cloud.error;
      const device = newId().replace(/-/g, '');
      // Own pages first, in a replica of their own, in packets of about a portion, then what the cloud holds, in
      // memory; then one commit, as one packet did. Own pages meet the cloud's as concurrent versions. A save
      // meanwhile makes the commit stale: the cloud's part is undone, the pages changed since are packaged
      // again (more packets on top of the others), and it is received again. All the packets the commit stores,
      // the copies made on receiving last, are one group.
      const replica = Replica.create(device);
      const made: Array<{ packet: Packet; bytes: string }> = [];
      /** Each page as it was packaged: a raw note, or undefined for a deletion. */
      const sent = new Map<string, unknown>();
      const left = new Set<string>();
      const records = new Set<string>();
      for (let attempt = 1; ; attempt++) {
        const read = await this.load(signal, 'all', { records: [STATE], keys: ['*'] });
        this.alive(signal);
        if (readState(read)) return (this.start(), false);
        const raws = new Map(read.notes);
        // Ids are data: no prototype to meet one.
        const changes: Record<string, unknown> = Object.create(null);
        // An example page that shows its shipped text, now or from an earlier version, reads as untouched
        // (accepted): only shipped text can lose.
        await this.slices((function* () {
          for (const [id, raw] of raws) {
            if (sent.has(id) && sent.get(id) === raw) continue;
            changes[id] = parseRaw(raw);
            yield;
          }
        })(), signal);
        for (const id of read.pending) if (!raws.has(id) && (!sent.has(id) || sent.get(id) !== undefined)) changes[id] = null;
        const r = await this.packaged(replica, changes, (id) => size(raws.get(id)), signal);
        made.push(...r.made);
        for (const id of r.delta.records) records.add(id);
        const rejected = new Set(r.rejected);
        // Whether a page is not a valid one: its latest packaging says.
        for (const id of Object.keys(changes)) {
          sent.set(id, raws.get(id));
          if (rejected.has(id)) left.add(id);
          else left.delete(id);
        }
        const undo = replica.checkpoint();
        let kept = false;
        try {
          const theirs = [];
          for (const t of [...(cloud.snapshot ? [cloud.snapshot] : []), ...cloud.takes]) if (!covers(replica.applied(), t.clock)) theirs.push(replica.takeIn(t));
          theirs.push(replica.receive(cloud.packets));
          const copies = theirs.map((r) => r.packet).filter((p): p is Packet => !!p);
          for (const r of theirs) for (const id of r.delta.records) records.add(id);
          const gen = newId();
          const state = this.settle({
            account: this.account, device, place: this.place, clock: {}, waiting: [], cursor: cloud.cursor, files: {}, snapshot: cloud.total,
            rejected: [...left].filter((id) => raws.has(id) || read.pending.includes(id)).sort(), suspect: false, relistAt: 0, relistDelay: 0, synced: null, gen,
            debt: cloud.owed, debtSince: cloud.owed ? this.now() : 0, debtAt: cloud.owed ? this.now() : 0, recs: cloud.recs,
            checkAt: this.now() + HOUR, looked: [],
          }, replica, cloud.files, true, cloud.racy);
          // Notes and records as the merge shows them, a slice at a time: a page here that cannot be read stays.
          const put: Array<[string, string]> = [];
          const remove: string[] = [];
          const putRecords: Array<[string, string]> = [];
          const ids = new Set([...raws.keys(), ...records]);
          await this.slices((function* () {
            for (const id of ids) {
              if (!left.has(id)) {
                const note = replica.note(id);
                const raw = raws.get(id);
                const text = note && JSON.stringify(note);
                if (note && (raw === undefined || (raw !== text && !same(parseRaw(raw), note)))) put.push([id, text!]);
                else if (!note && raw !== undefined) remove.push(id);
              }
              const versions = replica.record(id);
              if (versions) putRecords.push([PAGE + id, JSON.stringify(versions.map(wireVersion))]);
              yield;
            }
          })(), signal);
          for (const [key, bytes] of grouped([...made, ...copies.map((packet) => ({ packet }))])) putRecords.push([key, bytes]);
          for (const p of replica.waiting()) putRecords.push([inKey(p), encodePacket(p)]);
          const keep = new Set([STATE, ...putRecords.map(([key]) => key)]);
          this.alive(signal);
          // In the tab lock, or next in its line, before the binding can be seen: a tab that follows the binding
          // asks after this one, so it never exchanges first (#22). A lock another tab holds is not waited for.
          this.ask();
          await this.ready;
          this.alive(signal);
          try {
            await this.write({
              revision: read.revision, syncRevision: read.syncRevision, nextRevision: gen, put, remove, putRecords,
              // Left by an interrupted disconnect.
              removeRecords: keysOf(read).filter((key) => !keep.has(key)),
              clear: read.pending.filter((id) => !left.has(id)),
            }, state);
          } catch (e) {
            if (e instanceof StaleWrite && attempt < ATTEMPTS) continue;
            throw e;
          }
          kept = true;
          // Stopped while the commit ran: what it wrote stays, and the job that follows finds it.
          this.alive(signal);
          this.replica = replica;
          this.gen = gen;
          // What the cloud held is stored: nothing seen is left out.
          this.behind.clear();
        } finally {
          if (kept) undo.keep();
          else undo.undo();
        }
        break;
      }
    } catch (e) {
      if (signal.aborted) return false;
      // Not connected: no place in the tab lock either (after a failed disconnect it was kept).
      this.release();
      this.reset();
      // A halting error met on the way wins over a later one.
      const failure = halts(error) ? error : e;
      if (failure instanceof UpdateNeeded) this.halt = 'update';
      throw failure;
    } finally {
      this.joining = false;
      this.report();
    }
    // Stopped by a listener of that report: nothing more.
    if (signal.aborted) return false;
    this.on = true;
    this.ask();
    // A read that failed while joining: the rest is read by the next exchanges, at the cloud's pace.
    if (!error) return true;
    this.fail(error);
    const read = await this.load(signal).catch(() => null);
    if (!signal.aborted) this.observe(read);
    return false;
  }

  private async cycle(signal: AbortSignal) {
    let stored: Stored | null = null;
    let failure: unknown = null;
    let met: unknown = null;
    let moved = false;
    try {
      const read = await this.load(signal);
      this.observe(read);
      let state = this.check(read);
      // Storage moved under another engine: the pull starts from what storage holds, or it skips packets.
      if (!this.replica || this.gen !== state.gen || this.kept) state = await this.rebuild(signal);
      const pulled = await this.pull(state, this.replica!, signal);
      met = pulled.error;
      const done = await this.store(pulled, signal);
      if (done && pulled.full) this.relist = false;
      // Storage moved: the old picture goes, but an error met on the way still counts.
      moved = !done;
      if (done) this.behind.clear();
      // The listing went through, so the line is there: this device's own packets go up, and a read that
      // failed is reported after them. Only access and the cloud's pace stop them.
      if (done && !stops(met)) await this.upload((stored = done), signal);
      // Nor does it hold back a debt that is due: the recovery snapshots it waits for were read, or it waits.
      if (done && met && !stops(met) && this.owes(done.state, this.now())) await this.settleDebt(signal);
      if (met) throw met;
    } catch (e) {
      // Not connected any more: the job ends, and only an error met on the way still counts.
      failure = e instanceof Unbound || halts(met) ? met : e;
      if (e instanceof Unbound && !met) return;
    }
    // Aborted: nothing more. Otherwise one fresh read is what the status shows, however it ended.
    if (signal.aborted) return;
    const read = await this.load(signal).catch(() => {
      // Storage did not answer: the next step reads again, later, also for a tab this exchange halts.
      if (!signal.aborted) this.stumbled = true;
      return null;
    });
    if (signal.aborted) return;
    // Another tab's binding by now: the look that follows takes it over. Of what this exchange met, only an
    // app update still counts. Decided before the facts are shown, as the reset forgets them.
    const followed = !!read && this.foreign(readState(read), true);
    this.observe(read);
    if (followed) return failure instanceof UpdateNeeded ? this.fail(failure) : undefined;
    if (stored && !failure) {
      try {
        moved = !(await this.finish(read, stored, signal));
      } catch (e) {
        if (!(e instanceof Unbound)) failure = e;
      }
    }
    if (signal.aborted) return;
    if (failure) this.fail(failure);
    // Storage moved under it (another connection or engine): nothing more on the old picture; the next starts now.
    if (moved) {
      this.replica = null;
      return this.kick(0);
    }
    if (failure || !stored) return;
    this.failures = 0;
    this.backoffAt = 0;
    this.error = null;
    this.report();
    // As storage holds it now: another engine may have committed since, with a relist or files to read.
    const next = (read && readState(read)) || stored.state;
    const unread = readable(next.files, next.waiting, next.clock);
    let ms = unread ? 0 : this.dirty || this.facts?.due ? this.editDelay : this.interval;
    if (next.suspect) ms = Math.min(ms, Math.max(0, next.relistAt - this.now()));
    // A debt or a check wakes it when due; once past, the usual pace (two engines would wake each other).
    for (const at of [next.debt ? debtDue(next, this.quiet) : 0, next.checkAt]) if (at > this.now()) ms = Math.min(ms, at - this.now());
    // An exchange just ran: its own next one replaces any scheduled before.
    this.clear();
    this.kick(ms);
  }

  /** The state of a notebook connected to this account; otherwise the job ends, off or halted. */
  private check(read: SyncRead): State {
    const state = readState(read);
    if (state?.account === this.account) {
      if (!this.foreign(state, true)) return state;
    } else {
      this.release();
      if (state) this.halt = 'account';
      else this.reset();
    }
    this.observe(read);
    throw new Unbound();
  }

  /**
   * The replica as storage holds it, from one read of the state and the pages' records, built a slice at a
   * time: the only work here that grows with the notebook, once a run and after another engine committed.
   * Returns the state it was built on.
   */
  private async rebuild(signal: AbortSignal): Promise<State> {
    this.replica = null;
    this.kept = false;
    const read = await this.load(signal, [], PAGES);
    this.alive(signal);
    const state = this.check(read);
    // Each record is read from JSON in its own step, and taken over as it is.
    const pages = read.records.filter(([key]) => key.startsWith(PAGE));
    const snapshot = { format: FORMAT, kind: 'snapshot', clock: state.clock, pages } as unknown as SyncSnapshot;
    // The waiting packets from their records; a state kept before the records holds them whole, and they are
    // taken over from there (the next commit stores their records). One without its record, or a record no
    // entry names (a damaged store): what it held is read again, from a full listing.
    const bodies = new Map(read.records.filter(([key]) => key.startsWith(IN)));
    let whole: Map<string, unknown> | null = null;
    const raw = read.records.find(([key]) => key === STATE)![1];
    const waiting = await this.slices((function* () {
      const out: Packet[] = [];
      for (const w of state.waiting) {
        yield;
        let bytes = bodies.get(inKey(w));
        bodies.delete(inKey(w));
        if (bytes === undefined) {
          whole ??= new Map((JSON.parse(raw).waiting as Array<Record<string, unknown>>).filter((p) => 'pages' in p).map((p) => [inKey(p as Packet), p]));
          const p = whole.get(inKey(w));
          if (p) bytes = JSON.stringify(p);
        }
        const parsed = bytes === undefined ? null : parsePacket(bytes);
        if (parsed?.ok && parsed.value.device === w.device && parsed.value.seq === w.seq && !!parsed.value.more === !!w.more) out.push(parsed.value);
      }
      return out;
    })(), signal);
    if (waiting.length < state.waiting.length || bodies.size) this.relist = true;
    const saved = { device: state.device, next: (state.clock[state.device] ?? 0) + 1, snapshot, waiting };
    const entry = (item: unknown) => [(item as [string, string])[0].slice(PAGE.length), JSON.parse((item as [string, string])[1])];
    this.replica = await this.slices(Replica.restoring(saved, entry), signal);
    this.gen = state.gen;
    return state;
  }

  /** Takes the steps a slice of a few milliseconds at a time, letting the app run between slices. */
  private async slices<T>(steps: Generator<unknown, T>, signal: AbortSignal): Promise<T> {
    for (let until = clock() + SLICE; ;) {
      const step = steps.next();
      if (step.done) return step.value;
      if (clock() < until || hidden()) continue;
      await this.pause();
      this.alive(signal);
      until = clock() + SLICE;
    }
  }

  // The state after the replica took in a pull: names applied or waiting leave `files`; a full listing
  // is owed while a name gave no packet or a packet is missing, at a delay doubling from seconds to hours.
  private settle(state: State, replica: Replica, listed: Record<string, Listed>, full: boolean, racy: boolean): State {
    const clock = replica.applied();
    const waiting = waitingAll(replica.waiting());
    const read = new Set(waiting.map((p) => p.device + '.' + p.seq));
    const files = Object.fromEntries(Object.entries(listed).filter(([name]) => {
      const m = PACKET.exec(name);
      return !m || (Number(m[2]) > (clock[m[1]] ?? 0) && !read.has(m[1] + '.' + m[2]));
    }));
    // A part of a group not all here is not read, so its timeout says nothing: it is listed, no more.
    for (const name of loose(Object.keys(files), waiting)) {
      if (files[name].late === undefined) continue;
      const { late: _, ...rest } = files[name];
      files[name] = rest;
    }
    const gap = hole(clock, waiting, files);
    // Only a full listing that finds nothing missing clears it.
    // A gap whose packet failed for the line is left to a full listing too: a snapshot may fill it.
    const suspect = (state.suspect && !full) || racy || (!!gap && (!files[gap] || !!files[gap].late)) || Object.values(files).some((f) => f.failed);
    let { relistAt, relistDelay } = state;
    if (!suspect) relistAt = relistDelay = 0;
    else if (full || !state.suspect) {
      relistDelay = full && state.suspect ? Math.min(MAX_RELIST, relistDelay * 2) : FIRST_RELIST;
      relistAt = this.now() + relistDelay;
    }
    return { ...state, device: replica.device, clock, waiting, files, suspect, relistAt, relistDelay };
  }

  /** Every change since `cursor`, to the end of the feed. */
  private async drain(cursor: string | null, signal: AbortSignal) {
    const files: CloudFile[] = [];
    const removed: string[] = [];
    for (;;) {
      const page = await this.cloud.changes(cursor, signal);
      this.alive(signal);
      files.push(...page.files);
      removed.push(...page.removed);
      cursor = page.cursor;
      if (!page.more) return { files, removed, cursor };
    }
  }

  /** The text of a file; null when it is gone. A first byte other than "{" is a format this version cannot read. */
  private async read(id: string, signal: AbortSignal): Promise<string | null> {
    let bytes: Uint8Array;
    try {
      bytes = await this.cloud.read(id, signal);
    } catch (e) {
      if (e instanceof CloudError && e.kind === 'missing') return null;
      throw e;
    }
    this.alive(signal);
    if (bytes.length && bytes[0] !== 0x7b) throw new UpdateNeeded();
    // Invalid bytes read as nothing: a malformed file.
    return (await this.slices(decodingUtf8(bytes), signal)) ?? '';
  }

  /**
   * Reads the files still to read: a housekeeping snapshot joining could not read, the recovery snapshots
   * (largest first), then packets by number, a group as one, until `limit` groups are read; every copy of a name.
   * A packet whose group is not all listed yet is not read; each packet of a group that reads is kept, whatever
   * the others give, and `kept` is told of those read so far after about every `portion` times four. What reads leaves the
   * list: a packet into `got`, a recovery snapshot into `recs` and `takes`, a housekeeping snapshot into
   * `based`. A name that gives nothing stays, marked, for the next full listing; one a failure of the line
   * left stays unmarked. A packet a snapshot covers, or a recovery snapshot a larger one of its maker does,
   * goes unread.
   */
  private async readFiles(
    files: Record<string, Listed>, waiting: readonly Waiting[], base: Clock, limit: number, signal: AbortSignal, fail: Fail, got: Got,
    only?: (names: string[]) => boolean, kept?: (packets: Packet[]) => Promise<void>,
  ) {
    let since = 0;
    // One that timed out goes last, the one that timed out longest ago first: slow files do not starve the rest.
    // A group goes where its one packet would, by its first number, or by its part that timed out last.
    const rank = (name: string) => files[name].late ??
      (SNAPSHOT.test(name) ? -3e14 : RECOVERY.test(name) ? -1e14 - Number(RECOVERY.exec(name)![1]) : -1e13 + Number(PACKET.exec(name)![2]));
    const units = [...Object.keys(files).filter((name) => !PACKET.test(name)).map((name) => [name]), ...listedParts(files, waiting)]
      .map((names) => ({ names, rank: names.some((name) => files[name].late) ? Math.max(...names.map(rank)) : rank(names[0]) }))
      .sort((x, y) => x.rank - y.rank);
    // A group counts as the one packet it stands for.
    const groups = () => [...got.packets.values()].filter((p) => !p.more).length;
    for (const { names } of units) {
      // Called for a part alone: what had not timed out, or what had.
      if (only && !only(names)) continue;
      const known = joined(base, ...got.takes.map((t) => t.clock), ...got.based.map((t) => t.clock));
      const p = PACKET.exec(names[0]);
      if (!p) {
        const name = names[0];
        const r = RECOVERY.exec(name);
        if (r && Object.values(got.recs).some((x) => of(x)[2] === r[2] && Number(of(x)[1]) > Number(r[1]))) {
          delete files[name];
          continue;
        }
        if (files[name].failed) continue;
        if (fail.stop || fail.down) break;
        const read = await this.readOne(name, files[name], signal, fail);
        if (!read) continue;
        // A recovery snapshot is known by what it covers; a housekeeping one is taken in and forgotten.
        const value = read.value as SyncSnapshot;
        if (r) (got.recs[read.id] = { name, clock: value.clock }), got.takes.push(value), dominated(got.recs);
        else got.based.push(value);
        delete files[name];
        continue;
      }
      // A group: a packet that a clock covers goes on its own, whatever is left of its group.
      const device = p[1];
      const seq = (name: string) => Number(PACKET.exec(name)![2]);
      const left = names.filter((name) => seq(name) > (known[device] ?? 0) || void delete files[name]);
      if (!left.length || groups() >= limit) continue;
      // As files go: what did not time out first, then what did, the longest ago first.
      for (const name of [...left].sort((x, y) => (files[x].late ?? -Infinity) - (files[y].late ?? -Infinity))) {
        if (files[name].failed || got.packets.has(device + '.' + seq(name))) continue;
        if (fail.stop || fail.down) return;
        const one = await this.readOne(name, files[name], signal, fail);
        if (!one) continue;
        got.packets.set(device + '.' + seq(name), one.value as Packet);
        // A long read keeps what it read as it goes: cut off, it goes on from there.
        if (kept && (since += one.size) >= 4 * this.portion) {
          since = 0;
          await kept([...got.packets.values()]);
        }
      }
    }
  }

  /**
   * Reads one listed file, any of its copies; a packet must match its name. What fails marks the entry: a failure
   * of the line puts its copy last, as timed out; otherwise the name is marked for the next full listing.
   */
  private async readOne(name: string, entry: Listed, signal: AbortSignal, fail: Fail): Promise<{ id: string; value: Packet | SyncSnapshot; size: number } | null> {
    const p = PACKET.exec(name);
    let failed: Listed['failed'] = 'missing';
    const later: string[] = [];
    for (const id of entry.ids) {
      let text: string | null;
      try {
        text = await this.read(id, signal);
      } catch (e) {
        if (e instanceof UpdateNeeded || signal.aborted) throw e;
        // For the line: tried again later, unmarked. The next copy may read.
        if (ofConnection(e)) {
          onlyThisFile(e, fail, later.length > 0);
          if (fail.stop) fail.at ??= name;
          later.push(id);
          if (fail.stop || fail.down) break;
          continue;
        }
        // This copy only, as a broken one: the next copy may read.
        [failed, fail.offline] = ['broken', 0];
        continue;
      }
      fail.offline = 0;
      if (text === null) continue;
      const parsed = p ? parsePacket(text) : parseSnapshot(text);
      if (!parsed.ok && parsed.error === 'newer') throw new UpdateNeeded();
      const value = parsed.ok ? parsed.value : null;
      const packet = value as Packet | null;
      if (value && (!p || (packet!.device === p[1] && packet!.seq === Number(p[2]) && !!packet!.more === !!p[3]))) return { id, value, size: text.length };
      failed = 'broken';
    }
    // Copies that timed out go behind the others.
    if (later.length) [entry.late, entry.ids] = [this.now(), [...entry.ids.filter((id) => !later.includes(id)), ...later]];
    else [entry.failed, entry.late] = [failed, undefined];
    return null;
  }

  /** The newest snapshot listed that reads, if any. A broken one is skipped: if it leaves something missing, the hole says so. */
  private async newestSnapshot(listed: Array<[number, CloudFile]>, signal: AbortSignal, fail: Fail, failed: CloudFile[]) {
    // Names newer than the one taken in that no copy of gave: what they held may be missing from the count.
    const unread = new Set<string>();
    for (const [, f] of [...listed].sort(([a], [b]) => b - a)) {
      // Copies of one name count once toward the line being down.
      const read = await this.trySnapshot(f.id, signal, fail, failed.some((g) => g.name === f.name));
      if (read === null) failed.push(f);
      if (read === 'broken' || read === 'gone') unread.add(f.name);
      if (fail.stop || fail.down) break;
      // One copy read: the others of its name are not needed.
      if (isSnapshot(read)) {
        unread.delete(f.name);
        fail.unread = unread.size > 0;
        return failed.splice(0, failed.length, ...failed.filter((g) => g.name !== f.name)), read;
      }
    }
    fail.unread = unread.size > 0;
    return null;
  }

  /** A snapshot read under the rule of `onlyThisFile`; an answer means the line is there. */
  private trySnapshot(id: string, signal: AbortSignal, fail: Fail, again = false) {
    return this.readSnapshot(id, signal).then((read) => ((fail.offline = 0), read), (e: unknown) => onlyThisFile(e, fail, again));
  }

  /** A snapshot, null when the request failed (tried again later), 'gone', or 'broken'. A failure of the line is thrown. */
  private async readSnapshot(id: string, signal: AbortSignal): Promise<SyncSnapshot | 'broken' | 'gone' | null> {
    const text = await this.read(id, signal).catch((e: unknown) => {
      if (e instanceof UpdateNeeded || ofConnection(e) || signal.aborted) throw e;
      return undefined;
    });
    if (text === undefined) return null;
    if (text === null) return 'gone';
    const parsed = parseSnapshot(text);
    if (!parsed.ok && parsed.error === 'newer') throw new UpdateNeeded();
    return parsed.ok ? parsed.value : 'broken';
  }

  /** One pass: incremental, or full when there is no cursor, it expired, or a listing is due. Then a batch of reads. */
  private async pull(state: State, replica: Replica, signal: AbortSignal): Promise<Pulled> {
    const clock = replica.applied();
    const began = this.now();
    // A due time further away than the longest delay comes from a wrong clock: list now.
    const relist = state.suspect && (began >= state.relistAt || state.relistAt - began > MAX_RELIST);
    const check = !!state.checkAt && (began >= state.checkAt || state.checkAt - began > HOUR);
    let full = state.cursor === null || relist || check || this.relist;
    let expired = false;
    const feeds: Array<{ files: CloudFile[]; removed: string[]; cursor: string }> = [];
    const follow = async () => {
      try {
        feeds.push(await this.drain(state.cursor, signal));
      } catch (e) {
        if (!(e instanceof CloudError && e.kind === 'cursor')) throw e;
        expired = full = true;
      }
    };
    if (!full) await follow();
    // A full listing first, then the feed from the old cursor after it: nothing falls between the two.
    const listing = full ? await this.drain(null, signal) : null;
    if (listing && state.cursor !== null && !expired) await follow();
    const unchecked = !!listing && (state.cursor === null || expired);
    const removed = new Set([...(listing?.removed ?? []), ...feeds.flatMap((f) => f.removed)]);
    const seen = [...(listing?.files ?? []), ...feeds.flatMap((f) => f.files)].filter((f) => !removed.has(f.id));
    // Only the feed says what went: after an old cursor a listing drops nothing. Without one, what it
    // does not show goes.
    const shown = new Set(listing?.files.map((f) => f.id));
    const kept = (id: string) => !removed.has(id) && (!unchecked || shown.has(id));
    const files: Record<string, Listed> = {};
    for (const [name, f] of Object.entries(state.files)) {
      const ids = f.ids.filter(kept);
      // A listing tries again what failed, also what it does not show yet.
      const { failed, ...rest } = f;
      if (ids.length && !(listing && failed === 'missing')) files[name] = listing ? { ...rest, ids } : { ...f, ids };
      // A time-out dated by a clock that ran ahead is the oldest.
      if (files[name] && (files[name].late ?? 0) > began) files[name].late = 1;
    }
    // A recovery snapshot the check of such a listing does not show went meanwhile: a loss, as if the feed said so.
    const recs = Object.fromEntries(Object.entries(state.recs).filter(([id]) => kept(id)));
    const gone = Object.keys(recs).filter((id) => listing && check && !shown.has(id));
    for (const id of gone) delete recs[id];
    let snapshot = listing ? 0 : state.snapshot;
    const listed: Clock = {};
    const snapshots: Array<[number, CloudFile]> = [];
    for (const f of seen) {
      const s = SNAPSHOT.exec(f.name) ?? RECOVERY.exec(f.name);
      if (s) snapshot = Math.max(snapshot, Number(s[1]));
      if (SNAPSHOT.test(f.name) && listing && !snapshots.some(([, g]) => g.id === f.id)) snapshots.push([Number(s![1]), f]);
      const p = PACKET.exec(f.name);
      // A housekeeping snapshot is to read only as one joining could not read: a new copy of it joins the entry.
      if (RECOVERY.test(f.name) ? recs[f.id] : SNAPSHOT.test(f.name) ? !state.files[f.name] : !p || !isDevice(p[1])) continue;
      if (p) {
        listed[p[1]] = Math.max(listed[p[1]] ?? 0, Number(p[2]));
        if (Number(p[2]) <= (clock[p[1]] ?? 0)) continue;
      }
      const entry = (files[f.name] ??= p ? { ids: [] } : { ids: [], at: began });
      // A new copy of a name that gave nothing is worth a try, and first.
      if (!entry.ids.includes(f.id)) {
        entry.ids.unshift(f.id);
        delete entry.failed;
        delete entry.late;
        if (!p) entry.at = began;
        // Seen in the cloud and in no storage read yet, however this exchange ends.
        if (p) this.behind.add(f.name);
      }
    }
    const fail: Fail = {};
    const got: Got = { packets: new Map(), recs, takes: [], based: [] };
    dominated(recs);
    const skip = new Set(replica.waiting().map((p) => p.device + '.' + p.seq));
    // What timed out before is read after a gap search: a snapshot may give it at once.
    const lateBefore = new Set(Object.keys(files).filter((name) => files[name].late));
    const keep = (packets: Packet[]) => this.keep(packets, signal);
    await this.readFiles(files, waitingAll(replica.waiting()), clock, BATCH, signal, fail, got, listing ? (names) => !names.some((name) => lateBefore.has(name)) : undefined, keep);
    const { takes, based } = got;
    // A hole that stays after a full listing: the listed snapshots, newest first, while one stays; each that
    // holds more is taken in. Each is read once while the gap stays (the state keeps it, stored with what it
    // gave).
    const looked = state.looked.filter((id) => (listing ? snapshots.some(([, f]) => f.id === id) : !removed.has(id)));
    const known = () => joined(clock, ...takes.map((t) => t.clock));
    const gap = (name = hole(known(), waitingAll([...replica.waiting(), ...got.packets.values()]), files)) => !!name && !(files[name] && !files[name].failed && !files[name].late);
    let owed: Clock | null = null;
    const take = (read: SyncSnapshot) => {
      takes.push(read);
      // Only a packet this device holds is cover: search may list one that went, or read it too late.
      const held = (d: string, s: number) => s <= (clock[d] ?? 0) || skip.has(d + '.' + s) || got.packets.has(d + '.' + s);
      owed = joined(owed ?? {}, lone(read.clock, paid(recs), held) ?? {});
    };
    // A housekeeping snapshot joining wanted and could not read, read since: taken in the same way.
    for (const read of based) if (!covers(known(), read.clock)) take(read);
    // The search counts the line afresh: what the reader met does not cut it short.
    [fail.offline, fail.down] = [0, false];
    const timedOut = new Set<string>();
    if (listing) for (const [, f] of [...snapshots].sort(([a], [b]) => b - a)) {
      if (!gap() || fail.stop || fail.down) break;
      // One the reader has in its list it reads itself.
      if (looked.includes(f.id) || files[f.name]) continue;
      const read = await this.trySnapshot(f.id, signal, fail, timedOut.has(f.name));
      if (read === null) timedOut.add(f.name);
      if (isSnapshot(read)) looked.push(f.id);
      if (isSnapshot(read) && !covers(known(), read.clock)) take(read);
    }
    const taken = based.length;
    if (listing) await this.readFiles(files, waitingAll(replica.waiting()), clock, BATCH, signal, fail, got, (names) => names.some((name) => lateBefore.has(name)), keep);
    for (const read of based.slice(taken)) if (!covers(known(), read.clock)) take(read);
    // Something was removed, or the cursor expired: which file it was is never asked. The check of a listing
    // without an old cursor stands on its own date; one further away is a wrong clock.
    return {
      device: state.device, cursor: (feeds.length ? feeds[feeds.length - 1] : listing!).cursor, files, packets: [...got.packets.values()],
      listed, snapshot, full: !!listing, error: fail.error, racy: !!listing && listing.removed.length > 0, recs, takes, looked,
      loss: expired || removed.size > 0 || gone.length > 0, owed: owed && Object.keys(owed).length ? owed : null, checkAt: unchecked ? began + HOUR : listing && check ? 0 : state.checkAt,
    };
  }

  /**
   * Commits `changes` to `replica` in one step, cut into packets of about `portion` bytes, each page whole: one
   * group, taken in whole by every reader, so no order inside it matters. Work in slices, with a pause after
   * each; each packet is encoded with a pause after it. Nothing is stored here.
   */
  private async packaged(replica: Replica, changes: Record<string, unknown>, sizeOf: (id: string) => number, signal: AbortSignal) {
    const r = await this.slices(replica.committing(changes as Record<string, Note | null>, this.seed, this.earlier, { bytes: this.portion, size: sizeOf }), signal);
    const made: Array<{ packet: Packet; bytes: string }> = [];
    for (const packet of r.packets) {
      if (made.length) {
        if (!hidden()) await this.pause();
        this.alive(signal);
      }
      made.push({ packet, bytes: encodePacket(packet) });
    }
    return { ...r, made };
  }

  // Stores pending local edits as a packet, then the pulled packets, in one transaction. A local write in
  // between makes it stale: the replica goes back to what it was before the attempt, as storage still holds
  // it, and the attempt repeats.
  private async store(pulled: Pulled, signal: AbortSignal): Promise<Stored | null> {
    for (let attempt = 1; ; attempt++) {
      const read = await this.load(signal, [], MERGE);
      this.alive(signal);
      const state = this.check(read);
      // Pulled under a state that is gone (another connection, or another engine committed): it ends the
      // exchange, or its names, cursor and listing would replace newer ones. The next starts now.
      if (state.device !== pulled.device || this.gen !== state.gen || !this.replica) return null;
      const before = this.replica;
      const undo = before.checkpoint();
      // Every way out but a commit that went through, or nothing to commit, puts the replica back as storage
      // still holds it: a stale write, a failed one, a stop, or a throw on the way. Else the next exchange would
      // take it for storage, and an edit it holds would be cleared unsent.
      let kept = false;
      try {
        let replica = before;
        // Another place: a copy, which goes on under a new id before it makes anything. Packets under this id,
        // listed or named as a base, that it did not make (a restored backup): its numbers are taken, so it goes
        // on under a new id too. One a deletion hid is checked with cleanup, later.
        const own = replica.device;
        const taken = Math.max(pulled.listed[own] ?? 0, tops(waitingAll([...pulled.packets, ...replica.waiting()]))[own] ?? 0, ...pulled.takes.map((t) => t.clock[own] ?? 0));
        const elsewhere = (state.place ?? null) !== this.place;
        if (elsewhere || taken > (replica.applied()[own] ?? 0)) {
          replica = this.replica = Replica.restore({
            device: newId().replace(/-/g, ''), next: 1, snapshot: replica.snapshot(), waiting: replica.waiting(),
          });
        }
        const notes = new Map(read.notes);
        // Ids are data: no prototype to meet one.
        const changes: Record<string, unknown> = Object.create(null);
        for (const id of read.pending) changes[id] = notes.has(id) ? parseRaw(notes.get(id)) : null;
        const mine = replica.commit(changes as Record<string, Note | null>, this.seed, this.earlier);
        // Own edits first, then the snapshots, as if their packets arrived together with the pulled ones.
        const took = [];
        for (const t of pulled.takes) if (!covers(replica.applied(), t.clock)) took.push(replica.takeIn(t));
        const theirs = replica.receive(pulled.packets);
        const results = [mine, ...took, theirs];
        const rejected = new Set(mine.rejected);
        const changed = new Set(results.flatMap((r) => [...r.delta.put.map((n) => n.id), ...r.delta.remove]));
        const put: Array<[string, string]> = [];
        const remove: string[] = [];
        for (const id of [...changed].sort()) {
          // A page here that cannot be read stays as it is, whatever arrives for it.
          if (rejected.has(id)) continue;
          const note = replica.note(id);
          if (note) put.push([id, JSON.stringify(note)]);
          else remove.push(id);
        }
        const putRecords: Array<[string, string]> = [];
        for (const id of new Set(results.flatMap((r) => r.delta.records))) {
          putRecords.push([PAGE + id, JSON.stringify(replica.record(id)!.map(wireVersion))]);
        }
        for (const [key, bytes] of grouped(results.flatMap((r) => (r.packet ? [{ packet: r.packet }] : [])))) putRecords.push([key, bytes]);
        // A waiting packet's record goes with its entry: stored in the commit that lists it, removed in the one
        // that drops it (applied, covered, or a record left by a damaged store).
        const waits = new Map(replica.waiting().map((p) => [inKey(p), p]));
        const held = new Set(keysOf(read).filter((key) => key.startsWith(IN)));
        for (const [key, p] of waits) if (!held.has(key)) putRecords.push([key, encodePacket(p)]);
        const gone = [...held].filter((key) => !waits.has(key));
        // Only a confirmed upload counts as arrived.
        const stored = outKeys(read);
        const arrived = stored.filter((key) => this.sent.has(key));
        const gen = newId();
        // A loss: all this device holds, applied and waiting, is owed until the live recovery snapshots cover it.
        const holds = joined(replica.applied(), ...replica.waiting().map((p) => ({ [p.device]: p.seq })));
        const opens = pulled.loss || !!pulled.owed;
        const debt = opens ? joined(state.debt ?? {}, pulled.loss ? holds : {}, pulled.owed ?? {}) : state.debt;
        const next = this.settle({
          ...state, place: elsewhere ? this.place : state.place, cursor: pulled.cursor, snapshot: pulled.snapshot, rejected: [...rejected].sort(), gen, recs: pulled.recs, debt,
          debtSince: opens && !(state.debt && state.debtSince) ? this.now() : state.debtSince, debtAt: opens ? this.now() : state.debtAt, checkAt: pulled.checkAt,
          looked: hole(replica.applied(), waitingAll(replica.waiting()), pulled.files) ? pulled.looked : []
        }, replica, pulled.files, pulled.full, pulled.racy);
        const clear = read.pending.filter((id) => !rejected.has(id));
        const quiet = !clear.length && !putRecords.length && !put.length && !remove.length && !arrived.length && !gone.length &&
          same({ ...next, gen: '' }, { ...state, gen: '' });
        const made = new Map(putRecords.filter(([key]) => key.startsWith(OUT)));
        const outbox = [...stored.filter((key) => !arrived.includes(key)), ...made.keys()];
        if (quiet) {
          kept = true;
          this.kept = false;
          return { state, outbox, made };
        }
        this.alive(signal);
        try {
          await this.write({
            revision: read.revision, syncRevision: read.syncRevision, nextRevision: gen,
            put, remove, putRecords, removeRecords: [...arrived, ...gone],
            clear,
          }, next);
        } catch (e) {
          // Whether or not it was applied, the next read tells: the replica goes back (below). If the commit
          // was applied after all, the state's revision shows it, and the next exchange rebuilds.
          this.alive(signal);
          if (e instanceof StaleWrite && attempt < ATTEMPTS) continue;
          throw e;
        }
        kept = true;
        // Stopped while the commit ran: nothing more; the next exchange rebuilds from storage.
        this.alive(signal);
        this.gen = gen;
        // What keep() stored came in with the pulled packets.
        this.kept = false;
        for (const key of arrived) this.sent.delete(key);
        return { state: next, outbox, made };
      } finally {
        if (kept) undo.keep();
        else {
          this.replica = before;
          undo.undo();
        }
      }
    }
  }

  /**
   * Uploads stored packets, each after those it is made on (the ids a device had before included), so that
   * none goes up that readers would keep waiting with. Those made just now come from memory, the others as
   * storage holds them: a packet never changes once stored. One gone meanwhile means storage moved (a
   * disconnect, or another engine that uploaded it and holds the rest): nothing more goes up, or the packets
   * made on it would leave a hole in the cloud.
   */
  private async upload({ outbox, made }: Stored, signal: AbortSignal) {
    const unsent = outbox.filter((key) => !this.sent.has(key));
    const deviceOf = (key: string) => key.slice(OUT.length).split('.')[0];
    // Under one id, the order of the numbers: the bytes are read as they go up, a few packets at a time. Only
    // packets under ids a device had before need their bases read, all at once.
    const one = new Set(unsent.map(deviceOf)).size < 2;
    const order = one ? inOrder(unsent.map((key) => [key, ''])).map((p) => p.key) : null;
    const stored = new Map<string, string>();
    /** Reads `keys` among the stored packets; false when storage holds another connection or engine now. */
    const fetch = async (keys: string[]) => {
      const left = keys.filter((key) => !made.has(key) && !stored.has(key));
      let read;
      // An announcement while the read ran: what it shows may be older than that, so it is read again.
      for (let told = -1; told !== this.told; ) {
        told = this.told;
        read = await this.load(signal, [], { records: [STATE, ...left], pendingNotes: false });
        this.alive(signal);
      }
      for (const [key, bytes] of read!.records) if (key !== STATE) stored.set(key, bytes);
      const state = readState(read!);
      return state?.account === this.account && state.gen === this.gen;
    };
    if (!order && (!(await fetch(unsent)) || unsent.some((key) => !made.has(key) && !stored.has(key)))) return;
    const packets = order ?? inOrder(unsent.map((key): [string, string] => [key, made.get(key) ?? stored.get(key)!])).map((p) => p.key);
    let since = 0;
    for (let i = 0; i < packets.length; i++) {
      const key = packets[i];
      if (this.sent.has(key)) continue;
      // Storage is read before every packet, with the next few packets when they are due: a queue whose
      // connection is gone (another tab disconnected, or connected another account) stops. Announcements
      // cannot tell: a tab that is joining does not pass them on.
      const due = order && !made.has(key) && !stored.has(key);
      if (due) stored.clear();
      if (!(await fetch(due ? packets.slice(i, i + UPLOAD_READ) : []))) return;
      const data = made.get(key) ?? stored.get(key);
      // Gone meanwhile: storage moved.
      if (data === undefined) return;
      const { device, seq } = { device: deviceOf(key), seq: Number(key.split('.')[1]) };
      const bytes = new TextEncoder().encode(data);
      await this.cloud.create(packetName(device, seq, key.endsWith('.more')), bytes, signal);
      this.alive(signal);
      this.sent.add(key);
      // A long upload drops what arrived as it goes: after a restart it goes on, rather than from the start.
      if ((since += bytes.length) >= 4 * this.portion) {
        since = 0;
        if (!(await this.drop(signal))) return;
      }
    }
  }

  /**
   * Stores the packets read so far as waiting, with their records, if storage still holds what this engine
   * wrote: a read cut off, by a restart too, goes on from there. Their names stay listed until the exchange
   * stores; the replica takes them in then.
   */
  private async keep(packets: Packet[], signal: AbortSignal) {
    const read = await this.load(signal, [], { records: [STATE], keys: [IN + '*'], pendingNotes: false });
    this.alive(signal);
    const state = readState(read);
    if (state?.account !== this.account || state.gen !== this.gen) return;
    const listed = new Set(state.waiting.map(inKey));
    const add = packets.filter((p) => p.seq > (state.clock[p.device] ?? 0) && !listed.has(inKey(p)));
    if (!add.length) return;
    const gen = newId();
    try {
      await this.write({
        revision: read.revision, syncRevision: read.syncRevision, nextRevision: gen, putRecords: add.map((p) => [inKey(p), encodePacket(p)]),
      }, { ...state, gen, waiting: [...state.waiting, ...waitingAll(add)] });
    } catch (e) {
      this.alive(signal);
      if (e instanceof StaleWrite) return;
      throw e;
    }
    this.alive(signal);
    this.gen = gen;
    this.kept = true;
  }

  /**
   * Removes the packets whose upload was confirmed from storage, if nothing else moved it: finish() does it
   * otherwise. False when storage holds another connection or engine now: the upload stops.
   */
  private async drop(signal: AbortSignal) {
    const read = await this.load(signal);
    this.alive(signal);
    const state = readState(read);
    const done = outKeys(read).filter((key) => this.sent.has(key));
    if (state?.account !== this.account || state.gen !== this.gen) return false;
    if (!done.length) return true;
    try {
      await this.write({ revision: read.revision, syncRevision: read.syncRevision, nextRevision: newId(), removeRecords: done });
    } catch (e) {
      this.alive(signal);
      if (e instanceof StaleWrite) return true;
      throw e;
    }
    for (const key of done) this.sent.delete(key);
    this.alive(signal);
    return true;
  }

  /** On the last read of an exchange that went through: complete or not, drop what arrived, maybe a snapshot. */
  private async finish(read: SyncRead | null, { state }: Stored, signal: AbortSignal): Promise<boolean> {
    if (!read) throw new Error('Storage could not be read');
    this.alive(signal);
    let now = this.check(read);
    // Another connection: the exchange ends, and the next starts now. Another engine committed: what
    // this one did stands, and the drop, the stamp and the snapshot are left to the next exchange at
    // the usual pace (starting at once, two engines without locks would wake each other without end).
    if (now.device !== state.device) return false;
    if (now.gen !== this.gen) return true;
    const time = this.now();
    // A debt first, so that the stamp below sees it settled.
    if (this.owes(now, time)) {
      await this.settleDebt(signal);
      read = await this.load(signal);
      this.alive(signal);
      now = this.check(read);
      if (now.device !== state.device) return false;
      if (now.gen !== this.gen) return true;
    }
    // Storage, as last read, holds nothing unsent, missing or damaged.
    const f = this.facts;
    const complete = f?.bound === 'this' && !f.unsent && !f.file && !f.page && !f.open;
    if (complete) this.full = time;
    const done = outKeys(read).filter((key) => this.sent.has(key));
    const stamp = complete && (now.synced === null || time - now.synced >= HOUR);
    if (done.length || stamp) {
      const gen = newId();
      try {
        await this.write({
          revision: read.revision, syncRevision: read.syncRevision, nextRevision: gen,
          removeRecords: done,
        }, { ...now, gen, synced: complete ? time : now.synced });
        this.alive(signal);
        this.gen = gen;
        for (const key of done) this.sent.delete(key);
      } catch (e) {
        this.alive(signal);
        // Storage moved: typing got in first. The next exchange drops what arrived and sends what is new.
        if (!(e instanceof StaleWrite)) throw e;
        this.edits++;
      }
    }
    // Housekeeping, last: a failed snapshot touches nothing else and is tried an hour later.
    const replica = this.replica!;
    const covers = total(replica.applied());
    // A recovery snapshot just written counts as the newest snapshot too.
    const newest = Math.max(state.snapshot, ...Object.values(now.recs).map((r) => Number(of(r)[1])));
    if (covers - newest >= this.snapshotEvery && time >= this.snapshotAt && !(now.debt && now.debtSince)) {
      const bytes = new TextEncoder().encode(encodeSnapshot(replica.snapshot()));
      await this.cloud.create(`s.${covers}.${replica.device}.json`, bytes, signal).catch(() => (this.snapshotAt = time + HOUR));
    }
    return true;
  }

  /** A debt due: removals quiet long enough, or a window that starts later than now (a clock set back). */
  private owes(state: State, time: number) {
    return !!state.debt && (time >= debtDue(state, this.quiet) || state.debtSince > time) && (time >= this.recoveryAt || this.recoveryAt - time > HOUR);
  }

  /**
   * A debt the live recovery snapshots cover goes. Else, with all its own uploaded, this device writes one if
   * they do not cover what of the debt it applied; the waiting rest stays owed.
   */
  private async settleDebt(signal: AbortSignal): Promise<boolean> {
    const read = await this.load(signal);
    this.alive(signal);
    const state = this.check(read);
    if (state.gen !== this.gen || !state.debt) return true;
    const [replica, recs] = [this.replica!, { ...state.recs }];
    const clock = replica.applied();
    const applied = Object.fromEntries(Object.entries(state.debt).map(([d, s]) => [d, Math.min(s, clock[d] ?? 0)]));
    // Every recovery snapshot still to read was tried in this exchange, unless the line went down: one that
    // failed or was not reached covers nothing. But an
    // unread one of this device's own is one whose answer was lost: nothing is written again until it reads,
    // reads as gone, or an hour has passed, so one that never reads does not hold the debt open for good.
    const name = `r.${total(clock)}.${replica.device}.json`;
    const mine = Object.entries(state.files).some(([n, f]) => RECOVERY.exec(n)?.[2] === replica.device && f.failed !== 'missing' &&
      this.now() - (f.at ?? 0) >= 0 && this.now() - (f.at ?? 0) < HOUR);
    if (!covers(paid(recs), applied) && !mine) {
      const file = await this.cloud.create(name, new TextEncoder().encode(encodeSnapshot(replica.snapshot())), signal).catch((e: unknown) => {
        if (signal.aborted || ofConnection(e)) throw e;
        this.recoveryAt = this.now() + HOUR;
      });
      this.alive(signal);
      if (!file) return true;
      // Not stored if storage moved meanwhile: the feed brings it, to read once.
      recs[file.id] = { name, clock };
    }
    const debt = covers(paid(recs), state.debt) ? null : state.debt;
    // Judged: what stays owed waits for its hole, and the next removal opens a window of its own.
    if (debt && same(recs, state.recs) && !state.debtSince) return true;
    const gen = newId();
    try {
      await this.write({
        revision: read.revision, syncRevision: read.syncRevision, nextRevision: gen,
      }, { ...state, gen, recs, debt, debtSince: 0, debtAt: 0 });
    } catch (e) {
      this.alive(signal);
      if (!(e instanceof StaleWrite)) throw e;
      return true;
    }
    this.alive(signal);
    this.gen = gen;
    // The status shows it now, not at the next exchange.
    const shown = await this.load(signal).catch(() => null);
    if (!signal.aborted) this.observe(shown);
    return true;
  }

  // What a new device needs: the newest snapshot that reads, every live recovery snapshot, the packets they
  // do not cover, the cursor. The listing must succeed; a file that cannot be read now is read after joining.
  private async fetchCloud(signal: AbortSignal) {
    let feed;
    for (let tries = 0; ; tries++) {
      feed = await this.drain(null, signal);
      if (!feed.removed.length || tries >= 2) break;
    }
    const files: Record<string, Listed> = {};
    const snapshots: Array<[number, CloudFile]> = [];
    let most = 0;
    const once = new Set<string>();
    for (const f of feed.files) {
      // A file made while the listing ran comes in the listing and in the feed after it.
      if (feed.removed.includes(f.id) || once.has(f.id)) continue;
      once.add(f.id);
      const s = SNAPSHOT.exec(f.name) ?? RECOVERY.exec(f.name);
      if (s) most = Math.max(most, Number(s[1]));
      if (SNAPSHOT.test(f.name)) snapshots.push([Number(s![1]), f]);
      else if (s || isDevice(PACKET.exec(f.name)?.[1])) (files[f.name] ??= { ids: [] }).ids.push(f.id);
    }
    const listed = new Set(Object.keys(files));
    const fail: Fail = {};
    const failed: CloudFile[] = [];
    const snapshot = await this.newestSnapshot(snapshots, signal, fail, failed);
    const got: Got = { packets: new Map(), recs: {}, takes: [], based: [] };
    if (!fail.stop) await this.readFiles(files, [], snapshot?.clock ?? {}, Infinity, signal, fail, got);
    // Access or the cloud's pace met on a snapshot: no binding on a half picture.
    if (fail.stop && !PACKET.test(fail.at ?? '')) throw fail.error;
    // A newer housekeeping snapshot that failed for the line stays to read, as any file.
    for (const f of failed) (files[f.name] ??= { ids: [] }).ids.push(f.id);
    const owed = lone(snapshot?.clock ?? {}, paid(got.recs), (d, s) => listed.has(packetName(d, s)) || listed.has(packetName(d, s, true)));
    return {
      snapshot, takes: got.takes, recs: got.recs, owed, packets: [...got.packets.values()], cursor: feed.cursor, files,
      error: fail.error, down: !!fail.down, total: most, racy: feed.removed.length > 0, unread: !!fail.unread,
    };
  }

}
