import test from 'node:test';
import assert from 'node:assert/strict';
import { IDBFactory } from 'fake-indexeddb';
import { indexedDbBackend } from '../src/core/storage';
import { children, ancestors, openStoreWith } from '../src/core';
import { seed } from '../src/seed';
import { sidebarItems, moveTargets, trashRoots } from '../src/ui/tree';

test('take a trip plan through edits, move, delete, restore and reload', async () => {
  const db = new IDBFactory();
  const open = () => openStoreWith(seed, indexedDbBackend('notebook', db));
  const first = await open();
  const id = first.create('japan');
  first.update(id, { title: 'Сувениры', favorite: true, blocks: [
    {id:'a', type:'todo', text:'Найти бумагу васи', checked:true},
  ] });
  assert(!moveTargets(first.getSnapshot(), 'travel').some(n => n.id === id));
  first.move('japan', id);
  assert.deepEqual(ancestors(first.getSnapshot(), id).map(n => n.id), ['travel','japan']);
  first.move('japan', 'projects', 'album');
  assert.equal(children(first.getSnapshot(), 'projects')[0].id, 'japan');
  first.trash('projects');
  assert.deepEqual(trashRoots(first.getSnapshot()).map(n=>n.id), ['projects']);
  assert(!sidebarItems(first.getSnapshot()).some(n=>n.kind === 'row' && n.id === id));
  await first.flush();

  const second = await open();
  assert.deepEqual(second.search('васи'), []);
  second.restore('projects');
  second.select(id);
  second.toggle('travel');
  await second.flush();

  const final = await open();
  const restored = final.search('сУвениРЫ ВАСИ');
  assert.deepEqual(restored.map(n=>n.id), [id]);
  assert.equal(restored[0].blocks[0].checked, true);
  assert.equal(final.getSnapshot().selectedId, id);
  assert(!final.getSnapshot().expanded.includes('travel'));
  assert.deepEqual(ancestors(final.getSnapshot(), id).map(n=>n.id), ['projects', 'japan']);
  const list = sidebarItems(final.getSnapshot());
  assert(list.some(n=>n.kind === 'row' && n.id===id && n.depth===2 && n.selected));
});

test('permanently clearing sample pages does not bring them back', async () => {
  const db = new IDBFactory();
  const open = () => openStoreWith(seed, indexedDbBackend('notebook', db));
  const store = await open();
  for (const note of children(store.getSnapshot(), null)) {
    store.trash(note.id);
    store.purge(note.id);
  }
  await store.flush();
  const reopened = await open();
  assert.deepEqual(Object.keys(reopened.getSnapshot().notes), []);
  assert.equal(reopened.getSnapshot().selectedId, null);
  const id = reopened.create(null);
  reopened.update(id,{title:'С чистого листа'});
  await reopened.flush();
  const next = await open();
  assert.equal(next.getSnapshot().notes[id].title, 'С чистого листа');
});
