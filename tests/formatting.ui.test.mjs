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

async function open(t, phone = false) {
  const page = await browser.newPage({
    colorScheme: phone ? 'dark' : 'light', hasTouch: phone, isMobile: phone,
    viewport: phone ? { width: 320, height: 568 } : { width: 1180, height: 760 },
  });
  const errors = [];
  page.setDefaultTimeout(4400);
  page.on('pageerror', e => errors.push(e.message));
  t.after(async () => {
    await page.close();
    assert.deepEqual(errors, []);
  });
  const button = name => page.getByRole('button', { name, exact: true });
  const item = name => page.getByRole('menuitem', { name, exact: true });
  const saved = () => page.locator('[aria-label^="Сохранено"]').waitFor();
  await page.goto('http://127.0.0.1:' + server.address().port);
  await saved();
  await page.keyboard.press('Control+Shift+Enter');
  const title = page.getByRole('textbox', { name: 'Название' });
  await title.fill('Моя заметка');
  await title.press('Enter');
  const field = page.locator('textarea').nth(1);
  const toolbar = page.getByRole('toolbar', { name: 'Форматирование текста' });
  const select = async (part) => {
    const at = (await field.inputValue()).indexOf(part);
    assert.notEqual(at, -1);
    await field.evaluate((el, [start, end]) => {
      el.focus();
      el.setSelectionRange(start, end);
    }, [at, at + part.length]);
    await toolbar.waitFor();
  };
  const selection = () => field.evaluate(el => el === document.activeElement ?
    el.value.slice(el.selectionStart, el.selectionEnd) : 'lost focus');
  return { page, field, toolbar, button, item, saved, selection, select };
}

test('a mouse selection opens Markdown above the words and preserves the range across edits and undo', async t => {
  const { page, field, toolbar, button, selection, saved } = await open(t);
  await field.fill('Субботнее утро оставить свободным.');
  const box = await field.boundingBox();
  const word = await field.evaluate(el => {
    const text = el.previousElementSibling.firstChild;
    const range = document.createRange();
    range.setStart(text, 10);
    range.setEnd(text, 14);
    const r = range.getBoundingClientRect();
    return { x: r.left, y: r.top + r.height / 2, end: r.right };
  });
  await page.mouse.move(word.x + 1, word.y);
  await page.mouse.down();
  await page.mouse.move(word.end - 1, word.y, { steps: 6 });
  await page.mouse.up();
  await toolbar.waitFor();
  assert.equal(await selection(), 'утро');
  const bar = await toolbar.boundingBox();
  const title = await page.getByRole('textbox', { name: 'Название' }).boundingBox();
  assert.ok(bar.y >= title.y + title.height - 1, 'first-line formatting must leave the title visible');
  assert.ok(bar.y + bar.height <= box.y && bar.x < word.x && bar.x + bar.width > word.end);
  await button('Жирный').click();
  assert.equal(await field.inputValue(), 'Субботнее **утро** оставить свободным.');
  assert.equal(await selection(), 'утро');
  await button('Курсив').click();
  assert.equal(await field.inputValue(), 'Субботнее ***утро*** оставить свободным.');
  await page.keyboard.press('Control+z');
  assert.equal(await field.inputValue(), 'Субботнее **утро** оставить свободным.');
  assert.equal(await selection(), 'утро');
  await page.keyboard.press('Control+b');
  assert.equal(await field.inputValue(), 'Субботнее утро оставить свободным.');
  await page.keyboard.press('Control+e');
  assert.equal(await field.inputValue(), 'Субботнее `утро` оставить свободным.');
  await page.keyboard.press('ArrowRight');
  await toolbar.waitFor({ state: 'hidden' });
  await saved();
  await page.reload();
  await saved();
  assert.equal(await field.inputValue(), 'Субботнее `утро` оставить свободным.');
});

test('the link command selects its URL for immediate replacement', async t => {
  const { field, button, select, selection, page } = await open(t);
  await field.fill('Смотри карту');
  await select('карту');
  await button('Ссылка').click();
  assert.equal(await selection(), 'https://');
  const url = 'https://example.org/wiki/Test_(A)';
  await page.keyboard.insertText(url);
  assert.equal(await field.inputValue(), 'Смотри [карту](' + url + ')');
  await page.getByRole('link', { name: 'Открыть ' + url, exact: true }).waitFor();
  await select('карту');
  await button('Ссылка').click();
  assert.equal(await field.inputValue(), 'Смотри карту');
});

test('type picker filters from the keyboard without typing into the block and preserves selection', async t => {
  const { page, field, select, selection, button, item, toolbar } = await open(t);
  await field.fill('Дело на завтра');
  await select('завтра');
  await button('Тип блока: Текст').click();
  assert.equal(await page.getByRole('menuitem').count(), 8);
  const first = await item('Текст').boundingBox();
  const last = await item('Разделитель').boundingBox();
  assert.ok(last.y + last.height - first.y < 270);
  await page.keyboard.type('todo');
  await item('Задача').waitFor();
  assert.equal(await page.getByRole('menuitem').count(), 1);
  await page.keyboard.press('Enter');
  await page.getByRole('checkbox').waitFor();
  assert.equal(await field.inputValue(), 'Дело на завтра');
  assert.equal(await selection(), 'завтра');
  await button('Тип блока: Задача').click();
  await page.keyboard.press('Escape');
  assert.equal(await selection(), 'завтра');
  await toolbar.waitFor();
  await page.keyboard.press('ArrowRight');
  await field.press('Control+Slash');
  await item('Дублировать').waitFor();
  await page.keyboard.type('h2');
  await page.keyboard.press('Enter');
  assert.equal(await page.getByRole('checkbox').count(), 0);
  assert.equal(await field.inputValue(), 'Дело на завтра');
});

test('plus inserts and the grip converts, with actions visible in the same menu', async t => {
  const { page, field, button, item } = await open(t);
  await field.fill('Сохранить это');
  await field.hover();
  await button('Добавить блок ниже').click();
  await page.keyboard.type('todo');
  await page.keyboard.press('Enter');
  assert.equal(await field.inputValue(), 'Сохранить это');
  assert.equal(await page.locator('textarea').count(), 3);
  assert.equal(await page.getByRole('checkbox').count(), 1);
  await field.hover();
  await button('Перетащите, чтобы переместить, или нажмите для меню').click();
  const menu = await page.getByRole('menu').boundingBox();
  for (const name of ['Текст', 'Разделитель', 'Дублировать', 'Удалить']) {
    const box = await item(name).boundingBox();
    assert.ok(box.y >= menu.y && box.y + box.height <= menu.y + menu.height);
  }
  await item('Задача').click();
  assert.equal(await page.getByRole('checkbox').count(), 2);
  assert.equal(await field.inputValue(), 'Сохранить это');
});

test('touch formatting fits a narrow phone and keeps the input active', async t => {
  const { field, button, select, selection, toolbar, item, page } = await open(t, true);
  await field.fill('Заехать в пекарню после работы');
  await select('пекарню');
  const bar = await toolbar.boundingBox();
  assert.ok(bar.x >= 0 && bar.x + bar.width <= 320 && bar.y >= 52 && bar.y + bar.height <= 568);
  await button('Зачёркнутый').tap();
  assert.equal(await field.inputValue(), 'Заехать в ~~пекарню~~ после работы');
  assert.equal(await selection(), 'пекарню');
  await button('Зачёркнутый').tap();
  await button('Тип блока: Текст').tap();
  await item('Задача').tap();
  await page.getByRole('checkbox').waitFor();
  assert.equal(await selection(), 'пекарню');
  await button('Код').tap();
  assert.equal(await field.inputValue(), 'Заехать в `пекарню` после работы');
});

for (const phone of [false, true]) {
  test('filter input cannot overwrite a selection on ' + (phone ? 'touch' : 'desktop'), async t => {
    const { page, field, button, item, select, selection } = await open(t, phone);
    const original = 'Завтра встретить подругу';
    await field.fill(original);
    await select('встретить');
    const type = button('Тип блока: Текст');
    if (phone) await type.tap();
    else await type.click();
    await page.keyboard.press('Delete');
    await page.keyboard.insertText('задача');
    assert.equal(await field.inputValue(), original);
    await item('Задача').waitFor();
    assert.equal(await page.getByRole('menuitem').count(), 1);
    await page.keyboard.press('Escape');
    assert.equal(await field.inputValue(), original);
    assert.equal(await selection(), 'встретить');
  });
}

test('pressing the same spot twice removes the mark, including a newly inserted link', async t => {
  const { field, page, select, button, selection } = await open(t);
  const original = 'Завтра встретить подругу у метро';
  await field.fill(original);
  await select('встретить');
  for (const mark of ['Жирный', 'Зачёркнутый', 'Код', 'Ссылка']) {
    const box = await button(mark).boundingBox();
    const click = () => page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    await click();
    assert.notEqual(await field.inputValue(), original);
    await click();
    assert.equal(await field.inputValue(), original, mark);
    assert.equal(await selection(), 'встретить');
  }
});

test('Ctrl+/ and Escape stay at the selection in a many-line paragraph', async t => {
  const { page, field, selection } = await open(t);
  await page.setViewportSize({ width: 990, height: 470 });
  await field.fill('Длинная строка с переносами '.repeat(80) + 'конец документа');
  await field.press('Control+End');
  await field.press('Control+Shift+ArrowLeft');
  const selected = await selection();
  const visible = async () => field.evaluate(el => {
    const range = document.createRange();
    range.setStart(el.previousElementSibling.firstChild, el.selectionStart);
    range.setEnd(el.previousElementSibling.firstChild, el.selectionEnd);
    const r = range.getBoundingClientRect();
    return r.y > 52 && r.y < innerHeight;
  });
  await page.getByRole('toolbar').waitFor();
  assert.ok(await visible());
  await field.press('Control+Slash');
  await page.getByRole('menu').waitFor();
  assert.ok(await visible());
  await page.keyboard.press('Escape');
  await page.getByRole('toolbar').waitFor();
  assert.ok(await visible());
  assert.equal(await selection(), selected);
});

async function expectSelectionInView(field, popup = 'toolbar') {
  const handle = await field.elementHandle();
  await field.page().waitForFunction(([el, role]) => {
    const popup = document.querySelector('[role="' + role + '"]');
    const mirror = el.previousElementSibling?.firstChild;
    if (!popup || !mirror || !el.selectionEnd) return false;
    const selected = document.createRange();
    selected.setStart(mirror, el.selectionStart);
    selected.setEnd(mirror, el.selectionEnd);
    const rect = selected.getBoundingClientRect();
    const bounds = popup.getBoundingClientRect();
    const top = Math.max(52, visualViewport.offsetTop);
    const bottom = visualViewport.offsetTop + visualViewport.height;
    return rect.top >= top && rect.bottom <= bottom + 1 &&
      bounds.top >= top && bounds.bottom <= bottom && bounds.left >= 0 && bounds.right <= innerWidth &&
      (bounds.bottom <= rect.top || bounds.top >= rect.bottom) &&
      getComputedStyle(popup).visibility === 'visible';
  }, [handle, popup], { timeout: 2500 });
}

test('inline controls are compact on desktop without shrinking phone tap targets', async t => {
  for (const phone of [false, true]) {
    const { field, toolbar, select, page, button, item, selection } = await open(t, phone);
    await field.fill('Забрать заказ после работы.');
    await select('после работы');
    const box = await toolbar.boundingBox();
    if (!phone) {
      assert.ok(box.height <= 35 && box.width <= 224, JSON.stringify(box));
      continue;
    }
    assert.ok(box.height <= 44 && box.width <= 268, JSON.stringify(box));
    const sizes = await toolbar.getByRole('button').evaluateAll(controls =>
      controls.map(el => [el.offsetWidth, el.offsetHeight]));
    assert.equal(sizes.length, 6);
    assert.ok(sizes.every(([w, h]) => w >= 40 && h >= 40), JSON.stringify(sizes));
    await page.setViewportSize({ width: 320, height: 215 });
    await expectSelectionInView(field);
    await button('Жирный').tap();
    await expectSelectionInView(field);
    await button('Тип блока: Текст').tap();
    await expectSelectionInView(field, 'menu');
    const menu = await page.getByRole('menu').boundingBox();
    const task = await item('Задача').boundingBox();
    assert.ok(task.y + task.height <= menu.y + menu.height, 'the first row must fit above the keyboard');
    await item('Задача').tap();
    await expectSelectionInView(field);
    assert.equal(await selection(), 'после работы');
  }
});

test('mobile conversion keeps the selected word in view after wrapping and rotation', async t => {
  const { page, field, button, item, toolbar, selection } = await open(t, true);
  await page.setViewportSize({ width: 390, height: 440 });
  await field.fill('Длинный абзац со словами для проверки. '.repeat(55) + 'Конец истории');
  await field.press('Control+End');
  await field.press('Control+Shift+ArrowLeft');
  await toolbar.waitFor();
  await expectSelectionInView(field);
  await button('Тип блока: Текст').tap();
  await expectSelectionInView(field, 'menu');
  await item('Цитата').tap();
  await expectSelectionInView(field);
  assert.equal(await selection(), 'истории');
  await page.setViewportSize({ width: 844, height: 250 });
  await button('Показать боковую панель').waitFor();
  await expectSelectionInView(field);
  await page.setViewportSize({ width: 390, height: 340 });
  await expectSelectionInView(field);
  await page.keyboard.insertText('романа');
  await toolbar.waitFor({ state: 'detached' });
  assert.ok((await field.inputValue()).endsWith('Конец романа'));
});

test('a phone scroll can put the selected word at either edge without cropping the toolbar', async t => {
  const { page, field, button, select, selection } = await open(t, true);
  await page.setViewportSize({ width: 390, height: 440 });
  await field.fill('Встреча с друзьями. '.repeat(22) + 'пятница ' + 'Список покупок. '.repeat(25));
  await select('пятница');
  await expectSelectionInView(field);
  for (const top of [262, -65, 392, 72]) {
    await field.evaluate((el, y) => {
      const range = document.createRange();
      range.setStart(el.previousElementSibling.firstChild, el.selectionStart);
      range.setEnd(el.previousElementSibling.firstChild, el.selectionEnd);
      let list = el.parentElement;
      while (!/scroll|auto/.test(getComputedStyle(list).overflowY)) list = list.parentElement;
      list.scrollTop += range.getBoundingClientRect().top - y;
    }, top);
    if (top < 0) {
      await page.getByRole('toolbar').waitFor({ state: 'hidden' });
      continue;
    }
    await expectSelectionInView(field);
    const y = await field.evaluate(el => {
      const r = document.createRange();
      r.setStart(el.previousElementSibling.firstChild, el.selectionStart);
      r.setEnd(el.previousElementSibling.firstChild, el.selectionEnd);
      return r.getBoundingClientRect().top;
    });
    assert.ok(Math.abs(y - top) < 2, 'the toolbar must not undo scrolling');
  }
  await button('Жирный').tap();
  assert.equal(await selection(), 'пятница');
  await expectSelectionInView(field);
});
