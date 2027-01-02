import { isId, validBlock, type Note } from '../core';

/** Format written by this version. Readers report anything higher as 'newer' and never apply it. */
export const FORMAT = 1;

/** Per device, the highest sequence number of a packet. */
export type Clock = Record<string, number>;

/**
 * One page in a packet. `base` names the versions of this page the device had when it made the change
 * (per device, the highest sequence number). `fields` are the note keys the change sets; the rest of
 * `note` is what the device saw. A permanent deletion carries no note. A root is the note a page
 * starts from that every device derives alike, an example page or a conflict copy: equal roots are
 * one version, and a root comes before every other version of its page. A copy names in `after` the
 * versions of its original that made it: neither it nor any later change of that page is applied
 * before those (they enter the base of every later change), and merging never reads it.
 */
export type PageChange =
  | { id: string; base: Clock; fields: string[]; note: Note }
  | { id: string; base: Clock; purged: true }
  | { id: string; root: true; note: Note; after?: Clock };

/**
 * Immutable once packaged. A version id is (device, seq); sequence numbers of a device are contiguous from 1.
 * `more`: packets of the same group follow. A group is one commit cut into packets: a device's packets from
 * the one after a packet without `more` up to the next one without it. Readers apply a group whole or not at
 * all; a packet without the flag after one without it is a group of one.
 */
export type Packet = { format: number; kind: 'packet'; device: string; seq: number; more?: true; pages: PageChange[] };

/** A page change together with the packet it came in. A root has no packet of its own: device '' and seq 0. */
export type Version = { device: string; seq: number; base: Clock; fields: string[]; note: Note | null; root?: true; after?: Clock };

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

/** JSON with keys in a fixed order: equal notes read alike whatever order their keys came in. */
export function canonical(x: unknown): string {
  if (Array.isArray(x)) return '[' + x.map(canonical).join(',') + ']';
  if (x && typeof x === 'object') {
    const o = x as Record<string, unknown>;
    return '{' + Object.keys(o).filter((k) => o[k] !== undefined).sort().map((k) => JSON.stringify(k) + ':' + canonical(o[k])).join(',') + '}';
  }
  return JSON.stringify(x);
}

/** A root sets every key of its note. */
export const rootFields = (note: Note) => Object.keys(note).filter((k) => k !== 'id' && k !== 'updatedAt').sort();

type Change = { id: string; base: Clock; fields: string[]; note: Note | null; root?: true; after?: Clock };

function readChange(x: unknown): Change | null {
  if (!record(x) || !isId(x.id)) return null;
  if (x.root === true) {
    const note = readPage(x.note, x.id);
    const after = x.after === undefined ? undefined : readClock(x.after);
    return note && after !== null && x.base === undefined && x.fields === undefined && x.purged === undefined
      ? { id: x.id, base: {}, fields: rootFields(note), note, root: true, ...(after ? { after } : {}) } : null;
  }
  const base = readClock(x.base);
  if (!base || x.root !== undefined) return null;
  if (x.purged === true) return x.note === undefined && x.fields === undefined ? { id: x.id, base, fields: [], note: null } : null;
  const fields = readFields(x.fields);
  const note = readPage(x.note, x.id);
  return fields && note && x.purged === undefined ? { id: x.id, base, fields, note } : null;
}

/** True when a change reads back as itself: nothing leaves a device that a reader would reject. */
export function readable(change: PageChange): boolean {
  return readChange(JSON.parse(JSON.stringify(change))) !== null;
}

/** The page change as it travels. */
function wireChange(c: Change): PageChange {
  if (c.root) return { id: c.id, root: true, note: c.note as Note, ...(c.after ? { after: c.after } : {}) };
  return c.note ? { id: c.id, base: c.base, fields: c.fields, note: c.note } : { id: c.id, base: c.base, purged: true };
}

function version(format: unknown): 'newer' | 'ok' | 'malformed' {
  if (!Number.isSafeInteger(format) || (format as number) < 1) return 'malformed';
  return (format as number) > FORMAT ? 'newer' : 'ok';
}

/** Bytes decoded per step. */
const DECODE_STEP = 1 << 16;

/**
 * UTF-8 as text, a step per 64 KB; null when the bytes are not UTF-8 (a byte order mark stays, as a
 * character). Plain code, the same everywhere: Hermes may have no TextDecoder.
 */
export function* decodingUtf8(bytes: Uint8Array): Generator<void, string | null> {
  const parts: string[] = [];
  // What the encoding allows (RFC 3629): no overlong form, no surrogate, nothing above U+10FFFF.
  const units: number[] = [];
  const n = bytes.length;
  let i = 0;
  let step = DECODE_STEP;
  while (i < n) {
    const b = bytes[i];
    let point: number;
    if (b < 0x80) {
      point = b;
      i += 1;
    } else {
      const more = b >= 0xc2 && b <= 0xdf ? 1 : b >= 0xe0 && b <= 0xef ? 2 : b >= 0xf0 && b <= 0xf4 ? 3 : -1;
      if (more < 0 || i + more >= n) return null;
      // The second byte's range depends on the first; the others are 80..BF.
      const low = b === 0xe0 ? 0xa0 : b === 0xf0 ? 0x90 : 0x80;
      const high = b === 0xed ? 0x9f : b === 0xf4 ? 0x8f : 0xbf;
      const c1 = bytes[i + 1];
      if (c1 < low || c1 > high) return null;
      point = more === 1 ? ((b & 0x1f) << 6) | (c1 & 0x3f) : more === 2 ? ((b & 0x0f) << 12) | ((c1 & 0x3f) << 6) : ((b & 0x07) << 18) | ((c1 & 0x3f) << 12);
      for (let k = 2; k <= more; k++) {
        const c = bytes[i + k];
        if (c < 0x80 || c > 0xbf) return null;
        point |= (c & 0x3f) << (6 * (more - k));
      }
      i += more + 1;
    }
    if (point > 0xffff) units.push(0xd800 + ((point - 0x10000) >> 10), 0xdc00 + ((point - 0x10000) & 0x3ff));
    else units.push(point);
    if (units.length >= 8192) {
      parts.push(String.fromCharCode.apply(null, units));
      units.length = 0;
    }
    if (i >= step) {
      step += DECODE_STEP;
      yield;
    }
  }
  parts.push(String.fromCharCode.apply(null, units));
  return parts.join('');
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
  if (raw.kind !== 'packet' || !isDevice(raw.device) || !isSeq(raw.seq) || !Array.isArray(raw.pages) ||
      (raw.more !== undefined && raw.more !== true)) {
    return { ok: false, error: 'malformed' };
  }
  const pages: PageChange[] = [];
  // A page may get its root and one change in the same packet. Neither can wait for its own packet.
  const ids = new Set<string>();
  const roots = new Set<string>();
  for (const x of raw.pages) {
    const change = readChange(x);
    const seen = change?.root ? roots : ids;
    if (!change || seen.has(change.id) || ((change.root ? change.after : change.base)?.[raw.device] ?? 0) >= raw.seq) {
      return { ok: false, error: 'malformed' };
    }
    seen.add(change.id);
    pages.push(wireChange(change));
  }
  return { ok: true, value: { format: raw.format as number, kind: 'packet', device: raw.device, seq: raw.seq, ...(raw.more ? { more: true as const } : {}), pages } };
}

export function encodePacket(packet: Packet): string {
  return JSON.stringify(packet);
}

/** A version as written. A deletion that names fields is not one, and stays malformed for the reader. */
export function wireVersion(v: Version): unknown {
  if (v.root) return { root: true, note: v.note, ...(v.after ? { after: v.after } : {}) };
  if (v.note !== null || v.fields.length) return v;
  return { device: v.device, seq: v.seq, base: v.base, purged: true };
}

function readVersion(x: unknown, id: string, clock: Clock): Version | null {
  if (record(x) && x.root === true) {
    const change = readChange({ ...x, id });
    if (!change || Object.entries(change.after ?? {}).some(([d, s]) => s > (clock[d] ?? 0))) return null;
    return { device: '', seq: 0, base: {}, fields: change.fields, note: change.note, root: true, ...(change.after ? { after: change.after } : {}) };
  }
  if (!record(x) || !isDevice(x.device) || !isSeq(x.seq) || x.seq > (clock[x.device] ?? 0)) return null;
  const change = readChange({ ...x, id });
  if (!change || (change.base[x.device] ?? 0) >= x.seq) return null;
  for (const [d, s] of Object.entries(change.base)) if (s > (clock[d] ?? 0)) return null;
  return { device: x.device, seq: x.seq, base: change.base, fields: change.fields, note: change.note };
}

export function parseSnapshot(json: string): Parsed<SyncSnapshot> {
  const raw = parseJson(json);
  return readSnapshot(raw);
}

/** Takes every step of work made to be done a few steps at a time, at once, and returns its result. */
export function complete<T>(steps: Generator<unknown, T>): T {
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
  }
}

export function readSnapshot(raw: unknown): Parsed<SyncSnapshot> {
  return complete(readingSnapshot(raw));
}

/** readSnapshot, a step per page. `copy` gives each page entry as it is to be read, a plain copy say. */
export function* readingSnapshot(raw: unknown, copy: (entry: unknown) => unknown = (entry) => entry): Generator<void, Parsed<SyncSnapshot>> {
  if (!record(raw)) return { ok: false, error: 'malformed' };
  const v = version(raw.format);
  if (v !== 'ok') return { ok: false, error: v };
  const clock = readClock(raw.clock);
  if (raw.kind !== 'snapshot' || !clock || !Array.isArray(raw.pages)) return { ok: false, error: 'malformed' };
  const pages: Array<[string, Version[]]> = [];
  const ids = new Set<string>();
  for (const original of raw.pages) {
    yield;
    const entry = copy(original);
    if (!Array.isArray(entry) || entry.length !== 2 || !isId(entry[0]) || ids.has(entry[0]) ||
        !Array.isArray(entry[1]) || !entry[1].length) return { ok: false, error: 'malformed' };
    const id: string = entry[0];
    ids.add(id);
    const versions: Version[] = [];
    const keys = new Set<string>();
    for (const x of entry[1]) {
      const ver = readVersion(x, id, clock);
      const key = ver && (ver.root ? 'root:' + canonical(ver.note) : ver.device + '.' + ver.seq);
      if (!ver || keys.has(key!)) return { ok: false, error: 'malformed' };
      keys.add(key!);
      versions.push(ver);
    }
    // No version can be made on itself: a loop of bases is damage. (Packets cannot form one, since each
    // waits for its bases, so a snapshot accepts whatever applying packets could have produced.)
    const made = versions.filter((x) => !x.root);
    const after = (w: Version, x: Version) => w !== x && (x.base[w.device] ?? 0) >= w.seq;
    const reach = new Map(made.map((x) => [x, new Set(made.filter((w) => after(x, w)))]));
    for (let grown = true; grown;) {
      grown = false;
      for (const set of reach.values()) for (const w of [...set]) for (const y of reach.get(w)!) if (!set.has(y)) grown = !!set.add(y);
    }
    if (made.some((x) => reach.get(x)!.has(x))) return { ok: false, error: 'malformed' };
    pages.push([id, versions]);
  }
  return { ok: true, value: { format: raw.format as number, kind: 'snapshot', clock, pages } };
}

export function encodeSnapshot(snapshot: SyncSnapshot): string {
  return JSON.stringify({ ...snapshot, pages: snapshot.pages.map(([id, vs]) => [id, vs.map(wireVersion)]) });
}
