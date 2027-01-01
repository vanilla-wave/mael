import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { once } from 'node:events';
import { chromium } from 'playwright';
import { webServer } from '../scripts/serve.mjs';
import { until } from './support/until.ts';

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

const plans = 'Планы на неделю';
const trip = 'Поездка в Японию';

async function open(t, width = 1200, hasTouch = false) {
  const page = await browser.newPage({ viewport: { width, height: 740 }, hasTouch });
  page.setDefaultTimeout(4500);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  t.after(async () => {
    await page.close();
    assert.deepEqual(errors, []);
  });
  const button = name => page.getByRole('button', { name, exact: true });
  const title = page.getByRole('textbox', { name: 'Название', exact: true });
  const unpin = name => button('Убрать из избранного «' + name + '»');
  const saved = () => page.locator('[aria-label^="Сохранено"]').waitFor();
  await page.goto('http://127.0.0.1:' + server.address().port);
  await saved();
  return { page, button, title, unpin, saved };
}

test('hovering a favorite lets me unpin and undo without switching notes or losing a selection', async t => {
  const { page, button, title, unpin } = await open(t);
  const start = page.url();
  await title.focus();
  await title.evaluate(el => el.setSelectionRange(1, 5));
  assert.equal(await unpin(plans).count(), 0);
  await button(plans).first().hover();
  assert.equal(await unpin(plans).getAttribute('title'), 'Убрать из избранного «' + plans + '»');
  await unpin(plans).click();
  assert.equal(await button(plans).count(), 1);
  assert.equal(page.url(), start);
  assert.deepEqual(await title.evaluate(el => [el === document.activeElement, el.selectionStart, el.selectionEnd]), [true, 1, 5]);
  await button('Отменить').click();
  assert.equal(await button(plans).count(), 2);
  assert.equal(await title.inputValue(), trip);
});

test('keyboard unpin works on the open favorite, preserves its children and survives reload', async t => {
  const { page, button, title, unpin, saved } = await open(t);
  await button(trip).first().focus();
  await unpin(trip).waitFor();
  for (let i = 0; i < 3; ++i) {
    await page.keyboard.press('Tab');
    if (await unpin(trip).evaluate(el => el === document.activeElement)) break;
  }
  assert.ok(await unpin(trip).evaluate(el => el === document.activeElement));
  await page.keyboard.press('Enter');
  await button('Добавить в избранное').waitFor();
  await saved();
  await page.reload();
  await saved();
  assert.equal(await button(trip).count(), 1);
  assert.equal(await button(plans).count(), 2);
  assert.equal(await title.inputValue(), trip);
  assert.ok(await button('Список вещей').isVisible());
});

test('touch favorites have a direct star and a menu, including on narrow phones', async t => {
  for (const width of [320, 820]) {
    const { page, button, unpin } = await open(t, width, true);
    const start = page.url();
    if (width === 320) await button('Показать боковую панель').tap();
    for (const name of [plans, trip]) {
      const favorite = button(name).first();
      const more = favorite.getByRole('button', { name: 'Действия', exact: true });
      await unpin(name).waitFor();
      // The sidebar slides in for 220 ms, and a star measured on the way can come out 39.99998 wide (#10):
      // measure once nothing above it is moved any more.
      await until('nothing above the star moved', () => unpin(name).evaluate(el => {
        for (let node = el; node; node = node.parentElement) {
          const { transform } = getComputedStyle(node);
          if (transform !== 'none' && !new DOMMatrixReadOnly(transform).isIdentity) return false;
        }
        return true;
      }));
      const box = await unpin(name).boundingBox();
      assert.ok(box.width >= 40 && box.height >= 40, JSON.stringify(box));
      assert.ok(await favorite.getByText(name, { exact: true }).evaluate(el => el.scrollWidth <= el.clientWidth));
      await more.tap();
      await page.getByRole('menuitem', { name: 'Новая вложенная заметка' }).waitFor();
      await page.keyboard.press('Escape');
      await unpin(name).tap();
      assert.equal(await button(name).count(), 1);
      assert.equal(page.url(), start);
    }
    assert.equal(await page.getByText('Избранное', { exact: true }).count(), 0);
    assert.ok(await button('Список вещей').isVisible());
    await button('Отменить').tap();
    assert.equal(await button(trip).count(), 2);
  }
});
