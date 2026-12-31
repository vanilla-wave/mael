// Two browser profiles of the built web app exchange edits through the sync engine and one cloud.
// One profile keeps typing in its open page while the other's edit of that page arrives.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { after, before, test } from 'node:test';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { webServer } from '../scripts/serve.mjs';

let browser, server, base, engine, memoryProvider;
before(async () => {
  const bundle = (entry, format, platform) => build({ entryPoints: [entry], bundle: true, write: false, format, platform, logLevel: 'silent' })
    .then((r) => r.outputFiles[0].text);
  engine = await bundle('tests/support/sync-page.ts', 'iife', 'browser');
  const provider = await bundle('src/sync/provider.ts', 'esm', 'node');
  ({ memoryProvider } = await import('data:text/javascript,' + encodeURIComponent(provider)));
  server = webServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  base = 'http://127.0.0.1:' + server.address().port;
  browser = await chromium.launch();
});
after(async () => {
  await browser?.close();
  server?.close();
});

async function profile(t, cloud) {
  const context = await browser.newContext({ locale: 'ru-RU', serviceWorkers: 'block', viewport: { width: 1280, height: 850 } });
  context.setDefaultTimeout(8000);
  const errors = [];
  context.on('page', (page) => page.on('pageerror', (e) => errors.push(e.message)));
  t.after(async () => {
    await context.close();
    assert.deepEqual(errors, []);
  });
  await context.exposeFunction('cloudCall', async (op, args) => {
    if (op === 'read') return Array.from(await cloud.read(args[0]));
    if (op === 'create') return cloud.create(args[0], new Uint8Array(args[1]));
    return cloud[op](...args);
  });
  const page = await context.newPage();
  await page.goto(base);
  await page.getByText('Сохранено', { exact: true }).waitFor();
  await page.addScriptTag({ content: engine });
  return page;
}

const notes = (page) => page.evaluate(async () => {
  const db = await new Promise((resolve, reject) => {
    const req = indexedDB.open('listy');
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  const tx = db.transaction('notes');
  const all = tx.objectStore('notes').getAll();
  await new Promise((resolve) => (tx.oncomplete = resolve));
  db.close();
  const out = Object.fromEntries(all.result.map((raw) => JSON.parse(raw)).map((n) => [n.id, n]));
  return JSON.stringify(Object.keys(out).sort().map((id) => out[id]));
});
const sync = (page) => page.evaluate(() => globalThis.mael.sync());
const state = (page) => page.evaluate(() => globalThis.mael.status());

test('a page typed in on one device takes the other device\'s edit without losing a letter', async (t) => {
  const cloud = memoryProvider();
  const a = await profile(t, cloud);
  const b = await profile(t, cloud);
  await a.evaluate(() => globalThis.mael.connect());
  await b.evaluate(() => globalThis.mael.connect());
  for (let round = 0; round < 2; round++) for (const page of [b, a]) await sync(page);
  assert.equal(await notes(a), await notes(b), 'the example pages meet once');

  // Both open the same page.
  for (const page of [a, b]) await page.getByRole('link', { name: 'Путешествия', exact: true }).first().click();
  const titleOf = (page) => page.getByRole('textbox', { name: 'Название' });
  await titleOf(b).fill('Путешествия и маршруты');
  await b.getByText('Сохранено', { exact: true }).waitFor();
  await sync(b);

  // A types at the end of the page's first block while its engine takes B's title in.
  const block = a.getByRole('textbox').nth(1);
  await block.click();
  await a.keyboard.press('End');
  const typed = ' — и ещё одна неделя у моря';
  const typing = a.keyboard.type(typed, { delay: 25 });
  for (let i = 0; i < 4; i++) {
    await a.waitForTimeout(80);
    await sync(a);
  }
  await typing;
  await a.getByText('Сохранено', { exact: true }).waitFor();
  // Not a letter lost, and the caret never jumped: the text reads in the order it was typed.
  const original = 'Маршруты, любимые места и списки вещей для следующей поездки.';
  assert.equal(await block.inputValue(), original + typed);

  for (let round = 0; round < 3; round++) for (const page of [a, b]) await sync(page);
  assert.equal(await notes(a), await notes(b), 'both devices hold the same notes');
  assert.deepEqual([(await state(a)).state, (await state(b)).state], ['synced', 'synced']);
  // The arriving title is on the page. When it came while the typing was unsaved, the store kept that
  // typing as a page of its own (its rule for any outside change), and that page travels too.
  const all = JSON.parse(await notes(b));
  assert.equal(all.find((n) => n.id === 'travel').title, 'Путешествия и маршруты');
  assert.ok(all.some((n) => n.blocks[0]?.text === original + typed));
});
