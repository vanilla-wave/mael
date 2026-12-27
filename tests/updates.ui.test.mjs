import assert from 'node:assert/strict';
import { once } from 'node:events';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { chromium } from 'playwright';
import serveStatic from 'serve-static';
import { buildOffline, loadAppConfig } from '../scripts/offline.mjs';

// Serve two complete builds at one origin. Never replace the running app or
// read a user's notes. Distinct markers let us check the actual shell offline.
let browser, root, builds;
before(async () => {
  root = await mkdtemp(join(tmpdir(), 'listy-update-'));
  const app = await loadAppConfig(resolve('app.json'));
  builds = await Promise.all(['old', 'new'].map(async label => {
    const distDir = join(root, label);
    await cp(resolve(process.env.LISTY_WEB_DIR ?? 'dist'), distDir, { recursive: true });
    const index = join(distDir, 'index.html');
    const html = await readFile(index, 'utf8');
    await writeFile(index, html.replace('<head>', '<head><meta name="build" content="' + label + '">'));
    await buildOffline({ distDir, app });
    // Both builds may get the same byte length and timestamp in this fixture.
    // Avoid a spurious HTTP 304 for different content.
    return serveStatic(distDir, { redirect: false, etag: false, lastModified: false });
  }));
  browser = await chromium.launch();
});
after(async () => {
  await browser?.close();
  if (root) await rm(root, { recursive: true, force: true });
});

async function session(t) {
  let serve = builds[0];
  const server = createServer((req, res) => serve(req, res, () => {
    res.writeHead(404);
    res.end();
  })).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const context = await browser.newContext();
  context.setDefaultTimeout(10000);
  const errors = [];
  context.on('page', page => page.on('pageerror', e => errors.push(e.message)));
  t.after(async () => {
    await context.close();
    server.close();
    assert.deepEqual(errors, []);
  });
  const open = async () => {
    const page = await context.newPage();
    await page.goto('http://127.0.0.1:' + server.address().port);
    await page.waitForFunction(() => navigator.serviceWorker.controller?.state === 'activated');
    await page.locator('[aria-label^="Сохранено"]').waitFor();
    const button = name => page.getByRole('button', { name, exact: true }).first();
    const update = button('Обновить');
    const title = page.getByRole('textbox', { name: 'Название', exact: true });
    const version = () => page.locator('meta[name="build"]').getAttribute('content');
    return { page, update, title, button, version };
  };
  const current = await open();
  assert.equal(await current.update.count(), 0);
  const publish = async () => {
    serve = builds[1];
    await current.page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await current.update.waitFor();
    assert.equal(await current.version(), 'old');
  };
  return { ...current, context, open, publish };
}

test('returning to a tab offers an update and applying it preserves notes offline', async t => {
  const { page, context, title, update, publish } = await session(t);
  await publish();
  await context.setOffline(true);
  await title.fill('Весенние каникулы');
  await update.click();
  await page.locator('meta[name="build"][content="new"]').waitFor({ state: 'attached' });
  assert.equal(await title.inputValue(), 'Весенние каникулы');
  assert.equal(await update.count(), 0);
  await page.reload();
  assert.equal(await title.inputValue(), 'Весенние каникулы');
});

test('an update waits for the other tab to close and never reloads either tab by itself', async t => {
  const { page, open, update, publish, version } = await session(t);
  await publish();
  const other = await open();
  await other.update.waitFor();
  await other.button('Отложить обновление').click();
  await other.update.waitFor({ state: 'hidden' });
  await update.click();
  await page.getByText(/Закройте другие вкладки/).waitFor();
  assert.equal(await version(), 'old');
  assert.equal(await other.version(), 'old');
  await other.page.close();
  await update.click();
  await page.locator('meta[name="build"][content="new"]').waitFor({ state: 'attached' });
});

test('a failed note write prevents an update until the user retries', async t => {
  const { page, title, update, publish, version, button } = await session(t);
  await publish();
  await page.evaluate(() => {
    const original = IDBDatabase.prototype.transaction;
    window.allowWrites = () => { IDBDatabase.prototype.transaction = original; };
    IDBDatabase.prototype.transaction = function (...args) {
      if (args[1] === 'readwrite') throw new Error('Simulated storage failure');
      return original.apply(this, args);
    };
  });
  await title.fill('Оставить в черновиках');
  await update.click();
  await page.getByText(/Сначала сохраните изменения/).waitFor();
  assert.equal(await version(), 'old');
  assert.equal(await title.inputValue(), 'Оставить в черновиках');
  await page.evaluate(() => window.allowWrites());
  await button('Повторить').click();
  await page.locator('[aria-label^="Сохранено"]').waitFor();
  await page.getByText('Доступна новая версия', { exact: true }).waitFor();
  await update.click();
  await page.locator('meta[name="build"][content="new"]').waitFor({ state: 'attached' });
  assert.equal(await title.inputValue(), 'Оставить в черновиках');
});
