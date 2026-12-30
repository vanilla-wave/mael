import { test } from 'node:test';
import assert from 'node:assert/strict';
import { indexedDB } from 'fake-indexeddb';
import { memoryBackend, openStoreWith, type Note, type Snapshot } from '../src/core';
import { exportArchive, parseArchive } from '../src/core/archive';
import { indexedDbBackend } from '../src/core/storage';

const page = (id: string, title: string): Note => ({
  id, title, blocks: [{ id: 'p', type: 'text', text: 'Вчера' }],
  createdAt: 2, updatedAt: 2, cover: '', icon: '', favorite: false,
  parentId: null, order: 0, deletedAt: null,
});
const seed: Snapshot = { notes: { a: page('a','А'), b: page('b', 'Б') }, selectedId: 'a', expanded: [] };
const options = { saveDelay: 60000, retryDelay: 60000 };

test('a delayed edit with an obsolete document baseline is kept separately', async () => {
  const s = await openStoreWith(seed, memoryBackend(), options);
  const base = s.getSnapshot().notes.a;
  s.update('a', { blocks: [{ id:'p',type:'text',text:'Новая версия' }] });
  s.update('a', { blocks: [{ id:'p',type:'text',text:'Другая версия' }] }, base);
  const snap = s.getSnapshot();
  assert.equal(snap.notes.a.blocks[0].text, 'Новая версия');
  const copy = snap.notes[snap.selectedId!];
  assert.equal(copy.conflictOf,'a');
  assert.equal(copy.blocks[0].text, 'Другая версия');
});

for (const same of [false, true]) {
  test('quick close merges interrupted edits exactly once ' + (same ? 'on the same page' : 'on another page'), async t => {
    const localStorage = {
      setItem(key: string, value: string) { Reflect.set(this,key,value); },
      getItem(key: string) { return Reflect.get(this,key) ?? null; },
      removeItem(key: string) { Reflect.deleteProperty(this,key); },
    };
    Object.defineProperty(globalThis,'window',{ value:{localStorage}, configurable:true });
    t.after(() => Reflect.deleteProperty(globalThis,'window'));
    const make = () => indexedDbBackend('journal-' + same, indexedDB);
    const first = await openStoreWith(seed,make(),options);
    await first.flush();
    const otherTab = make();
    const other = await openStoreWith(seed,{ ...otherTab, write:()=>new Promise<void>(()=>{}) },options);
    first.update('a',{ title:'Правка А' });
    await first.flush();
    const id = same ? 'a' : 'b';
    other.update(id,{ title:'Правка Б' });
    void other.flush();
    other.update(id,{ title:'Правка Б!' });
    assert.ok(other.prepareClose());
    otherTab.close();
    const pending = Object.keys(localStorage).find(k=>k.includes(':pending:'))!;
    const json = localStorage.getItem(pending);
    const restored = await openStoreWith(seed,make(),options);
    const snap = restored.getSnapshot();
    assert.equal(snap.notes.a.title,'Правка А');
    const edits = Object.values(snap.notes).filter(n=>n.title==='Правка Б!');
    assert.equal(edits.length,1);
    if (same) assert.equal(edits[0].conflictOf, 'a');
    else assert.equal(edits[0].id,'b');
    assert.equal(localStorage.getItem(pending),null);
    restored.update('b',{ title:'Третья правка' });
    await restored.flush();
    localStorage.setItem(pending,json);
    const next = await openStoreWith(seed,make(),options);
    assert.equal(Object.keys(next.getSnapshot().notes).length,same?3:2);
    assert.equal(next.getSnapshot().notes.b.title,'Третья правка');
  });
}

test('failed recovery keeps saved pages available and distinguishes an unreadable record', async () => {
  const db = memoryBackend({ initialized:true,notes:[['a',JSON.stringify(page('a','Мой архив'))],['b','{']] });
  let failed = true;
  const s = await openStoreWith(seed,{...db,load: async()=>({...await db.load(), recoveryFailed:failed})},options);
  assert.equal(s.storageState(),'recovery');
  assert.equal(s.status(),'error');
  assert.equal(s.getSnapshot().notes.a.title,'Мой архив');
  assert.equal(s.unreadableCount(),1);
  failed = false;
  s.retry();
  await s.flush();
  assert.equal(s.storageState(),'ready');
});

test('archive preserves subtrees, tasks and trash, without replacing existing pages', async () => {
  const store = await openStoreWith(seed, memoryBackend(),options);
  const child = store.create('a');
  store.update(child,{ title:'Задачи',blocks:[{id:'item',type:'todo',text:'Закончить',checked:true,indent:2}]});
  store.trash('b');
  const json = exportArchive(store.getSnapshot());
  const db=memoryBackend();
  const dest = await openStoreWith(seed,db,options);
  dest.update('a',{title:'Не заменять'});
  assert.equal(dest.importArchive(json),3);
  await dest.flush();
  const { notes,selectedId,expanded }=(await openStoreWith(seed,db)).getSnapshot();
  assert.equal(notes.a.title,'Не заменять');
  assert.equal(Object.keys(notes).length,5);
  assert.equal(notes[selectedId!].blocks[0].checked,true);
  assert.equal(notes[selectedId!].blocks[0].indent,2);
  assert.equal(notes[expanded[0]].title,'А');
  assert.equal(notes[selectedId!].parentId, expanded[0]);
  assert.equal(Object.values(notes).filter(n=>n.deletedAt!==null).length,1);
  for (const bad of ['{', '{}',json.replace('"indent":2','"indent":99'),json.replace('"parentId":null','"parentId":"a"'),json.replace('"id":"a"','"id":"__proto__"')]) {
    assert.throws(()=>parseArchive(bad));
    assert.throws(()=>dest.importArchive(bad));
  }
  assert.equal(Object.keys(dest.getSnapshot().notes).length,5);
});
