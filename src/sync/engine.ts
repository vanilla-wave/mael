// The sync loop. Local edits become packets, other devices' packets are merged in, and both are
// stored in one storage transaction; packets are uploaded after that, in order. Storage holds all
// the loop needs between runs, so a crash or a lost answer at any point only repeats work.
//
// Records (opaque to storage): 'state' (binding, clock, cursor, files still to read), 'page:<id>'
// (retained versions of a page) and 'out:<device>.<seq>' (the bytes of a packet not uploaded yet).
// Cloud files: 'p.<device>.<seq>.json' packets and 's.<total>.<device>.json' snapshots, where total
// is the number of packets a snapshot covers. Names only say which files to read; identity is
// what is inside, and a packet counts as delivered only once its upload was confirmed.

import { StaleWrite, newId, type Note, type SyncBackend, type SyncRead } from '../core';
import { seed as examples } from '../seed';
import {
  FORMAT, Replica, encodePacket, encodeSnapshot, parsePacket, parseSnapshot, same, wireVersion,
  type Clock, type Packet, type SyncSnapshot,
} from './merge';
import { CloudError, abortError, type CloudFile, type CloudProvider } from './provider';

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
  cursor: string | null;
  /** Packet files listed and not applied yet: name → file ids (duplicates included). */
  files: Record<string, string[]>;
  /** The most packets a snapshot in the cloud covers, as last listed. */
  snapshot: number;
  /** The cloud's files cannot rebuild what this device has applied: it writes a snapshot. */
  owed: boolean;
  /** Packet files that cannot be read and have no good copy yet. */
  damaged: string[];
  synced: number | null;
  /** The revision of the commit that wrote this state. */
  gen: string;
};

type Pulled = {
  cursor: string | null;
  files: Record<string, string[]>;
  packets: Packet[];
  /** Highest sequence listed per device in this pull. */
  listed: Clock;
  snapshot: number;
  owed: boolean;
};

type Stored = { state: State; outbox: Array<[string, string]> };

type Cloud = { snapshot: SyncSnapshot | null; packets: Packet[]; cursor: string; files: Record<string, string[]>; total: number };

class UpdateNeeded extends Error {}

const STATE = 'state';
const PAGE = 'page:';
const OUT = 'out:';
const PACKET = /^p\.([A-Za-z0-9_-]{1,64})\.([1-9]\d{0,14})\.json$/;
const SNAPSHOT = /^s\.(\d{1,15})\.([A-Za-z0-9_-]{1,64})\.json$/;
const packetName = (device: string, seq: number) => `p.${device}.${seq}.json`;
const outKey = (p: Packet) => `${OUT}${p.device}.${p.seq}`;
const fromOut = (key: string) => {
  const [device, seq] = key.slice(OUT.length).split('.');
  return { device, seq: Number(seq) };
};
const outKeys = (read: SyncRead) => read.records.map(([key]) => key).filter((key) => key.startsWith(OUT));
const total = (clock: Clock) => Object.values(clock).reduce((a, b) => a + b, 0);
const ATTEMPTS = 8;
const MAX_BACKOFF = 10 * 60_000;
/** An unreadable note record: never a page, never a deletion. */
const INVALID = {};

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
  return raw ? (JSON.parse(raw) as State) : null;
}

function addFile(files: Record<string, string[]>, name: string, id: string) {
  const ids = (files[name] ??= []);
  if (!ids.includes(id)) ids.push(id);
}

/** The first packet a device is known to have made that is neither applied nor here, if any. */
function hole(clock: Clock, packets: Packet[]): string | undefined {
  const have = new Map<string, Set<number>>();
  const top: Clock = {};
  const raise = (d: string, s: number) => (top[d] = Math.max(top[d] ?? 0, s));
  for (const p of packets) {
    have.set(p.device, (have.get(p.device) ?? new Set()).add(p.seq));
    raise(p.device, p.seq);
    for (const c of p.pages) for (const [d, s] of Object.entries('root' in c ? c.after ?? {} : c.base)) raise(d, s);
  }
  for (const d of Object.keys(top).sort()) {
    let s = (clock[d] ?? 0) + 1;
    while (have.get(d)?.has(s)) s++;
    if (s <= top[d]) return packetName(d, s);
  }
  return undefined;
}

export class SyncEngine {
  private readonly backend: SyncBackend;
  private readonly provider: CloudProvider;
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
  private relists = 0;
  private failures = 0;

  // Facts the status is derived from; report() is the only place that turns them into one.
  private bound = false;
  private pending: string[] = [];
  private outbox = 0;
  private rejected = new Set<string>();
  private damaged = new Set<string>();
  private dirty = false;
  private busy = false;
  private error: 'offline' | 'full' | 'other' | null = null;
  private halt: 'auth' | 'account' | 'update' | null = null;
  private synced: number | null = null;

  // Pace: kick() is the one gate every exchange but the user's own sync() passes.
  private abort: AbortController | null = null;
  private joining: AbortController | null = null;
  private connecting: Promise<void> = Promise.resolve();
  /** Settles once this tab knows whether it holds the lock. */
  private ready: Promise<void> = Promise.resolve();
  private held = false;
  /** No request before these: the cloud's retryAfter, and the backoff after a failure. */
  private retryAt = 0;
  private backoffAt = 0;
  private timer: Timer | undefined;
  private due = Infinity;
  private running: Promise<void> | null = null;
  private again = false;

  constructor(options: SyncOptions) {
    this.backend = options.backend;
    this.provider = options.provider;
    this.account = options.account;
    this.seed = options.seed ?? exampleSeed();
    this.editDelay = options.editDelay ?? 3000;
    this.interval = options.interval ?? 10 * 60_000;
    this.snapshotEvery = options.snapshotEvery ?? 200;
    const nav = (globalThis as { navigator?: { locks?: LockManager } }).navigator;
    this.locks = options.locks === undefined ? nav?.locks ?? null : options.locks;
    this.lockName = options.lockName ?? 'mael-sync';
    this.now = options.now ?? Date.now;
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

  // ---- What the app calls ----------------------------------------------------------------------

  /** Begins exchanging, if this notebook is connected to this account. */
  start(): void {
    if (this.abort) return;
    const abort = (this.abort = new AbortController());
    this.halt = null;
    let known = () => {};
    this.ready = new Promise<void>((resolve) => (known = resolve));
    const hold = () => new Promise<void>((release) => {
      known();
      if (abort.signal.aborted) return release();
      this.held = true;
      abort.signal.addEventListener('abort', () => release());
      this.kick(0);
    });
    const locks = this.locks;
    if (!locks) return void hold();
    // Granted later, as Web Locks always are. A second tab waits in line and takes over when the
    // first one closes, without keeping its callers waiting.
    locks.request(this.lockName, { ifAvailable: true }, (lock) => {
      if (lock) return hold();
      known();
      if (!abort.signal.aborted) locks.request(this.lockName, { signal: abort.signal }, hold).catch(() => {});
    }).catch(() => known());
  }

  /** Stops exchanging and ignores every answer still on its way. Records stay. */
  stop(): void {
    this.joining?.abort();
    this.joining = null;
    this.pause();
  }

  /** A local edit was saved. */
  edited(): void {
    this.dirty = true;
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
    await this.ready;
    if (!this.abort || !this.held || this.halt) return;
    // The cloud said when: that wait is never cut short.
    if (this.retryAt > this.now()) return this.kick(0);
    this.clear();
    await this.run();
  }

  /** Counts pages here and in the cloud without writing anything. */
  async preview(): Promise<SyncPreview> {
    const signal = new AbortController().signal;
    const cloud = await this.fetchCloud(signal, new Set());
    const replica = cloud.snapshot ? Replica.fromSnapshot('preview', cloud.snapshot) : Replica.create('preview');
    replica.receive(cloud.packets);
    const read = await this.backend.readSync('all');
    const live = (n: unknown) => !!n && typeof n === 'object' && (n as Note).deletedAt === null;
    return {
      here: read.notes.filter(([, raw]) => live(parseRaw(raw))).length,
      cloud: Object.values(replica.materialize()).filter(live).length,
    };
  }

  /**
   * Connects the notebook to this account with a new device id, merges the notes here with the
   * cloud's, starts and runs the first exchange. Already connected to this account: just starts.
   * Rejects when the cloud cannot be read; nothing is written then.
   */
  connect(): Promise<void> {
    this.joining?.abort();
    const joining = (this.joining = new AbortController());
    const done = this.join(joining.signal).finally(() => {
      if (this.joining === joining) this.joining = null;
      this.report();
    });
    this.connecting = done.catch(() => {});
    return done;
  }

  /** Stops, and forgets the connection: every note stays here and every file stays in the cloud. */
  async disconnect(): Promise<void> {
    this.stop();
    await this.connecting;
    await this.running;
    for (let attempt = 1; ; attempt++) {
      const read = await this.backend.readSync();
      if (!read.records.length) break;
      try {
        await this.backend.commitSync({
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
  }

  // ---- Status and pace --------------------------------------------------------------------------

  /** Derives the whole status from the facts; "synced" only when nothing is unsent, missing or damaged. */
  private report() {
    const page = this.pending.find((id) => this.rejected.has(id));
    const file = (this.replica && hole(this.replica.applied(), this.replica.waiting())) ?? [...this.damaged].sort()[0];
    const unsent = this.pending.length + this.outbox;
    const halted = this.halt === 'account' ? 'account' : this.halt === 'update' ? 'update' : this.halt === 'auth' ? 'signin' : null;
    const state: SyncState = halted && (this.bound || halted !== 'signin') ? halted
      : !this.bound ? (this.joining ? 'working' : 'off')
      : this.error === 'full' || this.error === 'offline' ? this.error
      : file || page ? 'damaged'
      : unsent || this.dirty || this.busy || this.error ? 'working' : 'synced';
    const next: SyncStatus = { state, synced: this.bound ? this.synced : null, unsent: this.bound ? unsent : 0 };
    if (file && this.bound) next.file = file;
    if (page && this.bound) next.page = page;
    if (same(next, this.current)) return;
    this.current = next;
    for (const listener of [...this.listeners]) listener();
  }

  /** Pending pages and packets not confirmed uploaded, as storage holds them now. */
  private facts(pending: string[], outbox: string[]) {
    this.pending = pending;
    this.outbox = outbox.filter((key) => !this.sent.has(key)).length;
  }

  private reset() {
    this.replica = null;
    this.gen = '';
    this.sent = new Set();
    this.relists = 0;
    this.failures = 0;
    this.bound = false;
    this.pending = [];
    this.outbox = 0;
    this.rejected = new Set();
    this.damaged = new Set();
    this.error = null;
    this.halt = null;
    this.synced = null;
    this.retryAt = 0;
    this.backoffAt = 0;
  }

  /** Stops the loop of this connection; a connect() in progress goes on. */
  private pause() {
    this.abort?.abort();
    this.abort = null;
    this.held = false;
    this.clear();
  }

  private clear() {
    if (this.timer !== undefined) this.clearTimer(this.timer);
    this.timer = undefined;
    this.due = Infinity;
  }

  /** The gate: runs an exchange in `ms` or when the cloud allows, unless one is due sooner. */
  private kick(ms: number) {
    if (!this.abort || !this.held || this.halt) return;
    const now = this.now();
    const at = Math.max(now + ms, this.retryAt, this.backoffAt);
    if (this.timer !== undefined && this.due <= at) return;
    this.clear();
    this.due = at;
    this.timer = this.setTimer(() => {
      this.timer = undefined;
      this.due = Infinity;
      void this.run();
    }, at - now);
  }

  /** Runs exchanges until none is asked for, each under the connection current when it starts. */
  private run(): Promise<void> {
    if (this.running) {
      this.again = true;
      return this.running;
    }
    if (!this.abort || !this.held || this.halt) return Promise.resolve();
    this.busy = true;
    this.running = (async () => {
      try {
        do {
          this.again = false;
          const signal = this.abort?.signal;
          if (!signal || !this.held || this.halt) break;
          await this.cycle(signal);
        } while (this.again);
      } finally {
        this.running = null;
        this.busy = false;
        this.report();
      }
    })();
    return this.running;
  }

  private backoff(retryAfter?: number) {
    const now = this.now();
    const base = Math.min(MAX_BACKOFF, 2000 * 2 ** Math.min(this.failures++, 12));
    this.backoffAt = now + base * (0.5 + this.random() / 2);
    if (retryAfter) this.retryAt = Math.max(this.retryAt, now + retryAfter * 1000);
    this.kick(0);
  }

  private fail(e: unknown) {
    if (e instanceof UpdateNeeded) this.halt = 'update';
    else if (e instanceof CloudError && e.kind === 'auth') this.halt = 'auth';
    else {
      const kind = e instanceof CloudError ? e.kind : 'other';
      this.error = kind === 'offline' || kind === 'full' ? kind : 'other';
      this.backoff(e instanceof CloudError ? e.retryAfter : undefined);
    }
    this.report();
  }

  // ---- Connecting -------------------------------------------------------------------------------

  private alive(signal: AbortSignal) {
    if (signal.aborted) throw abortError();
  }

  /** Bound already: starts, or stops for another account. */
  private resume(state: State) {
    if (state.account === this.account) {
      this.bound = true;
      return this.start();
    }
    this.halt = 'account';
    this.report();
  }

  private async join(signal: AbortSignal): Promise<void> {
    const existing = readState(await this.backend.readSync());
    this.alive(signal);
    if (existing) return this.resume(existing);
    this.pause();
    this.reset();
    this.report();
    try {
      const damaged = new Set<string>();
      const cloud = await this.fetchCloud(signal, damaged);
      const device = newId().replace(/-/g, '');
      for (let attempt = 1; ; attempt++) {
        const read = await this.backend.readSync('all');
        this.alive(signal);
        const raced = readState(read);
        if (raced) return this.resume(raced);
        const local = new Map(read.notes.map(([id, raw]) => [id, parseRaw(raw)]));
        const changes: Record<string, unknown> = Object.fromEntries(local);
        for (const id of read.pending) if (!local.has(id)) changes[id] = null;
        // Own pages first, in a replica of their own: they meet the cloud's as concurrent versions.
        const own = Replica.create(device).commit(changes as Record<string, Note | null>, this.seed);
        const replica = cloud.snapshot ? Replica.fromSnapshot(device, cloud.snapshot) : Replica.create(device);
        const made = replica.receive([...(own.packet ? [own.packet] : []), ...cloud.packets]);
        const notes = replica.materialize();
        const left = new Set(own.rejected);
        const gen = newId();
        const state: State = {
          account: this.account, device, clock: replica.applied(), waiting: replica.waiting(), cursor: cloud.cursor,
          files: this.unapplied(cloud.files, replica), snapshot: cloud.total, owed: false,
          damaged: [...damaged].sort(), synced: null, gen,
        };
        const outbox = [own.packet, made.packet].filter((p): p is Packet => !!p).map((p) => [outKey(p), encodePacket(p)] as [string, string]);
        const putRecords: Array<[string, string]> = [
          ...replica.snapshot().pages.map(([id, versions]) => [PAGE + id, JSON.stringify(versions.map(wireVersion))] as [string, string]),
          ...outbox,
          [STATE, JSON.stringify(state)],
        ];
        const kept = new Set(putRecords.map(([key]) => key));
        this.alive(signal);
        try {
          await this.backend.commitSync({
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
        // Stopped while the commit ran: disconnect() waits for this and removes what it wrote.
        this.alive(signal);
        this.replica = replica;
        this.gen = gen;
        this.bound = true;
        this.rejected = left;
        this.damaged = damaged;
        this.facts(read.pending.filter((id) => left.has(id)), outbox.map(([key]) => key));
        break;
      }
    } catch (e) {
      if (signal.aborted) return;
      this.reset();
      if (e instanceof UpdateNeeded) this.halt = 'update';
      throw e;
    }
    this.start();
    // The first exchange uploads this device's pages; with a lock, once the lock is granted.
    await this.ready;
    if (this.held && !signal.aborted) {
      this.clear();
      await this.run();
    }
  }

  // ---- One exchange -----------------------------------------------------------------------------

  private async cycle(signal: AbortSignal) {
    try {
      this.dirty = false;
      const read = await this.backend.readSync();
      this.alive(signal);
      const state = this.check(read);
      if (!state) return;
      if (!this.replica || this.gen !== state.gen) {
        this.rebuild(read, state);
        for (const name of state.damaged) this.damaged.add(name);
      }
      if (this.synced === null) this.synced = state.synced;
      this.facts(read.pending, outKeys(read));
      this.report();
      const pulled = await this.pull(state, this.replica!, new Set(outKeys(read).map((key) => key.slice(OUT.length))), signal);
      const stored = await this.store(pulled, signal);
      await this.upload(stored, signal);
      this.failures = 0;
      this.retryAt = this.backoffAt = 0;
      this.error = null;
      this.report();
      const more = this.dirty || this.outbox > 0 || this.pending.some((id) => !this.rejected.has(id));
      this.kick(more ? this.editDelay : this.interval);
    } catch (e) {
      if (signal.aborted || this.halt) return;
      this.fail(e);
    }
  }

  /** The state of a notebook connected to this account, or null. */
  private check(read: SyncRead): State | null {
    const state = readState(read);
    if (!state) {
      this.pause();
      this.reset();
    } else if (state.account !== this.account) {
      this.halt = 'account';
      this.clear();
    } else {
      this.bound = true;
      return state;
    }
    this.report();
    return null;
  }

  private rebuild(read: SyncRead, state: State) {
    const pages = read.records.filter(([key]) => key.startsWith(PAGE)).map(([key, json]) => [key.slice(PAGE.length), JSON.parse(json)]);
    const snapshot = { format: FORMAT, kind: 'snapshot', clock: state.clock, pages } as SyncSnapshot;
    this.replica = Replica.restore({ device: state.device, next: (state.clock[state.device] ?? 0) + 1, snapshot, waiting: state.waiting });
    this.gen = state.gen;
  }

  /** Files whose packets are not applied yet. */
  private unapplied(files: Record<string, string[]>, replica: Replica): Record<string, string[]> {
    const clock = replica.applied();
    return Object.fromEntries(Object.entries(files).filter(([name]) => {
      const m = PACKET.exec(name)!;
      return Number(m[2]) > (clock[m[1]] ?? 0);
    }));
  }

  /** Every change since `cursor`, to the end of the feed. */
  private async drain(cursor: string | null, signal: AbortSignal) {
    const files: CloudFile[] = [];
    const removed: string[] = [];
    for (;;) {
      const page = await this.provider.changes(cursor, signal);
      this.alive(signal);
      files.push(...page.files);
      removed.push(...page.removed);
      cursor = page.cursor;
      if (!page.more) return { files, removed, cursor };
    }
  }

  /** Starts the listing over for a hole or a removal during it, at most twice in a row. */
  private relist(): boolean {
    return this.relists++ < 2;
  }

  /** The text of a file; null when it is gone. A first byte other than "{" is a format this version cannot read. */
  private async read(id: string, signal: AbortSignal): Promise<string | null> {
    let bytes: Uint8Array;
    try {
      bytes = await this.provider.read(id, signal);
    } catch (e) {
      if (e instanceof CloudError && e.kind === 'missing') return null;
      throw e;
    }
    this.alive(signal);
    if (bytes.length && bytes[0] !== 0x7b) throw new UpdateNeeded();
    return text(bytes);
  }

  /**
   * Reads packet files not applied yet, trying every copy of a name. A packet is what is inside,
   * and must match its name. True when some name gave no packet: it is dropped (and named when
   * broken), and the caller lists again.
   */
  private async readPackets(files: Record<string, string[]>, skip: Set<string>, into: Map<string, Packet>, damaged: Set<string>, signal: AbortSignal) {
    let incomplete = false;
    for (const [name, ids] of Object.entries(files)) {
      const m = PACKET.exec(name)!;
      const key = m[1] + '.' + m[2];
      if (skip.has(key) || into.has(key)) continue;
      let broken = false;
      for (const id of ids) {
        const text = await this.read(id, signal);
        if (text === null) continue;
        const parsed = parsePacket(text);
        if (parsed.ok && parsed.value.device === m[1] && parsed.value.seq === Number(m[2])) {
          into.set(key, parsed.value);
          break;
        }
        if (!parsed.ok && parsed.error === 'newer') throw new UpdateNeeded();
        broken = true;
      }
      if (into.has(key)) continue;
      incomplete = true;
      if (broken) damaged.add(name);
      delete files[name];
    }
    return incomplete;
  }

  /**
   * The newest snapshot listed that reads, if any. A broken one is skipped and not named: if it
   * leaves something missing, the hole names that.
   */
  private async newestSnapshot(listed: Array<[number, CloudFile]>, signal: AbortSignal) {
    for (const [, f] of [...listed].sort(([a], [b]) => b - a)) {
      const text = await this.read(f.id, signal);
      if (text === null) continue;
      const parsed = parseSnapshot(text);
      if (parsed.ok) return parsed.value;
      if (parsed.error === 'newer') throw new UpdateNeeded();
    }
    return null;
  }

  /**
   * After a full listing: whether the newest snapshot plus the listed packets (and this device's
   * packets still to upload) rebuild everything this device has applied. If not, it owes a snapshot.
   */
  private async rebuildable(clock: Clock, seqs: Map<string, Set<number>>, snapshots: Array<[number, CloudFile]>, outbox: Set<string>, signal: AbortSignal) {
    const covered = (base: Clock) => Object.entries(clock).every(([d, top]) => {
      for (let s = (base[d] ?? 0) + 1; s <= top; s++) if (!seqs.get(d)?.has(s) && !outbox.has(d + '.' + s)) return false;
      return true;
    });
    if (covered({})) return true;
    const snapshot = await this.newestSnapshot(snapshots, signal);
    return !!snapshot && covered(snapshot.clock);
  }

  private async pull(state: State, replica: Replica, outbox: Set<string>, signal: AbortSignal): Promise<Pulled> {
    const clock = replica.applied();
    const waiting = replica.waiting();
    const skip = new Set(waiting.map((p) => p.device + '.' + p.seq));
    const got = new Map<string, Packet>();
    const listed: Clock = {};
    let { cursor, snapshot, owed } = state;
    let files = Object.fromEntries(Object.entries(state.files).map(([name, ids]) => [name, [...ids]]));
    let expired = 0;
    let checked = false;
    const result = () => ({ cursor, files, packets: [...got.values()], listed, snapshot, owed });
    for (;;) {
      const full = cursor === null;
      let feed;
      try {
        feed = await this.drain(cursor, signal);
      } catch (e) {
        // An expired cursor always starts over; its own count keeps a broken feed from looping.
        if (!(e instanceof CloudError && e.kind === 'cursor') || full || expired++ >= 2) throw e;
        cursor = null;
        continue;
      }
      const removed = new Set(feed.removed);
      const known = new Set(Object.values(files).flat());
      // A removed file this device already applied may be one the cloud needs: list it all and check.
      if (!full && !checked && [...removed].some((id) => !known.has(id)) && this.relist()) {
        checked = true;
        cursor = null;
        continue;
      }
      if (full) {
        files = {};
        snapshot = 0;
      }
      for (const [name, ids] of Object.entries(files)) files[name] = ids.filter((id) => !removed.has(id));
      const seqs = new Map<string, Set<number>>();
      const snapshots: Array<[number, CloudFile]> = [];
      for (const f of feed.files) {
        const s = SNAPSHOT.exec(f.name);
        if (s) {
          snapshot = Math.max(snapshot, Number(s[1]));
          snapshots.push([Number(s[1]), f]);
        }
        const p = PACKET.exec(f.name);
        if (!p) continue;
        const seq = Number(p[2]);
        listed[p[1]] = Math.max(listed[p[1]] ?? 0, seq);
        seqs.set(p[1], (seqs.get(p[1]) ?? new Set()).add(seq));
        if (seq > (clock[p[1]] ?? 0)) addFile(files, f.name, f.id);
      }
      for (const [name, ids] of Object.entries(files)) if (!ids.length) delete files[name];
      cursor = feed.cursor;
      const incomplete = await this.readPackets(files, skip, got, this.damaged, signal);
      if (full) owed = !(await this.rebuildable(clock, seqs, snapshots, outbox, signal));
      const missing = hole(clock, [...waiting, ...got.values()]);
      if (!missing && !incomplete && !(full && removed.size)) {
        this.relists = 0;
        return result();
      }
      if (!this.relist()) return result();
      cursor = null;
    }
  }

  /**
   * Stores pending local edits as a packet, then the pulled packets, in one transaction. A local
   * write in between makes it stale: the replica is rebuilt from the records just read (a local
   * write never changes them) and the attempt repeats on fresh data.
   */
  private async store(pulled: Pulled, signal: AbortSignal): Promise<Stored> {
    for (let attempt = 1; ; attempt++) {
      const read = await this.backend.readSync();
      this.alive(signal);
      const state = this.check(read);
      if (!state) throw abortError();
      if (this.gen !== state.gen || !this.replica) {
        // Another engine committed. Rebuilt outside the read-to-commit window, then read again.
        if (attempt > 2 * ATTEMPTS) throw new StaleWrite();
        this.rebuild(read, state);
        continue;
      }
      let replica = this.replica;
      // Someone else made packets under this device id: a restored backup or a copied profile.
      // Its numbers are taken, so this device goes on under a new id and applies those as anyone's.
      if ((pulled.listed[replica.device] ?? 0) > (replica.applied()[replica.device] ?? 0)) {
        replica = this.replica = Replica.restore({
          device: newId().replace(/-/g, ''), next: 1, snapshot: replica.snapshot(), waiting: replica.waiting(),
        });
      }
      const notes = new Map(read.notes);
      const changes: Record<string, unknown> = {};
      for (const id of read.pending) changes[id] = notes.has(id) ? parseRaw(notes.get(id)) : null;
      const mine = replica.commit(changes as Record<string, Note | null>, this.seed);
      const theirs = replica.receive(pulled.packets);
      const rejected = new Set(mine.rejected);
      const changed = new Set([...mine.delta.put.map((n) => n.id), ...mine.delta.remove, ...theirs.delta.put.map((n) => n.id), ...theirs.delta.remove]);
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
      for (const id of new Set([...mine.delta.records, ...theirs.delta.records])) {
        putRecords.push([PAGE + id, JSON.stringify(replica.record(id)!.map(wireVersion))]);
      }
      for (const p of [mine.packet, theirs.packet]) if (p) putRecords.push([outKey(p), encodePacket(p)]);
      // Only a confirmed upload counts as arrived.
      const stored = read.records.filter(([key]) => key.startsWith(OUT));
      const arrived = stored.filter(([key]) => this.sent.has(key)).map(([key]) => key);
      const applied = replica.applied();
      for (const name of this.damaged) {
        const m = PACKET.exec(name);
        // A damaged packet whose good copy arrived no longer matters.
        if (m && Number(m[2]) <= (applied[m[1]] ?? 0)) this.damaged.delete(name);
      }
      const gen = newId();
      const next: State = {
        ...state, device: replica.device, clock: applied, waiting: replica.waiting(), cursor: pulled.cursor,
        files: this.unapplied(pulled.files, replica), snapshot: pulled.snapshot, owed: pulled.owed,
        damaged: [...this.damaged].sort(), gen,
      };
      const clear = read.pending.filter((id) => !rejected.has(id));
      const quiet = !clear.length && !putRecords.length && !put.length && !remove.length && !arrived.length &&
        same({ ...next, gen: '' }, { ...state, gen: '' });
      const outbox = [...stored.filter(([key]) => !arrived.includes(key)), ...putRecords.filter(([key]) => key.startsWith(OUT))];
      const done = () => {
        this.rejected = rejected;
        this.facts(read.pending.filter((id) => rejected.has(id)), outbox.map(([key]) => key));
      };
      if (quiet) {
        done();
        return { state, outbox };
      }
      this.alive(signal);
      try {
        await this.backend.commitSync({
          revision: read.revision, syncRevision: read.syncRevision, nextRevision: gen,
          put, remove, putRecords: [...putRecords, [STATE, JSON.stringify(next)]], removeRecords: arrived,
          clear,
        });
      } catch (e) {
        // Whether or not it was applied, the next read tells; the replica must match storage again.
        this.rebuild(read, state);
        if (e instanceof StaleWrite && attempt < ATTEMPTS) continue;
        throw e;
      }
      this.gen = gen;
      for (const key of arrived) this.sent.delete(key);
      done();
      return { state: next, outbox };
    }
  }

  /**
   * Uploads stored packets in order and writes a snapshot when enough packets piled up or the cloud
   * cannot rebuild this device's state. Then drops what arrived from storage.
   */
  private async upload({ state, outbox }: Stored, signal: AbortSignal) {
    const queue = outbox.map(([key, bytes]) => ({ key, bytes, ...fromOut(key) }))
      .sort((x, y) => (x.device < y.device ? -1 : x.device > y.device ? 1 : x.seq - y.seq));
    const encoder = new TextEncoder();
    for (const { key, bytes, device, seq } of queue) {
      if (this.sent.has(key)) continue;
      await this.provider.create(packetName(device, seq), encoder.encode(bytes), signal);
      this.alive(signal);
      this.sent.add(key);
      this.outbox--;
    }
    const replica = this.replica!;
    const covers = total(replica.applied());
    let snapshot: number | undefined;
    if ((state.owed || covers - state.snapshot >= this.snapshotEvery) && !replica.waiting().length) {
      await this.provider.create(`s.${covers}.${replica.device}.json`, encoder.encode(encodeSnapshot(replica.snapshot())), signal);
      this.alive(signal);
      snapshot = covers;
    }
    const complete = !this.pending.length && !this.outbox && !this.damaged.size && !hole(replica.applied(), replica.waiting());
    if (complete) this.synced = this.now();
    const arrived = queue.filter(({ key }) => this.sent.has(key)).length;
    if (!arrived && snapshot === undefined && !(complete && state.synced === null)) return;
    const read = await this.backend.readSync();
    this.alive(signal);
    const now = this.check(read);
    if (!now) throw abortError();
    const done = outKeys(read).filter((key) => this.sent.has(key));
    this.facts(read.pending, outKeys(read));
    if (now.gen !== this.gen) return;
    const gen = newId();
    try {
      await this.backend.commitSync({
        revision: read.revision, syncRevision: read.syncRevision, nextRevision: gen,
        putRecords: [[STATE, JSON.stringify({
          ...now, gen, synced: complete ? this.synced : now.synced,
          ...(snapshot === undefined ? {} : { snapshot: Math.max(now.snapshot, snapshot), owed: false }),
        })]],
        removeRecords: done,
      });
      this.gen = gen;
      for (const key of done) this.sent.delete(key);
    } catch (e) {
      // Storage moved: typing got in first. The next exchange drops what arrived and sends what is new.
      if (!(e instanceof StaleWrite)) throw e;
      this.dirty = true;
    }
  }

  /**
   * Everything a new device needs: the newest snapshot that reads, the packets it does not cover,
   * and the cursor after them.
   */
  private async fetchCloud(signal: AbortSignal, damaged: Set<string>): Promise<Cloud> {
    let feed;
    for (let tries = 0; ; tries++) {
      feed = await this.drain(null, signal);
      if (!feed.removed.length || tries >= 2) break;
    }
    const files: Record<string, string[]> = {};
    const snapshots: Array<[number, CloudFile]> = [];
    for (const f of feed.files) {
      const s = SNAPSHOT.exec(f.name);
      if (s) snapshots.push([Number(s[1]), f]);
      else if (PACKET.test(f.name)) addFile(files, f.name, f.id);
    }
    const snapshot = await this.newestSnapshot(snapshots, signal);
    const covered = snapshot?.clock ?? {};
    for (const name of Object.keys(files)) {
      const m = PACKET.exec(name)!;
      if (Number(m[2]) <= (covered[m[1]] ?? 0)) delete files[name];
    }
    const got = new Map<string, Packet>();
    await this.readPackets(files, new Set(), got, damaged, signal);
    return { snapshot, packets: [...got.values()], cursor: feed.cursor, files, total: snapshot ? total(snapshot.clock) : 0 };
  }
}

export function createSyncEngine(options: SyncOptions): SyncEngine {
  return new SyncEngine(options);
}
