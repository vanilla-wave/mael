// The sync loop. Local edits become packets, other devices' packets are merged in, and both are
// stored in one storage transaction; packets are uploaded after that, in order. Storage holds all
// the loop needs between runs, so a crash or a lost answer at any point only repeats work.
//
// Records (opaque to storage): 'state' (binding, clock, cursor, files still to read), 'page:<id>'
// (retained versions of a page) and 'out:<device>.<seq>' (the bytes of a packet not uploaded yet).
// Cloud files: 'p.<device>.<seq>.json' packets and 's.<total>.<device>.json' snapshots, where total
// is the number of packets a snapshot covers. Names only say which files to read; identity is
// what is inside.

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
  /** When this device last exchanged everything: read to the end, stored, uploaded. */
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
  /** Names the cloud and the account in it. Records bound to another account are left alone. */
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
  /** Packet files listed and not applied yet: name → file id. */
  files: Record<string, string>;
  /** The most packets a snapshot in the cloud covers. */
  snapshot: number;
  synced: number | null;
  /** The revision of the commit that wrote this state. */
  gen: string;
};

type Pulled = {
  cursor: string | null;
  files: Record<string, string>;
  packets: Packet[];
  /** Highest sequence listed per device in this pull. */
  listed: Clock;
  snapshot: number;
};

type Cloud = { snapshot: SyncSnapshot | null; packets: Packet[]; cursor: string; files: Record<string, string>; total: number };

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
const total = (clock: Clock) => Object.values(clock).reduce((a, b) => a + b, 0);
const ATTEMPTS = 8;
const MAX_BACKOFF = 10 * 60_000;
/** An unreadable note record: never a page, never a deletion. */
const INVALID = {};

/** Example pages as every device derives them: the same note whenever the app was installed. */
export function exampleSeed(): Record<string, Note> {
  return Object.fromEntries(Object.entries(examples.notes).map(([id, n]) => [id, { ...n, createdAt: 0, updatedAt: 0 }]));
}

function parseRaw(raw: unknown): unknown {
  if (typeof raw !== 'string') return raw ?? INVALID;
  try {
    return JSON.parse(raw) ?? INVALID;
  } catch {
    return INVALID;
  }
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
  /** Outbox keys uploaded but maybe still stored. */
  private sent = new Set<string>();
  private rejected = new Set<string>();
  private damaged: string | undefined;
  private synced: number | null = null;
  /** The most packets a snapshot in the cloud is known to cover. */
  private snapshot = 0;
  private relists = 0;
  private failures = 0;
  private dirty = false;

  private abort: AbortController | null = null;
  private joining: AbortController | null = null;
  private held = false;
  private halt: 'auth' | 'account' | 'update' | null = null;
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
    if (!this.locks) {
      this.held = true;
      this.kick(0);
      return;
    }
    // Held until stop(): a second tab waits here and takes over when the first one closes.
    this.locks.request(this.lockName, { signal: abort.signal }, () => new Promise<void>((release) => {
      if (abort.signal.aborted) return release();
      this.held = true;
      abort.signal.addEventListener('abort', () => release());
      this.kick(0);
    })).catch(() => {});
  }

  /** Stops exchanging and ignores every answer still on its way. Records stay. */
  stop(): void {
    this.abort?.abort();
    this.joining?.abort();
    this.abort = null;
    this.held = false;
    this.clear();
  }

  /** A local edit was saved. */
  edited(): void {
    this.dirty = true;
    if (this.current.state === 'synced') this.set({ state: 'working' });
    this.kick(this.editDelay);
  }

  /** The app came back to the foreground, or the network came back. */
  wake(): void {
    this.kick(0);
  }

  /** Exchanges now, also after signing in again. Resolves when that exchange is over. */
  async sync(): Promise<void> {
    if (this.halt === 'auth') this.halt = null;
    if (!this.abort || !this.held || this.halt) return;
    this.clear();
    await this.run();
  }

  /** Counts pages here and in the cloud without writing anything. */
  async preview(): Promise<SyncPreview> {
    const signal = new AbortController().signal;
    const cloud = await this.fetchCloud(signal);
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
  async connect(): Promise<void> {
    const existing = readState(await this.backend.readSync());
    if (existing) {
      if (existing.account !== this.account) this.set({ state: 'account' });
      else this.start();
      return;
    }
    this.stop();
    this.reset();
    this.set({ state: 'working', synced: null });
    const joining = (this.joining = new AbortController());
    const signal = joining.signal;
    try {
      const cloud = await this.fetchCloud(signal);
      const device = newId().replace(/-/g, '');
      for (let attempt = 1; ; attempt++) {
        const read = await this.backend.readSync('all');
        this.alive(signal);
        if (readState(read)) return await this.connect();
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
          files: this.unapplied(cloud.files, replica), snapshot: cloud.total, synced: null, gen,
        };
        const putRecords: Array<[string, string]> = [
          ...replica.snapshot().pages.map(([id, versions]) => [PAGE + id, JSON.stringify(versions.map(wireVersion))] as [string, string]),
          ...[own.packet, made.packet].filter((p): p is Packet => !!p).map((p) => [outKey(p), encodePacket(p)] as [string, string]),
          [STATE, JSON.stringify(state)],
        ];
        const kept = new Set(putRecords.map(([key]) => key));
        this.alive(signal);
        try {
          await this.backend.commitSync({
            revision: read.revision,
            syncRevision: read.syncRevision,
            nextRevision: gen,
            put: Object.values(notes).filter((n) => !same(local.get(n.id), n)).map((n) => [n.id, JSON.stringify(n)]),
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
        this.replica = replica;
        this.gen = gen;
        this.rejected = left;
        break;
      }
    } catch (e) {
      if (signal.aborted) return;
      this.fail(e);
      throw e;
    } finally {
      if (this.joining === joining) this.joining = null;
    }
    this.start();
    // The first exchange uploads this device's pages; with a lock, it runs once the lock is granted.
    if (this.held) {
      this.clear();
      await this.run();
    }
  }

  /** Stops, and forgets the connection: every note stays here and every file stays in the cloud. */
  async disconnect(): Promise<void> {
    this.stop();
    await this.running?.catch(() => {});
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
    this.set({ state: 'off', synced: null, unsent: 0, file: undefined, page: undefined });
  }

  // ---- Pace -------------------------------------------------------------------------------------

  private set(change: Partial<SyncStatus>) {
    const next = { ...this.current, ...change };
    if (same(next, this.current)) return;
    this.current = next;
    for (const listener of [...this.listeners]) listener();
  }

  private reset() {
    this.replica = null;
    this.gen = '';
    this.sent = new Set();
    this.rejected = new Set();
    this.damaged = undefined;
    this.synced = null;
    this.snapshot = 0;
    this.relists = 0;
    this.failures = 0;
    this.halt = null;
  }

  private clear() {
    if (this.timer !== undefined) this.clearTimer(this.timer);
    this.timer = undefined;
    this.due = Infinity;
  }

  /** Runs an exchange in `ms`, unless one is due sooner. */
  private kick(ms: number) {
    if (!this.abort || !this.held || this.halt) return;
    const at = this.now() + ms;
    if (this.timer !== undefined && this.due <= at) return;
    this.clear();
    this.due = at;
    this.timer = this.setTimer(() => {
      this.timer = undefined;
      this.due = Infinity;
      void this.run();
    }, ms);
  }

  private run(): Promise<void> {
    if (this.running) {
      this.again = true;
      return this.running;
    }
    const signal = this.abort?.signal;
    if (!signal) return Promise.resolve();
    this.running = (async () => {
      try {
        do {
          this.again = false;
          await this.cycle(signal);
        } while (this.again && !signal.aborted && !this.halt);
      } finally {
        this.running = null;
      }
    })();
    return this.running;
  }

  private backoff(retryAfter?: number) {
    const base = Math.min(MAX_BACKOFF, 2000 * 2 ** Math.min(this.failures++, 12));
    const wait = base * (0.5 + this.random() / 2);
    this.kick(Math.max(wait, (retryAfter ?? 0) * 1000));
  }

  private fail(e: unknown) {
    if (e instanceof UpdateNeeded) {
      this.halt = 'update';
      this.set({ state: 'update' });
    } else if (e instanceof CloudError && e.kind === 'auth') {
      this.halt = 'auth';
      this.set({ state: 'signin' });
    } else {
      const kind = e instanceof CloudError ? e.kind : 'other';
      this.set({ state: kind === 'offline' ? 'offline' : kind === 'full' ? 'full' : 'working' });
      this.backoff(e instanceof CloudError ? e.retryAfter : undefined);
    }
  }

  // ---- One exchange -----------------------------------------------------------------------------

  private alive(signal: AbortSignal) {
    if (signal.aborted) throw abortError();
  }

  private async cycle(signal: AbortSignal) {
    try {
      this.dirty = false;
      const read = await this.backend.readSync();
      this.alive(signal);
      const state = this.bound(read);
      if (!state) return;
      if (!this.replica || this.gen !== state.gen) this.rebuild(read, state);
      if (this.synced === null) this.synced = state.synced;
      const pulled = await this.pull(state, this.replica!, signal);
      this.snapshot = Math.max(this.snapshot, pulled.snapshot);
      const stored = await this.store(pulled, signal);
      this.set({ unsent: stored.outbox.length + this.rejected.size });
      const done = await this.upload(stored, signal);
      this.failures = 0;
      // A damaged packet whose good copy arrived no longer matters.
      const m = this.damaged && PACKET.exec(this.damaged);
      if (m && Number(m[2]) <= (this.replica!.applied()[m[1]] ?? 0)) this.damaged = undefined;
      const page = done.pending.find((id) => this.rejected.has(id));
      const unsent = done.pending.length + done.outbox;
      if (!done.outbox) this.synced = this.now();
      this.set({
        state: this.damaged || page ? 'damaged' : unsent || this.dirty ? 'working' : 'synced',
        file: this.damaged, page, unsent, synced: this.synced,
      });
      const more = done.pending.some((id) => !this.rejected.has(id)) || this.dirty;
      this.kick(more ? this.editDelay : this.interval);
    } catch (e) {
      if (signal.aborted) return;
      this.fail(e);
    }
  }

  /** The state of a notebook connected to this account, or null. */
  private bound(read: SyncRead): State | null {
    const state = readState(read);
    if (!state) {
      this.stop();
      this.reset();
      this.set({ state: 'off', synced: null, unsent: 0, file: undefined, page: undefined });
      return null;
    }
    if (state.account !== this.account) {
      this.halt = 'account';
      this.set({ state: 'account' });
      return null;
    }
    return state;
  }

  private rebuild(read: SyncRead, state: State) {
    const pages = read.records.filter(([key]) => key.startsWith(PAGE)).map(([key, json]) => [key.slice(PAGE.length), JSON.parse(json)]);
    const snapshot = { format: FORMAT, kind: 'snapshot', clock: state.clock, pages } as SyncSnapshot;
    this.replica = Replica.restore({ device: state.device, next: (state.clock[state.device] ?? 0) + 1, snapshot, waiting: state.waiting });
    this.gen = state.gen;
  }

  /** Files whose packets are not applied yet. */
  private unapplied(files: Record<string, string>, replica: Replica): Record<string, string> {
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

  /** Starts the listing over, at most twice in a row. */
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

  /** Reads packet files not applied yet; a damaged one is named and skipped, a gone one dropped. */
  private async readPackets(files: Record<string, string>, skip: Set<string>, into: Map<string, Packet>, signal: AbortSignal) {
    for (const [name, id] of Object.entries(files)) {
      const m = PACKET.exec(name)!;
      if (skip.has(m[1] + '.' + m[2]) || into.has(m[1] + '.' + m[2])) continue;
      const text = await this.read(id, signal);
      const parsed = text === null ? null : parsePacket(text);
      if (parsed?.ok) into.set(m[1] + '.' + m[2], parsed.value);
      else {
        if (parsed?.error === 'newer') throw new UpdateNeeded();
        if (parsed) this.damaged = name;
        delete files[name];
      }
    }
  }

  private async pull(state: State, replica: Replica, signal: AbortSignal): Promise<Pulled> {
    const clock = replica.applied();
    const waiting = replica.waiting();
    const skip = new Set(waiting.map((p) => p.device + '.' + p.seq));
    const got = new Map<string, Packet>();
    const listed: Clock = {};
    let { cursor, snapshot } = state;
    let files = { ...state.files };
    for (;;) {
      const full = cursor === null;
      let feed;
      try {
        feed = await this.drain(cursor, signal);
      } catch (e) {
        if (!(e instanceof CloudError && e.kind === 'cursor') || full || !this.relist()) throw e;
        cursor = null;
        continue;
      }
      if (full) files = {};
      const removed = new Set(feed.removed);
      for (const [name, id] of Object.entries(files)) if (removed.has(id)) delete files[name];
      for (const f of feed.files) {
        const p = PACKET.exec(f.name);
        const s = SNAPSHOT.exec(f.name);
        if (s) snapshot = Math.max(snapshot, Number(s[1]));
        if (!p) continue;
        const seq = Number(p[2]);
        listed[p[1]] = Math.max(listed[p[1]] ?? 0, seq);
        if (seq > (clock[p[1]] ?? 0)) files[f.name] = f.id;
      }
      cursor = feed.cursor;
      await this.readPackets(files, skip, got, signal);
      const missing = hole(clock, [...waiting, ...got.values()]);
      if (!missing && !(full && removed.size)) {
        this.relists = 0;
        return { cursor, files, packets: [...got.values()], listed, snapshot };
      }
      if (!this.relist()) {
        if (missing) this.damaged ??= missing;
        return { cursor, files, packets: [...got.values()], listed, snapshot };
      }
      cursor = null;
    }
  }

  /**
   * Stores pending local edits as a packet, then the pulled packets, in one transaction. A local
   * write in between makes it stale: the replica is rebuilt from the records just read (a local
   * write never changes them) and the attempt repeats on fresh data.
   */
  private async store(pulled: Pulled, signal: AbortSignal): Promise<{ outbox: Array<[string, string]> }> {
    for (let attempt = 1; ; attempt++) {
      const read = await this.backend.readSync();
      this.alive(signal);
      const state = this.bound(read);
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
      const changed = new Set([...mine.delta.put.map((n) => n.id), ...mine.delta.remove, ...theirs.delta.put.map((n) => n.id), ...theirs.delta.remove]);
      const put: Array<[string, string]> = [];
      const remove: string[] = [];
      for (const id of [...changed].sort()) {
        const note = replica.note(id);
        if (note) put.push([id, JSON.stringify(note)]);
        else remove.push(id);
      }
      const putRecords: Array<[string, string]> = [];
      for (const id of new Set([...mine.delta.records, ...theirs.delta.records])) {
        putRecords.push([PAGE + id, JSON.stringify(replica.record(id)!.map(wireVersion))]);
      }
      for (const p of [mine.packet, theirs.packet]) if (p) putRecords.push([outKey(p), encodePacket(p)]);
      // Whatever is listed or was uploaded has arrived.
      const stored = read.records.filter(([key]) => key.startsWith(OUT));
      const arrived = stored.filter(([key]) => {
        const { device, seq } = fromOut(key);
        return this.sent.has(key) || seq <= (pulled.listed[device] ?? 0);
      }).map(([key]) => key);
      const gen = newId();
      const next: State = {
        ...state, device: replica.device, clock: replica.applied(), waiting: replica.waiting(), cursor: pulled.cursor,
        files: this.unapplied(pulled.files, replica), snapshot: pulled.snapshot, gen,
      };
      const clear = read.pending.filter((id) => !mine.rejected.includes(id));
      const quiet = !clear.length && !putRecords.length && !put.length && !remove.length && !arrived.length &&
        same({ ...next, gen: '' }, { ...state, gen: '' });
      const outbox = [...stored.filter(([key]) => !arrived.includes(key)), ...putRecords.filter(([key]) => key.startsWith(OUT))];
      if (quiet) {
        this.rejected = new Set(mine.rejected);
        return { outbox };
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
      this.rejected = new Set(mine.rejected);
      for (const key of arrived) this.sent.delete(key);
      return { outbox };
    }
  }

  /**
   * Uploads stored packets in order and writes a snapshot when enough packets piled up. Then drops
   * what arrived from storage. Returns what is still unsent.
   */
  private async upload(stored: { outbox: Array<[string, string]> }, signal: AbortSignal) {
    const outbox = stored.outbox.map(([key, bytes]) => ({ key, bytes, ...fromOut(key) }))
      .sort((x, y) => (x.device < y.device ? -1 : x.device > y.device ? 1 : x.seq - y.seq));
    const encoder = new TextEncoder();
    for (const { key, bytes, device, seq } of outbox) {
      if (this.sent.has(key)) continue;
      await this.provider.create(packetName(device, seq), encoder.encode(bytes), signal);
      this.alive(signal);
      this.sent.add(key);
    }
    const replica = this.replica!;
    const covers = total(replica.applied());
    let snapshot: number | undefined;
    if (covers - this.snapshot >= this.snapshotEvery && !replica.waiting().length) {
      await this.provider.create(`s.${covers}.${replica.device}.json`, encoder.encode(encodeSnapshot(replica.snapshot())), signal);
      this.alive(signal);
      snapshot = this.snapshot = covers;
    }
    const read = await this.backend.readSync();
    this.alive(signal);
    const state = this.bound(read);
    if (!state) throw abortError();
    const out = read.records.filter(([key]) => key.startsWith(OUT)).map(([key]) => key);
    const done = out.filter((key) => this.sent.has(key));
    if ((done.length || snapshot !== undefined || state.synced === null) && state.gen === this.gen) {
      const gen = newId();
      try {
        await this.backend.commitSync({
          revision: read.revision, syncRevision: read.syncRevision, nextRevision: gen,
          putRecords: [[STATE, JSON.stringify({ ...state, snapshot: Math.max(state.snapshot, snapshot ?? 0), synced: this.now(), gen })]],
          removeRecords: done,
        });
        this.gen = gen;
        for (const key of done) this.sent.delete(key);
      } catch (e) {
        // Typing got in first: the next exchange drops what arrived.
        if (!(e instanceof StaleWrite)) throw e;
      }
    }
    return { pending: read.pending, outbox: out.length - done.length };
  }

  /**
   * Everything a new device needs: the newest snapshot that reads, the packets it does not cover,
   * and the cursor after them.
   */
  private async fetchCloud(signal: AbortSignal): Promise<Cloud> {
    let feed;
    for (let tries = 0; ; tries++) {
      feed = await this.drain(null, signal);
      if (!feed.removed.length || tries >= 2) break;
    }
    const files: Record<string, string> = {};
    const snapshots: Array<[number, CloudFile]> = [];
    for (const f of feed.files) {
      const s = SNAPSHOT.exec(f.name);
      if (s) snapshots.push([Number(s[1]), f]);
      else if (PACKET.test(f.name)) files[f.name] = f.id;
    }
    snapshots.sort(([a], [b]) => b - a);
    let snapshot: SyncSnapshot | null = null;
    for (const [, f] of snapshots) {
      const text = await this.read(f.id, signal);
      if (text === null) continue;
      const parsed = parseSnapshot(text);
      if (parsed.ok) {
        snapshot = parsed.value;
        break;
      }
      if (parsed.error === 'newer') throw new UpdateNeeded();
      this.damaged = f.name;
    }
    const covered = snapshot?.clock ?? {};
    for (const name of Object.keys(files)) {
      const m = PACKET.exec(name)!;
      if (Number(m[2]) <= (covered[m[1]] ?? 0)) delete files[name];
    }
    const got = new Map<string, Packet>();
    await this.readPackets(files, new Set(), got, signal);
    return { snapshot, packets: [...got.values()], cursor: feed.cursor, files, total: snapshots.length ? snapshots[0][0] : 0 };
  }
}

export function createSyncEngine(options: SyncOptions): SyncEngine {
  return new SyncEngine(options);
}
