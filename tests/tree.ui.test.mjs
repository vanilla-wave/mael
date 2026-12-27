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
