// Where an installation runs: the phone's marker in its cache, the desktop's hash of the computer and user.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { markedPlace, type MarkerFile } from '../src/sync/place';

const { placeOf, placeWithin, marker, cacheDir } = createRequire(import.meta.url)('../desktop/place.cjs') as {
  placeOf: (facts?: Record<string, string>) => Promise<string | null>;
  placeWithin: (ms: number, profile: string) => Promise<string | null>;
  marker: (dir: string) => Promise<string>;
  cacheDir: (home: string, platform?: string, env?: Record<string, string>) => string;
};

function file(text?: string, broken = false): MarkerFile & { text?: string } {
  const f = {
    text,
    get exists() {
      return f.text !== undefined;
    },
    textSync: () => f.text!,
    create: () => {
      if (broken) throw new Error('No space left');
      f.text = '';
    },
    write: (t: string) => void (f.text = t),
  };
  return f;
}

test('the phone: the same marker on every start, a new one where the cache lost it, one for the run when it cannot be kept', () => {
  const kept = file();
  const place = markedPlace(() => kept, () => 'first');
  assert.equal(place, 'first');
  assert.equal(markedPlace(() => kept, () => 'second'), 'first', 'read back on the next start');
  assert.equal(markedPlace(() => file(''), () => 'third'), 'third', 'an empty marker is none');
  let written = '';
  const unreadable: MarkerFile = { exists: true, textSync: () => { throw new Error('Not UTF-8'); }, create: () => {}, write: (t) => void (written = t) };
  assert.equal(markedPlace(() => unreadable, () => 'again'), 'again', 'an unreadable marker is replaced');
  assert.equal(written, 'again');
  // A marker that cannot be kept gives a place of this run alone: never none, so a copy never writes as the original.
  assert.equal(markedPlace(() => file(undefined, true), () => 'fourth'), 'fourth');
  assert.equal(markedPlace(() => { throw new Error('No cache directory'); }, () => 'fifth'), 'fifth');
});

test('the desktop: the same hash for the same computer, user and marker; another when any of them changes, none without a computer id', async () => {
  const facts = { machine: '4c4c4544-0042', home: '/home/anna', arch: 'x64', mark: 'm1' };
  const here = await placeOf(facts);
  assert.match(here!, /^[0-9a-f]{32}$/);
  assert.equal(await placeOf({ ...facts }), here);
  assert.notEqual(await placeOf({ ...facts, machine: '4c4c4544-0043' }), here, 'another computer');
  assert.notEqual(await placeOf({ ...facts, home: '/home/boris' }), here, 'another user');
  // A backup restored on this computer brings no marker: the cache folder is not in it.
  assert.notEqual(await placeOf({ ...facts, mark: 'm2' }), here, 'restored here');
  // Without the computer's id nothing is known: no guess two computers could share.
  assert.equal(await placeOf({ ...facts, machine: '' }), null);
  // Without a marker the computer still counts: a copy to another computer is another place.
  assert.match((await placeOf({ ...facts, mark: '' }))!, /^[0-9a-f]{32}$/);
  assert.notEqual(await placeOf({ ...facts, mark: '' }), await placeOf({ ...facts, machine: '4c4c4544-0043', mark: '' }));
});

test('the desktop marker: kept in the cache folder, made where it is missing, empty where it cannot be kept', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mael-place-'));
  const first = await marker(join(dir, 'mael'));
  assert.ok(first);
  assert.equal(await marker(join(dir, 'mael')), first);
  await rm(join(dir, 'mael'), { recursive: true });
  assert.notEqual(await marker(join(dir, 'mael')), first, 'a new one after the folder went');
  await writeFile(join(dir, 'file'), '');
  assert.equal(await marker(join(dir, 'file', 'mael')), '', 'cannot be kept');
  assert.equal(cacheDir('/Users/anna', 'darwin'), join('/Users/anna', 'Library', 'Caches', 'mael'));
  assert.equal(cacheDir('/home/anna', 'linux', {}), join('/home/anna', '.cache', 'mael'));
  await rm(dir, { recursive: true });
});

test('the desktop on this computer: one place per profile folder, the same on the next launch', { skip: process.platform !== 'linux' }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mael-cache-'));
  const before = process.env.XDG_CACHE_HOME;
  process.env.XDG_CACHE_HOME = dir;
  try {
    const one = await placeWithin(3000, '/home/anna/.config/Listy');
    if (one === null) return; // No machine id here: unknown, as tested above.
    assert.equal(await placeWithin(3000, '/home/anna/.config/Listy'), one);
    assert.notEqual(await placeWithin(3000, '/home/anna/other/Listy'), one, 'a profile copied to another folder');
  } finally {
    if (before === undefined) delete process.env.XDG_CACHE_HOME;
    else process.env.XDG_CACHE_HOME = before;
    await rm(dir, { recursive: true });
  }
});

test('the desktop marker: a pipe where the marker belongs is no marker and does not hold the launch', { skip: process.platform === 'win32' }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mael-pipe-'));
  execFileSync('mkfifo', [join(dir, 'place')]);
  assert.equal(await marker(dir), '');
  await rm(dir, { recursive: true });
});
