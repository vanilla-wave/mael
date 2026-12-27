import { test } from 'node:test';
import assert from 'node:assert/strict';
import { memoryBackend, openStoreWith, type Note } from '../src/core';
import { bodyHit, firstLine, shorterQuery } from '../src/core/search';
import { snippet } from '../src/ui/tree';

function note(id: string, title: string, texts: string[] = [], parentId: string | null = null): Note {
  return {
    id, parentId, title, createdAt: 0, updatedAt: 0, order: 0, deletedAt: null,
    favorite: false, icon: '', cover: '',
    blocks: texts.map((text, i) => ({ type: 'text', id: id + i, text })),
  };
}

function notebook(list: Note[]) {
  return openStoreWith({
    notes: Object.fromEntries(list.map((n) => [n.id, n])), selectedId: list[0]?.id ?? null, expanded: [],
  }, memoryBackend());
}

test('the excerpt and editor location agree on ё, Unicode and original whitespace', () => {
  const n = note('roll', 'Камера', ['Это черновик', '  İ 📷  Купить плёнку в субботу.']);
  const hit = bodyHit(n, 'ПЛЕНКУ');
  assert.equal(hit?.blockId, 'roll1');
  assert.equal(n.blocks[1].text.slice(hit?.start, hit?.end), 'плёнку');
  assert.equal(snippet(n, 'пленку'), 'İ 📷 Купить плёнку в субботу.');
  assert.deepEqual(hit, bodyHit(n, 'Камера плёнку'));
  assert.equal(bodyHit(n, 'Камера'), undefined);
});

test('prefer the complete phrase to an earlier isolated term', () => {
  const n = note('n', 'Дневник', ['Вчера первый снег', 'Сегодня первый поезд на восток']);
  const hit = bodyHit(n, 'первый поезд');
  assert.equal(hit?.blockId, 'n1');
  assert.equal(n.blocks[1].text.slice(hit?.start, hit?.end), 'первый поезд');
});

test('branch names qualify page hits without flooding a search with all descendants', async () => {
  const store = await notebook([
    note('projects', 'Проекты'), note('a', 'Автобусы', [], 'projects'), note('b', 'Самолёты', [], 'projects'),
    note('a1', 'Апрель', ['заказать билеты'], 'a'), note('b1', 'Апрель', ['заказать билеты'], 'b'),
    note('x', 'Апрель Самолёты'),
  ]);
  const ids = (q: string) => store.search(q).map((n) => n.id);
  assert.deepEqual(ids('Апрель самолеты'), ['x', 'b1']);
  assert.deepEqual(ids('самолёты'), ['b', 'x']);
  assert.deepEqual(ids('Проекты автобусы билеты'), ['a1']);
  assert.deepEqual(ids('Проекты'), ['projects']);
  store.move('a1', 'b');
  assert.deepEqual(ids('Проекты автобусы билеты'), []);
  await store.flush();
});

test('untitled entries are findable by their placeholder and preview while retaining an empty title', async () => {
  const n = note('n', ' ', ['', '   ', ' Первый черновик\nВторой абзац']);
  const store = await notebook([n]);
  assert.equal(firstLine(n), 'Первый черновик');
  assert.equal(store.search('без названия')[0]?.id, 'n');
  assert.equal(store.search('черновик')[0]?.id, 'n');
  assert.equal(store.getSnapshot().notes.n.title, ' ');
  await store.flush();
});

test('Russian endings produce an optional shorter query without reducing short terms', () => {
  assert.equal(shorterQuery('билетами'), 'билет');
  assert.equal(shorterQuery('Япония картами'), 'Япони карт');
  assert.equal(shorterQuery('дом'), '');
  assert.equal(shorterQuery('archive 2026'), '');
});
