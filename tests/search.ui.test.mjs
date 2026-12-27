// Exercise the actual web export with temporary profiles and local sample notes.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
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

async function open(t, width = 1100, height = 540, touch = false) {
  const page = await browser.newPage({ locale: 'ru-RU', viewport: { width, height }, hasTouch: touch, isMobile: touch });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  t.after(async () => {
    await page.close();
    assert.deepEqual(errors, []);
  });
  page.setDefaultTimeout(6000);
  await page.goto('http://127.0.0.1:' + server.address().port);
  const button = (name) => page.getByRole('button', { name, exact: true });
  const title = page.getByRole('textbox', { name: 'Название' });
  const query = page.getByRole('textbox', { name: 'Поиск' });
  const modal = page.getByRole('dialog').last();
  const search = async (value = '') => {
    await page.keyboard.press('Control+k');
    await query.waitFor();
    if (value) await query.fill(value);
  };
  await title.waitFor();
  return { page, button, title, query, modal, search, keys: page.keyboard };
}

test('a picker and a stacked confirmation trap focus, with safe cancellation selected first', async t => {
  const { page, button, title, modal, keys } = await open(t);
  await button('Сменить иконку').click();
  await modal.waitFor();
  await keys.press('Tab');
  await keys.press('End');
  await keys.type('XYZ');
  assert.ok(await modal.evaluate(el => el.contains(document.activeElement)));
  await keys.press('Escape');
  assert.equal(await title.inputValue(), 'Поездка в Японию');
  await button('Дневник').click();
  await button('Действия со страницей').click();
  await page.getByRole('menuitem', { name: 'Удалить', exact: true }).click();
  await button('Корзина').click();
  await button('Удалить навсегда').click();
  await button('Отмена').waitFor();
  assert.ok(await button('Отмена').evaluate(el => document.activeElement === el));
  await keys.press('Shift+Tab');
  assert.ok(await modal.evaluate(el => el.contains(document.activeElement)));
  await keys.press('Tab');
  await keys.press('Enter');
  await button('Восстановить').waitFor();
  assert.ok(await modal.evaluate(el => el.contains(document.activeElement)));
});

test('search keeps input on empty results and restores the exact previous selection on Escape', async t => {
  const { page, keys, query, modal, search } = await open(t);
  const body = page.locator('textarea').nth(1);
  await body.click();
  await body.evaluate(el => el.setSelectionRange(2, 6));
  await search('билетами');
  await keys.press('Enter');
  await modal.getByText('Ничего не найдено').waitFor();
  assert.ok(await query.evaluate(el => document.activeElement === el));
  await modal.getByText('Искать «билет»').click();
  assert.equal(await query.inputValue(), 'билет');
  await keys.press('Shift+Tab');
  assert.ok(await modal.evaluate(el => el.contains(document.activeElement)));
  await keys.press('Escape');
  assert.deepEqual(await body.evaluate(el => [document.activeElement === el, el.selectionStart, el.selectionEnd]), [true, 2, 6]);
});

test('recent means viewed, and the result and the editor agree on е and ё', async t => {
  const { button, modal, keys, page, query, search } = await open(t);
  await button('Дневник').click();
  await button('Идеи').click();
  await search();
  const text = await modal.innerText();
  assert.ok(text.includes('Дневник') && text.indexOf('Идеи') < text.indexOf('Дневник'));
  assert.ok(!text.includes('Фотоальбом'));
  await query.fill('пленку');
  await modal.getByText(/последнюю плёнку/).waitFor();
  await keys.press('Enter');
  await page.waitForFunction(() => {
    const el = document.activeElement;
    return el.tagName === 'TEXTAREA' && el.value.slice(el.selectionStart, el.selectionEnd) === 'плёнку';
  });
});

test('visible active search row follows keys under a stationary mouse, and resets after refinement', async t => {
  const { page, keys, query, title, modal, search } = await open(t);
  // Populate a disposable profile through the same creation path used from the keyboard.
  for (let n = 1; n <= 55; n++) {
    await keys.press('Control+Shift+Enter');
    await title.fill('Сессия №' + String(n).padStart(2, '0'));
  }
  await search('сесс');
  await modal.getByText('Результаты · 55').waitFor();
  const selected = () => query.evaluate(el => {
    const row = document.getElementById(el.getAttribute('aria-activedescendant'));
    const bounds = row.getBoundingClientRect();
    const list = document.getElementById(el.getAttribute('aria-controls')).getBoundingClientRect();
    return [row.innerText.split('\n')[0], bounds.top >= list.top - 1 && bounds.bottom <= list.bottom + 1];
  });
  await modal.getByText('Сессия №54').hover();
  for (let i = 0; i < 15; i++) await keys.press('ArrowDown');
  assert.deepEqual(await selected(), ['Сессия №39', true]);
  await keys.insertText('и');
  assert.deepEqual(await selected(), ['Сессия №55', true]);
  for (let i = 0; i < 54; i++) await keys.press('ArrowDown');
  assert.deepEqual(await selected(), ['Сессия №01', true]);
  await keys.press('Enter');
  assert.equal(await title.inputValue(), 'Сессия №01');
  await search('сессия');
  const list = modal.getByRole('listbox');
  await list.evaluate(el => { el.scrollTop = 450; });
  await page.waitForFunction(() => {
    const row = document.querySelector('[role="option"][aria-selected="true"]');
    return row && row.getBoundingClientRect().top >= document.querySelector('[role="listbox"]').getBoundingClientRect().top;
  });
  const [visibleTitle, visible] = await selected();
  assert.ok(visible);
  await keys.press('Enter');
  assert.equal(await title.inputValue(), visibleTitle);
});

test('a hit late in a long document is selected and scrolled into view', async t => {
  const { page, button, title, keys, search } = await open(t);
  await button('Новая заметка').first().click();
  await title.fill('Маршрут');
  await title.press('Enter');
  await keys.insertText(Array.from({ length: 80 }, (_, i) => i === 76 ? 'Забрать аквамарин в 16' : 'Остановка ' + i).join('\n'));
  await button('Дневник').click();
  await search('аквамарин');
  await page.getByRole('dialog').getByText('Забрать аквамарин в 16', { exact: true }).waitFor();
  await keys.press('Enter');
  await page.waitForFunction(() => {
    const el = document.activeElement;
    const r = el.getBoundingClientRect();
    return el.tagName === 'TEXTAREA' && el.value.slice(el.selectionStart, el.selectionEnd) === 'аквамарин'
      && r.top >= 52 && r.bottom <= innerHeight;
  });
});

test('the short landscape search sheet keeps at least one entire result visible', async t => {
  const { page, modal, search, query } = await open(t, 844, 390, true);
  await search('Киото');
  await page.setViewportSize({ width: 844, height: 180 });
  await modal.getByText('Поездка в Японию', { exact: true }).waitFor();
  await page.waitForFunction(() => {
    const input = document.querySelector('input[aria-label=Поиск]');
    const first = document.getElementById(input.getAttribute('aria-activedescendant'));
    const box = first.getBoundingClientRect();
    return box.top >= input.getBoundingClientRect().bottom && box.bottom <= innerHeight;
  });
  assert.equal(await query.inputValue(), 'Киото');
});

test('both actions in a narrow phone confirmation have their own tappable line', async t => {
  const { page, button, modal } = await open(t, 320, 568, true);
  await button('Действия со страницей').tap();
  await page.getByRole('menuitem', { name: 'Удалить', exact: true }).tap();
  await button('В корзину').tap();
  await button('Показать боковую панель').tap();
  await button('Корзина').tap();
  await button('Удалить навсегда').tap();
  const cancel = await modal.getByRole('button', { name: 'Отмена' }).boundingBox();
  const confirm = await modal.getByRole('button', { name: 'Удалить навсегда' }).boundingBox();
  assert.ok(confirm.y >= cancel.y + cancel.height);
  assert.ok(cancel.height >= 44 && confirm.height >= 44);
  assert.ok(confirm.width >= 240);
  await button('Отмена').tap();
  await button('Восстановить').waitFor();
});

test('find a specific branch and distinguish unlabelled quick notes without renaming them', async t => {
  const { button, keys, title, page, modal, search, query } = await open(t);
  for (const parent of ['Идеи', 'Дневник']) {
    await button(parent).click();
    await button('Действия со страницей').click();
    await page.getByRole('menuitem', { name: 'Новая вложенная заметка' }).click();
    await title.fill('Апрель');
  }
  await search('Апрель');
  await modal.getByText('Дневник', { exact: true }).waitFor();
  await modal.getByText('Идеи', { exact: true }).waitFor();
  await query.fill('Апрель Идеи');
  assert.equal(await modal.getByRole('option').count(), 1);
  await keys.press('Enter');
  await page.getByRole('link', { name: 'Идеи' }).waitFor();

  for (const line of ['Позвонить в салон', 'Купить бумагу']) {
    await keys.press('Control+Shift+Enter');
    await title.press('Enter');
    await keys.insertText(line);
  }
  await search();
  await modal.getByText('Позвонить в салон', { exact: true }).waitFor();
  await modal.getByText('Купить бумагу', { exact: true }).waitFor();
  await query.fill('Без названия');
  await modal.getByText('Позвонить в салон', { exact: true }).click();
  assert.equal(await title.inputValue(), '');
  assert.equal(await page.locator('textarea').nth(1).inputValue(), 'Позвонить в салон');
});
