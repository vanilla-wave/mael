import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Note, Snapshot } from '../src/core';
import { liveDescendants, moveTargets, plural, revealNote, sidebarData, sidebarItems, snippet, trashRoots } from '../src/ui/tree';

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

test('sidebar cache follows selection, expansion, icon, favorites, moves, restore and purge', async () => {
  const { openStoreWith, memoryBackend } = await import('../src/core');
  const store = await openStoreWith(snap([note('a', null, 0), note('b', null, 1), note('c', 'a', 0)]), memoryBackend());
  const data = () => sidebarData(store.getSnapshot());
  const original = data();
  store.update('a', { cover: 'forest' });
  assert.equal(data(), original);
  store.select('c');
  revealNote(store, 'c');
  store.update('c', { icon: 'Кофе', favorite: true });
  assert.deepEqual(rows(store.getSnapshot()), ['header', 'f:c@0', 'header', 't:a@0', 't:c@1', 't:b@0']);
  const both = data().rows.filter(row => row.kind === 'row' && row.id === 'c');
  assert.ok(both.every(row => row.kind === 'row' && row.selected && row.icon === 'Кофе'));
  store.toggle('a');
  assert.deepEqual(rows(store.getSnapshot()), ['header', 'f:c@0', 'header', 't:a@0', 't:b@0']);
  store.move('c', 'b');
  assert.deepEqual(rows(store.getSnapshot()), ['header', 'f:c@0', 'header', 't:a@0', 't:b@0', 't:c@1']);
  store.trash('b');
  assert.equal(data().trashCount, 1);
  assert.deepEqual(rows(store.getSnapshot()), ['header', 't:a@0']);
  store.restore('b');
  assert.equal(data().trashCount, 0);
  assert.ok(rows(store.getSnapshot()).includes('t:c@1'));
  store.trash('b');
  store.purge('b');
  assert.equal(data().trashCount, 0);
  assert.deepEqual(rows(store.getSnapshot()), ['header', 't:a@0']);
  await store.flush();
});

test('a separately deleted branch stays searchable and recoverable when its former parent is purged', async () => {
  const { children, openStoreWith, memoryBackend } = await import('../src/core');
  const { deletionGroup } = await import('../src/core/tree');
  const seed = snap([
    note('project', null, 0), note('album', 'project', 0), note('photo', 'album', 0),
    note('site', 'project', 1), note('other', null, 1),
  ]);
  const backend = memoryBackend();
  const store = await openStoreWith(seed, backend, { now: () => 10 });
  store.trash('album');
  store.trash('project');
  assert.deepEqual(trashRoots(store.getSnapshot()).map(n => n.id), ['project', 'album']);
  assert.deepEqual(deletionGroup(store.getSnapshot(), 'project'), ['project', 'site']);
  store.purge('project');
  assert.deepEqual(trashRoots(store.getSnapshot()).map(n => n.id), ['album']);
  assert.equal(store.getSnapshot().notes.album.parentId, null);
  const { exportArchive, parseArchive } = await import('../src/core/archive');
  assert.ok(parseArchive(exportArchive(store.getSnapshot())).notes.album);
  await store.flush();
  const next = await openStoreWith(seed, backend);
  next.restore('album');
  assert.deepEqual(children(next.getSnapshot(), null).map(n => n.id), ['other', 'album']);
  assert.deepEqual(children(next.getSnapshot(), 'album').map(n => n.id), ['photo']);
  assert.equal(next.getSnapshot().notes.site, undefined);
  await next.flush();
});

test('a coinciding deletion timestamp further down does not cross another group', async () => {
  const { deletionGroup } = await import('../src/core/tree');
  const s = snap([
    note('a', null, 0, { deletedAt: 10 }), note('b', 'a', 0, { deletedAt: 5 }),
    note('c', 'b', 0, { deletedAt: 10 }),
  ]);
  assert.deepEqual(deletionGroup(s, 'a'), ['a']);
  assert.equal(trashRoots(s).length, 3);
});

test('a restored original root keeps its sibling order, also after reload', async () => {
  const { children, openStoreWith, memoryBackend } = await import('../src/core');
  const seed = snap([note('a', null, 0), note('b', null, 1), note('c', null, 2)]);
  const backend = memoryBackend();
  const store = await openStoreWith(seed, backend);
  store.trash('b');
  store.restore('b');
  await store.flush();
  const next = await openStoreWith(seed, backend);
  assert.deepEqual(children(next.getSnapshot(), null).map(n => n.id), ['a', 'b', 'c']);
});

test('drop indicator spans exactly the expanded descendants', () => {
  const seed = snap([
    note('a', null, 0), note('b', null, 1), note('a1', 'a', 0),
    note('x', 'a1', 0), note('a2', 'a', 1), note('hidden', 'a2', 0),
  ], ['a', 'a1']);
  const rows = sidebarItems(seed).filter(item => item.kind === 'row');
  assert.deepEqual(rows.map(row => [row.id, row.span]), [['a', 3], ['a1', 1], ['x', 0], ['a2', 0], ['b', 0]]);
});

test('an untitled shortcut follows the first line without invalidating the tree for later edits', async () => {
  const { openStoreWith, memoryBackend } = await import('../src/core');
  const store = await openStoreWith(snap([note('a', null, 0, { title: '   ', favorite: true })]), memoryBackend());
  const row = () => sidebarItems(store.getSnapshot()).find(item => item.kind === 'row');
  assert.equal(row()?.title, '');
  const first = { id: 'a', type: 'text' as const, text: 'Дела  ' };
  store.update('a', { blocks: [first] });
  assert.equal(row()?.title, 'Дела');
  const before = row();
  store.update('a', { blocks: [first, { id: 'b', type: 'text', text: 'Купить билеты' }] });
  assert.equal(row(), before);
  store.update('a', { blocks: [{ ...first, text: 'Полезные адреса' }] });
  assert.equal(row()?.title, 'Полезные адреса');
  await store.flush();
});
