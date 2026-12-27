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
  const page = await browser.newPage({
    isMobile: phone, hasTouch: phone,
    viewport: phone ? { width: 390, height: 650 } : { width: 1280, height: 780 },
  });
  t.after(() => page.close());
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
