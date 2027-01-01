// Where an installation runs: the phone's marker in its cache, the desktop's hash of the computer and user.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { markedPlace, type MarkerFile } from '../src/sync/place';

const { placeOf } = createRequire(import.meta.url)('../desktop/place.cjs') as { placeOf: (facts?: Record<string, string>) => string };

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

test('the phone: the same marker on every start, a new one where the cache lost it, null when it cannot be kept', () => {
  const kept = file();
  const place = markedPlace(kept, () => 'first');
  assert.equal(place, 'first');
  assert.equal(markedPlace(kept, () => 'second'), 'first', 'read back on the next start');
  assert.equal(markedPlace(file(''), () => 'third'), 'third', 'an empty marker is none');
  assert.equal(markedPlace(file(undefined, true), () => 'fourth'), null);
});

test('the desktop: the same hash for the same computer and user, another for either changed, nothing readable in it', () => {
  const facts = { machine: '4c4c4544-0042', home: '/home/anna', arch: 'x64', cpu: 'Intel' };
  const here = placeOf(facts);
  assert.match(here, /^[0-9a-f]{32}$/);
  assert.equal(placeOf({ ...facts }), here);
  assert.notEqual(placeOf({ ...facts, machine: '4c4c4544-0043' }), here, 'another computer');
  assert.notEqual(placeOf({ ...facts, home: '/home/boris' }), here, 'another user');
  // The processor counts only when the system gives no machine id.
  assert.equal(placeOf({ ...facts, cpu: 'AMD' }), here);
  assert.notEqual(placeOf({ ...facts, machine: '', cpu: 'AMD' }), placeOf({ ...facts, machine: '' }));
  assert.equal(placeOf(), placeOf(), 'this computer, twice');
});
