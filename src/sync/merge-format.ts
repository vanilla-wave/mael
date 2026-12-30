import { isId, validBlock, type Note } from '../core';

/** Format written by this version. Readers report anything higher as 'newer' and never apply it. */
export const FORMAT = 1;

/** Per device, the highest sequence number of a packet. */
export type Clock = Record<string, number>;

/**
 * One page in a packet. `base` names the versions of this page the device had when it made the change
 * (per device, the highest sequence number). `fields` are the note keys the change sets; the rest of
 * `note` is what the device saw. A permanent deletion carries no note. A change to a conflict copy
 * also names, in `kept`, the text fields the original still showed of the version the copy keeps:
 * changing those on the copy discarded nothing.
 */
export type PageChange =
  | { id: string; base: Clock; fields: string[]; note: Note; kept?: string[] }
  | { id: string; base: Clock; purged: true; kept?: string[] };

/** Immutable once packaged. A version id is (device, seq); sequence numbers of a device are contiguous from 1. */
export type Packet = { format: number; kind: 'packet'; device: string; seq: number; pages: PageChange[] };

/** A page change together with the packet it came in. */
export type Version = { device: string; seq: number; base: Clock; fields: string[]; note: Note | null; kept?: string[] };

/** The merge state that covers exactly the packets up to `clock`, in place of their history. */
export type SyncSnapshot = { format: number; kind: 'snapshot'; clock: Clock; pages: Array<[string, Version[]]> };

export type Parsed<T> = { ok: true; value: T } | { ok: false; error: 'malformed' | 'newer' };

const record = (x: unknown): x is Record<string, unknown> =>
  typeof x === 'object' && x !== null && !Array.isArray(x);

/** Device ids are also used inside derived page ids, so they stay within a small alphabet. */
export function isDevice(x: unknown): x is string {
  return typeof x === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(x) && !Object.hasOwn(Object.prototype, x);
}

const isSeq = (x: unknown): x is number => typeof x === 'number' && Number.isSafeInteger(x) && x >= 1;

function readClock(x: unknown): Clock | null {
  if (!record(x)) return null;
  for (const [device, seq] of Object.entries(x)) if (!isDevice(device) || !isSeq(seq)) return null;
  return x as Clock;
}

/** `id` and `updatedAt` are never merged as fields: the id is the record, the time is derived. */
function readFields(x: unknown): string[] | null {
  if (!Array.isArray(x)) return null;
  const seen = new Set<string>();
  for (const f of x) {
    if (typeof f !== 'string' || !f || f === 'id' || f === 'updatedAt' || Object.hasOwn(Object.prototype, f) || seen.has(f)) return null;
    seen.add(f);
  }
  return x as string[];
}

/** Strict: a page that is not exactly a note is malformed, never repaired or read as missing. Unknown keys stay. */
export function readPage(x: unknown, id: string): Note | null {
  // Keys named like Object.prototype members could never travel as fields, so no note carries one.
  if (!record(x) || x.id !== id || !isId(id) || Object.keys(x).some((k) => Object.hasOwn(Object.prototype, k)) ||
      Object.hasOwn(x, '__proto__')) return null;
  if (x.parentId !== null && (!isId(x.parentId) || x.parentId === id)) return null;
  if (x.conflictOf !== undefined && !isId(x.conflictOf)) return null;
  if (typeof x.title !== 'string' || typeof x.icon !== 'string' || typeof x.cover !== 'string' ||
      typeof x.favorite !== 'boolean' || !Array.isArray(x.blocks)) return null;
  if (![x.createdAt, x.updatedAt, x.order].every(Number.isFinite)) return null;
  if (x.deletedAt !== null && !Number.isFinite(x.deletedAt)) return null;
  const blocks = new Set<string>();
  for (const b of x.blocks) {
    if (!validBlock(b) || blocks.has(b.id)) return null;
    blocks.add(b.id);
  }
  return x as Note;
}

type Change = { id: string; base: Clock; fields: string[]; note: Note | null; kept?: string[] };

function readKept(x: unknown): string[] | null {
  if (!Array.isArray(x) || !x.length) return null;
  return x.every((g, i) => (g === 'title' || g === 'blocks') && x.indexOf(g) === i) ? x as string[] : null;
}

function readChange(x: unknown): Change | null {
  if (!record(x) || !isId(x.id)) return null;
  const base = readClock(x.base);
  const kept = x.kept === undefined ? undefined : readKept(x.kept);
  if (!base || kept === null) return null;
  const extra = kept ? { kept } : {};
  if (x.purged === true) return x.note === undefined && x.fields === undefined ? { id: x.id, base, fields: [], note: null, ...extra } : null;
  const fields = readFields(x.fields);
  const note = readPage(x.note, x.id);
  return fields && note && x.purged === undefined ? { id: x.id, base, fields, note, ...extra } : null;
}

/** True when a change reads back as itself: nothing leaves a device that a reader would reject. */
export function readable(change: PageChange): boolean {
  return readChange(JSON.parse(JSON.stringify(change))) !== null;
}

/** The page change as it travels. */
function wireChange(c: Change): PageChange {
  const extra = c.kept ? { kept: c.kept } : {};
  return c.note ? { id: c.id, base: c.base, fields: c.fields, note: c.note, ...extra } : { id: c.id, base: c.base, purged: true, ...extra };
}

function version(format: unknown): 'newer' | 'ok' | 'malformed' {
  if (!Number.isSafeInteger(format) || (format as number) < 1) return 'malformed';
  return (format as number) > FORMAT ? 'newer' : 'ok';
}

function parseJson(json: string): unknown {
  try {
    return JSON.parse(json);
  } catch {
    return undefined;
  }
}

export function parsePacket(json: string): Parsed<Packet> {
  const raw = parseJson(json);
  if (!record(raw)) return { ok: false, error: 'malformed' };
  const v = version(raw.format);
  if (v !== 'ok') return { ok: false, error: v };
  if (raw.kind !== 'packet' || !isDevice(raw.device) || !isSeq(raw.seq) || !Array.isArray(raw.pages)) {
    return { ok: false, error: 'malformed' };
  }
  const pages: PageChange[] = [];
  const ids = new Set<string>();
  for (const x of raw.pages) {
    const change = readChange(x);
    if (!change || ids.has(change.id) || (change.base[raw.device] ?? 0) >= raw.seq) return { ok: false, error: 'malformed' };
    ids.add(change.id);
    pages.push(wireChange(change));
  }
  return { ok: true, value: { format: raw.format as number, kind: 'packet', device: raw.device, seq: raw.seq, pages } };
}

export function encodePacket(packet: Packet): string {
  return JSON.stringify(packet);
}

/** A version as written. A deletion that names fields is not one, and stays malformed for the reader. */
export function wireVersion(v: Version): unknown {
  if (v.note !== null || v.fields.length) return v;
  return { device: v.device, seq: v.seq, base: v.base, purged: true, ...(v.kept ? { kept: v.kept } : {}) };
}

function readVersion(x: unknown, id: string, clock: Clock): Version | null {
  if (!record(x) || !isDevice(x.device) || !isSeq(x.seq) || x.seq > (clock[x.device] ?? 0)) return null;
  const change = readChange({ ...x, id });
  if (!change || (change.base[x.device] ?? 0) >= x.seq) return null;
  for (const [d, s] of Object.entries(change.base)) if (s > (clock[d] ?? 0)) return null;
  const kept = change.kept ? { kept: change.kept } : {};
  return { device: x.device, seq: x.seq, base: change.base, fields: change.fields, note: change.note, ...kept };
}

export function parseSnapshot(json: string): Parsed<SyncSnapshot> {
  const raw = parseJson(json);
  return readSnapshot(raw);
}

export function readSnapshot(raw: unknown): Parsed<SyncSnapshot> {
  if (!record(raw)) return { ok: false, error: 'malformed' };
  const v = version(raw.format);
  if (v !== 'ok') return { ok: false, error: v };
  const clock = readClock(raw.clock);
  if (raw.kind !== 'snapshot' || !clock || !Array.isArray(raw.pages)) return { ok: false, error: 'malformed' };
  const pages: Array<[string, Version[]]> = [];
  const ids = new Set<string>();
  for (const entry of raw.pages) {
    if (!Array.isArray(entry) || entry.length !== 2 || !isId(entry[0]) || ids.has(entry[0]) ||
        !Array.isArray(entry[1]) || !entry[1].length) return { ok: false, error: 'malformed' };
    const id: string = entry[0];
    ids.add(id);
    const versions: Version[] = [];
    const keys = new Set<string>();
    for (const x of entry[1]) {
      const ver = readVersion(x, id, clock);
      if (!ver || keys.has(ver.device + '.' + ver.seq)) return { ok: false, error: 'malformed' };
      keys.add(ver.device + '.' + ver.seq);
      versions.push(ver);
    }
    // No version can be made on itself: a loop of bases is damage. (Packets cannot form one, since each
    // waits for its bases, so a snapshot accepts whatever applying packets could have produced.)
    const after = (w: Version, v: Version) => w !== v && (v.base[w.device] ?? 0) >= w.seq;
    const reach = new Map(versions.map((v) => [v, new Set(versions.filter((w) => after(v, w)))]));
    for (let grown = true; grown;) {
      grown = false;
      for (const set of reach.values()) for (const w of [...set]) for (const x of reach.get(w)!) if (!set.has(x)) grown = !!set.add(x);
    }
    if (versions.some((v) => reach.get(v)!.has(v))) return { ok: false, error: 'malformed' };
    pages.push([id, versions]);
  }
  return { ok: true, value: { format: raw.format as number, kind: 'snapshot', clock, pages } };
}

export function encodeSnapshot(snapshot: SyncSnapshot): string {
  return JSON.stringify({ ...snapshot, pages: snapshot.pages.map(([id, vs]) => [id, vs.map(wireVersion)]) });
}
