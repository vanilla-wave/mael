// Run with node --test tests/tree.ui.test.mjs against a web export.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { once } from 'node:events';
import { chromium } from 'playwright';
import { webServer } from '../scripts/serve.mjs';

let browser, server;
before(async () => {
  server = webServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  browser = await chromium.launch();
});
after(async () => {
  await browser?.close();
  server?.close();
});

async function open(t, width = 1100, height = 800) {
  const phone = width < 768;
  const page = await browser.newPage({ viewport: { width, height }, hasTouch: phone, isMobile: phone });
  page.setDefaultTimeout(4000);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  t.after(async () => {
    await page.close();
    assert.deepEqual(errors, []);
  });
  await page.goto('http://127.0.0.1:' + server.address().port);
  const title = page.getByRole('textbox', { name: 'Название' });
  const button = name => page.getByRole('button', { name, exact: true });
  const menu = async name => {
    await button('Действия со страницей').click();
    await page.getByRole('menuitem', { name, exact: true }).click();
  };
  await title.waitFor();
  return { page, title, button, menu };
}

test('touch search can be dismissed even with no results', async t => {
  const { page, button } = await open(t, 390, 844);
  await button('Показать боковую панель').tap();
  await button('Поиск').tap();
  const search = page.getByRole('textbox', { name: 'Поиск' });
  await search.fill('xyz000');
  await page.getByText('Ничего не найдено').waitFor();
  await button('Закрыть поиск').tap();
  await search.waitFor({ state: 'hidden' });
  await button('Дневник').tap();
});

test('short landscape window and long title keep destructive actions reachable', async t => {
  const { page, title, button, menu } = await open(t, 850, 320);
  const long = 'Длинное название '.repeat(80);
  await title.fill(long);
  await menu('Удалить');
  await button('Отмена').click();
  assert.equal(await title.inputValue(), long);
  await menu('Удалить');
  await button('В корзину').click();
  await button('Корзина').click();
  await button('Удалить навсегда').click();
  await button('Отмена').click();
  await button('Восстановить').click();
  await button('Открыть').click();
  await page.getByText('Корзина пуста').waitFor({ state: 'hidden' });
  assert.equal(await title.inputValue(), long);
});

test('trash filter stays editable when a restore reduces the number of rows', async t => {
  const { page, button, menu } = await open(t);
  for (const name of ['Список вещей', 'Лиссабон', 'Фотоальбом', 'Личный сайт', 'Книжная полка', 'Идеи', 'Дневник']) {
    await button(name).click();
    await menu('Удалить');
  }
  await button('Корзина').click();
  const filter = page.getByPlaceholder('Найти в корзине…');
  await filter.fill('Дневник');
  await button('Восстановить').click();
  await filter.fill('');
  assert.equal(await button('Восстановить').count(), 6);
  await button('Открыть').click();
  await button('Восстановить').first().waitFor({ state: 'hidden' });
});

test('creating from a favorite and moving into a hidden branch reveal the new path', async t => {
  const { page, title, button, menu } = await open(t);
  const collapse = name => button(name).getByRole('button', { name: 'Свернуть' }).click();
  await collapse('Путешествия');
  assert.equal(await title.inputValue(), 'Поездка в Японию');
  const favorite = button('Поездка в Японию');
  await favorite.hover();
  await favorite.getByRole('button', { name: 'Добавить вложенную заметку' }).click();
  await title.fill('Из избранного');
  await button('Из избранного').waitFor();
  await collapse('Проекты');
  await menu('Переместить в…');
  await page.getByPlaceholder('Найти страницу…').fill('Фотоальбом');
  await page.getByText('Фотоальбом', { exact: true }).click();
  await button('Из избранного').waitFor();
  await page.getByRole('link', { name: 'Фотоальбом' }).waitFor();
  await collapse('Фотоальбом');
  assert.equal(await button('Из избранного').count(), 0);
  assert.equal(await title.inputValue(), 'Из избранного');
});

test('drag edges reorder, dropping on a descendant leaves the branch intact', async t => {
  const { page, title, button } = await open(t);
  const order = () => page.locator('[draggable=true]').evaluateAll(rows => rows.map(row => row.getAttribute('aria-label')));
  const original = await order();
  await button('Путешествия').dragTo(button('Список вещей'));
  assert.deepEqual(await order(), original);
  const source = button('Дневник');
  const target = button('Идеи');
  await source.dragTo(target, { targetPosition: { x: 65, y: 2 } });
  const before = await order();
  assert.equal(before[before.indexOf('Идеи') - 1], 'Дневник');
  await source.dragTo(target, { targetPosition: { x: 65, y: 32 } });
  const after = await order();
  assert.equal(after[after.indexOf('Идеи') + 1], 'Дневник');
  assert.equal(await title.inputValue(), 'Поездка в Японию');
});

test('removing the last branch stays empty across reload and can be undone from trash', async t => {
  const { page, button, title, menu } = await open(t);
  await page.getByText('Сохранено', { exact: true }).waitFor();
  // Start with the existing three-note subtree in this test's isolated profile.
  await page.evaluate(() => new Promise((resolve, reject) => {
    const open = indexedDB.open('listy');
    open.onsuccess = () => {
      const tx = open.result.transaction('notes', 'readwrite');
      const cursor = tx.objectStore('notes').openCursor();
      cursor.onsuccess = () => {
        const row = cursor.result;
        if (!row) return;
        if (!['japan', 'places', 'packing'].includes(row.key)) row.delete();
        row.continue();
      };
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error);
    };
    open.onerror = () => reject(open.error);
  }));
  await page.reload();
  await menu('Удалить');
  await button('В корзину').click();
  await page.getByText('Нет открытой заметки').waitFor();
  await page.reload();
  await button('Создать первую заметку').waitFor();
  await button('Корзина').click();
  await button('Восстановить').click();
  await button('Открыть').click();
  assert.equal(await title.inputValue(), 'Поездка в Японию');
  await button('Список вещей').waitFor();
});

test('a write failure is visible until retry and the edit survives reload', async t => {
  const { page, button, title } = await open(t, 390, 844);
  const saved = page.locator('[aria-label="Сохранено"]');
  await saved.waitFor();
  await page.evaluate(() => {
    const transaction = IDBDatabase.prototype.transaction;
    IDBDatabase.prototype.transaction = function (...args) {
      if (args[1] === 'readwrite') throw new Error('Simulated storage failure');
      return transaction.apply(this, args);
    };
    window.restoreWrites = () => { IDBDatabase.prototype.transaction = transaction; };
  });
  await title.fill('Заметка при сбое');
  await button('Повторить').waitFor();
  assert.equal(await saved.count(), 0);
  await page.evaluate(() => window.restoreWrites());
  await button('Повторить').tap();
  await saved.waitFor();
  await page.reload();
  assert.equal(await title.inputValue(), 'Заметка при сбое');
});

test('lifting a long press never activates the action beneath the finger', async t => {
  const { page, button, title } = await open(t, 320, 568);
  await button('Показать боковую панель').tap();
  const branch = button('Путешествия');
  await branch.tap({ trial: true });
  const row = await branch.boundingBox();
  const session = await page.context().newCDPSession(page);
  await session.send('Input.dispatchTouchEvent', {
    type: 'touchStart', touchPoints: [{ x: row.x + 90, y: row.y + 15 }],
  });
  const removeCover = page.getByRole('menuitem', { name: 'Убрать обложку' });
  await removeCover.waitFor();
  await session.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await page.getByRole('menuitem', { name: 'Удалить' }).tap();
  assert.equal(await title.inputValue(), 'Поездка в Японию');
  await button('В корзину').tap();
  await button('Корзина').tap();
  await button('Удалить навсегда').tap();
  await button('Удалить навсегда').last().tap();
  await page.getByText('Корзина пуста').waitFor();
});
