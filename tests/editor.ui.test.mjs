// Run against a web export with node --test tests/editor.ui.test.mjs.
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

async function newNote(t, phone = false) {
  const context = await browser.newContext({
    isMobile: phone, hasTouch: phone,
    viewport: phone ? { width: 390, height: 650 } : { width: 1280, height: 780 },
  });
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  await page.goto('http://127.0.0.1:' + server.address().port);
  const title = page.getByRole('textbox', { name: 'Название' });
  await title.waitFor();
  const keys = page.keyboard;
  await keys.press('Control+n');
  await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Название'
    && document.activeElement.value === '');
  const values = () => page.locator('textarea').evaluateAll(nodes => nodes.map(n => n.value));
  return { page, title, keys, values };
}

test('title split, join, paste before matching text and type at the paste boundary', async t => {
  const { keys, values } = await newNote(t);
  await keys.type('Title abc');
  await keys.press('Control+ArrowLeft');
  await keys.press('Enter');
  assert.deepEqual(await values(), ['Title', 'abc']);
  await keys.insertText('abc\nxyz');
  await keys.type('!');
  assert.deepEqual(await values(), ['Title', 'abc', 'xyz!abc']);
  await keys.press('Home');
  await keys.press('Backspace');
  await keys.type('+');
  await keys.press('Enter');
  await keys.press('ArrowLeft');
  await keys.press('Delete');
  assert.deepEqual(await values(), ['Title', 'abc+xyz!abc']);
});

test('checkbox history survives losing text focus, Escape keeps slash text editable', async t => {
  const { page, keys, values } = await newNote(t);
  await keys.press('Enter');
  await keys.type('[] task');
  const box = page.getByRole('checkbox');
  await box.click();
  assert.equal(await box.getAttribute('aria-checked'), 'true');
  await keys.press('Control+z');
  assert.equal(await box.getAttribute('aria-checked'), 'false');
  assert.deepEqual(await values(), ['', 'task']);
  await keys.press('Control+Shift+z');
  assert.equal(await box.getAttribute('aria-checked'), 'true');
  await page.locator('textarea').last().press('End');
  await keys.press('Enter');
  await keys.type('/todo');
  await keys.press('Escape');
  await keys.type(' list');
  assert.deepEqual(await values(), ['', 'task', '/todo list']);
});

test('phone touch commands remain reachable in a long paragraph and at the end of a long note', async t => {
  const { page, keys, values } = await newNote(t, true);
  await keys.press('Enter');
  const paragraph = 'word '.repeat(240);
  await keys.insertText(paragraph);
  await keys.type('/');
  const command = name => page.getByRole('menuitem', { name, exact: true });
  const first = await command('Текст').boundingBox();
  assert(first.y > 0 && first.y + first.height <= page.viewportSize().height);
  await command('Задача').tap();
  await page.getByRole('checkbox').tap();
  assert.equal(await page.getByRole('checkbox').getAttribute('aria-checked'), 'true');
  await page.locator('textarea').last().press('Control+End');
  await keys.press('Enter');
  await keys.press('Enter');
  const lines = Array.from({ length: 250 }, (_, i) => 'line ' + i);
  await keys.insertText(lines.join('\n'));
  await keys.type('!');
  await page.getByLabel('Действия с блоком').tap();
  await command('Дублировать').tap();
  assert.deepEqual(await values(), ['', paragraph, ...lines.slice(0, -1), 'line 249!', 'line 249!']);
  await keys.press('Control+z');
  assert.deepEqual((await values()).slice(-2), ['line 248', 'line 249!']);
});

test('pasting a contract into a blank title preserves paragraphs, numbers and comparisons', async t => {
  const { page, keys, values } = await newNote(t);
  const lines = ['Договор', '12. Проверить', '15. Уточнить', '', 'Порог', '>500 заказов', ''];
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.evaluate(text => navigator.clipboard.writeText(text), lines.join('\n'));
  await keys.press('Control+v');
  assert.deepEqual(await values(), lines);
  await keys.type('27. December');
  lines[lines.length - 1] = '27. December';
  await page.getByText('Сохранено', { exact: true }).waitFor();
  await page.reload();
  await page.locator('textarea').first().waitFor();
  assert.deepEqual(await values(), lines);
});

test('keyboard and pointer block copies keep multiple paragraphs, title and task state', async t => {
  const { page, keys } = await newNote(t);
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await keys.insertText('Статья');
  await keys.press('Enter');
  await keys.insertText('Первый\nВторой\nТретий');
  await keys.press('Control+Enter');
  await page.getByRole('checkbox').click();
  const field = i => page.locator('textarea').nth(i);
  const read = async () => {
    await keys.press('Control+c');
    return page.evaluate(() => navigator.clipboard.readText());
  };
  const text = 'Первый\nВторой\n- [x] Третий';
  await field(1).press('Home');
  await keys.press('Shift+ArrowDown');
  await keys.press('Shift+ArrowDown');
  assert.equal(await read(), text);
  await keys.press('Escape');
  await field(2).click();
  await keys.press('Control+a');
  await keys.press('Control+a');
  assert.equal(await read(), 'Статья\n' + text);
  await field(1).click();
  const from = await field(1).boundingBox();
  const to = await field(3).boundingBox();
  await page.mouse.move(from.x + 1, from.y + 10);
  await page.mouse.down();
  await page.mouse.move(to.x + 90, to.y + 10, { steps: 10 });
  await page.mouse.up();
  assert.equal(await read(), text);
});

test('undo after cursor movement and navigation stays in the original document', async t => {
  const { page, keys, values } = await newNote(t);
  await keys.insertText('Текст');
  await keys.press('Enter');
  await keys.type('Hello, John!');
  await keys.press('Home');
  await keys.type('Oh, ');
  await keys.press('Control+z');
  assert.deepEqual(await values(), ['Текст','Hello, John!']);
  await keys.press('Control+a');
  await keys.press('Backspace');
  await page.getByRole('button', {name:'Дневник',exact:true}).click();
  await page.getByRole('button', {name:'Назад',exact:true}).click();
  await page.locator('textarea').last().click();
  await keys.press('Control+z');
  assert.deepEqual(await values(), ['Текст', 'Hello, John!']);
});

test('a cancelled plus never edits the document and a typed slash cannot delete it', async t => {
  const { page, keys, values } = await newNote(t);
  await keys.press('Enter');
  await keys.type('Weather / fog /del');
  await keys.press('Enter');
  assert.deepEqual(await values(), ['', 'Weather / fog /del', '']);
  await page.locator('textarea').nth(1).hover();
  await page.getByLabel('Добавить блок ниже').click();
  await keys.press('Escape');
  assert.deepEqual(await values(), ['', 'Weather / fog /del', '']);
  await page.locator('textarea').last().click();
  await keys.type('/todo');
  await page.getByRole('menuitem', {name:'Задача',exact:true}).click();
  assert.equal(await page.getByRole('checkbox').count(), 1);
  assert.deepEqual(await values(), ['', 'Weather / fog /del', '']);
});

test('tablet touch menu stays open, supports immediate undo and keeps the caret visible on rotation', async t => {
  const { page, keys, values } = await newNote(t, true);
  await keys.press('Enter');
  await keys.type('/todo');
  await page.getByRole('menuitem', {name:'Задача',exact:true}).tap();
  assert.equal(await page.getByRole('checkbox').count(), 1);
  await keys.press('Enter');
  await page.setViewportSize({ width: 820, height: 920 });
  await keys.insertText('Шарф\nПаспорт');
  await page.locator('textarea').last().tap();
  await page.getByRole('button', { name: 'Действия с блоком' }).tap();
  await page.getByRole('menuitem', { name: 'Удалить', exact: true }).tap();
  assert.deepEqual(await values(), ['', 'Шарф']);
  await page.getByText('Отменить', {exact:true}).tap();
  assert.deepEqual(await values(), ['', 'Шарф', 'Паспорт']);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator('textarea').last().press('End');
  await keys.press('Enter');
  await keys.insertText(Array.from({length:80},(_,i) => 'Строка ' + i).join('\n'));
  await page.setViewportSize({ width: 844, height: 390 });
  await page.waitForFunction(() => {
    const r = document.activeElement.getBoundingClientRect();
    return document.activeElement.value === 'Строка 79' && r.top > 40 && r.bottom <= window.innerHeight;
  });
});

test('vertical arrows preserve the caret column and list Tab indents the current item', async t => {
  const { page, keys } = await newNote(t);
  await keys.press('Enter');
  await keys.insertText('abcdefghi\nabcdefghi');
  const field = i => page.locator('textarea').nth(i);
  await field(1).press('Home');
  for (let i = 0; i < 3; i++) await keys.press('ArrowRight');
  for (const [key, index] of [['ArrowDown',2], ['ArrowUp',1]]) {
    await keys.press(key);
    assert.equal(await field(index).evaluate(el => document.activeElement === el && el.selectionStart), 3);
  }
  await keys.press('Control+Shift+5');
  await field(2).press('Control+Shift+5');
  const x = (await field(2).boundingBox()).x;
  await keys.press('Tab');
  assert.ok((await field(2).boundingBox()).x > x + 10);
  await keys.press('Shift+Tab');
  assert.equal((await field(2).boundingBox()).x, x);
});

test('a saved revision replaces the focused draft and invalidates stale undo', async t => {
  const { page, title, keys, values } = await newNote(t);
  const saved = p => p.getByText('Сохранено', {exact:true}).waitFor();
  await title.fill('Правки к рассказу');
  await keys.press('Enter');
  await keys.insertText('Черновик');
  await saved(page);
  const other = await page.context().newPage();
  other.setDefaultTimeout(6000);
  await other.goto(page.url());
  await saved(other);
  // Build an undo stack in B, then let A edit the same version.
  await other.locator('textarea').nth(1).fill('Другая версия');
  await saved(other);
  await page.bringToFront();
  await page.reload();
  await title.waitFor();
  await page.locator('textarea').nth(1).fill('Новая редакция');
  await keys.press('End');
  await keys.press('Enter');
  await keys.insertText('Финальная сцена');
  await saved(page);

  await other.bringToFront();
  await other.keyboard.press('Escape');
  // A UI-only update refreshes the shared revision, preserving B's mounted editor.
  await other.getByRole('button', { name:'Путешествия', exact:true }).last()
    .getByRole('button', { name:'Свернуть' }).click();
  await saved(other);
  await other.locator('textarea').nth(1).click();
  await other.keyboard.press('Control+z');
  assert.equal(await other.locator('textarea').nth(1).inputValue(), 'Новая редакция');
  await other.keyboard.press('End');
  await other.keyboard.insertText(' рассказа');
  await saved(other);
  await page.reload();
  await title.waitFor();
  assert.deepEqual(await values(), ['Правки к рассказу', 'Новая редакция рассказа', 'Финальная сцена']);
});

test('moving a selected fragment across fields is undone in one step', async t => {
  const { page, keys, values } = await newNote(t);
  const lines = ['Bright morning by the river.', 'Coffee with Vera.', 'Walked home before the storm.'];
  await keys.press('Enter');
  await keys.insertText(lines.join('\n'));
  const first = page.locator('textarea').nth(1);
  await first.press('Control+a');
  const a = await first.boundingBox(), b = await page.locator('textarea').nth(3).boundingBox();
  await page.mouse.move(a.x + 55, a.y + 10);
  await page.mouse.down();
  await page.mouse.move(b.x + 130, b.y + 12, { steps: 12 });
  await page.mouse.up();
  assert.equal((await values())[1], '');
  await keys.press('Control+z');
  assert.deepEqual(await values(), ['', ...lines]);
});

test('the web keyboard fallback joins an empty paragraph only outside composition', async t => {
  const { page, keys, values } = await newNote(t, true);
  await keys.press('Enter');
  await keys.insertText('Начало');
  await keys.press('Enter');
  const send = isComposing => page.evaluate(composing => {
    document.activeElement.dispatchEvent(new InputEvent('beforeinput', {
      bubbles:true, cancelable:true, inputType:'deleteContentBackward', isComposing:composing,
    }));
  }, isComposing);
  await send(true);
  assert.deepEqual(await values(), ['', 'Начало', '']);
  await send(false);
  assert.deepEqual(await values(), ['', 'Начало']);
});

test('quick deletion and replacement each undo in a single step in title and body', async t => {
  const { page, keys, values } = await newNote(t);
  for (const index of [0, 1]) {
    if (index === 1) await keys.press('Enter');
    await keys.type('Old');
    await page.getByText('Сохранено', { exact: true }).waitFor();
    await keys.press('Control+a');
    await keys.press('Backspace');
    assert.equal((await values())[index], '');
    await keys.press('Control+z');
    assert.equal((await values())[index], 'Old');
    await keys.press('Control+a');
    await keys.type('New');
    assert.equal((await values())[index], 'New');
    await keys.press('Control+z');
    assert.equal((await values())[index], 'Old');
    await keys.press('Control+y');
    assert.equal((await values())[index], 'New');
    await keys.press('End');
    await keys.type(' text');
    await keys.press('Backspace');
    await keys.press('Backspace');
    await keys.press('Control+z');
    assert.equal((await values())[index], 'New text');
    await keys.press('End');
  }
});

test('whole-note copy protects the underlying field until Escape or a cursor move', async t => {
  const { page, keys, values } = await newNote(t);
  await page.context().grantPermissions(['clipboard-read','clipboard-write']);
  const original = ['Story', 'First paragraph', 'Last paragraph'];
  await keys.insertText(original.join('\n'));
  const last = page.locator('textarea').last();
  const selectAll = async () => {
    await keys.press('Control+a');
    await keys.press('Control+a');
    assert.ok(await last.evaluate(el => el.selectionStart === el.selectionEnd));
  };
  await selectAll();
  await keys.press('Control+c');
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), original.join('\n'));
  await keys.type('test');
  await keys.press('Backspace');
  await keys.press('Control+x');
  await keys.press('Control+v');
  await keys.insertText('текст');
  assert.deepEqual(await values(), original);
  await keys.press('Escape');
  await keys.type('!');
  assert.equal(await last.inputValue(), 'Last paragraph!');
  await selectAll();
  await keys.press('Home');
  await keys.type('Start ');
  assert.equal(await last.inputValue(), 'Start Last paragraph!');
  await selectAll();
  await last.click();
  await keys.press('End');
  await keys.type('?');
  await page.getByText('Сохранено', {exact:true}).waitFor();
  await page.reload();
  await last.waitFor();
  assert.deepEqual(await values(), ['Story', 'First paragraph', 'Start Last paragraph!?']);
});
