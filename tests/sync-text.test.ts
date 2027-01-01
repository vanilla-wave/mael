import assert from 'node:assert/strict';
import test from 'node:test';
import type { SyncState, SyncStatus } from '../src/sync/engine';
import { lastSynced, syncWords } from '../src/ui/syncText';

const STATES: SyncState[] = ['off', 'synced', 'working', 'offline', 'signin', 'full', 'account', 'update', 'damaged'];
const status = (state: SyncState, more: Partial<SyncStatus> = {}): SyncStatus => ({ state, synced: null, unsent: 0, ...more });
const title = (id: string) => (id === 'p1' ? 'Планы' : 'Без названия');

test('every status has words, in Russian, without technical terms', () => {
  for (const state of STATES) {
    const words = syncWords(status(state, { file: 'p.device.1.json' }), title);
    assert.ok(words.title.length > 3, state);
    const all = words.title + ' ' + words.detail;
    assert.doesNotMatch(all, /packet|snapshot|token|lock|пакет|снимок|токен|блокировк|p\.device/i, state);
    assert.doesNotMatch(all.replace(/Google|Drive|mael/g, ''), /[A-Za-z]{3,}/, state + ': ' + all);
  }
});

test('only a finished exchange reads as synced', () => {
  for (const state of STATES.filter((s) => s !== 'synced')) {
    assert.doesNotMatch(syncWords(status(state), title).title, /синхронизировано/i, state);
  }
});

test('the sign shows when the person must act, red only when something is wrong', () => {
  const sign = (state: SyncState, more?: Partial<SyncStatus>) => {
    const w = syncWords(status(state, more), title);
    return [w.attention, w.alarm];
  };
  for (const state of ['off', 'synced', 'working', 'offline'] as const) assert.deepEqual(sign(state, { unsent: 3 }), [false, false], state);
  // Signing in again comes after every reload on the web: an ordinary step.
  assert.deepEqual(sign('signin'), [true, false]);
  for (const state of ['full', 'account', 'update'] as const) assert.deepEqual(sign(state), [true, true], state);
  assert.deepEqual(sign('damaged', { file: 'x' }), [true, true]);
  assert.deepEqual(sign('damaged', { page: 'p1' }), [true, true]);
});

test('next steps: signing in again, and the page that cannot be sent by its title', () => {
  assert.equal(syncWords(status('signin'), title).step, 'signin');
  const page = syncWords(status('damaged', { page: 'p1' }), title);
  assert.equal(page.step, 'page');
  assert.match(page.title, /«Планы»/);
  // A page the store does not have: nothing to open, and no title to name.
  const gone = syncWords(status('damaged', { page: 'gone' }), () => null);
  assert.equal(gone.step, 'archive');
  assert.doesNotMatch(gone.detail, /Откройте/);
  const file = syncWords(status('damaged', { file: 'p.device.1.json' }), title);
  assert.equal(file.step, 'archive');
  assert.match(file.detail, /в безопасности, остальное синхронизируется/);
  assert.match(file.detail, /попробует прочитать файл снова/);
  assert.doesNotMatch(file.detail, /подключите снова/);
});

test('working and offline say that changes are unsent, never how many pages: unsent counts packets too', () => {
  assert.match(syncWords(status('working', { unsent: 1 }), title).detail, /Есть неотправленные изменения\./);
  assert.doesNotMatch(syncWords(status('working', { unsent: 3 }), title).detail, /\d/);
  assert.match(syncWords(status('offline', { unsent: 5 }), title).detail, /Есть неотправленные изменения\./);
  assert.equal(syncWords(status('working'), title).detail, '');
});

test('the last full exchange in local time', () => {
  const now = new Date(2027, 0, 15, 18, 30).getTime();
  assert.equal(lastSynced(null, now), 'Полного обмена ещё не было');
  assert.equal(lastSynced(new Date(2027, 0, 15, 9, 5).getTime(), now), 'Последний полный обмен: сегодня в 9:05');
  assert.equal(lastSynced(new Date(2027, 0, 14, 23, 59).getTime(), now), 'Последний полный обмен: вчера в 23:59');
  assert.equal(lastSynced(new Date(2027, 0, 3, 12, 0).getTime(), now), 'Последний полный обмен: 3 января в 12:00');
  assert.equal(lastSynced(new Date(2026, 11, 31, 12, 0).getTime(), now), 'Последний полный обмен: 31 декабря 2026 в 12:00');
});
