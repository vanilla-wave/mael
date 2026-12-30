// Storage of the built web app in Chromium, with isolated profiles, never the owner's data.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { after, before, test } from 'node:test';
import { chromium } from 'playwright';
import { webServer } from '../scripts/serve.mjs';

let browser, server, base;
before(async () => {
  server = webServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  base = 'http://127.0.0.1:' + server.address().port;
  browser = await chromium.launch();
});
after(async () => {
  await browser?.close();
  server?.close();
});

async function profile(t) {
  // No service worker: every tab runs this build, and the test controls when it loads.
  const context = await browser.newContext({ locale: 'ru-RU', serviceWorkers: 'block', viewport: { width: 1280, height: 850 } });
  context.setDefaultTimeout(8000);
  const errors = [];
  context.on('page', (page) => page.on('pageerror', (e) => errors.push(e.message)));
  t.after(async () => {
    await context.close();
    assert.deepEqual(errors, []);
  });
  const open = async () => {
    const page = await context.newPage();
    await page.goto(base);
    await page.getByText('Сохранено', { exact: true }).waitFor();
    return page;
  };
  return { context, open };
}

// Reads the database the way a test can: by name, at its current version.
function inspect(page) {
  return page.evaluate(async () => {
    const db = await new Promise((resolve, reject) => {
      const req = indexedDB.open('listy');
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    const all = (name) => new Promise((resolve) => {
      const tx = db.transaction(name);
      const keys = tx.objectStore(name).getAllKeys();
      const values = tx.objectStore(name).getAll();
      tx.oncomplete = () => resolve(keys.result.map((key, i) => [key, values.result[i]]));
    });
    const result = { version: db.version, notes: await all('notes'), pending: (await all('pending')).map(([id]) => id).sort() };
    db.close();
    return result;
  });
}

// Plays the sync engine from another tab: one transaction over notes, marks and revisions, then
// the same broadcast the backend sends. Marks are cleared first, as the engine does after sending.
function engineCommit(page, titles) {
  return page.evaluate(async (titles) => {
    const db = await new Promise((resolve, reject) => {
      const req = indexedDB.open('listy');
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    const tx = db.transaction(['notes', 'meta', 'pending'], 'readwrite');
    const notes = tx.objectStore('notes');
    const all = notes.getAll();
    const revision = crypto.randomUUID();
    all.onsuccess = () => {
      for (const raw of all.result) {
        const note = JSON.parse(raw);
        if (Object.hasOwn(titles, note.title)) notes.put(JSON.stringify({ ...note, title: titles[note.title] }), note.id);
      }
      tx.objectStore('pending').clear();
      tx.objectStore('meta').put(revision, 'revision');
      tx.objectStore('meta').put(revision, 'syncRevision');
    };
    await new Promise((resolve, reject) => {
      tx.oncomplete = resolve;
      tx.onabort = () => reject(tx.error);
    });
    db.close();
    const channel = new BroadcastChannel('listy:sync');
    channel.postMessage(revision);
    channel.close();
  }, titles);
}

test('a version 1 notebook opens with every record kept and marked for a later connection', async (t) => {
  const { context, open } = await profile(t);
  const blank = await context.newPage();
  // Same origin, without starting the app.
  await blank.goto(base + '/no-app-here');
  await blank.evaluate(async () => {
    const db = await new Promise((resolve, reject) => {
      const req = indexedDB.open('listy', 1);
      // Exactly what version 1 creates and writes.
      req.onupgradeneeded = () => {
        req.result.createObjectStore('notes');
        req.result.createObjectStore('meta');
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    const tx = db.transaction(['notes', 'meta'], 'readwrite');
    const page = { id: 'old', parentId: null, title: 'Заметка из версии 1', icon: '', cover: '', favorite: false,
      blocks: [{ id: 'b', type: 'text', text: 'Сохранить при обновлении' }], deletedAt: null, createdAt: 1, updatedAt: 1, order: 0 };
    tx.objectStore('notes').put(JSON.stringify(page), 'old');
    tx.objectStore('notes').put('{', 'broken');
    tx.objectStore('meta').put('r1', 'revision');
    tx.objectStore('meta').put(true, 'initialized');
    tx.objectStore('meta').put(JSON.stringify({ selectedId: 'old', expanded: [] }), 'ui');
    await new Promise((resolve) => (tx.oncomplete = resolve));
    db.close();
  });
  const page = await open();
  assert.equal(await page.getByRole('textbox', { name: 'Название' }).inputValue(), 'Заметка из версии 1');
  const db = await inspect(page);
  assert.equal(db.version, 2);
  assert.deepEqual(db.pending, ['broken', 'old']);
  assert.deepEqual(db.notes.find(([id]) => id === 'broken'), ['broken', '{']);
});

test('a sync commit in another tab reaches the open editor without remounting it or losing typed text', async (t) => {
  const { open } = await profile(t);
  const page = await open();
  const title = page.getByRole('textbox', { name: 'Название' });
  const opened = await title.inputValue();
  const body = page.getByRole('textbox').nth(1);
  await body.click();
  await body.press('End');
  await page.keyboard.type(' черновик');
  await page.getByText('Сохранено', { exact: true }).waitFor();
  const typed = await body.inputValue();
  await title.evaluate((el) => (el.probe = true));
  await body.evaluate((el) => (el.probe = true));

  const other = await open();
  await engineCommit(other, { Дневник: 'Дневник из облака' });
  await page.getByRole('button', { name: 'Дневник из облака', exact: true }).waitFor();
  assert.ok(await body.evaluate((el) => el.probe && document.activeElement === el), 'same focused field');
  assert.equal(await body.inputValue(), typed);

  // The open page itself changes: its fields update in place and keep the caret.
  await engineCommit(other, { [opened]: opened + ' (облако)' });
  await page.waitForFunction((expected) => document.querySelector('[aria-label="Название"]')?.value === expected, opened + ' (облако)');
  assert.ok(await title.evaluate((el) => el.probe));
  assert.ok(await body.evaluate((el) => el.probe && document.activeElement === el));
  assert.equal(await body.inputValue(), typed);
  await page.keyboard.type('!');
  await page.getByText('Сохранено', { exact: true }).waitFor();
  assert.equal(await body.inputValue(), typed + '!');
  const db = await inspect(page);
  const [id] = db.notes.find(([, raw]) => raw.includes(opened + ' (облако)'));
  assert.deepEqual(db.pending, [id], 'only the local edit after the commit is pending');
});

test('a tab closed in the middle of a write leaves its edit saved and marked', async (t) => {
  const { open } = await profile(t);
  const page = await open();
  const title = page.getByRole('textbox', { name: 'Название' });
  await title.fill('Закрыта на полуслове');
  page.on('dialog', (dialog) => dialog.accept());
  await page.close({ runBeforeUnload: true });
  const next = await open();
  assert.equal(await next.getByRole('textbox', { name: 'Название' }).inputValue(), 'Закрыта на полуслове');
  const db = await inspect(next);
  const [id] = db.notes.find(([, raw]) => raw.includes('Закрыта на полуслове'));
  assert.ok(db.pending.includes(id));
});

// In a tab that sets window.failWrites, every IndexedDB write transaction aborts: its edits stay unsaved
// and its close journal stays in localStorage while the tab is open.
const failWrites = () => {
  for (const method of ['put', 'delete']) {
    const original = IDBObjectStore.prototype[method];
    IDBObjectStore.prototype[method] = function (...args) {
      if (!window.failWrites) return original.apply(this, args);
      try {
        this.transaction.abort();
      } catch {
        // Already aborted by an earlier call in the same transaction.
      }
      return {};
    };
  }
};

const journals = (page) => page.evaluate(() => Object.keys(localStorage).filter((key) => key.startsWith('listy:pending:')));

test('the draft of a tab that is still open becomes one conflict copy, not two', async (t) => {
  const { context, open } = await profile(t);
  await context.addInitScript(failWrites);
  const page = await open();
  const other = await open();
  const title = page.getByRole('textbox', { name: 'Название' });
  const opened = await title.inputValue();
  await page.evaluate(() => (window.failWrites = true));
  await title.fill(opened + ' — мой черновик');
  // Hidden: the tab writes its journal, and its save keeps failing.
  await page.evaluate(() => window.dispatchEvent(new Event('pagehide')));
  await page.waitForFunction(() => Object.keys(localStorage).some((key) => key.startsWith('listy:pending:')));
  // Another tab commits a change to the same page; both open tabs reload.
  await engineCommit(other, { [opened]: opened + ' (облако)' });
  await other.getByRole('button', { name: opened + ' (облако)', exact: true }).first().waitFor();
  assert.equal((await journals(other)).length, 1, 'the open tab keeps its journal');
  await page.evaluate(() => (window.failWrites = false));
  // The tab may already be saving again on its own after the reload; otherwise retry now.
  await page.getByRole('button', { name: 'Не сохранено. Повторить' }).click({ timeout: 500 }).catch(() => {});
  await page.getByText('Сохранено', { exact: true }).waitFor({ timeout: 20000 });
  const db = await inspect(other);
  const drafts = db.notes.filter(([, raw]) => raw.includes('мой черновик')).map(([, raw]) => JSON.parse(raw));
  assert.equal(drafts.length, 1, 'one copy of the draft');
  assert.ok(drafts[0].conflictOf, 'kept as a conflict copy of the changed page');
  assert.deepEqual(await journals(other), [], 'and the journal is gone once saved');
});

test('the draft of a closed tab is recovered once when two tabs open together', async (t) => {
  const { context, open } = await profile(t);
  await context.addInitScript(failWrites);
  const page = await open();
  const title = page.getByRole('textbox', { name: 'Название' });
  await page.evaluate(() => (window.failWrites = true));
  await title.fill('Черновик закрытой вкладки');
  await page.close({ runBeforeUnload: true });
  const [first, second] = await Promise.all([open(), open()]);
  await first.waitForFunction(() => !Object.keys(localStorage).some((key) => key.startsWith('listy:pending:')));
  const db = await inspect(first);
  assert.equal(db.notes.filter(([, raw]) => raw.includes('Черновик закрытой вкладки')).length, 1);
  for (const tab of [first, second]) {
    await tab.getByRole('button', { name: 'Черновик закрытой вкладки', exact: true }).first().waitFor();
  }
});
