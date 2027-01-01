// Time limits of cloud requests, alone, on a clock and timers the test drives.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { requestLimits, type RequestLimits } from '../src/sync/limits';

const MINUTE = 60_000;
const LIMITS: RequestLimits = { request: 2 * MINUTE, per10KB: 1000, read: 40 * MINUTE, cutAfter: 5 * MINUTE };
const FILE = 'https://www.googleapis.com/drive/v3/files/abc?alt=media';
const LIST = 'https://www.googleapis.com/drive/v3/files?q=x';

/** A clock and timers that only move when the test says so; timers run on elapsed time, as setTimeout does. */
function fakeClock() {
  let time = 0;
  /** Where the wall clock stands against elapsed time: setting it back moves this, not the timers. */
  let offset = 0;
  let timers: { at: number; run: () => void; id: number }[] = [];
  let ids = 0;
  const clock = {
    now: () => time + offset,
    setTimer: (run: () => void, ms: number) => {
      const id = ++ids;
      timers.push({ at: time + ms, run, id });
      return id;
    },
    clearTimer: (id: unknown) => void (timers = timers.filter((t) => t.id !== id)),
  };
  /** Moves time on by `ms`, running what falls due, and lets promises settle between. */
  async function advance(ms: number) {
    const end = time + ms;
    for (;;) {
      await new Promise((r) => setImmediate(r));
      const due = timers.filter((t) => t.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      time = Math.max(time, due.at);
      timers = timers.filter((t) => t !== due);
      due.run();
    }
    time = end;
    await new Promise((r) => setImmediate(r));
  }
  /** A fetch that answers after `ms` of this clock, or never; it ignores the signal, as a sign-in may. */
  const answering = (ms: number | null, body = 'x') => () => new Promise<Response>((resolve) => {
    if (ms !== null) clock.setTimer(() => resolve(new Response(body)), ms);
  });
  return {
    clock,
    advance,
    answering,
    back(ms: number) {
      offset -= ms;
    },
  };
}

/** What a promise has done so far: 'pending', 'ok', or the kind of its error. */
function watch(p: Promise<unknown>) {
  let state = 'pending';
  p.then(() => (state = 'ok'), (e: { kind?: string; name: string }) => (state = e.kind ?? e.name));
  return () => state;
}

test('a fast read arrives whole', async () => {
  const { clock, advance, answering } = fakeClock();
  const limits = requestLimits(clock, LIMITS);
  const read = limits.send(FILE, {}, answering(1000, 'bytes'));
  await advance(1000);
  assert.equal(new TextDecoder().decode(await (await read).arrayBuffer()), 'bytes');
});

test('a read of 40 minutes plus a minute before it arrives; one that hangs ends at 42 as offline', async () => {
  const { clock, advance, answering } = fakeClock();
  const limits = requestLimits(clock, LIMITS);
  // 24 MB at 10 KB/s, after a minute of waiting for the answer to begin.
  const long = watch(limits.send(FILE, {}, answering(41 * MINUTE)));
  await advance(41 * MINUTE);
  assert.equal(long(), 'ok');
  const hung = watch(limits.send(FILE, {}, answering(null)));
  await advance(42 * MINUTE - 1);
  assert.equal(hung(), 'pending');
  await advance(1);
  assert.equal(hung(), 'offline');
});

test('other requests get 2 minutes plus their upload', async () => {
  const { clock, advance, answering } = fakeClock();
  const limits = requestLimits(clock, LIMITS);
  const list = watch(limits.send(LIST, {}, answering(null)));
  await advance(2 * MINUTE);
  assert.equal(list(), 'offline');
  const upload = watch(limits.send(LIST, { method: 'POST', body: new Uint8Array(100_000) }, answering(null)));
  await advance(2 * MINUTE + 9_000);
  assert.equal(upload(), 'pending');
  await advance(1_000);
  assert.equal(upload(), 'offline');
});

test('a wake at 4 minutes leaves a read alone, one at 6 ends it', async () => {
  const { clock, advance, answering } = fakeClock();
  const limits = requestLimits(clock, LIMITS);
  const read = watch(limits.send(FILE, {}, answering(null)));
  await advance(4 * MINUTE);
  assert.equal(limits.cut(), 0);
  await advance(2 * MINUTE);
  assert.equal(limits.cut(), 1);
  await advance(0);
  assert.equal(read(), 'offline');
});

test('a wake every minute during a 30 minute download ends it once, and the next try gets through', async () => {
  const { clock, advance, answering } = fakeClock();
  const limits = requestLimits(clock, LIMITS);
  const first = watch(limits.send(FILE, {}, answering(30 * MINUTE)));
  let cuts = 0;
  for (let m = 0; m < 6; m++) {
    await advance(MINUTE);
    cuts += limits.cut();
  }
  await advance(0);
  assert.equal(cuts, 1);
  assert.equal(first(), 'offline');
  const second = watch(limits.send(FILE, {}, answering(30 * MINUTE)));
  for (let m = 0; m < 30; m++) {
    await advance(MINUTE);
    cuts += limits.cut();
  }
  assert.equal(cuts, 1);
  assert.equal(second(), 'ok');
  // It arrived after more than the plain wait: still spared the next time. After a quick read it may be
  // ended again.
  const third = watch(limits.send(FILE, {}, answering(MINUTE)));
  await advance(MINUTE);
  assert.equal(third(), 'ok');
  assert.equal(limits.cut(), 0);
  const fourth = watch(limits.send(FILE, {}, answering(MINUTE)));
  await advance(MINUTE);
  assert.equal(fourth(), 'ok');
  const fifth = watch(limits.send(FILE, {}, answering(null)));
  await advance(6 * MINUTE);
  assert.equal(limits.cut(), 1);
  await advance(0);
  assert.equal(fifth(), 'offline');
});

test('a clock set back neither ends a read early nor lets it run past its limit', async () => {
  const { clock, advance, answering, back } = fakeClock();
  const limits = requestLimits(clock, LIMITS);
  const read = watch(limits.send(FILE, {}, answering(null)));
  await advance(10 * MINUTE);
  back(60 * MINUTE);
  assert.equal(limits.cut(), 0, 'it looks young now, so a wake leaves it');
  await advance(32 * MINUTE - 1);
  assert.equal(read(), 'pending');
  await advance(1);
  assert.equal(read(), 'offline');
});

test('the caller aborting is an AbortError, not offline', async () => {
  const { clock, advance, answering } = fakeClock();
  const limits = requestLimits(clock, LIMITS);
  const controller = new AbortController();
  const read = watch(limits.send(FILE, { signal: controller.signal }, answering(null)));
  controller.abort();
  await advance(0);
  assert.equal(read(), 'AbortError');
});

test('a file whose read took longer than the plain wait is spared the next time it is read', async () => {
  const { clock, advance, answering } = fakeClock();
  const limits = requestLimits(clock, LIMITS);
  // A preview reads a 10 minute file, with no wake: it arrives.
  const first = watch(limits.send(FILE, {}, answering(10 * MINUTE)));
  await advance(10 * MINUTE);
  assert.equal(first(), 'ok');
  // The connect reads it again; wakes every minute leave it be.
  const again = watch(limits.send(FILE, {}, answering(10 * MINUTE)));
  let cuts = 0;
  for (let m = 0; m < 10; m++) {
    await advance(MINUTE);
    cuts += limits.cut();
  }
  assert.equal(cuts, 0);
  assert.equal(again(), 'ok');
});

test('two cuts in one turn end a read once', async () => {
  const { clock, advance, answering } = fakeClock();
  const limits = requestLimits(clock, LIMITS);
  void limits.send(FILE, {}, answering(null)).catch(() => {});
  await advance(6 * MINUTE);
  assert.deepEqual([limits.cut(), limits.cut()], [1, 0]);
});
