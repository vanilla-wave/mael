import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { memoryBackend, openStoreWith, type Block, type Note, type Snapshot, type Store } from '../src/core';
import {
  Replica, canonical, encodePacket, encodeSnapshot, parsePacket, parseSnapshot, same,
  type Delta, type Packet, type SavedReplica, type SyncSnapshot,
} from '../src/sync/merge';
import { notes as seedNotes } from './sync-seed';

// A seeded random multi-device run: every store action, packets exchanged in random order with
// loss, repeats, damaged copies, late joiners from snapshots and restarts. The copies a batch leaves
// go out like any change. Once everything is exchanged, all devices, a replica fed the whole history
// and one fed a snapshot plus the rest must agree, none of them may make another packet, and every
// text typed and not knowingly overwritten or deleted must be on some page.
// SIM_SEED=<n> replays one run; SIM_FIRST and SIM_RUNS choose a range of seeds; SIM_TAIL steps of a failure are shown.

function random(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    int: (n: number) => Math.floor(next() * n),
    chance: (p: number) => next() < p,
    pick<T>(list: readonly T[]): T | undefined {
      return list.length ? list[Math.floor(next() * list.length)] : undefined;
    },
    shuffle<T>(list: T[]): T[] {
      for (let i = list.length - 1; i > 0; i--) {
        const j = Math.floor(next() * (i + 1));
        [list[i], list[j]] = [list[j], list[i]];
      }
      return list;
    },
  };
}
type Random = ReturnType<typeof random>;

const TEXT = ['title', 'blocks'] as const;
const WORDS = ['дом', 'река', 'план', 'чай', 'лес', 'код', 'море', 'сад'];

/**
 * Packets as they were made, with what the device knew, which text the user actually changed, and which
 * text of a copy the user changed or deleted while its original still showed the same (`copy:field`).
 */
type Sent = { packet: Packet; known: Record<string, number>; typed: Map<string, Set<string>>; safe: Set<string> };

class Device {
  synced: Record<string, Note> = {};
  /** Sync records as the engine would store them, rewritten only when a delta names them. */
  records = new Map<string, string>();
  private constructor(
    readonly name: string,
    public replica: Replica,
    readonly backend: ReturnType<typeof memoryBackend>,
    readonly store: Store,
  ) {}

  static async create(name: string, replica: Replica, now: () => number, createdAt: number): Promise<Device> {
    const seed: Snapshot = { notes: seedNotes(createdAt), selectedId: 'weekly', expanded: [] };
    const backend = memoryBackend();
    const store = await openStoreWith(seed, backend, { saveDelay: 1e9, now });
    await store.flush();
    // Like a first launch, every seeded page is a pending write.
    return new Device(name, replica, backend, store);
  }

  /** A fresh install commits its own pages first, then starts from someone's snapshot. */
  async join(snapshot: SyncSnapshot, cloud: Sent[], seed: Record<string, Note>, log: (s: string) => void) {
    await this.sync(cloud, [], seed, log);
    const own = cloud.filter((s) => s.packet.device === this.name).map((s) => s.packet);
    this.replica = Replica.fromSnapshot(this.name, snapshot);
    const known = this.replica.applied();
    this.send(cloud, this.replica.receive(own).packet, known, new Map(), new Set(), log);
    const notes = this.replica.materialize();
    await this.write({
      put: Object.values(notes),
      remove: Object.keys(this.synced).filter((id) => !notes[id]),
      records: this.replica.snapshot().pages.map(([id]) => id),
    });
  }

  /**
   * Takes in someone's snapshot after committing its own writes, as a device does whose cloud lost
   * packets. The law: the same notes, records, waiting packets and copies as receiving, in one call,
   * every packet the snapshot covers.
   */
  async takeIn(snapshot: SyncSnapshot, cloud: Sent[], seed: Record<string, Note>, log: (s: string) => void) {
    await this.sync(cloud, [], seed, log);
    const twin = Replica.restore(JSON.parse(JSON.stringify(this.replica.save())) as SavedReplica);
    const covered = cloud.map((s) => s.packet).filter((p) => p.seq <= (snapshot.clock[p.device] ?? 0));
    const expected = twin.receive(covered);
    const before = this.replica.applied();
    const made = this.replica.takeIn(snapshot);
    assertSame(canon(this.replica.materialize()), canon(twin.materialize()), `${this.name}: taking in a snapshot gives the notes of its packets`);
    assertSame(records(this.replica), records(twin), `${this.name}: taking in a snapshot gives the records of its packets`);
    assert.deepEqual(this.replica.applied(), twin.applied(), `${this.name}: taking in a snapshot applies what its packets would`);
    assert.equal(waits(this.replica), waits(twin), `${this.name}: the same packets wait`);
    assert.equal(made.packet && canonical(made.packet), expected.packet && canonical(expected.packet), `${this.name}: the same copies`);
    this.send(cloud, made.packet, before, new Map(), new Set(), log);
    await this.write(made.delta);
  }

  /** Commit pending local writes, then receive: the order the engine must keep. */
  async sync(cloud: Sent[], incoming: string[][], seed: Record<string, Note>, log: (s: string) => void) {
    await this.store.flush();
    const local = this.store.getSnapshot().notes;
    const changes: Record<string, Note | null> = {};
    const typed = new Map<string, Set<string>>();
    const safe = new Set<string>();
    for (const id of new Set([...Object.keys(local), ...Object.keys(this.synced)])) {
      if (same(local[id], this.synced[id])) continue;
      changes[id] = local[id] ?? null;
      const shown = this.replica.note(id) ?? seed[id];
      if (local[id]) typed.set(id, new Set(TEXT.filter((g) => !shown || !same(local[id][g], shown[g]))));
      const original = shown?.conflictOf ? this.replica.note(shown.conflictOf) : undefined;
      for (const g of TEXT) if (original && same(original[g], shown![g])) safe.add(`${id}:${g}`);
    }
    const known = this.replica.applied();
    const local_ = local;
    const { packet, delta } = this.replica.commit(changes, seed);
    // Its own change never alters what the device shows, apart from the edit time, a page that stood
    // at the root to break a loop of parents returning once the loop is gone, or the parent of a page
    // shown at the root anyway because its parent is in the trash.
    for (const id of Object.keys(changes)) {
      const shown = this.replica.note(id);
      const local = changes[id];
      // The store's own data may hold a loop (a move under a trashed page, then a restore): where the
      // merge cuts it is its own deterministic choice.
      const looped = (from: string) => {
        const seen = new Set<string>();
        for (let cur: string | null = from; cur !== null && local_[cur]; cur = local_[cur].parentId) {
          if (seen.has(cur)) return true;
          seen.add(cur);
        }
        return false;
      };
      const free = !!local && (local.parentId === null || !!this.replica.note(local.parentId)?.deletedAt || looped(id));
      const parentId = free ? local.parentId : shown?.parentId;
      assert.ok(local ? shown && same({ ...shown, parentId, updatedAt: 0 }, { ...local, updatedAt: 0 }) : !shown,
        `${this.name} keeps its own change of ${id}: ${JSON.stringify(local)} became ${JSON.stringify(shown)}`);
    }
    this.send(cloud, packet, known, typed, safe, log);
    await this.write(delta);
    for (const batch of incoming) {
      const packets: Packet[] = [];
      for (const bytes of batch) {
        const parsed = parsePacket(bytes);
        if (parsed.ok) packets.push(parsed.value);
        else assert.equal(parsed.error, 'malformed');
      }
      const before = this.replica.applied();
      const made = this.replica.receive(packets);
      // The copies a batch leaves behind go out like any change.
      this.send(cloud, made.packet, before, new Map(), new Set(), log);
      await this.write(made.delta);
    }
  }

  private send(cloud: Sent[], packet: Packet | null, known: Record<string, number>, typed: Sent['typed'], safe: Set<string>, log: (s: string) => void) {
    if (!packet) return;
    const parsed = parsePacket(encodePacket(packet));
    assert.ok(parsed.ok, 'own packet must parse');
    cloud.push({ packet: parsed.value, known, typed, safe });
    log(`${this.name} sends ${packet.seq}: ${packet.pages.map((c) => ('purged' in c ? '-' : 'root' in c ? '+' : '') + c.id).join(' ')}`);
  }

  /** Restarts from the stored records alone. */
  restart() {
    const saved = JSON.parse(JSON.stringify(this.replica.save())) as SavedReplica;
    const pages = [...this.records].sort(([a], [b]) => (a < b ? -1 : 1)).map(([id, json]) => [id, JSON.parse(json)]);
    this.replica = Replica.restore({ ...saved, snapshot: { ...saved.snapshot, pages } as SyncSnapshot });
  }

  private async write(delta: Delta) {
    for (const id of delta.records) this.records.set(id, JSON.stringify(this.replica.record(id)));
    if (delta.put.length || delta.remove.length) {
      for (const note of delta.put) this.backend.data.notes.set(note.id, JSON.stringify(note));
      for (const id of delta.remove) this.backend.data.notes.delete(id);
      // Another writer committed: the store reloads, as after a sync transaction.
      (this.backend.data as { revision?: string }).revision = 'sync-' + Math.random();
      assert.ok(await this.store.refreshForBackup(), 'store reloads after sync');
    }
    this.synced = this.store.getSnapshot().notes;
    assertSame(canon(this.synced), canon(this.replica.materialize()), `${this.name}: store matches replica`);
  }
}

const waits = (replica: Replica) => replica.waiting().map(canonical).sort().join('\n');

/** Sync records with keys in a fixed order, keyed by page. */
function records(replica: Replica): string {
  return canon(Object.fromEntries(replica.snapshot().pages.map(([id, versions]) => [id, versions])) as unknown as Record<string, Note>);
}

function canon(notes: Record<string, Note>): string {
  const sort = (x: unknown): unknown =>
    Array.isArray(x) ? x.map(sort)
      : x && typeof x === 'object'
        ? Object.fromEntries(Object.keys(x).filter((k) => (x as Record<string, unknown>)[k] !== undefined).sort()
          .map((k) => [k, sort((x as Record<string, unknown>)[k])]))
        : x;
  return JSON.stringify(sort(notes));
}

function assertSame(a: string, b: string, message: string) {
  if (a !== b) assert.fail(message + '\n' + firstDifference(a, b));
}

function firstDifference(a: string, b: string): string {
  const x = JSON.parse(a) as Record<string, unknown>;
  const y = JSON.parse(b) as Record<string, unknown>;
  for (const id of new Set([...Object.keys(x), ...Object.keys(y)])) {
    if (JSON.stringify(x[id]) !== JSON.stringify(y[id])) return `${id}:\n  ${JSON.stringify(x[id])}\n  ${JSON.stringify(y[id])}`;
  }
  return '';
}

/**
 * `focus`: the device sorts out copies, as a device that is behind on one other device's work might.
 * `hot`: a page everyone else is working on at the moment.
 */
function act(rnd: Random, store: Store, log: (s: string) => void, focus = false, hot?: string) {
  const snap = store.getSnapshot();
  const all = Object.values(snap.notes);
  const live = all.filter((n) => n.deletedAt === null);
  const trashed = all.filter((n) => n.deletedAt !== null);
  // Copies and their originals are edited often, as people do when they sort out a conflict.
  const conflicted = live.filter((n) => focus ? n.conflictOf : n.conflictOf || live.some((c) => c.conflictOf === n.id));
  const busy = !focus && hot ? live.find((n) => n.id === hot) : undefined;
  const note = busy && rnd.chance(0.6) ? busy
    : conflicted.length && rnd.chance(focus ? 0.8 : 0.4) ? rnd.pick(conflicted) : rnd.pick(live);
  const word = () => rnd.pick(WORDS)!;
  const roll = rnd.int(16);
  if (roll === 0 || !note) {
    const parent = rnd.chance(0.5) ? rnd.pick(live)?.id ?? null : null;
    log(`create under ${parent}: ${store.create(parent)}`);
  } else if (roll <= 2) {
    const title = rnd.chance(0.3) ? word() : note.title + ' ' + word();
    log(`title ${note.id} = ${title}`);
    store.update(note.id, { title });
  } else if (roll <= 5) {
    const blocks: Block[] = note.blocks.map((b) => ({ ...b }));
    const kind = rnd.int(5);
    const i = rnd.int(Math.max(1, blocks.length));
    if (kind === 0 || !blocks.length) blocks.splice(i, 0, { id: `b${rnd.int(1e9)}`, type: 'todo', text: word(), checked: false });
    else if (kind === 1) blocks[i] = { ...blocks[i], text: blocks[i].text + ' ' + word() };
    else if (kind === 2) blocks.splice(i, 1);
    else if (kind === 3) blocks.push(...blocks.splice(i, 1));
    else blocks[i] = { ...blocks[i], type: 'todo', checked: !blocks[i].checked };
    log(`blocks ${note.id} (${['insert', 'type', 'remove', 'reorder', 'tick'][kind]} ${i})`);
    store.update(note.id, { blocks });
  } else if (roll === 6) {
    const patch = rnd.pick([{ icon: word() }, { cover: rnd.pick(['', 'forest', 'japan'])! }, { favorite: !note.favorite }])!;
    log(`look ${note.id} ${JSON.stringify(patch)}`);
    store.update(note.id, patch);
  } else if (roll === 7) {
    // An editor that typed on an outdated version forks a local copy.
    log(`stale edit ${note.id}`);
    store.update(note.id, { title: note.title + ' ' + word() }, { title: note.title + '?', blocks: note.blocks });
  } else if (roll <= 9) {
    const parent = rnd.chance(0.3) ? null : rnd.pick(live)?.id ?? null;
    const before = rnd.chance(0.5) ? rnd.pick(live)?.id : undefined;
    log(`move ${note.id} under ${parent} before ${before}`);
    store.move(note.id, parent, before);
  } else if (roll === 10) {
    log(`trash ${note.id}`);
    store.trash(note.id);
  } else if (roll === 11 && trashed.length) {
    const t = rnd.pick(trashed)!;
    log(`restore ${t.id}`);
    store.restore(t.id);
  } else if (roll === 12 && trashed.length) {
    // Copies in the trash are often emptied, on whichever device made them.
    const copies = trashed.filter((n) => n.conflictOf);
    const t = (copies.length && rnd.chance(focus ? 0.8 : 0.4) ? rnd.pick(copies) : rnd.pick(trashed))!;
    log(`purge ${t.id}`);
    store.purge(t.id);
  } else if (roll === 13) {
    const copy = rnd.pick(all.filter((n) => n.conflictOf));
    if (copy) {
      log(`keep both ${copy.id}`);
      store.keepBoth(copy.id);
    }
  } else if (roll === 14 && rnd.chance(0.3)) {
    const id = 'imported';
    const page = { ...note, id, parentId: null, conflictOf: undefined, deletedAt: null, title: 'импорт ' + word() };
    log('import archive');
    store.importArchive(JSON.stringify({ format: 'listy-notebook', version: 1, selectedId: null, expanded: [], notes: [page] }));
  } else {
    if (rnd.chance(0.5)) store.toggle(note.id);
    else store.select(note.id);
  }
}

async function run(seed: number) {
  const rnd = random(seed);
  const history: string[] = [];
  const log = (s: string) => history.push(s);
  let ids = 0;
  let time = 1_000_000;
  const now = () => (time += 1 + rnd.int(3));
  // Not mock.method: the tracker keeps every call of every run, about 2.5 MB a run, until the test ends.
  const randomUUID = Object.getOwnPropertyDescriptor(globalThis.crypto, 'randomUUID');
  globalThis.crypto.randomUUID = () => `p${seed}x${++ids}` as `${string}-${string}-${string}-${string}-${string}`;
  const cloud: Sent[] = [];
  try {
    const canonicalSeed = seedNotes(0);
    const devices: Device[] = [];
    // In half of the runs, one device's packets are held back from one other device for a long stretch
    // while everything else flows, and that device works on copies meanwhile. A fourth device takes
    // part then: a copy made by one device and changed by another can reach the held device first.
    const holding = rnd.chance(0.5);
    for (const name of ['phone', 'laptop', 'tablet', ...(holding ? ['watch'] : [])]) {
      devices.push(await Device.create(name, Replica.create(name), now, now()));
    }
    const snapshots: SyncSnapshot[] = [];
    const steps = 60 + rnd.int(60);
    // Two devices compete on one page; the others, the held one among them, sort out copies.
    const [from, rival, to] = rnd.shuffle(devices.map((d) => d.name));
    const hot = rnd.pick(Object.keys(canonicalSeed).sort())!;
    const start = Math.floor(steps * rnd.next() * 0.3);
    const hold = holding ? { from, to, start, until: start + Math.floor(steps * (0.4 + rnd.next() * 0.3)), since: 0 } : undefined;
    if (hold) log(`${from}'s new packets are held back from ${to} from step ${hold.start} to ${hold.until}; ${from} and ${rival} work on ${hot}`);
    let step = 0;
    const holding_ = () => !!hold && step >= hold.start && step < hold.until;
    const held = (device: Device) => holding_() && device.name === hold!.to;
    const competing = (device: Device) => holding_() && (device.name === from || device.name === rival);
    const deliver = (device: Device, share: number): string[][] => {
      const bytes: string[] = [];
      for (const sent of cloud) {
        if (held(device) && sent.packet.device === hold!.from && sent.packet.seq > hold!.since) continue;
        if (!rnd.chance(share)) continue;
        const text = encodePacket(sent.packet);
        bytes.push(text);
        if (rnd.chance(0.1)) bytes.push(text);
        if (rnd.chance(0.03)) bytes.push(text.slice(0, rnd.int(text.length)));
      }
      rnd.shuffle(bytes);
      const batches: string[][] = [];
      while (bytes.length) batches.push(bytes.splice(0, 1 + rnd.int(4)));
      return batches;
    };
    for (step = 0; step < steps; step++) {
      // What the held device made before the stretch began still flows.
      if (hold && step === hold.start) hold.since = devices.find((d) => d.name === from)!.replica.applied()[from] ?? 0;
      // During the stretch, the devices that sort out copies take most turns.
      const sorting = holding_() ? devices.filter((d) => !competing(d)) : [];
      const device = (sorting.length && rnd.chance(0.6) ? rnd.pick(sorting) : rnd.pick(devices))!;
      const roll = rnd.int(10);
      if (roll < 6) {
        act(rnd, device.store, (s) => log(`${device.name}: ${s}`), holding_() && !competing(device), competing(device) ? hot : undefined);
      } else if (roll < 9) {
        await device.sync(cloud, deliver(device, rnd.next()), canonicalSeed, log);
      } else if (rnd.chance(0.5)) {
        const snapshot = parseSnapshot(encodeSnapshot(device.replica.snapshot()));
        assert.ok(snapshot.ok);
        snapshots.push(snapshot.value);
        log(`${device.name} makes a snapshot`);
        // A device whose cloud lost packets takes in someone's snapshot instead.
        const taker = rnd.pick(devices)!;
        if (rnd.chance(0.5)) {
          const from = rnd.pick(snapshots)!;
          await taker.takeIn(from, cloud, canonicalSeed, log);
          log(`${taker.name} takes in a snapshot of ${JSON.stringify(from.clock)}`);
        }
        if (devices.length < 5 && rnd.chance(0.5)) {
          const from = rnd.pick(snapshots)!;
          const name = `joiner${devices.length}`;
          const joiner = await Device.create(name, Replica.create(name), now, now());
          await joiner.join(from, cloud, canonicalSeed, log);
          devices.push(joiner);
          log(`${name} joins from a snapshot of ${JSON.stringify(from.clock)}`);
        }
      } else {
        const before = canon(device.replica.materialize());
        device.restart();
        assertSame(canon(device.replica.materialize()), before, `${device.name} restarts with the same notes`);
        log(`${device.name} restarts`);
      }
    }
    // Quiescence: everyone commits and gets everything until no new packet appears.
    for (let round = 0; ; round++) {
      assert.ok(round < 20, 'quiescence');
      const count = cloud.length;
      for (const device of devices) await device.sync(cloud, deliver(device, 1), canonicalSeed, log);
      if (cloud.length === count && round > 0 && devices.every((d) => !d.replica.waiting().length)) break;
    }

    const expected = canon(devices[0].replica.materialize());
    for (const device of devices) {
      assertSame(canon(device.store.getSnapshot().notes), expected, `${device.name} shows the same notes`);
      assertSame(records(device.replica), records(devices[0].replica), `${device.name} keeps the same records`);
    }
    const packets = rnd.shuffle(cloud.map((s) => s.packet));
    const whole = Replica.create('history');
    // Nobody makes another packet once everything is exchanged.
    assert.equal(whole.receive(packets).packet, null, 'the full history makes no packet');
    assertSame(canon(whole.materialize()), expected, 'the full history gives the same notes');
    assertSame(records(whole), records(devices[0].replica), 'the full history gives the same records');
    for (const snapshot of snapshots) {
      const late = Replica.fromSnapshot('late', snapshot);
      assert.equal(late.receive(rnd.shuffle([...packets])).packet, null, 'a snapshot plus the rest makes no packet');
      assertSame(canon(late.materialize()), expected, 'a snapshot plus the remaining packets gives the same notes');
      assertSame(records(late), records(devices[0].replica), 'a snapshot plus the remaining packets gives the same records');
    }

    const notes = devices[0].replica.materialize();
    for (const id of Object.keys(notes)) {
      const seen = new Set<string>();
      for (let cur: string | null = id; cur !== null && notes[cur]; cur = notes[cur].parentId) {
        assert.ok(!seen.has(cur), `no cycle through ${id}`);
        seen.add(cur);
      }
    }
    // Every live copy the merge made holds text someone typed, or a page someone restored.
    const typed = { title: new Set<string>(), blocks: new Set<string>() };
    for (const sent of cloud) {
      for (const c of sent.packet.pages) {
        if (!('fields' in c)) continue;
        for (const g of sent.typed.get(c.id) ?? []) typed[g as 'title'].add(JSON.stringify(c.note[g as 'title']));
      }
    }
    for (const copy of Object.values(notes)) {
      if (!copy.conflictOf || !copy.id.startsWith(copy.conflictOf + '~') || copy.deletedAt !== null) continue;
      const key = copy.id.slice(copy.conflictOf.length + 1).replace(/~title$/, '');
      const origin = cloud.find((s) => `${s.packet.device}.${s.packet.seq}` === key)?.packet.pages.find((c) => c.id === copy.conflictOf);
      // A restore, or a change to a page in the trash, states the text it shows without typing it.
      const restored = origin && 'fields' in origin && origin.fields.includes('deletedAt');
      assert.ok(restored || typed.title.has(JSON.stringify(copy.title)) || typed.blocks.has(JSON.stringify(copy.blocks)),
        `${copy.id} holds nobody's text`);
    }
    // Text a user typed stays on a live page, unless someone who had received it later changed that
    // field of the same page, or of one of its copies while the original no longer showed that text,
    // deleted it permanently, or (then it is in the trash) moved it to the trash. Text is content: the
    // same text typed in two versions is excused if one of them is.
    const values = Object.values(notes);
    const live = values.filter((n) => n.deletedAt === null);
    const excused = (sent: Sent, change: Extract<Packet['pages'][number], { fields: string[] }>, g: string, text: unknown) => {
      // Someone saw the text if it had the packet, or a copy of the page that was made with it.
      const copyHad = (id: string) => id.startsWith(change.id + '~') && cloud.some((m) => m.packet.pages.some((c) =>
        c.id === id && 'root' in c && same(c.note[g as 'title'], text)));
      const later = (test: (c: Packet['pages'][number], by: Sent) => boolean) => cloud.some((by) => by !== sent &&
        by.packet.pages.some((c) => (c.id === change.id && (by.known[sent.packet.device] ?? 0) >= sent.packet.seq ||
          copyHad(c.id)) && test(c, by)));
      // A copy's body changed while the original still showed it discarded nothing; its title did
      // (accepted limit: a title lost after its copy was retitled or deleted). So did its body when
      // the original showed it again only because a restore that never saw this edit lost to it,
      // after a deletion this edit never saw (accepted limit).
      const unseen = (by: Sent) => (by.known[sent.packet.device] ?? 0) < sent.packet.seq;
      const restoredAgain = cloud.some((t) => (sent.known[t.packet.device] ?? 0) < t.packet.seq && unseen(t) &&
        t.packet.pages.some((c) => c.id === change.id && ('purged' in c || ('fields' in c && c.note.deletedAt !== null)))) &&
        cloud.some((r) => unseen(r) && r.packet.pages.some((c) => c.id === change.id && 'fields' in c &&
          c.fields.includes('deletedAt') && c.note.deletedAt === null));
      const kept = (c: Packet['pages'][number], by: Sent) => c.id !== change.id && !restoredAgain &&
        (g === 'blocks' || c.id !== `${change.id}~${sent.packet.device}.${sent.packet.seq}`) &&
        by.safe.has(`${c.id}:${g}`);
      if (later((c, by) => !kept(c, by) && ('purged' in c || !!by.typed.get(c.id)?.has(g)))) return true;
      const trashed = change.note.deletedAt !== null || later((c, by) => !kept(c, by) &&
        !('purged' in c) && c.note.deletedAt !== null);
      return trashed && values.some((n) => same(n[g as 'title'], text));
    };
    for (const sent of cloud) {
      for (const change of sent.packet.pages) {
        if (!('fields' in change)) continue;
        for (const g of sent.typed.get(change.id) ?? []) {
          const text = change.note[g as 'title'];
          if (live.some((n) => same(n[g as 'title'], text))) continue;
          const twins = cloud.flatMap((s) => s.packet.pages.filter((c): c is typeof change => c.id === change.id &&
            'fields' in c && same(c.note[g as 'title'], text)).map((c) => [s, c] as const));
          assert.ok(twins.some(([s, c]) => excused(s, c, g, text)),
            `${g} of ${change.id} from ${sent.packet.device}.${sent.packet.seq} was lost`);
        }
      }
    }
  } catch (e) {
    // SIM_DUMP=<file> keeps the packets of a failed run for inspection.
    if (process.env.SIM_DUMP) writeFileSync(process.env.SIM_DUMP, JSON.stringify(cloud));
    const message = e instanceof Error ? e.message : String(e);
    throw new Error(`Simulation failed, replay with SIM_SEED=${seed}\n${message}\nLast steps:\n  ${history.slice(-(Number(process.env.SIM_TAIL) || 40)).join('\n  ')}`, { cause: e });
  } finally {
    if (randomUUID) Object.defineProperty(globalThis.crypto, 'randomUUID', randomUUID);
    else delete (globalThis.crypto as { randomUUID?: unknown }).randomUUID;
  }
}

test('devices converge after random edits, moves, deletions, losses, repeats and snapshots', async () => {
  const runs = Number(process.env.SIM_RUNS ?? 40);
  const first = Number(process.env.SIM_SEED ?? process.env.SIM_FIRST ?? 1);
  for (let seed = first; seed < first + (process.env.SIM_SEED ? 1 : runs); seed++) await run(seed);
});
