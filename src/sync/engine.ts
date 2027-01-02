// The sync loop. Local edits become packets, other devices' packets are merged in, and both are
// stored in one storage transaction; packets are uploaded after that, in order. Storage holds all
// the loop needs between runs, so a crash or a lost answer at any point only repeats work.
//
// Records (opaque to storage): 'state' (binding, clock, cursor, files still to read), 'page:<id>'
// (retained versions of a page) and 'out:<device>.<seq>' (the bytes of a packet not uploaded yet).
// Cloud files: 'p.<device>.<seq>.json' packets, 's.<total>.<device>.json' snapshots written to spare a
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
// nor a recovery snapshot does. Once removals are quiet a minute (ten minutes at most), at the end of an exchange
// that went as ever, the debt is judged for what of it this device has applied: what the live recovery snapshots
// read cover is safe, and so is a packet that is there by one full listing, with the feed read after it from the
// stored cursor, which does not move: listed or added by that feed, and never reported removed (see lone). Only for
// the rest a recovery snapshot is written. A listing answers only once the memory of removals (which keeps each one
// `linger` long, dated by its report) has run `linger` long; else, or when the listing fails, the recovery snapshot is written. Judged, the debt goes;
// what of it only waits (a packet nobody can complete yet) is owed again once applied. All this is off by default
// (SyncOptions.judgeByListing says why): then every debt the live recovery snapshots do not cover gets one. Every device reads each live recovery
// snapshot once and takes it in. Every file still to read is in one list, read by one reader.
//
// Cleanup keeps the folder from growing for ever, and a deletion is a loss to every other device, healed as
// above. So a round first writes a recovery snapshot R of all this device applied, proved before it goes up (a
// replica built from its bytes alone holds the same notes and versions) and read back with the same bytes; R then
// rests a day. After that, if R reads the same and a full listing shows it, goes of removals at quiet exchanges:
// the packets R covers, then the snapshots R covers, each read. Never R, nor the newest packet R covers of a device
// id (the place rule below reads it), nor the files of a maker with two copies of a name that differ, nor a name of
// no known kind. What a listing shows is what a judgement of a debt takes as there (see listFor): so cleanup runs
// only with judgeByListing on, and a removal costs another device a listing, not a recovery snapshot. R in the trash
// counts as gone, and the feed shows R still there every 200 removals and before the first snapshot. An edit,
// sync(), wake(), an error or the cap stops a go; the next quiet exchange goes on. The next round, with a new R,
// comes a day after the last; after a failure of the line or of a removal, or while the listing does not show R, the
// next look is an hour on.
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
  /**
   * Off by default: cleanup of the cloud folder (see the head comment). It runs when given and judgeByListing is on,
   * as without it every removal costs every other device a recovery snapshot; what turns it on is the same check of a
   * real account as for judgeByListing. `above`: packets applied beyond the newest live recovery snapshot before a
   * round; `rest`: ms between R and its removals, and between rounds; `most`: removals in a go.
   */
  cleanup?: boolean | { above?: number; rest?: number; most?: number };
  /** In ms: a debt waits for removals to be quiet this long, so that a deletion reported in parts is one loss. */
  quiet?: number;
  /**
   * Off by default: judge a debt by a full listing (see the head of this file) instead of writing a recovery snapshot
   * for every debt the live ones do not cover. It rests on how long a listing may still show a removed file, which
   * has not been measured on a real Google Drive account yet; once that check confirms no listing shows a removed
   * file a day after its removal, it can be turned on. Off, the engine does what it did before: no memory of
   * removals, no time of the cloud, no mark, a debt with a hole stays open.
   */
  judgeByListing?: boolean;
  /**
   * In ms, three days: a listing answers for a debt only once the memory of removals ran this long, and a removal
   * is remembered this long. The assumption, not measured yet, is that no listing shows a removed file a day after its
   * removal; three days are on its safe side. Counted in the cloud's own time (State.cloudNow), never a device's.
   */
  linger?: number;
  /**
   * In bytes, about 1 MB: a commit packages the pages here (all of them when joining, the changed ones otherwise)
   * into packets of about this much, made in memory with a pause after each, parents before their children, the
   * pages touched lately in a last one (see lastOf), then stores everything in one commit. A long upload drops
   * what arrived from storage after about four times this much.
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

/** A file still to read: its copies; what reading gave (a mark for the next full listing); when it last timed out (read last, the longest ago first); when a recovery snapshot was first listed. */
type Listed = { ids: string[]; failed?: 'missing' | 'broken'; late?: number; at?: number };

type State = {
  account: string;
  device: string;
  /** The place the device took this id in; absent in states written before places. */
  place?: string | null;
  clock: Clock;
  waiting: Packet[];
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
  /** What of judged debts only waiting packets held: owed again once they are applied, unless a recovery snapshot read brings it. */
  later?: Clock | null;
  /**
   * The record GONE holds every removal the feed reported up to `cursor` in the last `linger` (see Gone); absent in
   * states written before it. Another cursor in the state means a feed read without it. `since` (in the cloud's time):
   * when the memory began, null when the cloud told no time then.
   */
  gone?: { cursor: string | null; since: number | null };
  /**
   * "Now" of the cloud, in ms of its own clock: the newest time of a change or of a file's creation this device has
   * seen (CloudChanges.at, CloudFile.created), never going back. No clock of a device measures anything that guards
   * notes: the memory of removals, a listing's trust and R's rest are measured by this. It stands still while nothing
   * changes, and then everything is kept longer. Absent while the cloud told no time, or with judgeByListing off.
   */
  cloudNow?: number;
  /** The debt window (its debtAt) a listing was begun for, stored before it: a start that finds it lists no more. */
  listing?: number;
  /** The cleanup round under way, or null; no round begins before `cleanAt`. */
  clean?: Round | null;
  cleanAt?: number;
};

/** What one full listing for a debt found there: the names, and the ids of the files. */
type There = { names: Set<string>; ids: Set<string> };

/**
 * Removals remembered, above which the memory begins anew: about 720 KB of Drive ids, a backlog that cleanup takes at
 * 2 000 a day on a device opened briefly each day included.
 */
const MAX_GONE = 20_000;

/**
 * The GONE record: the removals the memory holds, in batches dated in the cloud's time by the pull that reported
 * them (its newest change, never earlier than a removal in it), -1 when the cloud told no time: such a batch never
 * goes. A batch goes once it is `linger` old, and only when the record is written anyway because removals came: no
 * listing shows a removed file a day after its removal, and nothing renews a date. Written as the memory begins and
 * when removals come, so a record that is missing or does not read was lost: the memory begins anew.
 */
type Gone = Array<[at: number, ids: string[]]>;
function parseGone(raw: string | undefined): Gone | null {
  if (raw === undefined) return null;
  try {
    const value: unknown = JSON.parse(raw);
    const batch = (b: unknown) => Array.isArray(b) && b.length === 2 && typeof b[0] === 'number' && Array.isArray(b[1]) && b[1].every((id) => typeof id === 'string');
    return Array.isArray(value) && value.every(batch) ? (value as Gone) : null;
  } catch {
    return null;
  }
}
const goneIds = (gone: Gone | null) => new Set((gone ?? []).flatMap(([, ids]) => ids));

/** The newest of times of the cloud, undefined when none tells. */
const newest = (...times: Array<number | undefined>) => {
  const known = times.filter((t): t is number => t !== undefined);
  return known.length ? Math.max(...known) : undefined;
};

/** A live recovery snapshot that was read: what it covers. */
type Recovery = { name: string; clock: Clock };

/**
 * A cleanup round: its R (file id, name, what it covers, when the cloud made it, its length and checksum), whether R
 * was read back after its rest, and the snapshots read that R does not cover, not read again.
 */
type Round = { id: string; name: string; clock: Clock; created: number; size: number; sum: string; read?: boolean; kept?: string[] };

/**
 * Why the last look at cleanup did nothing more, or what it did: off (not asked for, or `because` judgeByListing is
 * off); busy (something unsent or pending, a debt, a read left, sync() or wake() just now); few (packets since the
 * newest recovery snapshot); later (the day after a round, an hour after the line or a removal failed or R was not
 * listed, or a listing does not answer yet); refused (R did not prove); failed (R could not be written); resting;
 * unlisted (the listing does not show R yet); gone (R removed, trashed or changed: the round ends); cut (an edit,
 * sync(), wake(), an error or the cap stopped the go with files left: the next quiet exchange goes on); done (the
 * round ended).
 */
export type CleanupReport = {
  why: 'off' | 'busy' | 'few' | 'later' | 'refused' | 'failed' | 'resting' | 'unlisted' | 'gone' | 'cut' | 'done';
  because?: 'judgeByListing';
  /** Removals of the last go. */
  removed: number;
};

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
  /** This pull's removals; whether the cursor expired; the newest time of the cloud it saw. */
  removed: string[];
  expired: boolean;
  at?: number;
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
const GONE = 'gone';
const PAGE = 'page:';
const OUT = 'out:';
const PACKET = /^p\.([A-Za-z0-9_-]{1,64})\.([1-9]\d{0,14})\.json$/;
const SNAPSHOT = /^s\.(\d{1,15})\.([A-Za-z0-9_-]{1,64})\.json$/;
const RECOVERY = /^r\.(\d{1,15})\.([A-Za-z0-9_-]{1,64})\.json$/;
const packetName = (device: string, seq: number) => `p.${device}.${seq}.json`;
const outKey = (p: Packet) => `${OUT}${p.device}.${p.seq}`;
/** Every record key a read shows, with its value or without: a backend may return more than was asked for. */
const keysOf = (read: SyncRead) => [...new Set([...(read.keys ?? []), ...read.records.map(([key]) => key)])];
const outKeys = (read: SyncRead) => keysOf(read).filter((key) => key.startsWith(OUT));
// What reads ask storage for. Most need the state, the outbox by its keys and the pending ids: work that does
// not grow with the notebook. The pages' records are read only to rebuild the replica, and the notes only
// where they are merged.
const LOOK: SyncQuery = { records: [STATE], keys: [OUT + '*'], pendingNotes: false };
const MERGE: SyncQuery = { records: [STATE], keys: [OUT + '*'] };
const PAGES: SyncQuery = { records: [STATE, PAGE + '*'], pendingNotes: false };
const EVERY_KEY: SyncQuery = { records: [STATE], keys: ['*'], pendingNotes: false };
const total = (clock: Clock) => Object.values(clock).reduce((a, b) => a + b, 0);
const ATTEMPTS = 8;
/** Work that grows with the notebook goes in slices of this many ms, with a pause after each. */
const SLICE = 8;
const clock = () => globalThis.performance?.now() ?? Date.now();
/** A page nobody sees: browsers hold its timers back to once a second or a minute, and nobody waits for it. */
const hidden = () => (globalThis as { document?: { visibilityState?: string } }).document?.visibilityState === 'hidden';
const MAX_BACKOFF = 10 * 60_000;
/** The longest wait after exchanges that typing outran: an edit waits no longer for an import that waits. */
const OUTRUN_WAIT = 30_000;
/** Packets read per exchange: what was read is stored before the next batch. */
const BATCH = 50;
const FIRST_RELIST = 5000;
const MAX_RELIST = 4 * 3600_000;
const HOUR = 3600_000;
/** A debt waits for the first removal behind it this long at most. */
const MAX_QUIET = 10 * 60_000;
/** Cleanup: packets since the newest recovery snapshot before a round, the rest, removals a go. */
const CLEAN_ABOVE = 2000;
const CLEAN_REST = 24 * HOUR;
const CLEAN_MOST = 2000;
/** Removals between two looks whether R is still there. */
const CLEAN_CHECK = 200;
/** A length and two FNV-1a hashes of a text, a slice at a time: R read after its rest is the R written. */
function* checksum(text: string): Generator<void, string> {
  let [a, b] = [0x811c9dc5, 0x01000193 ^ 0x5bd1e995];
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193) >>> 0;
    b = Math.imul(b ^ c, 0x01000197) >>> 0;
    if ((i & 0xffff) === 0xffff) yield;
  }
  return `${text.length}.${a.toString(36)}.${b.toString(36)}`;
}
/** Whether two replicas hold the same pages with the same retained versions and notes, a page a step. */
function* alike(a: Replica, b: Replica): Generator<void, boolean> {
  if (!same(a.applied(), b.applied())) return false;
  const [x, y] = [a.snapshot().pages, b.snapshot().pages];
  if (x.length !== y.length) return false;
  for (let i = 0; i < x.length; i++) {
    yield;
    const id = x[i][0];
    if (id !== y[i][0] || JSON.stringify(x[i][1].map(wireVersion)) !== JSON.stringify(y[i][1].map(wireVersion))) return false;
    if (!same(a.note(id), b.note(id))) return false;
  }
  return true;
}
/** Two downloads of a name: byte for byte the same. */
const sameBytes = (x: Uint8Array, y: Uint8Array) => x.length === y.length && x.every((v, i) => v === y[i]);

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

/**
 * `ids` with every page after its parent among them, so that every prefix is a closed tree for a reader: a
 * page whose parent is not among them, or in a loop of parents, comes as a root. Otherwise in id order.
 */
function treeOrder(ids: readonly string[], parentOf: (id: string) => string | null): string[] {
  const among = new Set(ids);
  const done = new Set<string>();
  const out: string[] = [];
  for (const id of [...ids].sort()) {
    const chain: string[] = [];
    const seen = new Set<string>();
    for (let cur: string | null = id; cur !== null && among.has(cur) && !done.has(cur) && !seen.has(cur); cur = parentOf(cur)) {
      seen.add(cur);
      chain.push(cur);
    }
    for (let i = chain.length - 1; i >= 0; i--) {
      done.add(chain[i]);
      out.push(chain[i]);
    }
  }
  return out;
}

/** The most pages one write may have marked for them to count as touched lately: a save does, an import does not. */
const LATELY = 8;

/**
 * Of `ids` (what store() packages), those that go in its last packet: what is made again when the commit has to be
 * repeated, with every page written since, while the packets before it stand. Every page the replica holds (`held`),
 * together: a change of them is never cut. The pending pages a person touched lately (see touchedLately): they are
 * the ones typed in next. And every page under one of those: a reader who holds a part of the commit sees fewer
 * pages there without their parent, and an edit there moves fewer pages for good, as random histories show.
 *
 * A page another device may hold is packed once, as it is at the end: one on top of an earlier version of its own
 * could make a copy a single one does not. So a page written since that an earlier packet holds is packed there at
 * most once: packed anew, it is in the last one. A new page may go on top of its earlier version (see `alone`).
 */
function lastOf(
  recent: SyncRead['recent'], pending: ReadonlySet<string>, ids: readonly string[], held: (id: string) => boolean, parentOf: (id: string) => string | null,
): Set<string> {
  const lately = touchedLately(recent);
  const last = new Set(ids.filter((id) => held(id) || (lately.has(id) && pending.has(id))));
  // Per page, whether it is under one that goes last.
  const among = new Set(ids);
  const under = new Map<string, boolean>();
  for (const id of ids) {
    const chain: string[] = [];
    const seen = new Set<string>();
    let found = false;
    for (let cur: string | null = id; cur !== null && among.has(cur) && !seen.has(cur); cur = parentOf(cur)) {
      if (last.has(cur) || under.has(cur)) {
        found = last.has(cur) || under.get(cur)!;
        break;
      }
      seen.add(cur);
      chain.push(cur);
    }
    for (const c of chain) under.set(c, found);
  }
  for (const [id, below] of under) if (below) last.add(id);
  return last;
}

/** The pages the last writes storage logs marked, those that marked few pages: a person touched them lately. */
const touchedLately = (recent: SyncRead['recent']) => new Set(recent.flatMap((marked) => (marked && marked.length <= LATELY ? marked : [])));

/** The parent a raw note names, or null. */
const parentIn = (note: unknown) =>
  note && typeof note === 'object' && typeof (note as { parentId?: unknown }).parentId === 'string' ? (note as { parentId: string }).parentId : null;

/**
 * Whether no reader can hold a page the replica does not hold (the only ones asked about), so that no version of
 * it meets one of another device's: nothing pulled (waiting packets included) knows it, and it is no example page,
 * which every device starts with. A listed file left unread may hold it all the same: then none may go on top of its earlier version
 * (`alone`, see lastOf).
 */
function unshared(packets: readonly Packet[], snapshots: readonly SyncSnapshot[], seed: Record<string, Note>) {
  const elsewhere = new Set<string>();
  for (const p of packets) for (const c of p.pages) elsewhere.add(c.id);
  for (const t of snapshots) for (const [id] of t.pages) elsewhere.add(id);
  return (id: string) => !elsewhere.has(id) && !Object.hasOwn(seed, id);
}

/**
 * Whether a listed file was left unread. A packet that read stays listed until it is stored (see preview); any
 * other entry left, or a packet name with nothing read under it, was not read.
 */
function leftUnread(files: Record<string, Listed>, packets: readonly Packet[]) {
  const read = new Set(packets.map((p) => p.device + '.' + p.seq));
  return Object.keys(files).some((name) => {
    const p = PACKET.exec(name);
    return !p || !read.has(p[1] + '.' + p[2]);
  });
}

/**
 * What a commit writes for each page, kept between the attempts of one commit. A value is kept only as the
 * packets that stand left the page: one that a later step of the attempt touched (the last packet, what the
 * cloud brought) is worked out again at every attempt.
 */
function perPage<T>() {
  const kept = new Map<string, T>();
  return {
    get(id: string, touched: ReadonlySet<string>, make: () => T): T {
      if (!touched.has(id) && kept.has(id)) return kept.get(id)!;
      const value = make();
      if (touched.has(id)) kept.delete(id);
      else kept.set(id, value);
      return value;
    },
  };
}

/** Every id a step of the merge touched: its notes, its records. */
const touchedBy = (results: ReadonlyArray<{ delta: { put: readonly Note[]; remove: readonly string[]; records: readonly string[] } }>, into: Set<string>) => {
  for (const { delta } of results) {
    for (const n of delta.put) into.add(n.id);
    for (const id of delta.remove) into.add(id);
    for (const id of delta.records) into.add(id);
  }
  return into;
};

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
  return raw
    ? ({ debt: null, debtSince: 0, debtAt: 0, recs: {}, checkAt: 0, looked: [], ...(JSON.parse(raw) as Partial<State>) } as State)
    : null;
}

const covers = (clock: Clock, other: Clock) => Object.entries(other).every(([d, s]) => (clock[d] ?? 0) >= s);
const joined = (...clocks: Clock[]) => {
  const out: Clock = {};
  for (const c of clocks) for (const [d, s] of Object.entries(c)) out[d] = Math.max(out[d] ?? 0, s);
  return out;
};
/** Of a debt, what the clock has applied. */
const appliedOf = (debt: Clock, clock: Clock): Clock => Object.fromEntries(Object.entries(debt).map(([d, s]) => [d, Math.min(s, clock[d] ?? 0)]));
/** The entries of a clock a test keeps, or null for none. */
const only = (clock: Clock, keep: (device: string, seq: number) => boolean): Clock | null => {
  const out = Object.entries(clock).filter(([d, s]) => keep(d, s));
  return out.length ? Object.fromEntries(out) : null;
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

/** Per device, the highest packet the given packets are or name as a base. */
function tops(packets: readonly Packet[]): Clock {
  const top: Clock = {};
  const raise = (d: string, s: number) => (top[d] = Math.max(top[d] ?? 0, s));
  for (const p of packets) {
    raise(p.device, p.seq);
    for (const c of p.pages) for (const [d, s] of Object.entries('root' in c ? c.after ?? {} : c.base)) raise(d, s);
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
 * What of `clock` neither a read recovery snapshot (`given`) nor a packet `listed` holds: what a housekeeping
 * snapshot taken in owes, as its taker never saw those packets go; and what of a debt is missing, with the names
 * a listing shows there.
 */
function lone(clock: Clock, given: Clock, listed: (name: string) => boolean): Clock | null {
  const out = Object.entries(clock).filter(([d, top]) => {
    for (let seq = (given[d] ?? 0) + 1; seq <= top; seq++) if (!listed(packetName(d, seq))) return true;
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

/** The first packet a device is known to have made that is neither applied nor here, if any. */
function hole(clock: Clock, packets: readonly Packet[]): string | undefined {
  const have = new Set(packets.map((p) => p.device + '.' + p.seq));
  const top = tops(packets);
  for (const d of Object.keys(top).sort()) {
    let s = (clock[d] ?? 0) + 1;
    while (have.has(d + '.' + s)) s++;
    if (s <= top[d]) return packetName(d, s);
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
  const left = stored.map((p) => {
    const parsed = parse(p.bytes);
    // A page at a time: a packet may hold more pages than a call takes arguments.
    const needs: Clock = { [p.device]: p.seq - 1 };
    for (const c of parsed.ok ? parsed.value.pages : []) {
      for (const [d, s] of Object.entries('root' in c ? c.after ?? {} : c.base)) needs[d] = Math.max(needs[d] ?? 0, s);
    }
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
  private readonly cleanup: { above: number; rest: number; most: number } | null;
  private cleaned: CleanupReport = { why: 'off', removed: 0 };
  private readonly quiet: number;
  private readonly linger: number;
  private readonly judging: boolean;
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
  /** Outbox keys whose upload was confirmed, maybe still stored. */
  private sent = new Set<string>();
  private failures = 0;
  /** Exchanges in a row that store() ended because the notes written meanwhile outran its commit. */
  private outrun = 0;

  // The status: storage facts from the last read, and what only this engine knows.
  private facts: Facts | null = null;
  /** Edits saved, and how many the last observed read can show: counted when that read began. */
  private edits = 0;
  private seen = 0;
  /** Likewise, times the facts became old (storage announced as moved, a job cut short) and how many a read can show. */
  private told = 0;
  /**
   * sync() and wake() calls, and the count when the running exchange began and when an exchange last skipped cleanup
   * for them: an exchange that began after a call cleans nothing, so "sync now" never waits for cleanup.
   */
  private asked = 0;
  private askedAtStart = 0;
  private askServed = 0;
  /** The cleanup under way: an edit, an announcement, sync() and wake() cut it off, a request under way included. */
  private going: AbortController | null = null;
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
    this.linger = options.linger ?? 72 * HOUR;
    this.judging = options.judgeByListing ?? false;
    const clean = options.cleanup === true ? {} : options.cleanup || null;
    this.cleanup = clean && this.judging ? {
      above: clean.above ?? CLEAN_ABOVE, rest: clean.rest ?? CLEAN_REST, most: clean.most ?? CLEAN_MOST,
    } : null;
    if (clean && !this.judging) this.cleaned.because = 'judgeByListing';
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

  /** What the last look at cleanup found: why no round went on, or what it did. */
  cleanupReport(): CleanupReport {
    return { ...this.cleaned };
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
    this.going?.abort();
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
    this.going?.abort();
    this.report();
    this.kick(this.editDelay);
  }

  /** The app came back to the foreground, or the network came back: a wait for the network ends. */
  wake(): void {
    this.asked++;
    this.going?.abort();
    if (this.error === 'offline') this.backoffAt = 0;
    this.kick(0);
  }

  /** Exchanges now, also after signing in again or during a backoff. Resolves when that exchange is over. */
  async sync(): Promise<void> {
    this.asked++;
    this.going?.abort();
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
          || Object.entries(cloud.files).some(([n, f]) => f.failed || f.late || !PACKET.test(n)) ? { partial: true as const } : {}),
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
      const gap = hole(state.clock, state.waiting);
      // Seen by a pull and now in storage (applied, waiting, or listed to read), by whichever engine stored it.
      const waiting = new Set(state.waiting.map((p) => packetName(p.device, p.seq)));
      for (const name of this.behind) {
        const m = PACKET.exec(name);
        if (!m || Number(m[2]) <= (state.clock[m[1]] ?? 0) || waiting.has(name) || state.files[name]) this.behind.delete(name);
      }
      const outbox = outKeys(read).filter((key) => !this.sent.has(key)).length;
      this.facts = {
        bound: 'this',
        unsent: read.pending.length + outbox,
        due: outbox > 0 || read.pending.some((id) => !state.rejected.includes(id)),
        page: read.pending.find((id) => state.rejected.includes(id)),
        file: names.find((name) => state.files[name].failed) ?? (gap && !state.files[gap] ? gap : undefined),
        // A debt: the cloud cannot serve a new device.
        open: state.suspect || !!state.debt || names.some((name) => !state.files[name].failed),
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

  private backoff(most = MAX_BACKOFF) {
    this.backoffAt = this.now() + Math.min(most, this.delay());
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
      // again (one more packet on top of the others), and it is received again. Only the work of a repeated
      // attempt is smaller, never its result: it reads the notes written since the read before, and works out
      // again what it writes only for the pages that the packet on top or the cloud's part touched, now or at the
      // attempt before. A gap in the log reads every note and works out every page, as the first attempt does.
      const replica = Replica.create(device);
      const made: Array<{ packet: Packet; bytes: string }> = [];
      /** Each page as it was packaged: a raw note, or undefined for a deletion. */
      const sent = new Map<string, unknown>();
      const left = new Set<string>();
      const records = new Set<string>();
      /** The notes and the pending ids as storage holds them at the last read. */
      let raws = new Map<string, unknown>();
      let pending = new Set<string>();
      let written: string | undefined;
      /** What the commit writes for each page: the note's text, null to remove it, and its record. */
      const out = new Map<string, { note?: string | null; record?: string }>();
      /** The pages the cloud's part touched at the attempt before, which undid it since. */
      let undone = new Set<string>();
      for (let attempt = 1; ; attempt++) {
        let read = await this.load(signal, written === undefined ? 'all' : [], { records: [STATE], keys: ['*'], since: written });
        this.alive(signal);
        if (written !== undefined && !read.changed) {
          // A note may have gone meanwhile with its mark (a sync commit elsewhere): every page is worked out again.
          out.clear();
          read = await this.load(signal, 'all', { records: [STATE], keys: ['*'] });
          this.alive(signal);
        }
        if (readState(read)) return (this.start(), false);
        written = read.written;
        const since = read.changed;
        if (since) {
          const notes = new Map(read.notes);
          for (const id of since) {
            pending.add(id);
            if (notes.has(id)) raws.set(id, notes.get(id));
            else raws.delete(id);
          }
        } else [raws, pending] = [new Map(read.notes), new Set(read.pending)];
        // Ids are data: no prototype to meet one.
        const changes: Record<string, unknown> = Object.create(null);
        // An example page that shows its shipped text, now or from an earlier version, reads as untouched
        // (accepted): only shipped text can lose.
        await this.slices((function* () {
          // A deletion written since is the next loop's.
          for (const id of since ?? raws.keys()) {
            const raw = raws.get(id);
            if (sent.has(id) && sent.get(id) === raw) continue;
            changes[id] = parseRaw(raw);
            yield;
          }
        })(), signal);
        for (const id of since ?? pending) if (!raws.has(id) && (!sent.has(id) || sent.get(id) !== undefined)) changes[id] = null;
        const rejected = new Set<string>();
        // A page's note depends on its raw one too: every page written since, or packed now, is worked out again.
        const redo = new Set([...(since ?? []), ...Object.keys(changes), ...undone]);
        for (const r of await this.packaged(replica, changes, (id) => size(raws.get(id)), signal)) {
          if (r.packet) made.push({ packet: r.packet, bytes: r.bytes! });
          for (const id of r.delta.records) records.add(id);
          for (const id of r.rejected) rejected.add(id);
          touchedBy([r], redo);
        }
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
          touchedBy(theirs, redo);
          undone = touchedBy(theirs, new Set());
          const gen = newId();
          const state = this.settle({
            account: this.account, device, place: this.place, clock: {}, waiting: [], cursor: cloud.cursor, files: {}, snapshot: cloud.total,
            rejected: [...left].filter((id) => raws.has(id) || pending.has(id)).sort(), suspect: false, relistAt: 0, relistDelay: 0, synced: null, gen,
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
              let page = out.get(id);
              if (!page || redo.has(id)) {
                page = {};
                if (!left.has(id)) {
                  const note = replica.note(id);
                  const raw = raws.get(id);
                  const text = note && JSON.stringify(note);
                  if (note && (raw === undefined || (raw !== text && !same(parseRaw(raw), note)))) page.note = text;
                  else if (!note && raw !== undefined) page.note = null;
                }
                const versions = replica.record(id);
                if (versions) page.record = JSON.stringify(versions.map(wireVersion));
                out.set(id, page);
                yield;
              }
              if (typeof page.note === 'string') put.push([id, page.note]);
              else if (page.note === null) remove.push(id);
              if (page.record !== undefined) putRecords.push([PAGE + id, page.record]);
            }
          })(), signal);
          for (const p of made) putRecords.push([outKey(p.packet), p.bytes]);
          for (const p of copies) putRecords.push([outKey(p), encodePacket(p)]);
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
              clear: [...pending].filter((id) => !left.has(id)),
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
    this.askedAtStart = this.asked;
    let stored: Stored | null = null;
    let failure: unknown = null;
    let met: unknown = null;
    let moved = false;
    try {
      const read = await this.load(signal);
      this.observe(read);
      let state = this.check(read);
      // Storage moved under another engine: the pull starts from what storage holds, or it skips packets.
      if (!this.replica || this.gen !== state.gen) state = await this.rebuild(signal);
      const pulled = await this.pull(state, this.replica!, signal);
      met = pulled.error;
      const done = await this.store(pulled, signal);
      if (done) this.outrun = 0;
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
      // Outrun by typing twice in a row: the next waits, longer each time, as after a failure, not at once.
      return this.outrun >= 2 ? this.backoff(OUTRUN_WAIT) : this.kick(0);
    }
    if (failure || !stored) return;
    this.failures = 0;
    this.backoffAt = 0;
    this.error = null;
    this.report();
    // As storage holds it now: another engine may have committed since, with a relist or files to read.
    const next = (read && readState(read)) || stored.state;
    const unread = Object.values(next.files).some((f) => !f.failed);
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
    const read = await this.load(signal, [], PAGES);
    this.alive(signal);
    const state = this.check(read);
    // Each record is read from JSON in its own step, and taken over as it is.
    const pages = read.records.filter(([key]) => key.startsWith(PAGE));
    const snapshot = { format: FORMAT, kind: 'snapshot', clock: state.clock, pages } as unknown as SyncSnapshot;
    const saved = { device: state.device, next: (state.clock[state.device] ?? 0) + 1, snapshot, waiting: state.waiting };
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
    const waiting = replica.waiting();
    const read = new Set(waiting.map((p) => packetName(p.device, p.seq)));
    const gap = hole(clock, waiting);
    const files = Object.fromEntries(Object.entries(listed).filter(([name]) => {
      const m = PACKET.exec(name);
      return !m || (Number(m[2]) > (clock[m[1]] ?? 0) && !read.has(name));
    }));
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
    let at: number | undefined;
    for (;;) {
      const page = await this.cloud.changes(cursor, signal);
      this.alive(signal);
      files.push(...page.files);
      removed.push(...page.removed);
      at = newest(at, page.at, ...page.files.map((f) => f.created));
      cursor = page.cursor;
      if (!page.more) return { files, removed, cursor, at };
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
   * (largest first), then up to `limit` packets by number; every copy of a name. What reads leaves the
   * list: a packet into `got`, a recovery snapshot into `recs` and `takes`, a housekeeping snapshot into
   * `based`. A name that gives nothing stays, marked, for the next full listing; one a failure of the line
   * left stays unmarked. A packet a snapshot covers, or a recovery snapshot a larger one of its maker does,
   * goes unread.
   */
  private async readFiles(files: Record<string, Listed>, skip: Set<string>, base: Clock, limit: number, signal: AbortSignal, fail: Fail, got: Got, only?: (name: string) => boolean) {
    // One that timed out goes last, the one that timed out longest ago first: slow files do not starve the rest.
    const rank = (name: string) => files[name].late ??
      (SNAPSHOT.test(name) ? -3e14 : RECOVERY.test(name) ? -1e14 - Number(RECOVERY.exec(name)![1]) : -1e13 + Number(PACKET.exec(name)![2]));
    for (const name of Object.keys(files).sort((x, y) => rank(x) - rank(y))) {
      const entry = files[name];
      // Called for a part alone: what had not timed out, or what had.
      if (only && !only(name)) continue;
      const p = PACKET.exec(name);
      const r = RECOVERY.exec(name);
      const known = joined(base, ...got.takes.map((t) => t.clock), ...got.based.map((t) => t.clock));
      if (p ? Number(p[2]) <= (known[p[1]] ?? 0) : r && Object.values(got.recs).some((x) => of(x)[2] === r[2] && Number(of(x)[1]) > Number(r[1]))) {
        delete files[name];
        continue;
      }
      if (entry.failed || (p && (skip.has(p[1] + '.' + p[2]) || got.packets.has(p[1] + '.' + p[2])))) continue;
      if ((p && got.packets.size >= limit) || fail.stop || fail.down) break;
      let failed: Listed['failed'] = 'missing';
      const later: string[] = [];
      let done = false;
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
        // A packet must match its name. A recovery snapshot is known by what it covers; a housekeeping one is
        // taken in and forgotten.
        if (p && value && (value as Packet).device === p[1] && (value as Packet).seq === Number(p[2])) got.packets.set(p[1] + '.' + p[2], value as Packet);
        else if (!p && value && r) (got.recs[id] = { name, clock: (value as SyncSnapshot).clock }), got.takes.push(value as SyncSnapshot), dominated(got.recs);
        else if (!p && value) got.based.push(value as SyncSnapshot);
        else {
          failed = 'broken';
          continue;
        }
        if (!p) delete files[name];
        done = true;
        break;
      }
      if (done) continue;
      // Copies that timed out go behind the others.
      if (later.length) [entry.late, entry.ids] = [this.now(), [...entry.ids.filter((id) => !later.includes(id)), ...later]];
      else [entry.failed, entry.late] = [failed, undefined];
    }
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
    // The memory of removals goes on from the stored cursor.
    const remembers = this.remembers(state);
    let full = state.cursor === null || relist || check;
    let expired = false;
    const feeds: Array<{ files: CloudFile[]; removed: string[]; cursor: string; at?: number }> = [];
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
    const removed = new Set([...(listing?.removed ?? []), ...feeds.flatMap((f) => f.removed)]);
    // The removals remembered, where a listing after the old cursor may still show them: gone for good.
    const unchecked = !!listing && (state.cursor === null || expired);
    // A removal the memory holds is gone for good, also for a listing after an expired cursor.
    const looks = this.judging && !!listing && remembers;
    const memory = looks ? parseGone(await this.remembered(signal)) : null;
    const before = goneIds(memory);
    const seen = [...(listing?.files ?? []), ...feeds.flatMap((f) => f.files)].filter((f) => !removed.has(f.id) && !before.has(f.id));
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
    await this.readFiles(files, skip, clock, BATCH, signal, fail, got, listing ? (name) => !lateBefore.has(name) : undefined);
    const { takes, based } = got;
    // A hole that stays after a full listing: the listed snapshots, newest first, while one stays; each that
    // holds more is taken in. Each is read once while the gap stays (the state keeps it, stored with what it
    // gave).
    const looked = state.looked.filter((id) => (listing ? snapshots.some(([, f]) => f.id === id) : !removed.has(id)));
    const known = () => joined(clock, ...takes.map((t) => t.clock));
    const gap = (name = hole(known(), [...replica.waiting(), ...got.packets.values()])) => !!name && !(files[name] && !files[name].failed && !files[name].late);
    let owed: Clock | null = null;
    const take = (read: SyncSnapshot) => {
      takes.push(read);
      // Only a packet this device holds is cover: search may list one that went, or read it too late.
      const held = (name: string) => {
        const m = PACKET.exec(name)!;
        return Number(m[2]) <= (clock[m[1]] ?? 0) || skip.has(m[1] + '.' + m[2]) || got.packets.has(m[1] + '.' + m[2]);
      };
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
    if (listing) await this.readFiles(files, skip, clock, BATCH, signal, fail, got, (name) => lateBefore.has(name));
    for (const read of based.slice(taken)) if (!covers(known(), read.clock)) take(read);
    // Something was removed, or the cursor expired: which file it was is never asked. The check of a listing
    // without an old cursor stands on its own date; one further away is a wrong clock.
    return {
      device: state.device, cursor: (feeds.length ? feeds[feeds.length - 1] : listing!).cursor, files, packets: [...got.packets.values()],
      listed, snapshot, full: !!listing, error: fail.error, racy: !!listing && listing.removed.length > 0, recs, takes, looked,
      loss: expired || removed.size > 0 || gone.length > 0, owed: owed && Object.keys(owed).length ? owed : null, checkAt: unchecked ? began + HOUR : listing && check ? 0 : state.checkAt,
      removed: [...removed], expired, at: newest(listing?.at, ...feeds.map((f) => f.at)),
    };
  }

  /** The memory of removals goes on from the stored cursor. */
  private remembers(state: State) {
    return !!state.gone && state.cursor !== null && state.gone.cursor === state.cursor;
  }

  /** A listing answers: the memory ran `linger` in the cloud's time since it began. */
  private trusted(state: State) {
    const since = state.gone?.since ?? null;
    return this.remembers(state) && since !== null && state.cloudNow !== undefined && state.cloudNow - since >= this.linger;
  }

  /** The GONE record as storage holds it. */
  private async remembered(signal: AbortSignal): Promise<string | undefined> {
    const read = await this.load(signal, [], { records: [GONE], pendingNotes: false });
    this.alive(signal);
    return read.records.find(([key]) => key === GONE)?.[1];
  }

  /**
   * Commits `changes` to `replica` in packets of about `portion` bytes, each page whole, parents before their
   * children, so that a reader of the first packets never holds a page without its parent. The pages the
   * replica holds already, with their parents among the changes, go together in the first packet whatever
   * their size: a move is never cut in two. A pause after each packet; each is encoded as it is made.
   * Nothing is stored here.
   */
  private async packaged(replica: Replica, changes: Record<string, unknown>, sizeOf: (id: string) => number, signal: AbortSignal) {
    const has = (id: string) => Object.hasOwn(changes, id);
    const parentOf = (id: string) => {
      const n = changes[id] as { parentId?: unknown } | null;
      return n && typeof n === 'object' && typeof n.parentId === 'string' ? n.parentId : null;
    };
    const lead = new Set<string>();
    for (const id of Object.keys(changes)) {
      if (!replica.record(id)) continue;
      for (let cur: string | null = id; cur !== null && has(cur) && !lead.has(cur); cur = parentOf(cur)) lead.add(cur);
    }
    const portions: string[][] = [treeOrder([...lead], parentOf)];
    let total = [...lead].reduce((sum, id) => sum + sizeOf(id), 0);
    for (const id of treeOrder(Object.keys(changes).filter((id) => !lead.has(id)), parentOf)) {
      const s = sizeOf(id);
      if (portions[portions.length - 1].length && total + s > this.portion) [portions[portions.length], total] = [[], 0];
      portions[portions.length - 1].push(id);
      total += s;
    }
    const results: Array<ReturnType<Replica['commit']> & { bytes?: string }> = [];
    for (const ids of portions.filter((p) => p.length)) {
      if (results.length) {
        if (!hidden()) await this.pause();
        this.alive(signal);
      }
      const r = replica.commit(Object.fromEntries(ids.map((id) => [id, changes[id]])) as Record<string, Note | null>, this.seed, this.earlier);
      results.push({ ...r, bytes: r.packet ? encodePacket(r.packet) : undefined });
    }
    return results;
  }

  // Stores pending local edits as packets, then the pulled packets, in one transaction. A local write in between
  // makes it stale; then only the notes written since are read. The pulled part is undone, and so is the last
  // packet, with every page the replica holds and the pages touched lately (see lastOf): it is made again with
  // the pages written since, the packets before it stand, and the pulled part is received again. Without packets
  // before it, the replica goes back to what it was before the attempt, as storage still holds it. A page written since that one of those
  // packets holds, or a gap in the log (a sync commit meanwhile makes one), ends the exchange instead: the next one
  // rebuilds from storage, at once, and after a second such end in a row with the growing wait of a failure.
  private async store(pulled: Pulled, signal: AbortSignal): Promise<Stored | null> {
    const before = this.replica;
    /** The replica the commit is made in: `before`, or one under a new id. */
    let work = before;
    /** The last checkpoint: undone before each attempt. */
    let undo: ReturnType<Replica['checkpoint']> | null = null;
    /** Packets that stand are in `work`, and no checkpoint goes back behind them. */
    let lost = false;
    let own: { results: Array<ReturnType<Replica['commit']> & { bytes?: string }>; ids: Set<string>; rejected: Set<string>; alone: (id: string) => boolean } | null = null;
    /** The pending notes as the reads of the attempts showed them: raw, and read. */
    const raws = new Map<string, unknown>();
    /** The pending ids, as the reads of the attempts showed them: one the log covers shows those marked since. */
    let pending = new Set<string>();
    // Ids are data: no prototype to meet one.
    let changes: Record<string, unknown> = Object.create(null);
    let written: string | undefined;
    let last = new Set<string>();
    const notesOut = perPage<string | null>();
    const recordsOut = perPage<string>();
    // Every way out but a commit that went through, or nothing to commit, puts the replica back as storage still
    // holds it: a stale write, a failed one, a stop, or a throw on the way. Else the next exchange would take it for
    // storage, and an edit it holds would be cleared unsent.
    let kept = false;
    try {
      // The removals remembered are read only when they change: removals came.
      const memory = this.judging && pulled.removed.length > 0;
      for (let attempt = 1; ; attempt++) {
        const read = await this.load(signal, [], { ...MERGE, ...(memory ? { records: [STATE, GONE] } : {}), since: written });
        this.alive(signal);
        const state = this.check(read);
        // Pulled under a state that is gone (another connection, or another engine committed): it ends the
        // exchange, or its names, cursor and listing would replace newer ones. The next starts now.
        if (state.device !== pulled.device || this.gen !== state.gen || !work || this.replica !== work) return (this.outrun = 0, null);
        const since = written !== undefined ? read.changed : undefined;
        written = read.written;
        if (undo) {
          undo.undo();
          undo = null;
        }
        const notes = new Map(read.notes);
        if (!since) {
          raws.clear();
          changes = Object.create(null);
          pending = new Set();
        }
        for (const id of since ?? read.pending) {
          pending.add(id);
          if (notes.has(id)) raws.set(id, notes.get(id));
          else raws.delete(id);
          changes[id] = notes.has(id) ? parseRaw(notes.get(id)) : null;
        }
        if (!lost || !since || since.some((id) => own!.ids.has(id) && !own!.alone(id))) {
          if (lost) return (this.outrun++, null);
          work = this.replica = before!;
          undo = work.checkpoint();
          // Another place: a copy, which goes on under a new id before it makes anything. Packets under this id,
          // listed or named as a base, that it did not make (a restored backup): its numbers are taken, so it goes
          // on under a new id too. Cleanup keeps the newest packet R covers of every id, so a deletion never hides one.
          const device = work.device;
          const taken = Math.max(pulled.listed[device] ?? 0, tops([...pulled.packets, ...work.waiting()])[device] ?? 0, ...pulled.takes.map((t) => t.clock[device] ?? 0));
          if ((state.place ?? null) !== this.place || taken > (work.applied()[device] ?? 0)) {
            work = this.replica = Replica.restore({
              device: newId().replace(/-/g, ''), next: 1, snapshot: work.snapshot(), waiting: work.waiting(),
            });
          }
          // What the replica knows before it packs anything.
          const known = new Set(Object.keys(changes).filter((id) => work!.record(id)));
          const fresh = unshared([...pulled.packets, ...work.waiting()], pulled.takes, this.seed);
          const alone = pulled.error || pulled.racy || leftUnread(pulled.files, pulled.packets) ? () => false : fresh;
          // Every page the replica holds goes last, together: a change of them is never cut, as with one packet.
          last = lastOf(read.recent, pending, Object.keys(changes), (id) => known.has(id), (id) => parentIn(changes[id]));
          const first: Record<string, unknown> = Object.create(null);
          for (const id of Object.keys(changes)) if (!last.has(id)) first[id] = changes[id];
          own = { results: [], ids: new Set(Object.keys(first)), rejected: new Set(), alone };
          if (own.ids.size) {
            own.results = await this.packaged(work, first, (id) => size(raws.get(id)), signal);
            for (const r of own.results) for (const id of r.rejected) own.rejected.add(id);
            undo.keep();
            lost = true;
          }
        } else for (const id of since) last.add(id);
        if (lost) undo = work.checkpoint();
        const replica = work;
        const lastChanges: Record<string, unknown> = Object.create(null);
        for (const id of [...last].sort()) lastChanges[id] = changes[id];
        const mine = replica.commit(lastChanges as Record<string, Note | null>, this.seed, this.earlier);
        // Own edits first, then the snapshots, as if their packets arrived together with the pulled ones.
        const took = [];
        for (const t of pulled.takes) if (!covers(replica.applied(), t.clock)) took.push(replica.takeIn(t));
        const theirs = replica.receive(pulled.packets);
        const results = [...own!.results, mine, ...took, theirs];
        // Whether a page is not a valid one: its latest packaging says.
        const rejected = new Set([...[...own!.rejected].filter((id) => !last.has(id)), ...mine.rejected]);
        const touched = touchedBy([mine, ...took, theirs], new Set(last));
        const changed = new Set(results.flatMap((r) => [...r.delta.put.map((n) => n.id), ...r.delta.remove]));
        const put: Array<[string, string]> = [];
        const remove: string[] = [];
        for (const id of [...changed].sort()) {
          // A page here that cannot be read stays as it is, whatever arrives for it.
          if (rejected.has(id)) continue;
          const text = notesOut.get(id, touched, () => {
            const note = replica.note(id);
            return note ? JSON.stringify(note) : null;
          });
          if (text !== null) put.push([id, text]);
          else remove.push(id);
        }
        const putRecords: Array<[string, string]> = [];
        for (const id of new Set(results.flatMap((r) => r.delta.records))) {
          putRecords.push([PAGE + id, recordsOut.get(id, touched, () => JSON.stringify(replica.record(id)!.map(wireVersion)))]);
        }
        for (const { packet: p, bytes } of own!.results) if (p) putRecords.push([outKey(p), bytes!]);
        for (const { packet: p } of [mine, ...took, theirs]) if (p) putRecords.push([outKey(p), encodePacket(p)]);
        // Only a confirmed upload counts as arrived.
        const stored = outKeys(read);
        const arrived = stored.filter((key) => this.sent.has(key));
        const gen = newId();
        // A loss: all this device holds, applied and waiting, is owed until the live recovery snapshots cover it.
        const holds = joined(replica.applied(), ...replica.waiting().map((p) => ({ [p.device]: p.seq })));
        // What of a judged debt only waited is owed again once applied, unless a recovery snapshot read brings it.
        const applied = replica.applied();
        const given = paid(pulled.recs);
        // Off, a `later` left from a time it was on goes back into the debt, which stays open as before.
        const later = !this.judging ? undefined : state.later ? only(state.later, (d, s) => s > (applied[d] ?? 0)) : state.later;
        const back = !this.judging ? state.later ?? null
          : state.later ? only(appliedOf(state.later, applied), (d, s) => s > (state.clock[d] ?? 0) && s > (given[d] ?? 0)) : null;
        const opens = pulled.loss || !!pulled.owed || !!back;
        const debt = opens ? joined(state.debt ?? {}, pulled.loss ? holds : {}, pulled.owed ?? {}, back ?? {}) : state.debt;
        const elsewhere = (state.place ?? null) !== this.place;
        const now = this.now();
        const cloudNow = this.judging ? newest(state.cloudNow, pulled.at) : state.cloudNow;
        const { anew, ids } = this.judging ? this.remember(state, pulled, read, memory, cloudNow) : { anew: false, ids: null };
        // A memory begun while the cloud told no time begins at the first time it tells: later, the safe side.
        const gone = !this.judging ? state.gone : { cursor: pulled.cursor, since: (anew ? null : state.gone!.since) ?? cloudNow ?? null };
        const next = this.settle({
          ...state, place: elsewhere ? this.place : state.place, cursor: pulled.cursor, snapshot: pulled.snapshot, rejected: [...rejected].sort(), gen, recs: pulled.recs, debt,
          debtSince: opens && !(state.debt && state.debtSince) ? now : state.debtSince, debtAt: opens ? now : state.debtAt, checkAt: pulled.checkAt,
          looked: hole(replica.applied(), replica.waiting()) ? pulled.looked : [], later, gone,
          ...(cloudNow !== undefined ? { cloudNow } : {}),
        }, replica, pulled.files, pulled.full, pulled.racy);
        const clear = [...pending].filter((id) => !rejected.has(id));
        const quiet = !clear.length && !putRecords.length && !put.length && !remove.length && !arrived.length && !ids &&
          same({ ...next, gen: '' }, { ...state, gen: '' });
        const made = new Map(putRecords.filter(([key]) => key.startsWith(OUT)));
        const outbox = [...stored.filter((key) => !arrived.includes(key)), ...made.keys()];
        if (quiet) {
          kept = true;
          return { state, outbox, made };
        }
        if (ids) putRecords.push([GONE, JSON.stringify(ids)]);
        this.alive(signal);
        try {
          await this.write({
            revision: read.revision, syncRevision: read.syncRevision, nextRevision: gen,
            put, remove, putRecords, removeRecords: arrived,
            clear,
          }, next);
        } catch (e) {
          // Whether or not it was applied, the next read tells: the replica goes back (below, or at the next
          // attempt). If the commit was applied after all, the state's revision shows it, and the next exchange rebuilds.
          this.alive(signal);
          if (e instanceof StaleWrite && attempt < ATTEMPTS) continue;
          throw e;
        }
        kept = true;
        // Stopped while the commit ran: nothing more; the next exchange rebuilds from storage.
        this.alive(signal);
        this.gen = gen;
        for (const key of arrived) this.sent.delete(key);
        return { state: next, outbox, made };
      }
    } finally {
      if (kept) undo?.keep();
      else {
        undo?.undo();
        // With packets that stand, nothing goes back behind them: the replica goes, rebuilt from storage next.
        if (this.replica === work) this.replica = lost ? null : before;
      }
    }
  }

  /**
   * The memory of removals after a pull, the cloud's "now" being `cloudNow` after it: whether it begins anew, and the
   * GONE record when it is written. It goes on from the stored cursor; else (none yet, a feed read by a version
   * without it, an expired cursor, a record lost or damaged, more than MAX_GONE removals) it begins anew with this
   * pull. Removals come in a batch dated by `cloudNow`; batches `linger` old go then, as the record is written
   * anyway. An id a batch holds keeps its date. `withRecord`: storage was read with it.
   */
  private remember(state: State, pulled: Pulled, read: SyncRead, withRecord: boolean, cloudNow: number | undefined) {
    const stored = withRecord ? parseGone(read.records.find(([key]) => key === GONE)?.[1]) : null;
    const on = this.remembers(state) && !pulled.expired && !(withRecord && !stored);
    const removed = [...new Set(pulled.removed)];
    const date = cloudNow ?? -1;
    const begin = (ids: string[]) => ({ anew: true, ids: ids.length && ids.length <= MAX_GONE ? [[date, ids]] as Gone : [] as Gone });
    if (!on) return begin(removed);
    if (!removed.length) return { anew: false, ids: null };
    const kept = stored!.filter(([at]) => at < 0 || cloudNow === undefined || cloudNow - at < this.linger);
    const known = goneIds(kept);
    const fresh = removed.filter((id) => !known.has(id));
    const ids: Gone = fresh.length ? [...kept, [date, fresh]] : kept;
    // Above the cap the memory begins anew, empty: it drops none one by one.
    return known.size + fresh.length <= MAX_GONE ? { anew: false, ids } : begin([]);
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
      await this.cloud.create(packetName(device, seq), bytes, signal);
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
    // A debt before the stamp below, so that it sees the debt settled.
    if (this.owes(now, time)) {
      // What went up leaves storage before the judgement: a start that ends in it does not send it again.
      const sent = this.judging ? outKeys(read).filter((key) => this.sent.has(key)) : [];
      if (sent.length) {
        await this.dropSent(read, now, sent, now.synced, signal);
        read = await this.load(signal);
        this.alive(signal);
        now = this.check(read);
        if (now.device !== state.device) return false;
        if (now.gen !== this.gen) return true;
      }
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
    if (done.length || stamp) await this.dropSent(read, now, done, complete ? time : now.synced, signal);
    // Housekeeping, last: a failed snapshot touches nothing else and is tried an hour later.
    const replica = this.replica!;
    const covers = total(replica.applied());
    // A recovery snapshot just written counts as the newest snapshot too.
    const newest = Math.max(state.snapshot, ...Object.values(now.recs).map((r) => Number(of(r)[1])));
    if (covers - newest >= this.snapshotEvery && time >= this.snapshotAt && !(now.debt && now.debtSince)) {
      const bytes = new TextEncoder().encode(encodeSnapshot(replica.snapshot()));
      await this.cloud.create(`s.${covers}.${replica.device}.json`, bytes, signal).catch(() => (this.snapshotAt = time + HOUR));
    }
    // Cleanup, the very last: what it meets touches nothing else. Cut off by an edit, an announcement, sync() or
    // wake(), it goes on at the next quiet exchange; anything else that fails (the line, a listing, a read of R, a
    // removal) waits an hour, in this one place.
    if (this.cleanup) {
      const going = (this.going = new AbortController());
      const cut = () => going.abort();
      signal.addEventListener('abort', cut);
      try {
        await this.clean(now, signal, going.signal);
      } catch (e) {
        if (signal.aborted || e instanceof UpdateNeeded || e instanceof Unbound) throw e;
        if (!going.signal.aborted) {
          if (this.cleaned.why !== 'failed') this.cleaned.why = 'cut';
          await this.keep({ cleanAt: this.now() + HOUR }, signal).catch(() => {});
        }
      } finally {
        signal.removeEventListener('abort', cut);
        if (this.going === going) this.going = null;
      }
    }
    return true;
  }

  /**
   * Cleanup, at the end of an exchange that went through (see the head comment). Only with nothing unsent or
   * pending, no debt, and no listed file left to read: a packet that can never apply does not hold it back, as
   * what goes is decided by R alone. A round begins once `above` packets beyond the newest live recovery snapshot
   * are applied, and the day after the last at the earliest; its removals come once R has rested.
   */
  private async clean(last: State, signal: AbortSignal, going: AbortSignal) {
    const f = this.facts;
    // What needs no read first: most exchanges end here.
    if (!last.clean && total(this.replica!.applied()) - Math.max(0, ...Object.values(last.recs).map((r) => Number(of(r)[1]))) < this.cleanup!.above) {
      return void (this.cleaned.why = 'few');
    }
    const asked = this.askedAtStart !== this.askServed;
    this.askServed = this.askedAtStart;
    if (f?.bound !== 'this' || f.due || this.dirty || this.stale || asked || going.aborted) return void (this.cleaned.why = 'busy');
    // Storage as it is now, read without acting on it: another connection or engine is the next exchange's to meet.
    const read = await this.load(signal);
    this.alive(signal);
    const state = readState(read);
    if (state?.account !== this.account || state.gen !== this.gen) return void (this.cleaned.why = 'busy');
    const { rest } = this.cleanup!;
    const time = this.now();
    const round = state.clean ?? null;
    if (state.debt || Object.values(state.files).some((x) => !x.failed)) return void (this.cleaned.why = 'busy');
    // What goes rests on a listing: none before one answers for a debt.
    if (!this.trusted(state)) return void (this.cleaned.why = 'later');
    if (!round) {
      // A time further away than a rest comes from a wrong clock.
      const at = state.cleanAt ?? 0;
      if (time < at && at - time <= rest) return void (this.cleaned.why = 'later');
      return this.begin(state, read.revision, signal, going);
    }
    const at = state.cleanAt ?? 0;
    if (time < at && at - time <= rest) return void (this.cleaned.why = 'later');
    // R rests a day of the cloud's own time: R and the newest packet it covers of every id are a day old, which a
    // listing shows, before anything goes.
    if ((state.cloudNow ?? -Infinity) - round.created < rest) return void (this.cleaned.why = 'resting');
    return this.remove(state, round, signal, going);
  }

  /**
   * Begins a round: R of all this device applied, proved before it goes up (a replica built from its bytes alone
   * holds the same pages, versions and notes, and the notes here are those), uploaded, read back with the same
   * bytes, and stored as a live recovery snapshot with its checksum. Whatever fails, nothing is removed, and the
   * next try is a rest later; an R that went up and reads otherwise is removed at once.
   */
  private async begin(state: State, revision: SyncRead['revision'], signal: AbortSignal, going: AbortSignal) {
    const { rest } = this.cleanup!;
    const replica = this.replica!;
    const clock = replica.applied();
    const name = `r.${total(clock)}.${replica.device}.json`;
    const later = async (why: CleanupReport['why']) => {
      this.cleaned.why = why;
      await this.keep({ cleanAt: this.now() + rest }, signal);
    };
    const text = encodeSnapshot(replica.snapshot());
    const proved = await this.proves(text, replica, state, revision, going);
    // A note written meanwhile is the next exchange's: no refusal.
    if (proved === 'moved') return void (this.cleaned.why = 'busy');
    if (!proved) return later('refused');
    let file: CloudFile;
    this.cleaned = { why: 'failed', removed: 0 };
    try {
      file = await this.cloud.create(name, new TextEncoder().encode(text), going);
    } catch (e) {
      // The line, access or the cloud's pace: an hour later (see finish); the cloud full, or anything else: a rest.
      if (going.aborted || (ofConnection(e) && !(e instanceof CloudError && e.kind === 'full'))) throw e;
      return later('failed');
    }
    this.alive(going);
    // Not read for the line: R stays an ordinary recovery snapshot, not relied on; a later round dominates it.
    const back = await this.read(file.id, going).catch((e: unknown) => {
      if (going.aborted || e instanceof UpdateNeeded || ofConnection(e)) throw e;
      return null;
    });
    if (back !== text) {
      // Nobody is to take in what does not read as written.
      await this.cloud.remove(file.id, signal).catch(() => {});
      this.alive(signal);
      return later('refused');
    }
    const sum = await this.slices(checksum(text), signal);
    // A cloud that does not tell when it made R: R is an ordinary recovery snapshot, and no round rests on it.
    const stored = await this.keep((now) => ({
      recs: { ...now.recs, [file.id]: { name, clock } },
      ...(file.created === undefined ? { cleanAt: this.now() + rest } : { clean: { id: file.id, name, clock, created: file.created, size: text.length, sum } }),
    }), signal);
    // Not stored (storage moved): R is an ordinary recovery snapshot, and a later round dominates it.
    this.cleaned = { why: stored ? 'resting' : 'busy', removed: 0 };
  }

  /**
   * Whether `text`, a snapshot of `replica`, gives back alone what the replica and storage hold here; 'moved' when
   * a note was written since `revision`, which the replica does not hold yet.
   */
  private async proves(text: string, replica: Replica, state: State, revision: SyncRead['revision'], signal: AbortSignal): Promise<boolean | 'moved'> {
    const parsed = parseSnapshot(text);
    if (!parsed.ok) return false;
    const proof = await this.slices(Replica.loading(replica.device, parsed.value), signal);
    if (!(await this.slices(alike(replica, proof), signal))) return false;
    // The notes storage shows, a page that cannot be sent left aside.
    const read = await this.load(signal, 'all', { records: [], pendingNotes: false });
    this.alive(signal);
    if (read.revision !== revision || this.dirty || this.stale) return 'moved';
    const shown = new Map(read.notes);
    const skip = new Set(state.rejected);
    return this.slices((function* () {
      for (const [id, raw] of shown) {
        yield;
        if (!skip.has(id) && !same(parseRaw(raw), proof.note(id) ?? null)) return false;
      }
      for (const id of Object.keys(proof.materialize())) if (!skip.has(id) && !shown.has(id)) return false;
      return true;
    })(), signal);
  }

  /**
   * One go of removals, R having rested: R shown by the files there (see `there`: the cursor stays as it is), not
   * in the trash, and read back as written once in the round. The packets R covers, then the snapshots it covers,
   * all chosen before the first removal; at most `most`, stopped by an edit, sync(), wake() or an error, and by R
   * gone or trashed, as the feed from there on tells every CLEAN_CHECK removals and before the first snapshot. What
   * is left goes at the next quiet exchange; an hour on after an error.
   */
  private async remove(state: State, round: Round, signal: AbortSignal, going: AbortSignal) {
    const { most, rest } = this.cleanup!;
    const end = async (why: CleanupReport['why'], removed = 0) => {
      this.cleaned = { why, removed };
      await this.keep({ clean: null, cleanAt: this.now() + rest }, signal);
    };
    let kept = round.kept ?? [];
    let read = !!round.read;
    let count = 0;
    // What the go found stays for the next one: R read back, the snapshots read that R does not cover.
    const stop = async () => {
      this.cleaned = { why: 'cut', removed: count };
      await this.keep({ clean: { ...round, read, kept } }, signal);
    };
    try {
      const there = await this.there(state, going);
      this.alive(going);
      if (!there) throw new Error('The record of removals does not read');
      if (there.gone.has(round.id)) return end('gone');
      const byName = new Map<string, string[]>();
      const sizes = new Map<string, number>();
      let listed = false;
      let trashed = false;
      for (const f of there.files) {
        if (!(byName.get(f.name) ?? []).includes(f.id)) byName.set(f.name, [...(byName.get(f.name) ?? []), f.id]);
        sizes.set(f.id, f.size);
        // The last word on R: the feed after the listing.
        if (f.id === round.id) [listed, trashed] = [true, !!f.trashed];
      }
      // In the trash, R is deleted with it: the round ends.
      if (trashed) return end('gone');
      // Not listed, nor remembered as removed (the memory may have begun anew since): read by id. Gone, the round
      // ends. There, it is older than a day, which a listing shows: a look a rest later.
      if (!listed) {
        const here = await this.cloud.read(round.id, going).then(() => true, (e: unknown) => {
          if (going.aborted || !(e instanceof CloudError && e.kind === 'missing')) throw e;
          return false;
        });
        if (!here) return end('gone');
        this.cleaned.why = 'unlisted';
        return void (await this.keep({ cleanAt: this.now() + rest }, signal));
      }
      // Read again by id once, not as the state remembers it: a larger recovery snapshot of this device drops R from
      // the live ones there, and R still covers what it covers. Files do not change: later goes need not read it.
      if (!read) {
        const back = await this.read(round.id, going).catch((e: unknown) => {
          if (going.aborted || e instanceof UpdateNeeded || ofConnection(e)) throw e;
          return null;
        });
        if (back === null || back.length !== round.size || (await this.slices(checksum(back), going)) !== round.sum) return end('gone');
        read = true;
      }
      const { packets, clash } = await this.packetsToGo(byName, round, going);
      // Snapshots are read only when the packets leave room for them, and no more of them than R's length twice.
      const snapshots = packets.length >= most ? null : await this.snapshotsToGo(byName, sizes, round, state, clash, going);
      const full = !snapshots || snapshots.left;
      if (snapshots) kept = snapshots.kept;
      const doomed = [...packets, ...(snapshots?.ids ?? [])];
      if (!doomed.length) return full ? await stop() : await end('done');
      // R still there, neither removed nor in the trash, as the feed from there on tells.
      let cursor = there.cursor;
      const present = async () => {
        const feed = await this.drain(cursor, going);
        cursor = feed.cursor;
        return !feed.removed.includes(round.id) && !feed.files.some((f) => f.id === round.id && f.trashed);
      };
      for (const id of doomed) {
        if (count >= most) return await stop();
        if (((count && count % CLEAN_CHECK === 0) || (count === packets.length && snapshots?.ids.length)) && !(await present())) {
          return await end('gone', count);
        }
        await this.cloud.remove(id, going);
        this.alive(going);
        count++;
      }
      return full ? await stop() : await end('done', count);
    } catch (e) {
      // Cut off, or failed: what was found stays, and the one place in finish decides when to go on.
      if (!signal.aborted) await stop();
      throw e;
    }
  }

  /**
   * What a round removes, from the names listed: the packets R covers, but for copies with other bytes and the newest
   * packet R covers of each device id (the place rule reads it); a name of no device id is covered by nothing. Whatever of a maker has
   * copies of one name that differ is kept, R's own name included: two devices ran under its id.
   */
  private async packetsToGo(byName: Map<string, string[]>, round: Round, signal: AbortSignal) {
    const clock = round.clock;
    const top: Clock = {};
    for (const name of byName.keys()) {
      const p = PACKET.exec(name);
      if (p && Number(p[2]) <= (clock[p[1]] ?? 0)) top[p[1]] = Math.max(top[p[1]] ?? 0, Number(p[2]));
    }
    const clash = new Set<string>();
    const copiesAlike = async (ids: string[]) => {
      let first: Uint8Array | null = null;
      for (const id of ids) {
        const bytes = await this.cloud.read(id, signal).catch((e: unknown) => {
          if (signal.aborted) throw e;
          return e instanceof CloudError && e.kind === 'missing' ? null : 'unread';
        });
        this.alive(signal);
        if (bytes === 'unread') return false;
        if (bytes && first && !sameBytes(first, bytes)) return false;
        first ??= bytes;
      }
      return true;
    };
    for (const [name, ids] of byName) {
      const maker = PACKET.exec(name)?.[1] ?? (SNAPSHOT.exec(name) ?? RECOVERY.exec(name))?.[2];
      if (maker && !clash.has(maker) && ids.length > 1 && !(await copiesAlike(ids))) clash.add(maker);
    }
    const packets: string[] = [];
    for (const [name, ids] of byName) {
      const p = PACKET.exec(name);
      if (p && !clash.has(p[1]) && Number(p[2]) < (top[p[1]] ?? 0)) packets.push(...ids);
    }
    return { packets, clash };
  }

  /**
   * The snapshots a go removes: the housekeeping ones R covers, and the recovery ones R covers in a strict order, so
   * that two rounds never remove each other's R; none of a maker in `clash`. Each is read, as two installs under one
   * id make clocks that do not grow one from the other: newest first, no more bytes than R's length twice in a go
   * (one at least), and none whose name counts more packets than R covers. `left`: some were not read for that.
   */
  private async snapshotsToGo(
    byName: Map<string, string[]>, sizes: Map<string, number>, round: Round, state: State, clash: Set<string>, signal: AbortSignal,
  ) {
    const clock = round.clock;
    const most = total(clock);
    const kept = new Set(round.kept ?? []);
    const found: Array<{ id: string; name: string; at: number; recovery: boolean }> = [];
    for (const [name, ids] of byName) {
      const m = SNAPSHOT.exec(name) ?? RECOVERY.exec(name);
      if (!m || clash.has(m[2]) || Number(m[1]) > most) continue;
      for (const id of ids) if (id !== round.id && !kept.has(id)) found.push({ id, name, at: Number(m[1]), recovery: name.startsWith('r.') });
    }
    found.sort((x, y) => y.at - x.at);
    const ids: string[] = [];
    let [spent, left] = [0, false];
    for (const { id, name, recovery } of found) {
      let c: Clock | null = recovery ? state.recs[id]?.clock ?? null : null;
      if (!c) {
        const size = sizes.get(id) ?? 0;
        if (spent && spent + size > 2 * round.size) {
          left = true;
          continue;
        }
        spent += size;
        const snap = await this.readSnapshot(id, signal).catch((e: unknown) => {
          if (signal.aborted || e instanceof UpdateNeeded) throw e;
          return null;
        });
        this.alive(signal);
        c = isSnapshot(snap) ? snap.clock : null;
      }
      // A recovery snapshot: strictly under R, or the same and after R by name, then by id.
      const after = !recovery || !same(c, clock) || name > round.name || (name === round.name && id > round.id);
      if (c && covers(clock, c) && after) ids.push(id);
      else kept.add(id);
    }
    return { ids, left, kept: [...kept] };
  }

  /** Writes `patch` into the state if storage still holds this engine's commit; false when it moved. */
  private async keep(patch: Partial<State> | ((state: State) => Partial<State>), signal: AbortSignal): Promise<boolean> {
    const read = await this.load(signal);
    this.alive(signal);
    const state = readState(read);
    if (state?.account !== this.account || state.gen !== this.gen) return false;
    const gen = newId();
    try {
      await this.write({ revision: read.revision, syncRevision: read.syncRevision, nextRevision: gen }, { ...state, ...(typeof patch === 'function' ? patch(state) : patch), gen });
    } catch (e) {
      this.alive(signal);
      if (e instanceof StaleWrite) return false;
      throw e;
    }
    this.alive(signal);
    this.gen = gen;
    return true;
  }

  /** Drops what arrived from storage and stamps `synced`. */
  private async dropSent(read: SyncRead, now: State, done: string[], synced: number | null, signal: AbortSignal) {
    const gen = newId();
    try {
      await this.write({ revision: read.revision, syncRevision: read.syncRevision, nextRevision: gen, removeRecords: done }, { ...now, gen, synced });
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

  /**
   * Commits the state `make` gives from the one storage holds, again with a fresh read when typing got in first,
   * while no other engine committed. False: another did, or it did not get through; the next exchange sees.
   */
  private async commitState(read: SyncRead, make: (state: State) => State, signal: AbortSignal): Promise<boolean> {
    for (let attempt = 1; ; attempt++) {
      const state = this.check(read);
      if (state.gen !== this.gen) return false;
      const gen = newId();
      try {
        await this.write({ revision: read.revision, syncRevision: read.syncRevision, nextRevision: gen }, { ...make(state), gen });
      } catch (e) {
        this.alive(signal);
        if (!(e instanceof StaleWrite) || attempt >= (this.judging ? ATTEMPTS : 1)) {
          if (e instanceof StaleWrite) return false;
          throw e;
        }
        read = await this.load(signal);
        this.alive(signal);
        continue;
      }
      this.alive(signal);
      this.gen = gen;
      return true;
    }
  }

  /** A debt due: removals quiet long enough, or a window that starts later than now (a clock set back). */
  private owes(state: State, time: number) {
    return !!state.debt && (time >= debtDue(state, this.quiet) || state.debtSince > time) && (time >= this.recoveryAt || this.recoveryAt - time > HOUR);
  }

  /**
   * Judges a debt, with all its own uploaded: what of it this device applied is safe if the live recovery snapshots
   * cover it or, by one full listing (`there`), its packets are there. Else it writes one. Judged, the debt goes;
   * what of it only waits is owed again once applied (`later`).
   */
  private async settleDebt(signal: AbortSignal): Promise<boolean> {
    let read = await this.load(signal);
    this.alive(signal);
    let state = this.check(read);
    if (state.gen !== this.gen || !state.debt) return true;
    const replica = this.replica!;
    let there: There | null = null;
    // One listing per window, marked before it is made: a start that ends during it writes the recovery snapshot
    // the next time, without one, as before.
    if (this.judging && this.trusted(state) && !covers(paid(state.recs), appliedOf(state.debt, replica.applied())) && state.listing !== state.debtAt) {
      if (!(await this.commitState(read, (s) => ({ ...s, listing: s.debtAt }), signal))) return true;
      there = await this.listFor(state, signal);
      read = await this.load(signal);
      this.alive(signal);
      state = this.check(read);
      if (state.gen !== this.gen || !state.debt) return true;
    }
    const recs = { ...state.recs };
    const clock = replica.applied();
    const applied = appliedOf(state.debt, clock);
    // Every recovery snapshot still to read was tried in this exchange, unless the line went down: one that
    // failed or was not reached covers nothing. But an
    // unread one of this device's own is one whose answer was lost: nothing is written again until it reads,
    // reads as gone, or an hour has passed, so one that never reads does not hold the debt open for good.
    const name = `r.${total(clock)}.${replica.device}.json`;
    const mine = Object.entries(state.files).some(([n, f]) => RECOVERY.exec(n)?.[2] === replica.device && f.failed !== 'missing' &&
      this.now() - (f.at ?? 0) >= 0 && this.now() - (f.at ?? 0) < HOUR);
    // What a recovery snapshot gives counts only for one the listing shows: one removed while the cursor had expired
    // is still among those read.
    const given = there ? paid(Object.fromEntries(Object.entries(recs).filter(([id]) => there.ids.has(id)))) : paid(recs);
    const lost = !covers(paid(recs), applied) && (!there || !!lone(applied, given, (n) => there.names.has(n)));
    if (lost && !mine) {
      const file = await this.cloud.create(name, new TextEncoder().encode(encodeSnapshot(replica.snapshot())), signal).catch((e: unknown) => {
        if (signal.aborted || ofConnection(e)) throw e;
        this.recoveryAt = this.now() + HOUR;
      });
      this.alive(signal);
      if (!file) return true;
      // Not stored if storage moved meanwhile: the feed brings it, to read once.
      recs[file.id] = { name, clock };
    }
    // Settled for what it applied; what only waits is owed once applied, unless a recovery snapshot brings it.
    // Off: a debt goes only once the live recovery snapshots cover it all, a hole included, as before.
    const settled = this.judging ? !lost || covers(paid(recs), applied) : covers(paid(recs), state.debt);
    const rest = this.judging ? only(state.debt, (d, s) => s > (clock[d] ?? 0)) : null;
    const debt = settled ? null : state.debt;
    const later = settled && rest ? joined(state.later ?? {}, rest) : state.later;
    // Not settled: it waits for its own recovery snapshot to read, or an hour, and the next removal opens a window of its own.
    if (debt && same(recs, state.recs) && !state.debtSince) return true;
    // The judgement stands while no other engine committed: typing that got in first only asks for a fresh read.
    // A debt that stays keeps the mark of its listing, as its window's time goes to 0.
    const make = (s: State): State => this.judging ? { ...s, recs, debt, later, debtSince: 0, debtAt: 0, listing: s.listing === s.debtAt ? 0 : s.listing }
      : { ...s, recs, debt, debtSince: 0, debtAt: 0 };
    if (!(await this.commitState(read, make, signal))) return true;
    // The status shows it now, not at the next exchange.
    const shown = await this.load(signal).catch(() => null);
    if (!signal.aborted) this.observe(shown);
    return true;
  }

  /**
   * The names there for a debt: listed, or added by the feed read after the listing from the stored cursor (which
   * does not move: what that feed brought is the next exchange's), minus every removal that feed reported and every
   * one remembered. Null when it cannot tell: the listing or the record failed.
   */
  private async listFor(state: State, signal: AbortSignal): Promise<There | null> {
    try {
      const there = await this.there(state, signal);
      return there && { names: new Set(there.files.map((f) => f.name)), ids: new Set(there.files.map((f) => f.id)) };
    } catch (e) {
      if (signal.aborted || e instanceof UpdateNeeded) throw e;
      return null;
    }
  }

  /**
   * The files there, as listFor and cleanup take them: listed or added by the feed from the stored cursor, in that
   * order, minus every removal that feed reported and every one remembered (`gone`); `cursor`: where that feed ended.
   * Null when the record of removals does not read.
   */
  private async there(state: State, signal: AbortSignal) {
    const listing = await this.drain(null, signal);
    const feed = await this.drain(state.cursor, signal);
    const memory = parseGone(await this.remembered(signal));
    if (!memory) return null;
    // The feed from the older stored cursor reports every removal the listing's own changes do, and more.
    const gone = new Set([...goneIds(memory), ...feed.removed]);
    return { files: [...listing.files, ...feed.files].filter((f) => !gone.has(f.id)), gone, cursor: feed.cursor };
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
    if (!fail.stop) await this.readFiles(files, new Set(), snapshot?.clock ?? {}, Infinity, signal, fail, got);
    // Access or the cloud's pace met on a snapshot: no binding on a half picture.
    if (fail.stop && !PACKET.test(fail.at ?? '')) throw fail.error;
    // A newer housekeeping snapshot that failed for the line stays to read, as any file.
    for (const f of failed) (files[f.name] ??= { ids: [] }).ids.push(f.id);
    const owed = lone(snapshot?.clock ?? {}, paid(got.recs), (name) => listed.has(name));
    return {
      snapshot, takes: got.takes, recs: got.recs, owed, packets: [...got.packets.values()], cursor: feed.cursor, files,
      error: fail.error, down: !!fail.down, total: most, racy: feed.removed.length > 0, unread: !!fail.unread,
    };
  }

}
