import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { chromium } from 'playwright';
import { webServer } from '../scripts/serve.mjs';

let browser, server, url;
before(async () => {
  server = webServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  url = 'http://127.0.0.1:' + server.address().port;
  browser = await chromium.launch();
});
after(async () => {
  await browser?.close();
  server?.close();
});

async function open(t, mobile = false) {
  const context = await browser.newContext({
    colorScheme: 'light', locale: 'ru-RU', hasTouch: mobile, isMobile: mobile,
    viewport: mobile ? {width:320,height:568} : {width:1250,height:800},
  });
  const errors = [];
  context.on('page',page=>page.on('pageerror',e=>errors.push(e.message)));
  t.after(async () => {
    await context.close();
    assert.deepEqual(errors,[]);
  });
  context.setDefaultTimeout(5500);
  const page = await context.newPage();
  const button = name => page.getByRole('button', {name, exact:true}).first();
  const title = page.getByRole('textbox', {name:'Название', exact:true});
  const saved = () => page.locator('[aria-label^="Сохранено"]').waitFor();
  const theme = (value,p=page) => p.waitForFunction(v=>document.documentElement.style.colorScheme===v,value);
  await page.goto(url);
  await saved();
  return {context,page,title,button,saved,theme};
}

test('the browser, installable app and settings show the mael name', async t => {
  const {page,button} = await open(t);
  assert.equal(await page.title(), 'mael');
  const manifest = await page.evaluate(async () => {
    const link = document.querySelector('link[rel="manifest"]');
    return (await fetch(link.href)).json();
  });
  assert.equal(manifest.name, 'mael');
  assert.equal(manifest.short_name, 'mael');
  await button('Настройки пространства').click();
  await page.getByText(/^mael \d+\.\d+\.\d+$/).waitFor();
});

test('a theme change preserves the editing session and follows the system only when requested',async t=>{
  const {context,page,title,button,saved,theme} = await open(t);
  const titleColor = () => title.evaluate(el=>getComputedStyle(el).color);
  const light = await titleColor();
  await button('Новая заметка').click();
  await title.fill('Записать до пятницы');
  await title.evaluate(el=>el.setSelectionRange(9,11));
  const node = await title.elementHandle();
  await page.keyboard.press('Control+Shift+l');
  await theme('dark');
  assert.notEqual(await titleColor(), light);
  assert.deepEqual(await node.evaluate(el=>[el===document.activeElement, el.selectionStart, el.selectionEnd]), [true,9,11]);
  await page.keyboard.insertText('после');
  assert.equal(await title.inputValue(),'Записать после пятницы');
  await page.keyboard.press('Control+z');
  assert.equal(await title.inputValue(),'Записать до пятницы');
  await saved();
  await page.reload();
  await theme('dark');
  assert.equal(await title.inputValue(),'Записать до пятницы');
  const second=await context.newPage();
  await second.goto(url);
  await theme('dark',second);
  await button('Включить светлую тему').click();
  await theme('light',second);
  await page.emulateMedia({colorScheme:'dark'});
  assert.equal(await titleColor(),light);
  await button('Настройки пространства').click();
  await page.getByRole('radio',{name:'Системная'}).click();
  await theme('dark');
  await button('Готово').click();
  await page.emulateMedia({colorScheme:'light'});
  await theme('light');
  assert.equal(await titleColor(),light);
});

test('a named workspace is the actual root of the existing tree, with Back and Forward',async t=>{
  const {page,title,button,saved}=await open(t);
  await button('Настройки пространства').click();
  const field=page.getByRole('textbox',{name:'Название пространства'});
  await field.fill('   ');
  await button('Готово').click();
  await page.getByText('Введите название пространства.').waitFor();
  await field.fill('Редакция');
  await button('Готово').click();
  await page.getByRole('link',{name:'Пространство «Редакция»'}).click();
  const heading=page.getByRole('heading',{name:'Редакция'});
  await heading.waitFor();
  assert.ok(page.url().endsWith('#workspace'));
  const rootNames=()=>page.getByRole('link').allInnerTexts();
  const initial=await rootNames();
  assert.ok(initial.some(label=>label.includes('Путешествия')));
  assert.ok(!initial.some(label=>label.includes('Поездка в Японию')));
  await saved();
  await page.reload();
  await heading.waitFor();
  assert.deepEqual(await rootNames(),initial);
  await button('Новая страница').click();
  await title.fill('Статья');
  await saved();
  await button('Назад').click();
  await heading.waitFor();
  await page.getByRole('link',{name:'Статья',exact:true}).waitFor();
  await button('Вперёд').click();
  assert.equal(await title.inputValue(),'Статья');
  await button('Открыть пространство «Редакция»').click();
  await page.getByRole('link',{name:'Путешествия',exact:true}).click();
  await page.getByRole('link',{name:'Поездка в Японию'}).click();
  assert.equal(await title.inputValue(),'Поездка в Японию');
});

test('appearance and the workspace home are accessible on a 320 pixel phone',async t=>{
  const {page,button,theme}=await open(t,true);
  await button('Показать боковую панель').tap();
  await button('Настройки пространства').tap();
  await page.getByRole('radio',{name:'Тёмная'}).tap();
  await theme('dark');
  await button('Готово').tap();
  await button('Открыть пространство «Мои заметки»').tap();
  await page.getByRole('heading',{name:'Мои заметки'}).waitFor();
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  await page.reload();
  await theme('dark');
  await page.getByRole('heading',{name:'Мои заметки'}).waitFor();
  await page.getByRole('link',{name:'Проекты',exact:true}).tap();
  await page.getByRole('link',{name:'Фотоальбом'}).tap();
  await page.getByRole('link',{name:'Фотоальбом'}).tap();
  await page.getByRole('menuitem',{name:'Мои заметки'}).tap();
  await page.getByRole('heading',{name:'Мои заметки'}).waitFor();
});

test('saving appearance in an older settings window preserves a new workspace name',async t=>{
  const {page,context,button}=await open(t);
  await button('Настройки пространства').click();
  const second=await context.newPage();
  await second.goto(url);
  await second.getByRole('button',{name:'Настройки пространства'}).click();
  await second.getByRole('textbox',{name:'Название пространства'}).fill('Фотоархив');
  await second.getByRole('button',{name:'Готово'}).click();
  await page.waitForFunction(()=>document.querySelector('[aria-label="Открыть пространство «Фотоархив»"]'));
  await page.getByRole('radio',{name:'Тёмная'}).click();
  await button('Готово').click();
  await page.reload();
  await button('Открыть пространство «Фотоархив»').click();
  await page.getByRole('heading',{name:'Фотоархив'}).waitFor();
});

test('a long name keeps the settings action reachable on a phone',async t=>{
  const {page,button}=await open(t,true);
  await button('Показать боковую панель').tap();
  await button('Настройки пространства').tap();
  const name='Студия'.repeat(10);
  await page.getByRole('textbox',{name:'Название пространства'}).fill(name);
  await button('Готово').tap();
  await button('Открыть пространство «'+name+'»').tap();
  const settings=button('Изменить название и тему');
  await settings.waitFor();
  const box=await settings.boundingBox();
  assert.ok(box.x >= 0 && box.x+box.width<=320);
  await settings.tap();
  assert.equal(await page.getByRole('textbox',{name:'Название пространства'}).inputValue(),name);
});

test('a phone can move a deep page directly to the root and undo without losing its path',async t=>{
  const {page,button,saved}=await open(t,true);
  await button('Показать боковую панель').tap();
  await button('Список вещей').tap();
  await button('Действия со страницей').tap();
  await page.getByRole('menuitem',{name:'В корень пространства'}).tap();
  await page.getByRole('alert').filter({hasText:'Мои заметки'}).waitFor();
  await button('Отменить').tap();
  await saved();
  await page.reload();
  await saved();
  await page.getByRole('link',{name:'Список вещей',exact:true}).tap();
  await page.getByRole('menuitem',{name:'2. Поездка в Японию',exact:true}).waitFor();
});

test('Back restores the workspace scroll position and undoing deletion keeps it open',async t=>{
  const {page,button,saved}=await open(t);
  await page.setViewportSize({width:1100,height:420});
  await button('Открыть пространство «Мои заметки»').click();
  const guide=page.getByRole('link',{ name:'Как пользоваться',exact:true });
  await guide.scrollIntoViewIfNeeded();
  const before=await guide.boundingBox();
  await guide.click();
  await saved();
  await button('Назад').click();
  await guide.waitFor();
  await page.waitForFunction(y=>{
    const el=document.querySelector('[role=link][aria-label="Как пользоваться"]');
    return el && Math.abs(el.getBoundingClientRect().y-y)<2;
  },before.y);
  await button('Действия со страницей «Как пользоваться»').click();
  await page.getByRole('menuitem',{name:'Удалить'}).click();
  await guide.waitFor({state:'detached'});
  await button('Отменить').click();
  await guide.waitFor();
  await page.getByRole('heading',{name:'Мои заметки'}).waitFor();
});
