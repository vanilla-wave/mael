// Example pages whose shipped text changed: installs made with the earlier text meet installs with the
// current one, over real stores, backends and engines.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { memoryBackend, openStoreWith, type Note, type Store } from '../src/core';
import { exportArchive } from '../src/core/archive';
import { earlier, seed } from '../src/seed';
import { SyncEngine } from '../src/sync/engine';
import { memoryProvider, type CloudProvider } from '../src/sync/provider';
import { notes as seedNotes } from './sync-seed';

const OLD = earlier.guide[0];
const NEW = seed.notes.guide;
const OLD_LINE = 'Синхронизации между устройствами пока нет.';

type Device = { name: string; backend: ReturnType<typeof memoryBackend>; store: Store; engine: SyncEngine };

/** An install made at `createdAt`, with the example pages of the current version or of the earlier one. */
async function install(provider: CloudProvider, name: string, version: 'old' | 'new', createdAt: number, guide?: Note['blocks']): Promise<Device> {
  const notes = seedNotes(createdAt);
  if (version === 'old') notes.guide = { ...notes.guide, title: OLD.title, blocks: structuredClone(guide ?? OLD.blocks) };
  const backend = memoryBackend();
  const store = await openStoreWith({ notes, selectedId: null, expanded: [] }, backend, { saveDelay: 1e9 });
  await store.flush();
  const engine = new SyncEngine({
    backend, provider, account: 'google:1', locks: null, random: () => 0.5, quiet: 0,
    now: () => 1e12, setTimer: () => ({}), clearTimer: () => {},
  });
  return { name, backend, store, engine };
}

async function edit(d: Device, run: (store: Store) => void) {
  run(d.store);
  await d.store.flush();
  d.engine.edited();
}

const stored = (d: Device) => Object.fromEntries([...d.backend.data.notes].map(([id, raw]) => [id, JSON.parse(raw as string) as Note]));
const sorted = (x: unknown): unknown => Array.isArray(x) ? x.map(sorted) : x && typeof x === 'object'
  ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, sorted((x as Record<string, unknown>)[k])])) : x;

async function cloudText(provider: CloudProvider): Promise<string> {
  let out = '';
  let cursor: string | null = null;
  for (;;) {
    const page = await provider.changes(cursor);
    for (const f of page.files) out += new TextDecoder().decode(await provider.read(f.id));
    cursor = page.cursor;
    if (!page.more) return out;
  }
}

/** Exchanges until every device holds the same notes and nobody sends anything; returns those notes. */
async function settle(provider: CloudProvider, devices: Device[]): Promise<Record<string, Note>> {
  let before = '';
  for (let round = 0; ; round++) {
    assert.ok(round < 10, 'devices settle');
    for (const d of devices) await d.engine.sync();
    const now = await cloudText(provider);
    if (round && now === before) break;
    before = now;
  }
  const first = stored(devices[0]);
  for (const d of devices) {
    assert.deepEqual(sorted(stored(d)), sorted(first), d.name + ' holds the same notes');
    assert.equal(d.backend.data.pending.size, 0);
    assert.equal(d.engine.status().state, 'synced');
  }
  return first;
}

const sameBlocks = (a: Note['blocks'], b: Note['blocks']) => JSON.stringify(a) === JSON.stringify(b);
const copies = (notes: Record<string, Note>) => Object.keys(notes).filter((id) => id.startsWith('guide~') || notes[id].conflictOf === 'guide');
const text = (n: Note) => ({ title: n.title, blocks: n.blocks });

/** Every order of connecting, one at a time or two at once. */
const orders: Array<{ label: string; plan: Array<Array<'old' | 'new'>> }> = [
  { label: 'old first', plan: [['old'], ['new']] },
  { label: 'new first', plan: [['new'], ['old']] },
  { label: 'old between new ones', plan: [['new'], ['old'], ['new']] },
  { label: 'two old ones, then new', plan: [['old'], ['old'], ['new']] },
  { label: 'old and new at once', plan: [['old', 'new']] },
  { label: 'two old at once, new later', plan: [['old', 'old'], ['new']] },
];

async function connectAll(provider: CloudProvider, plan: Array<Array<'old' | 'new'>>, each?: (d: Device, version: 'old' | 'new') => Promise<void>) {
  const devices: Device[] = [];
  let n = 0;
  for (const group of plan) {
    const made = await Promise.all(group.map((v) => install(provider, v + n++, v, 1000 + n)));
    for (let i = 0; i < made.length; i++) await each?.(made[i], group[i]);
    await Promise.all(made.map((d) => d.engine.connect()));
    devices.push(...made);
    for (const d of devices) await d.engine.sync();
  }
  return devices;
}

for (const { label, plan } of orders) {
  test(`an untouched example page from an earlier version takes the current text (${label})`, async () => {
    const provider = memoryProvider({ pageSize: 50 });
    const devices = await connectAll(provider, plan);
    const notes = await settle(provider, devices);
    assert.deepEqual(copies(notes), [], 'no conflict copy');
    assert.deepEqual(text(notes.guide), text(NEW));
    assert.ok(!(await cloudText(provider)).includes(OLD_LINE), 'the earlier text never travels');
    for (const d of devices) assert.deepEqual(text(d.store.getSnapshot().notes.guide), text(NEW), d.name + ' shows the current text');
  });

  test(`an edited example page is never touched by an earlier or current text (${label})`, async () => {
    for (const editor of ['old', 'new'] as const) {
      const provider = memoryProvider({ pageSize: 50 });
      let mine: ReturnType<typeof text> | null = null;
      const devices = await connectAll(provider, plan, async (d, version) => {
        if (mine || version !== editor) return;
        const blocks = d.store.getSnapshot().notes.guide.blocks.map((b, i) => (i === 0 ? { ...b, text: 'Мои правила' } : b));
        await edit(d, (s) => s.update('guide', { blocks }));
        mine = text(d.store.getSnapshot().notes.guide);
      });
      if (!mine) continue;
      const notes = await settle(provider, devices);
      assert.deepEqual(copies(notes), [], 'no conflict copy, ' + editor + ' edited');
      assert.deepEqual(text(notes.guide), mine, 'the edit stays as made, ' + editor + ' edited');
    }
  });
}

// The guide as each earlier version shipped it, written out here rather than taken from `earlier`, so
// that a version missing there fails.
const V10 = [
  'Эти примеры можно менять и удалять. Новая заметка появляется в конце списка.',
  'Дерево заметок',
  'Откройте меню страницы, чтобы добавить вложенную заметку или перенести всю ветку. Звёздочка добавляет страницу в избранное.',
  'Редактор',
  'В пустой строке наберите /, чтобы выбрать заголовок, список, задачу или цитату.',
  'Поиск',
  'Нажмите Ctrl + K или ⌘ + K на Mac. Поиск учитывает и названия, и текст.',
  'Где мои данные?',
  'Заметки хранятся в этом приложении или браузере на этом устройстве. Удаление приложения или очистка данных сайта может стереть их. Синхронизации между устройствами пока нет.',
];
const V11 = [
  ...V10,
  'Для резервной копии нажмите «Архив заметок» внизу боковой панели и выберите «Сохранить архив». При восстановлении записи добавляются как копии.',
];
const guideOf = (lines: string[]) => lines.map((line, i) => ({ id: 'guide-' + i, type: [1, 3, 5, 7].includes(i) ? 'h2' as const : 'text' as const, text: line }));

/** Connects an install made by that version, never changed since, and a new one, in both orders. */
async function meet(lines: string[], check: (notes: Record<string, Note>, provider: CloudProvider) => Promise<void>) {
  for (const oldFirst of [true, false]) {
    const provider = memoryProvider({ pageSize: 50 });
    const made = (name: string, shipped: boolean, at: number) => install(provider, name, shipped ? 'old' : 'new', at, guideOf(lines));
    const [first, second] = oldFirst ? [await made('old', true, 1), await made('new', false, 2)] : [await made('new', false, 1), await made('old', true, 2)];
    await first.engine.connect();
    await second.engine.connect();
    await check(await settle(provider, [first, second]), provider);
  }
}

test('the guide as 1.1 to 1.3.2 shipped it is untouched and takes the current text, joining first or last', async () => {
  await meet(V11, async (notes, provider) => {
    assert.deepEqual(copies(notes), []);
    assert.deepEqual(text(notes.guide), text(NEW));
    assert.ok(!(await cloudText(provider)).includes(OLD_LINE), 'the earlier text never travels');
  });
});

test('the guide as 1.0 shipped it travels as an ordinary edit: one page, no copy, nothing lost', async () => {
  // It is also what deleting the archive paragraph from the 1.1 guide gives: it can never count as untouched.
  await meet(V10, async (notes) => {
    assert.deepEqual(copies(notes), []);
    assert.deepEqual(notes.guide.blocks.map((b) => b.text), V10);
  });
});

test('no text in `earlier` can be made from another shipped text by deleting blocks or characters', () => {
  // Such a text on a page may be a person's edit; taking the current text would undo it.
  const subsequence = (a: string, b: string) => {
    let i = 0;
    for (const c of b) if (c === a[i]) i++;
    return i === a.length;
  };
  const reachable = (older: Note['blocks'], newer: Note['blocks']) => {
    let j = 0;
    for (const o of older) {
      while (j < newer.length && !(newer[j].type === o.type && subsequence(o.text, newer[j].text))) j++;
      if (j++ >= newer.length) return false;
    }
    return true;
  };
  for (const [id, texts] of Object.entries(earlier)) {
    const all = [...texts, seed.notes[id]];
    for (const t of texts) {
      for (const other of all) {
        if (other === t) continue;
        if (t.title !== other.title) assert.ok(!subsequence(t.title, other.title), id + ': a title reachable by deleting');
        if (!sameBlocks(t.blocks, other.blocks)) assert.ok(!reachable(t.blocks, other.blocks), id + ': a body reachable by deleting');
      }
    }
  }
  // The check catches the 1.0 guide, which is why it is not in `earlier`.
  assert.ok(reachable(guideOf(V10), guideOf(V11)));
});

test('deleting the archive paragraph on a 1.1 install, which gives the 1.0 text, is an edit and stays', async () => {
  for (const oldFirst of [true, false]) {
    const provider = memoryProvider({ pageSize: 50 });
    const fresh = await install(provider, 'new', 'new', 1);
    const old = await install(provider, 'old', 'old', 2);
    const nine = old.store.getSnapshot().notes.guide.blocks.slice(0, 9);
    await edit(old, (s) => s.update('guide', { blocks: nine }));
    for (const d of oldFirst ? [old, fresh] : [fresh, old]) await d.engine.connect();
    const notes = await settle(provider, [fresh, old]);
    assert.deepEqual(copies(notes), []);
    assert.deepEqual(notes.guide.blocks.map((b) => b.text), V10, 'the deletion is not undone');
  }
});

test('edits on a connected device win over an old install that joins between them, with no copy', async () => {
  const provider = memoryProvider({ pageSize: 50 });
  const a = await install(provider, 'a', 'new', 1);
  await a.engine.connect();
  await edit(a, (s) => s.update('guide', { title: 'Моя инструкция' }));
  const old = await install(provider, 'old', 'old', 2);
  await old.engine.connect();
  await edit(a, (s) => s.update('guide', { blocks: [{ id: 'x', type: 'text', text: 'Всё своё' }] }));
  const notes = await settle(provider, [a, old]);
  assert.deepEqual(copies(notes), []);
  assert.deepEqual(text(notes.guide), { title: 'Моя инструкция', blocks: [{ id: 'x', type: 'text', text: 'Всё своё' }] });
});

test('an old install that moved, starred or trashed the example page keeps that and takes the current text', async () => {
  for (const change of ['move', 'favorite', 'trash'] as const) {
    const provider = memoryProvider({ pageSize: 50 });
    const fresh = await install(provider, 'new', 'new', 1);
    await fresh.engine.connect();
    const old = await install(provider, 'old', 'old', 2);
    await edit(old, (s) => change === 'move' ? s.move('guide', 'projects') : change === 'favorite' ? s.update('guide', { favorite: true }) : s.trash('guide'));
    await old.engine.connect();
    const notes = await settle(provider, [fresh, old]);
    assert.deepEqual(copies(notes), [], change);
    assert.deepEqual(text(notes.guide), text(NEW), change);
    if (change === 'move') assert.equal(notes.guide.parentId, 'projects');
    if (change === 'favorite') assert.equal(notes.guide.favorite, true);
    if (change === 'trash') assert.notEqual(notes.guide.deletedAt, null);
  }
});

test('an example page an old install purged stays purged, and one renamed there keeps the rename', async () => {
  const provider = memoryProvider({ pageSize: 50 });
  const fresh = await install(provider, 'new', 'new', 1);
  await fresh.engine.connect();
  const purged = await install(provider, 'purged', 'old', 2);
  await edit(purged, (s) => { s.trash('guide'); s.purge('guide'); });
  await purged.engine.connect();
  let notes = await settle(provider, [fresh, purged]);
  assert.equal(notes.guide, undefined);
  assert.deepEqual(copies(notes), []);

  const provider2 = memoryProvider({ pageSize: 50 });
  const other = await install(provider2, 'new', 'new', 1);
  await other.engine.connect();
  const renamed = await install(provider2, 'renamed', 'old', 2);
  await edit(renamed, (s) => s.update('guide', { title: 'Справка' }));
  await renamed.engine.connect();
  notes = await settle(provider2, [other, renamed]);
  assert.deepEqual(copies(notes), []);
  assert.deepEqual(text(notes.guide), { title: 'Справка', blocks: NEW.blocks }, 'the rename stays, the untouched body takes the current text');
});

test('a rename on an old install and a body edit on a new one both stay, with no copy', async () => {
  const provider = memoryProvider({ pageSize: 50 });
  const fresh = await install(provider, 'new', 'new', 1);
  const body = NEW.blocks.map((b, i) => (i === 0 ? { ...b, text: 'Моя правка' } : b));
  await edit(fresh, (s) => s.update('guide', { blocks: body }));
  await fresh.engine.connect();
  const old = await install(provider, 'old', 'old', 2);
  await edit(old, (s) => s.update('guide', { title: 'Справка' }));
  await old.engine.connect();
  const notes = await settle(provider, [fresh, old]);
  assert.deepEqual(copies(notes), []);
  assert.deepEqual(text(notes.guide), { title: 'Справка', blocks: body });
  assert.ok(!(await cloudText(provider)).includes(OLD_LINE), 'the earlier text never travels');
});

test('example pages restored from an archive are ordinary pages and keep the text they had', async () => {
  const provider = memoryProvider({ pageSize: 50 });
  const old = await install(provider, 'old', 'old', 2);
  const archive = exportArchive({ notes: { guide: old.store.getSnapshot().notes.guide }, selectedId: null, expanded: [] });
  const fresh = await install(provider, 'new', 'new', 1);
  await fresh.engine.connect();
  let added = 0;
  await edit(fresh, (s) => (added = s.importArchive(archive)));
  assert.equal(added, 1);
  const notes = await settle(provider, [fresh]);
  const restored = Object.values(notes).filter((n) => n.id !== 'guide' && n.title === OLD.title);
  assert.equal(restored.length, 1);
  assert.deepEqual(restored[0].blocks.map((b) => b.text), OLD.blocks.map((b) => b.text));
  assert.deepEqual(text(notes.guide), text(NEW));
});

test('the example page says what is true with or without sync', () => {
  const words = NEW.blocks.map((b) => b.text).join(' ');
  assert.ok(!words.includes(OLD_LINE));
  assert.match(words, /Если в настройках пространства есть раздел «Синхронизация»/);
  assert.match(words, /Резервную копию всё равно стоит сохранять/);
  for (const n of Object.values(seed.notes)) assert.ok(!/синхронизац\S* .*(нет|не будет)/i.test(n.blocks.map((b) => b.text).join(' ')), n.id);
});
