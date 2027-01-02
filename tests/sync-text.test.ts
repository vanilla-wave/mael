import assert from 'node:assert/strict';
import test from 'node:test';
import type { SyncState, SyncStatus } from '../src/sync/engine';
import { lastSynced, syncWords, connectingWords } from '../src/ui/syncText';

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
  assert.match(file.detail, /Остальное синхронизируется, заметки на этом устройстве в безопасности/);
  assert.match(file.detail, /попробует снова/);
  assert.doesNotMatch(file.detail, /подключите снова/);
});

test('working says that changes are unsent, never how many pages: unsent counts packets too', () => {
  const after = { synced: 1 };
  assert.match(syncWords(status('working', { ...after, unsent: 1 }), title).detail, /Ещё не все изменения отправлены в Google Drive\./);
  assert.doesNotMatch(syncWords(status('working', { ...after, unsent: 3 }), title).detail, /\d/);
  assert.match(syncWords(status('offline', { ...after, unsent: 5 }), title).detail, /^Есть неотправленные изменения\./);
  assert.doesNotMatch(syncWords(status('offline', { ...after, unsent: 5 }), title).detail, /\d/);
  assert.doesNotMatch(syncWords(status('offline', after), title).detail, /неотправленные/);
  assert.equal(syncWords(status('working', after), title).detail, '');
});

test('the first exchange has words of its own: it may take long, and nothing needs to wait for it', () => {
  const first = syncWords(status('working', { unsent: 40 }), title);
  assert.equal(first.title, 'Первая синхронизация…');
  assert.match(first.detail, /может занять время/);
  assert.match(first.detail, /отправленные заметки останутся в Google Drive/);
  // A closed tab forgets the sign-in; the apps go on when opened again, some after signing in again.
  assert.match(first.detail, /Когда вы снова откроете mael, синхронизация продолжится\. Возможно, потребуется снова войти в Google\./);
  assert.match(syncWords(status('working', { unsent: 40 }), title, 'browser').detail, /Если закрыть вкладку[^.]*\. Остальные отправятся, когда вы снова войдёте в Google\./);
  assert.doesNotMatch(first.detail, /\d/);
  assert.equal(syncWords(status('working', { synced: 1, unsent: 40 }), title).title, 'Идёт синхронизация…');
  // Nothing stored to send yet: no promise about what stays sent.
  assert.deepEqual([syncWords(status('working'), title).title, syncWords(status('working'), title).detail], ['Идёт синхронизация…', '']);
});

test('while connecting, before the connection is stored: closing the tab or the app leaves nothing connected', () => {
  const tab = connectingWords('browser');
  assert.equal(tab.title, 'Подключение…');
  assert.match(tab.detail, /оставьте вкладку открытой\. Если закрыть её сейчас, подключение может прерваться\./);
  assert.match(connectingWords('app').detail, /оставьте mael открытым\. Если закрыть его сейчас, подключение может прерваться\./);
  assert.match(tab.detail, /Заметки на этом устройстве останутся\./);
  assert.equal(tab.retry, false);
  assert.equal(tab.attention, false);
});

test('syncing now is offered only where it can help; another account leads to disconnecting', () => {
  for (const state of ['signin', 'account', 'update', 'off'] as const) assert.equal(syncWords(status(state), title).retry, false, state);
  for (const state of ['synced', 'working', 'offline', 'full', 'damaged'] as const) assert.equal(syncWords(status(state, { file: 'x' }), title).retry, true, state);
  assert.equal(syncWords(status('account'), title).step, 'disconnect');
});

test('the last full exchange in local time; nothing before the first', () => {
  const now = new Date(2027, 0, 15, 18, 30).getTime();
  assert.equal(lastSynced(null, now), '');
  assert.equal(lastSynced(new Date(2027, 0, 15, 9, 5).getTime(), now), 'Последняя синхронизация — сегодня в\u00a09:05');
  assert.equal(lastSynced(new Date(2027, 0, 14, 23, 59).getTime(), now), 'Последняя синхронизация — вчера в\u00a023:59');
  assert.equal(lastSynced(new Date(2027, 0, 3, 12, 0).getTime(), now), 'Последняя синхронизация — 3 января в\u00a012:00');
  assert.equal(lastSynced(new Date(2026, 11, 31, 12, 0).getTime(), now), 'Последняя синхронизация — 31 декабря 2026 в\u00a012:00');
});
