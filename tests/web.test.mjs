// Exercise the exported build with isolated browser profiles, never the owner's data.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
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

async function workspace(t, phone = false) {
  const page = await browser.newPage({
    locale: 'ru-RU', hasTouch: phone, isMobile: phone,
    viewport: phone ? {width:390,height:844} : {width:1280,height:850},
  });
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('request', req => {
    const url = new URL(req.url());
    if (url.protocol.startsWith('http') && url.origin !== base) errors.push(req.url());
  });
  page.setDefaultTimeout(6000);
  t.after(async () => {
    await page.close();
    assert.deepEqual(errors, []);
  });
  const button = name => page.getByRole('button', { name, exact: true });
  const title = page.getByRole('textbox', { name:'Название' });
  const saved = () => page.getByText('Сохранено',{exact:true}).waitFor();
  const menu = async label => {
    await button('Действия со страницей').click();
    await page.getByText(label,{exact:true}).last().click();
  };
  await page.goto(base);
  await title.waitFor();
  return {page, button, title, saved, menu};
}

test('edit a new nested page, search by body, reopen offline and restore from trash', async t => {
  const {page,button,title,saved,menu} = await workspace(t);
  const parent = button('Поездка в Японию').last();
  await parent.hover();
  await parent.getByRole('button',{name:'Добавить вложенную заметку'}).click();
  await title.fill('Билеты');
  await title.press('Enter');
  const body = page.getByRole('textbox').nth(1);
  await body.fill('Вечерний экспресс');
  await body.press('End');
  await body.press('Enter');
  await page.keyboard.type('/todo');
  await page.getByText('Задача',{exact:true}).waitFor();
  await page.keyboard.press('Enter');
  await page.keyboard.insertText('Сверить расписание');
  await page.getByRole('checkbox').click();
  await saved();
  await button('Дневник').click();
  await page.keyboard.press('Control+k');
  const search = page.getByRole('textbox',{name:'Поиск'});
  await search.fill('экспресс');
  await search.press('Enter');
  assert.equal(await title.inputValue(),'Билеты');
  await saved();
  await page.waitForFunction(() => navigator.serviceWorker.controller?.state==='activated');
  await page.context().setOffline(true);
  await page.reload();
  assert.equal(await title.inputValue(),'Билеты');
  assert.equal(await body.inputValue(),'Вечерний экспресс');
  assert.equal(await page.getByRole('textbox').nth(2).inputValue(),'Сверить расписание');
  assert.equal(await page.getByRole('checkbox').getAttribute('aria-checked'),'true');
  await menu('Удалить');
  await button('Корзина').click();
  await button('Восстановить').click();
  await page.keyboard.press('Escape');
  await button('Билеты').click();
  assert.equal(await title.inputValue(),'Билеты');
  assert.equal(await body.inputValue(),'Вечерний экспресс');
});

test('drag a branch, collapse its new parent and reload', async t => {
  const {page,button,saved} = await workspace(t);
  const target=button('Проекты');
  const source=button('Путешествия');
  await source.dragTo(target);
  await target.getByRole('button',{name:'Свернуть'}).click();
  await source.waitFor({state:'hidden'});
  await saved();
  await page.reload();
  await target.waitFor();
  assert.equal(await source.count(),0);
  await target.getByRole('button',{name:'Развернуть'}).click();
  await source.waitFor();
  await button('Список вещей').click();
  await page.getByRole('link',{name:'Проекты'}).waitFor();
});

test('phone drawer, selection, checkbox and comfortable reading width', async t => {
  const {page,button,title} = await workspace(t,true);
  assert.equal(await title.inputValue(),'Поездка в Японию');
  const check=page.getByRole('checkbox').first();
  await check.tap();
  assert.equal(await check.getAttribute('aria-checked'),'false');
  await button('Показать боковую панель').tap();
  await button('Дневник').tap();
  assert.equal(await title.inputValue(),'Дневник');
  await button('Назад').tap();
  assert.equal(await title.inputValue(),'Поездка в Японию');
  assert.equal(await check.getAttribute('aria-checked'),'false');
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
});

test('move to another branch from the menu, set an icon, change the cover and pin', async t => {
  const {page,button,title,saved,menu} = await workspace(t);
  await button('Лиссабон').click();
  await menu('Переместить в…');
  await page.getByText('Проекты',{exact:true}).last().click();
  await page.getByText('В конец',{exact:true}).click();
  await page.getByRole('link',{name:'Проекты'}).waitFor();
  await button('Сменить иконку').click();
  await button('Кофе').click();
  await menu('Убрать обложку');
  await menu('Добавить в избранное');
  await saved();
  await page.reload();
  assert.equal(await title.inputValue(),'Лиссабон');
  assert.equal(await button('Лиссабон').count(),2);
  await button('Убрать из избранного').click();
  assert.equal(await button('Лиссабон').count(),1);
  await menu('Добавить обложку');
  await button('Обложка «Лес»').click();
  await menu('Удалить');
  await page.getByText('Отменить',{exact:true}).click();
  assert.equal(await title.inputValue(),'Лиссабон');
});

test('only hovering the title reveals page actions and the pointer can reach them across the gap', async t => {
  const { page, button, title } = await workspace(t);
  await button('Новая заметка').first().click();
  await title.fill('Прогулка в лесу');
  await title.press('Enter');
  const body = page.getByRole('textbox').nth(1);
  await body.fill('Взять термос');
  const icon = button('Добавить иконку');
  const cover = button('Добавить обложку');
  const hidden = async () => {
    assert.equal(await icon.isVisible(), false);
    assert.equal(await cover.isVisible(), false);
  };
  await body.hover();
  await hidden();
  const box = await title.boundingBox();
  for (const y of [box.y - 52, box.y - 4, box.y + box.height + 6]) {
    await page.mouse.move(box.x + 80, y);
    await hidden();
  }
  await title.hover();
  await icon.waitFor();
  await cover.waitFor();
  await body.hover();
  await icon.waitFor({ state: 'hidden' });
  await hidden();

  const clickFromTitle = async action => {
    await title.hover();
    const target = await action.boundingBox();
    await page.mouse.move(target.x + target.width / 2, target.y + target.height / 2, { steps: 16 });
    await page.mouse.down();
    await page.mouse.up();
  };
  await clickFromTitle(icon);
  await button('Кофе').click();
  await button('Сменить иконку').waitFor();
  await body.hover();
  await hidden();
  await clickFromTitle(cover);
  await button('Обложка «Лес»').click();
  await title.hover();
  await hidden();
});

test('immediate reload preserves the last keystroke', async t => {
  const {page,title,saved} = await workspace(t);
  await saved();
  await title.fill('Закрыть сразу');
  await page.reload();
  assert.equal(await title.inputValue(),'Закрыть сразу');
});
