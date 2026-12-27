import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Note, Snapshot } from '../src/core';
import { liveDescendants, moveTargets, plural, sidebarItems, snippet, trashRoots } from '../src/ui/tree';

function note(id: string, parentId: string | null, order: number, extra: Partial<Note> = {}): Note {
  return {
    id, parentId, title: id, icon: '', cover: '', blocks: [], favorite: false,
    deletedAt: null, createdAt: order + 1, updatedAt: 1, order, ...extra,
  };
}

function snap(list: Note[], expanded: string[] = [], selectedId: string | null = null): Snapshot {
  return { notes: Object.fromEntries(list.map((n) => [n.id, n])), selectedId, expanded };
}

const rows = (s: Snapshot) => sidebarItems(s).map((i) => (i.kind === 'row' ? `${i.key}@${i.depth}` : i.kind));

test('sidebar shows favorites, then only expanded branches', () => {
  const s = snap(
    [note('a', null, 0, { favorite: true }), note('a1', 'a', 0), note('a1x', 'a1', 0), note('b', null, 1)],
    ['a'],
    'a1',
  );
  assert.deepEqual(rows(s), ['header', 'f:a@0', 'header', 't:a@0', 't:a1@1', 't:b@0']);
  const a1 = sidebarItems(s).find((i) => i.kind === 'row' && i.key === 't:a1');
  assert.ok(a1 && a1.kind === 'row' && a1.selected && a1.hasChildren && !a1.expanded);
});

test('sidebar hides trashed notes and shows an empty state', () => {
  const s = snap([note('a', null, 0, { deletedAt: 5 })]);
  assert.deepEqual(rows(s), ['header', 'empty']);
});

test('sidebar survives a parent cycle', () => {
  const s = snap([note('a', 'b', 0), note('b', 'a', 1)], ['a', 'b']);
  const keys = rows(s).filter((r) => r.startsWith('t:'));
  assert.equal(new Set(keys.map((k) => k.split('@')[0])).size, 2);
});

test('move targets exclude the note and its subtree', () => {
  const s = snap([note('a', null, 0), note('a1', 'a', 0), note('a1x', 'a1', 0), note('b', null, 1)]);
  assert.deepEqual(moveTargets(s, 'a1').map((t) => t.id), ['a', 'b']);
  assert.deepEqual([...liveDescendants(s, 'a')].sort(), ['a1', 'a1x']);
});

test('trash lists each trashed subtree once, newest first', () => {
  const s = snap([
    note('a', null, 0, { deletedAt: 10 }),
    note('a1', 'a', 0, { deletedAt: 10 }),
    note('b', null, 1),
    note('b1', 'b', 0, { deletedAt: 20 }),
  ]);
  assert.deepEqual(trashRoots(s).map((n) => n.id), ['b1', 'a']);
});

test('snippet and plural helpers', () => {
  const n = note('a', null, 0, { blocks: [{ id: 'x', type: 'text', text: 'Купить билеты на поезд до Киото' }] });
  assert.match(snippet(n, 'поезд'), /поезд/);
  assert.equal(snippet(n, 'самолёт'), '');
  assert.deepEqual([1, 2, 5, 11, 21, 23].map((k) => plural(k, 'а', 'б', 'в')), ['а', 'б', 'в', 'в', 'а', 'б']);
});

test('deep trees stay navigable without recursive rendering', () => {
  const notes = Array.from({length: 10_000}, (_,i) => note('n'+i, i ? 'n'+(i-1) : null, i));
  const s = snap(notes, notes.map(n=>n.id));
  assert.equal(sidebarItems(s).length, notes.length + 1);
  assert.equal(moveTargets(s, 'n9000').length, 9000);
});

test('typing leaves the tree intact, edits to its labels invalidate it', async () => {
  const { openStoreWith, memoryBackend } = await import('../src/core');
  const store = await openStoreWith(snap([note('a',null,0)]), memoryBackend());
  const original = sidebarItems(store.getSnapshot());
  store.update('a', {blocks:[{id:'b',type:'text',text:'Текст'}]});
  assert.equal(sidebarItems(store.getSnapshot()),original);
  store.update('a',{title:'Заголовок'});
  assert.notEqual(sidebarItems(store.getSnapshot()),original);
  await store.flush();
});
