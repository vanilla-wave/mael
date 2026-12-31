// The sync loop. Local edits become packets, other devices' packets are merged in, and both are
// stored in one storage transaction; packets are uploaded after that, in order. Storage holds all
// the loop needs between runs, so a crash or a lost answer at any point only repeats work.
//
// Records (opaque to storage): 'state' (binding, clock, cursor, files still to read), 'page:<id>'
// (retained versions of a page) and 'out:<device>.<seq>' (the bytes of a packet not uploaded yet).
// Cloud files: 'p.<device>.<seq>.json' packets, 's.<total>.<device>.json' snapshots written to spare a
// new device the packets, and 'r.<total>.<device>.json' recovery snapshots, written only to give back
// what the cloud lost; total is the number of packets a snapshot covers. Names only say which files to
// read; identity is what is inside, and a packet counts as delivered only once its upload was confirmed.
//
// Files in the cloud can be lost: the person may delete the folder or single files. A loss never
// deletes notes. What this device knows of the cloud's files, what to list and read next, and what it
// owes, is decided in cloud-files.ts; the loop here lists, reads, stores and uploads as it says.

import { StaleWrite, newId, type Note, type SyncBackend, type SyncCommit, type SyncRead } from '../core';
import { seed as examples } from '../seed';
import {
  FORMAT, Replica, encodePacket, encodeSnapshot, parsePacket, parseSnapshot, same, wireVersion,
  type Clock, type Packet, type SyncSnapshot,
} from './merge';
import { Jobs } from './jobs';
import { CloudError, abortError, untilAborted, type CloudFile, type CloudProvider } from './provider';
import {
  PACKET, cut, done, emptyFiles, endPull, facts, nextListing, nextReads, packetName, pulled, snapshotName, startPull,
  tops, wrote, type CloudFiles, type Feed, type Holding, type Pull,
} from './cloud-files';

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

/** Pages not in the trash, here and in the cloud, before connecting. */
export type SyncPreview = { here: number; cloud: number };

type Timer = unknown;

export type SyncOptions = {
  backend: SyncBackend;
  provider: CloudProvider;
  /** Names the cloud and the account in it. Nothing is exchanged for records bound to another account. */
  account: string;
  /** The example pages every fresh install starts with, as every device derives them. */
  seed?: Record<string, Note>;
  /** After a local edit, in ms. Later edits never push an exchange further away. */
  editDelay?: number;
  /** Between exchanges when nothing happens, in ms. */
  interval?: number;
  /** Packets beyond the newest snapshot after which this device writes one. */
  snapshotEvery?: number;
  /** One engine per notebook across tabs. Null: no lock. */
  locks?: Pick<LockManager, 'request'> | null;
  lockName?: string;
  now?: () => number;
  random?: () => number;
  setTimer?: (run: () => void, ms: number) => Timer;
  clearTimer?: (timer: Timer) => void;
};

type State = {
  account: string;
  device: string;
  clock: Clock;
  waiting: Packet[];
  /** What this device knows of the cloud's files: see cloud-files.ts. */
  cloud: CloudFiles;
  /** Pending pages that are not valid pages: they stay here as they are. */
  rejected: string[];
  /** When this device last exchanged everything. */
  synced: number | null;
  /** The revision of the commit that wrote this state. */
  gen: string;
};

type Pulled = {
  /** The device the pull began under: another one means another connection began meanwhile. */
  device: string;
  pull: Pull;
  /** A read failed: what was read is stored first, then this goes through the gate. */
  error?: unknown;
};

type Stored = { state: State; outbox: Array<[string, string]> };

/** What the status is derived from: one storage read, nothing else. */
type Facts = {
  bound: 'none' | 'this' | 'other';
  unsent: number;
  /** Pending pages that can be packaged, or packets not uploaded. */
  due: boolean;
  page?: string;
  file?: string;
  /** Names listed and not read yet, a listing or a snapshot still owed. */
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
const outKey = (p: Packet) => `${OUT}${p.device}.${p.seq}`;
const outKeys = (read: SyncRead) => read.records.map(([key]) => key).filter((key) => key.startsWith(OUT));
const total = (clock: Clock) => Object.values(clock).reduce((a, b) => a + b, 0);
const ATTEMPTS = 8;
const MAX_BACKOFF = 10 * 60_000;
/** Packets read per exchange: what was read is stored before the next batch. */
const BATCH = 50;
const HOUR = 3600_000;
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

/** UTF-8 without a text decoder, which Hermes lacks. Invalid bytes read as nothing: a malformed file. */
function text(bytes: Uint8Array): string {
  try {
    return decodeURIComponent(Array.from(bytes, (b) => '%' + b.toString(16).padStart(2, '0')).join(''));
  } catch {
    return '';
  }
}

function readState(read: SyncRead): State | null {
  const raw = read.records.find(([key]) => key === STATE)?.[1];
  if (!raw) return null;
  const state = JSON.parse(raw) as State;
  // A state from before this version is not read: nothing was released with it, and a device connects again.
  return state.cloud ? state : null;
}

const holding = (state: State): Holding => ({ clock: state.clock, waiting: state.waiting });

/** Per provider object, outliving engines and connections: the cloud's retry deadline. */
const deadlines = new WeakMap<CloudProvider, { at: number }>();

// The only way to the cloud: refuses every request before the cloud's retryAfter, and records a
// retryAfter the moment it arrives, whatever the caller then does with the error. Only time clears it.
// A call settles at once when its signal aborts, even if the provider never answers.
function paced(provider: CloudProvider, now: () => number) {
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
      sent.catch((e: unknown) => {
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

/**
 * A replica of what the cloud serves a new device: the newest snapshot, then this device's own packet
 * and the packets listed, then the recovery snapshots. Own pages go in before anything can take a number
 * of this device. Returns the packets of copies made on the way, to store and send.
 */
function fromCloud(device: string, cloud: { base: SyncSnapshot | null; takes: SyncSnapshot[]; packets: Packet[] }, own: Packet | null) {
  const replica = cloud.base ? Replica.fromSnapshot(device, cloud.base) : Replica.create(device);
  const made = [replica.receive([...(own ? [own] : []), ...cloud.packets]).packet];
  for (const t of cloud.takes) made.push(replica.takeIn(t).packet);
  return { replica, made: made.filter((p): p is Packet => !!p) };
}

/** A failed read that stops an exchange before its upload: access, or the cloud's pace. */
const stops = (e: unknown) => e instanceof CloudError && (e.kind === 'auth' || e.kind === 'rate');

/** An error that halts the engine (signing in, an app update): it wins over an error met after it. */
const halts = (e: unknown) => e instanceof UpdateNeeded || (e instanceof CloudError && e.kind === 'auth');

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
  private readonly seed: Record<string, Note>;
  private readonly editDelay: number;
  private readonly interval: number;
  private readonly snapshotEvery: number;
  private readonly locks: Pick<LockManager, 'request'> | null;
  private readonly lockName: string;
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly setTimer: (run: () => void, ms: number) => Timer;
  private readonly clearTimer: (timer: Timer) => void;

  private current: SyncStatus = { state: 'off', synced: null, unsent: 0 };
  private readonly listeners = new Set<() => void>();
  /** The merge state as of the commit that wrote `gen`; rebuilt from records whenever they moved. */
  private replica: Replica | null = null;
  private gen = '';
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
  // No snapshot before this: one failed. An owed one keeps its own time: a housekeeping failure never holds it.
  private snapshotAt = { housekeeping: 0, owed: 0 };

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
  /** Settles once this tab knows whether it holds the lock. */
  private ready: Promise<void> = Promise.resolve();
  /** No exchange before this, after a failure; the cloud's own deadline is kept by paced(). */
  private backoffAt = 0;
  private timer: Timer | undefined;
  private due = Infinity;

  constructor(options: SyncOptions) {
    this.backend = options.backend;
    this.account = options.account;
    this.seed = options.seed ?? exampleSeed();
    this.editDelay = options.editDelay ?? 3000;
    this.interval = options.interval ?? 10 * 60_000;
    this.snapshotEvery = options.snapshotEvery ?? 200;
    const nav = (globalThis as { navigator?: { locks?: LockManager } }).navigator;
    this.locks = options.locks === undefined ? nav?.locks ?? null : options.locks;
    this.lockName = options.lockName ?? 'mael-sync';
    this.now = options.now ?? Date.now;
    ({ cloud: this.cloud, deadline: this.deadline } = paced(options.provider, this.now));
    this.random = options.random ?? Math.random;
    this.setTimer = options.setTimer ?? ((run, ms) => setTimeout(run, ms));
    this.clearTimer = options.clearTimer ?? ((t) => clearTimeout(t as ReturnType<typeof setTimeout>));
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
      if (cloud.error) throw cloud.error;
      const { replica } = fromCloud('preview', pulled(cloud.pull), null);
      const read = await this.load(signal, 'all');
      const live = (n: unknown) => !!n && typeof n === 'object' && (n as Note).deletedAt === null;
      return {
        here: read.notes.filter(([, raw]) => live(parseRaw(raw))).length,
        cloud: Object.values(replica.materialize()).filter(live).length,
      };
    });
    if (!counted) throw abortError();
    return counted;
  }

  /**
   * Connects the notebook to this account with a new device id, merges the notes here with the cloud's,
   * starts and runs the first exchange. Already connected: just starts. Rejects when the cloud cannot be
   * listed, writing nothing; stopped meanwhile, resolves.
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
   * Stops, and forgets the connection: every note stays here and every file stays in the cloud. When it
   * rejects, the notebook is still connected and this engine stays stopped: the caller shows the error
   * and offers to try again.
   */
  async disconnect(): Promise<void> {
    this.on = false;
    this.abort();
    this.release();
    await this.jobs.add(async () => {
      for (let attempt = 1; ; attempt++) {
        const read = await this.load();
        if (!read.records.length) break;
        try {
          await this.write({
            revision: read.revision, syncRevision: read.syncRevision, nextRevision: newId(),
            removeRecords: read.records.map(([key]) => key),
          });
          break;
        } catch (e) {
          if (!(e instanceof StaleWrite) || attempt >= ATTEMPTS) throw e;
        }
      }
      this.reset();
      this.report();
    }, { lasting: true }).catch((e: unknown) => {
      void this.look();
      throw e;
    });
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
   * otherwise at the usual interval.
   */
  private next() {
    if (this.jobs.busy) return;
    const [cut, stumbled] = [this.cut, this.stumbled];
    [this.cut, this.stumbled] = [false, false];
    if (!this.on || this.halt || this.timer !== undefined || (this.lock && !this.held)) return;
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
  private async load(signal?: AbortSignal, ids?: readonly string[] | 'all'): Promise<SyncRead> {
    const mark: [number, number] = [this.edits, this.told];
    const read = await untilAborted(this.backend.readSync(ids), signal);
    this.marks.set(read, mark);
    return read;
  }

  /** A commit is always waited for, also by an aborted job: storage answers, and what it wrote must be known. */
  private write(commit: SyncCommit) {
    return this.backend.commitSync(commit);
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
      const cloud = facts(state.cloud, holding(state), this.now());
      // Seen by a pull and now in storage (applied, waiting, or listed to read), by whichever engine stored it.
      const waiting = new Set(state.waiting.map((p) => packetName(p.device, p.seq)));
      for (const name of this.behind) {
        const m = PACKET.exec(name);
        if (!m || Number(m[2]) <= (state.clock[m[1]] ?? 0) || waiting.has(name) || cloud.listed(name)) this.behind.delete(name);
      }
      const outbox = outKeys(read).filter((key) => !this.sent.has(key)).length;
      this.facts = {
        bound: 'this',
        unsent: read.pending.length + outbox,
        due: outbox > 0 || read.pending.some((id) => !state.rejected.includes(id)),
        page: read.pending.find((id) => state.rejected.includes(id)),
        file: cloud.file,
        open: cloud.open,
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

  private reset() {
    this.replica = null;
    this.gen = '';
    this.sent = new Set();
    this.failures = 0;
    this.facts = null;
    this.error = null;
    this.halt = null;
    this.full = null;
    this.backoffAt = 0;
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
    // A halted tab lets go of the lock, so another tab, an updated one say, can go on.
    if (this.halt) this.release();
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
      for (let attempt = 1; ; attempt++) {
        const read = await this.load(signal, 'all');
        this.alive(signal);
        if (readState(read)) return (this.start(), false);
        const local = new Map(read.notes.map(([id, raw]) => [id, parseRaw(raw)]));
        const changes: Record<string, unknown> = Object.fromEntries(local);
        for (const id of read.pending) if (!local.has(id)) changes[id] = null;
        // Own pages first, in a replica of their own: they meet the cloud's as concurrent versions.
        // An example page equal to its seed reads as untouched (accepted): only shipped text can lose.
        const own = Replica.create(device).commit(changes as Record<string, Note | null>, this.seed);
        const { replica, made } = fromCloud(device, pulled(cloud.pull), own.packet);
        const notes = replica.materialize();
        const left = new Set(own.rejected);
        const gen = newId();
        const outbox = [own.packet, ...made].filter((p): p is Packet => !!p);
        // What this device holds that the cloud does not list is judged as on every other device.
        const after = { clock: replica.applied(), waiting: replica.waiting(), outbox: outbox.map((p) => p.device + '.' + p.seq) };
        const state: State = {
          account: this.account, device, clock: after.clock, waiting: after.waiting, cloud: endPull(cloud.pull, after, this.now()),
          rejected: [...left].sort(), synced: null, gen,
        };
        const putRecords: Array<[string, string]> = [
          ...replica.snapshot().pages.map(([id, versions]) => [PAGE + id, JSON.stringify(versions.map(wireVersion))] as [string, string]),
          ...outbox.map((p) => [outKey(p), encodePacket(p)] as [string, string]),
          [STATE, JSON.stringify(state)],
        ];
        const kept = new Set(putRecords.map(([key]) => key));
        this.alive(signal);
        try {
          await this.write({
            revision: read.revision,
            syncRevision: read.syncRevision,
            nextRevision: gen,
            // A page here that cannot be read stays as it is.
            put: Object.values(notes).filter((n) => !left.has(n.id) && !same(local.get(n.id), n)).map((n) => [n.id, JSON.stringify(n)]),
            remove: [...local.keys()].filter((id) => !notes[id] && !left.has(id)),
            putRecords,
            // Left by an interrupted disconnect.
            removeRecords: read.records.map(([key]) => key).filter((key) => !kept.has(key)),
            clear: read.pending.filter((id) => !left.has(id)),
          });
        } catch (e) {
          if (e instanceof StaleWrite && attempt < ATTEMPTS) continue;
          throw e;
        }
        // Stopped while the commit ran: what it wrote stays, and the job that follows finds it.
        this.alive(signal);
        this.replica = replica;
        this.gen = gen;
        // What the cloud held is stored: nothing seen is left out.
        this.behind.clear();
        break;
      }
    } catch (e) {
      if (signal.aborted) return false;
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
      const state = this.check(read);
      // Storage moved under another engine: the pull starts from what storage holds, or it skips packets.
      if (!this.replica || this.gen !== state.gen) this.rebuild(read, state);
      const pulled = await this.pull(state, this.replica!, outKeys(read).filter((key) => !this.sent.has(key)).map((key) => key.slice(OUT.length)), signal);
      met = pulled.error;
      const done = await this.store(pulled, signal);
      // Storage moved: the old picture goes, but an error met on the way still counts.
      moved = !done;
      if (done) this.behind.clear();
      // The listing went through, so the line is there: this device's own packets go up, and a read that
      // failed is reported after them. Only access and the cloud's pace stop them.
      if (done && !stops(met)) await this.upload((stored = done).outbox, signal);
      if (met) throw met;
    } catch (e) {
      // Not connected any more: the job ends, and only an error met on the way still counts.
      failure = e instanceof Unbound || halts(met) ? met : e;
      if (e instanceof Unbound && !met) return;
    }
    // Aborted: nothing more. Otherwise one fresh read is what the status shows, however it ended.
    if (signal.aborted) return;
    const read = await this.load(signal).catch(() => null);
    if (signal.aborted) return;
    this.observe(read);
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
    const { dueIn } = facts(next.cloud, holding(next), this.now());
    let ms = dueIn === 0 ? 0 : this.dirty || this.facts?.due ? this.editDelay : this.interval;
    if (dueIn !== null) ms = Math.min(ms, dueIn);
    // An exchange just ran: its own next one replaces any scheduled before.
    this.clear();
    this.kick(ms);
  }

  /** The state of a notebook connected to this account; otherwise the job ends, off or halted. */
  private check(read: SyncRead): State {
    const state = readState(read);
    if (state?.account === this.account) return state;
    this.release();
    if (state) this.halt = 'account';
    else this.reset();
    this.observe(read);
    throw new Unbound();
  }

  private rebuild(read: SyncRead, state: State) {
    const pages = read.records.filter(([key]) => key.startsWith(PAGE)).map(([key, json]) => [key.slice(PAGE.length), JSON.parse(json)]);
    const snapshot = { format: FORMAT, kind: 'snapshot', clock: state.clock, pages } as SyncSnapshot;
    this.replica = Replica.restore({ device: state.device, next: (state.clock[state.device] ?? 0) + 1, snapshot, waiting: state.waiting });
    this.gen = state.gen;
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
    return text(bytes);
  }

  /** Lists the cloud as the files state says: a full listing, the feed from a cursor, or both. */
  private async listing(files: CloudFiles, joining: boolean, signal: AbortSignal): Promise<Feed[]> {
    const feeds: Feed[] = [];
    for (let next = nextListing(files, feeds, this.now(), joining); next; next = nextListing(files, feeds, this.now(), joining)) {
      try {
        feeds.push({ start: next.from === null, ...(await this.drain(next.from, signal)) });
      } catch (e) {
        // An expired cursor: the files state decides what follows.
        if (next.from === null || !(e instanceof CloudError && e.kind === 'cursor')) throw e;
        feeds.push({ start: false, files: [], removed: [], cursor: '', expired: true });
      }
    }
    return feeds;
  }

  /**
   * Reads what the pull asks for, every copy of a packet name. A request that fails for the line is returned
   * after the pull: on a snapshot the snapshot reads end and the packets are still read, on a packet the reads
   * end and the rest stays listed. A new device that cannot read a snapshot does not join.
   */
  private async readAll(pull: Pull, signal: AbortSignal): Promise<unknown> {
    let met: unknown;
    for (let reads = nextReads(pull); reads.length; reads = nextReads(pull)) {
      for (const read of reads) {
        let text: string | null;
        try {
          text = await this.read(read.id, signal);
        } catch (e) {
          if (e instanceof UpdateNeeded || signal.aborted) throw e;
          if (!ofConnection(e)) {
            done(pull, read, 'failed');
            continue;
          }
          // A new device needs its snapshots. An exchange stores what it read: a snapshot that cannot be had
          // ends the snapshot reads, and the packets are still read; a packet ends the reads.
          if (pull.joining && read.why !== 'packet') throw e;
          cut(pull, read);
          met ??= e;
          if (read.why === 'packet') return met;
          break;
        }
        if (text === null) {
          done(pull, read, 'gone');
          continue;
        }
        const parsed = read.why === 'packet' ? parsePacket(text) : parseSnapshot(text);
        if (!parsed.ok && parsed.error === 'newer') throw new UpdateNeeded();
        done(pull, read, !parsed.ok ? 'broken' : read.why === 'packet' ? { packet: parsed.value as Packet } : { snapshot: parsed.value as SyncSnapshot });
      }
    }
    return met;
  }


  /** One pass: the listing and the reads the files state asks for, a batch of packets at most. */
  private async pull(state: State, replica: Replica, outbox: string[], signal: AbortSignal): Promise<Pulled> {
    const began = this.now();
    const feeds = await this.listing(state.cloud, false, signal);
    const pull = startPull(state.cloud, feeds, { clock: replica.applied(), waiting: replica.waiting(), outbox }, { joining: false, limit: BATCH, began });
    // Seen in the cloud and in no storage read yet, however this exchange ends.
    for (const name of pull.seen) this.behind.add(name);
    const error = await this.readAll(pull, signal);
    return { device: state.device, pull, error };
  }

  // Stores pending local edits as a packet, then the pulled packets, in one transaction. A local write in
  // between makes it stale: the replica is rebuilt from the records just read and the attempt repeats.
  private async store({ device, pull }: Pulled, signal: AbortSignal): Promise<Stored | null> {
    for (let attempt = 1; ; attempt++) {
      const read = await this.load(signal);
      this.alive(signal);
      const state = this.check(read);
      // Pulled under a state that is gone (another connection, or another engine committed): it ends the
      // exchange, or its names, cursor and listing would replace newer ones. The next starts now.
      if (state.device !== device || this.gen !== state.gen || !this.replica) return null;
      let replica = this.replica;
      // Packets under this id, listed or named as a base, that it did not make (a restored backup): its
      // numbers are taken, so it goes on under a new id. One a deletion hid is checked with cleanup, later.
      const own = replica.device;
      const got = pulled(pull);
      const taken = Math.max(got.listed[own] ?? 0, tops([...got.packets, ...replica.waiting()])[own] ?? 0, ...got.takes.map((t) => t.clock[own] ?? 0));
      if (taken > (replica.applied()[own] ?? 0)) {
        replica = this.replica = Replica.restore({
          device: newId().replace(/-/g, ''), next: 1, snapshot: replica.snapshot(), waiting: replica.waiting(),
        });
      }
      const notes = new Map(read.notes);
      const changes: Record<string, unknown> = {};
      for (const id of read.pending) changes[id] = notes.has(id) ? parseRaw(notes.get(id)) : null;
      const mine = replica.commit(changes as Record<string, Note | null>, this.seed);
      // Own edits first, then the snapshot, as if its packets arrived together with the pulled ones.
      const took = got.takes.map((t) => replica.takeIn(t));
      const theirs = replica.receive(got.packets);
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
      for (const { packet: p } of results) if (p) putRecords.push([outKey(p), encodePacket(p)]);
      // Only a confirmed upload counts as arrived.
      const stored = read.records.filter(([key]) => key.startsWith(OUT));
      const arrived = stored.filter(([key]) => this.sent.has(key)).map(([key]) => key);
      const gen = newId();
      const outbox = [...stored.filter(([key]) => !arrived.includes(key)), ...putRecords.filter(([key]) => key.startsWith(OUT))];
      // Packets still to upload are on their way; one whose upload was confirmed leaves the outbox now.
      const after = { clock: replica.applied(), waiting: replica.waiting(), outbox: outbox.map(([key]) => key.slice(OUT.length)) };
      const next: State = {
        ...state, device: replica.device, clock: after.clock, waiting: after.waiting, cloud: endPull(pull, after, this.now()),
        rejected: [...rejected].sort(), gen,
      };
      const clear = read.pending.filter((id) => !rejected.has(id));
      const quiet = !clear.length && !putRecords.length && !put.length && !remove.length && !arrived.length &&
        same({ ...next, gen: '' }, { ...state, gen: '' });
      if (quiet) return { state, outbox };
      this.alive(signal);
      try {
        await this.write({
          revision: read.revision, syncRevision: read.syncRevision, nextRevision: gen,
          put, remove, putRecords: [...putRecords, [STATE, JSON.stringify(next)]], removeRecords: arrived,
          clear,
        });
      } catch (e) {
        // Whether or not it was applied, the next read tells; the replica must match storage again, also
        // when the job was stopped meanwhile.
        this.rebuild(read, state);
        this.alive(signal);
        if (e instanceof StaleWrite && attempt < ATTEMPTS) continue;
        throw e;
      }
      // Stopped while the commit ran: nothing more; the next exchange rebuilds from storage.
      this.alive(signal);
      this.gen = gen;
      for (const key of arrived) this.sent.delete(key);
      return { state: next, outbox };
    }
  }

  /** Uploads stored packets in order. After a disconnect in another tab the short queue still finishes: harmless files. */
  private async upload(outbox: Array<[string, string]>, signal: AbortSignal) {
    const queue = outbox.map(([key, bytes]) => ({ key, bytes, device: key.slice(OUT.length).split('.')[0], seq: Number(key.split('.')[1]) }))
      .sort((x, y) => (x.device < y.device ? -1 : x.device > y.device ? 1 : x.seq - y.seq));
    for (const { key, bytes, device, seq } of queue) {
      if (this.sent.has(key)) continue;
      await this.cloud.create(packetName(device, seq), new TextEncoder().encode(bytes), signal);
      this.alive(signal);
      this.sent.add(key);
    }
  }

  /** On the last read of an exchange that went through: complete or not, drop what arrived, maybe a snapshot. */
  private async finish(read: SyncRead | null, { state }: Stored, signal: AbortSignal): Promise<boolean> {
    if (!read) throw new Error('Storage could not be read');
    this.alive(signal);
    const now = this.check(read);
    // Another connection: the exchange ends, and the next starts now. Another engine committed: what
    // this one did stands, and the drop, the stamp and the snapshot are left to the next exchange at
    // the usual pace (starting at once, two engines without locks would wake each other without end).
    if (now.device !== state.device) return false;
    if (now.gen !== this.gen) return true;
    const time = this.now();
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
          putRecords: [[STATE, JSON.stringify({ ...now, gen, synced: complete ? time : now.synced })]],
          removeRecords: done,
        });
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
    // A snapshot owed, or housekeeping when enough packets piled up. Everything it covers is uploaded by
    // now; waiting packets never hold it. One that fails touches nothing else and is tried an hour later,
    // or, when owed, after the backoff of an error about the connection.
    const replica = this.replica!;
    const count = total(replica.applied());
    const cloud = facts(now.cloud, holding(now), time);
    const owed = cloud.pay;
    const kind = owed ? 'owed' : 'housekeeping';
    if ((owed || count - cloud.total >= this.snapshotEvery) && time >= this.snapshotAt[kind]) {
      // What is owed goes in a recovery snapshot: every device reads it, a new device too.
      const clock = replica.applied();
      const name = snapshotName(owed, clock, replica.device);
      const bytes = new TextEncoder().encode(encodeSnapshot(replica.snapshot()));
      let file: CloudFile;
      try {
        file = await this.cloud.create(name, bytes, signal);
      } catch (e) {
        if (signal.aborted || (owed && ofConnection(e))) throw e;
        this.snapshotAt[kind] = time + HOUR;
        return true;
      }
      this.alive(signal);
      // It covers what this device holds now. Not stored (storage moved): the next pull lists and reads it.
      const read = await this.load(signal);
      this.alive(signal);
      const state = this.check(read);
      if (state.device !== replica.device || state.gen !== this.gen) return true;
      const gen = newId();
      try {
        await this.write({
          revision: read.revision, syncRevision: read.syncRevision, nextRevision: gen,
          putRecords: [[STATE, JSON.stringify({ ...state, gen, cloud: wrote(state.cloud, { ...file, name }, clock) })]],
        });
      } catch (e) {
        this.alive(signal);
        if (!(e instanceof StaleWrite)) throw e;
        return true;
      }
      this.alive(signal);
      this.gen = gen;
      // The status shows it now, not at the next exchange.
      const after = await this.load(signal).catch(() => null);
      if (signal.aborted) return true;
      this.observe(after);
      // Paid, and nothing else open: complete now, not at the next exchange.
      const f = this.facts;
      if (f?.bound === 'this' && !f.unsent && !f.file && !f.page && !f.open) (this.full = time), this.report();
    }
    return true;
  }

  // What a new device needs: the newest snapshot that reads, the recovery snapshots, the packets they do
  // not cover, the cursor. Listing and snapshots must succeed; packets are read until a request fails.
  private async fetchCloud(signal: AbortSignal) {
    const began = this.now();
    const feeds = await this.listing(emptyFiles(), true, signal);
    const pull = startPull(emptyFiles(), feeds, { clock: {}, waiting: [] }, { joining: true, limit: Infinity, began });
    const error = await this.readAll(pull, signal);
    return { pull, error };
  }
}
