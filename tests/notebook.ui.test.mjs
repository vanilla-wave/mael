import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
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

async function notebook(t) {
  const context = await browser.newContext({ locale: 'ru-RU', permissions: ['clipboard-read','clipboard-write'] });
  const errors = [];
  context.on('page', p => p.on('pageerror', e => errors.push(e.message)));
  t.after(async () => {
    await context.close();
    assert.deepEqual(errors, []);
  });
  context.setDefaultTimeout(7000);
  return async (url = base) => {
    const page = await context.newPage();
    const title = page.getByRole('textbox', { name: 'Название' });
    const body = page.getByRole('textbox').nth(1);
    const btn = name => page.getByRole('button', { name, exact: true }).first();
    const save = () => page.getByText('Сохранено', { exact: true }).waitFor();
    await page.goto(url);
    await save();
    return { page, title, body, btn, save };
  };
}

test('immediate refocus on another tab preserves saved paragraphs', async t => {
  const open = await notebook(t);
  const a = await open(), b = await open();
  await b.btn('Дневник').click();
  await b.save();
  await a.body.fill('Вторая версия');
  await a.body.press('End');
  await a.body.press('Enter');
  await a.page.keyboard.insertText('Не забыть финальную сцену у моря.');
  await a.save();
  await b.btn('Поездка в Японию').click();
  await b.body.click();
  await b.save();
  assert.equal(await b.body.inputValue(), 'Вторая версия');
  await b.body.press('End');
  await b.page.keyboard.insertText(' — новая глава');
  await b.save();
  await b.page.reload();
  await b.save();
  assert.equal(await b.body.inputValue(), 'Вторая версия — новая глава');
  assert.equal(await b.page.getByRole('textbox').nth(2).inputValue(), 'Не забыть финальную сцену у моря.');
});

test('typing through a write conflict retains focus and offers both versions', async t => {
  const open = await notebook(t);
  const a = await open(), b = await open();
  await a.body.fill('Из первой вкладки');
  await a.save();
  await b.body.focus();
  await b.body.press('Control+a');
  await b.page.keyboard.type('abcdefghijklmno', { delay: 55 });
  await b.save();
  assert.equal(await b.body.inputValue(), 'abcdefghijklmno');
  assert.ok(await b.body.evaluate(e=>document.activeElement===e));
  await b.btn('Сравнить').click();
  const modal = b.page.getByRole('dialog');
  assert.match(await modal.innerText(), /Из первой вкладки/);
  assert.match(await modal.innerText(), /abcdefghijklmno/);
  await b.btn('Оставить обе версии').click();
  await b.save();
  await b.page.reload();
  await b.save();
  assert.equal(await b.body.inputValue(), 'abcdefghijklmno');
  assert.equal(await b.btn('Сравнить').count(), 0);
});

test('browser history restores reading position and a page link opens in the same profile', async t => {
  const open = await notebook(t);
  const { page, btn, title, save } = await open();
  await page.setViewportSize({ width: 1060, height: 530 });
  const link = page.getByRole('link',{name:'Список вещей',exact:true});
  await link.scrollIntoViewIfNeeded();
  const readingY = () => title.evaluate(el => el.getBoundingClientRect().top);
  const position = await readingY();
  assert.ok(position < 0);
  await link.click();
  await save();
  const copied = page.url();
  assert.match(copied, /#note=packing/);
  await page.goBack();
  await page.waitForFunction(()=>document.querySelector('textarea')?.value==='Поездка в Японию');
  assert.ok(Math.abs(await readingY() - position) < 5, 'same reading position');
  await page.goForward();
  await page.waitForFunction(()=>document.querySelector('textarea')?.value==='Список вещей');
  await btn('Дневник').click();
  await save();
  const tab = await open(copied);
  assert.equal(await tab.title.inputValue(), 'Список вещей');
});

test('archive file round trip and whole note copy work through the actual menus', async t => {
  const open = await notebook(t);
  const { page,btn,title,save } = await open();
  await btn('Действия со страницей').click();
  await page.getByText('Копировать заметку',{exact:true}).click();
  await page.getByText('Заметка скопирована',{exact:true}).waitFor();
  const text = await page.evaluate(()=>navigator.clipboard.readText());
  assert.match(text,/Поездка в Японию/);
  assert.match(text,/Купить билеты/);
  await btn('Архив заметок').click();
  const download = page.waitForEvent('download');
  await btn('Сохранить архив').click();
  const file = await download;
  assert.match(file.suggestedFilename(), /^mael-.*\.json$/);
  const buffer = await readFile(await file.path());
  const count = JSON.parse(buffer.toString()).notes.length;
  assert.ok(count >= 6);
  await title.fill('Моя версия');
  await save();
  await btn('Архив заметок').click();
  const choose = page.waitForEvent('filechooser');
  await btn('Выбрать архив').click();
  await (await choose).setFiles({name:'Listy.json',mimeType:'application/json',buffer});
  await btn('Добавить записи').click();
  await save();
  await page.reload();
  await save();
  assert.equal(await title.inputValue(),'Поездка в Японию');
  await btn('Моя версия').click();
  assert.equal(await title.inputValue(),'Моя версия');
});

test('archive refreshes before download and a legacy journal never blocks future saves', async t => {
  const open = await notebook(t);
  const a = await open(), b = await open();
  await a.btn('Новая заметка').click();
  await a.title.fill('Утренние дела');
  await a.save();
  await b.btn('Архив заметок').click();
  const download = b.page.waitForEvent('download');
  await b.btn('Сохранить архив').click();
  const file = await download;
  const data = JSON.parse(await readFile(await file.path(),'utf8'));
  assert.ok(data.notes.some(n => n.title === 'Утренние дела'));
  await b.page.evaluate(note => {
    localStorage.setItem('listy:pending:old-tab', JSON.stringify([{
      revision:'previous', nextRevision:'next', put:[['japan',JSON.stringify({...note,title:'Старая правка'})]],remove:[]
    }]));
    localStorage.setItem('listy:pending:damaged','[');
  },data.notes.find(n=>n.id==='japan'));
  await b.page.reload();
  await b.save();
  assert.equal(await b.title.inputValue(),'Старая правка');
  await b.btn('Сравнить').waitFor();
  await b.title.fill('Новая правка');
  await b.save();
  await b.page.reload();
  await b.save();
  assert.equal(await b.title.inputValue(),'Новая правка');
  const keys = await b.page.evaluate(()=>Object.keys(localStorage));
  assert.ok(keys.includes('listy:pending:damaged'));
  assert.ok(!keys.includes('listy:pending:old-tab'));
  await b.btn('Архив заметок').click();
  await b.btn('Сохранить исходные данные').waitFor();
});

test('a denied read cannot expose sample pages over the user’s notebook', async t => {
  const open = await notebook(t);
  const {page,title,save,btn} = await open();
  await title.fill('Мои записи');
  await save();
  await page.addInitScript(()=>{
    const old=IDBFactory.prototype.open;
    window.retryRead=()=>{IDBFactory.prototype.open=old};
    IDBFactory.prototype.open=()=>{throw new Error('Read blocked')};
  });
  await page.reload();
  await btn('Попробовать снова').waitFor();
  assert.equal(await title.count(),0);
  await page.evaluate(()=>window.retryRead());
  await btn('Попробовать снова').click();
  await save();
  assert.equal(await title.inputValue(),'Мои записи');
});

test('the browser asks before closing when neither storage nor the draft journal can write', async t => {
  const open = await notebook(t);
  const { page, title, save } = await open();
  await page.evaluate(()=>{
    const tx=IDBDatabase.prototype.transaction;
    IDBDatabase.prototype.transaction=function(stores,mode,...args){
      if(mode==='readwrite'&&!window.permitWrite) throw new DOMException('Quota','QuotaExceededError');
      return tx.call(this,stores,mode,...args);
    };
    Storage.prototype.setItem=()=>{throw new DOMException('Quota','QuotaExceededError')};
  });
  await title.click();
  await title.fill('Единственная копия');
  await page.getByText(/Последние изменения не сохранены/).waitFor();
  const dialog = page.waitForEvent('dialog');
  await page.close({ runBeforeUnload:true });
  const prompt = await dialog;
  assert.equal(prompt.type(),'beforeunload');
  await prompt.dismiss();
  await page.evaluate(()=>window.permitWrite=true);
  await save();
  await page.reload();
  assert.equal(await title.inputValue(),'Единственная копия');
});

test('a mobile drawer traps keyboard input and releases the editor on close', async t => {
  const open = await notebook(t);
  const {page,title} = await open();
  await page.setViewportSize({width:390,height:844});
  await title.click();
  const original = await title.inputValue();
  await page.keyboard.press('Control+Backslash');
  await page.getByRole('button',{name:'Архив заметок',exact:true}).waitFor();
  for (let i=0;i<9;i++) await page.keyboard.press('Tab');
  await page.keyboard.insertText('Скрытый ввод');
  await page.keyboard.press('Escape');
  await title.waitFor();
  assert.equal(await title.inputValue(),original);
  assert.ok(await title.evaluate(el => el === document.activeElement));
});

test('browser and notebook back skip removed entries without leaving the app', async t => {
  const open = await notebook(t);
  const {page,btn,save} = await open();
  await page.goto('about:blank');
  await page.goto(base);
  await save();
  await btn('Дневник').click();
  await btn('Действия со страницей').click();
  await page.getByRole('menuitem',{name:'Удалить',exact:true}).click();
  await save();
  await page.goBack();
  await page.waitForFunction(()=> location.hash === '#note=japan');
  assert.ok(await btn('Назад').isDisabled());
  await page.reload();
  await save();
  assert.ok(await btn('Вперёд').isEnabled());
  await btn('Вперёд').click();
  await page.waitForFunction(()=>location.hash!=='#note=japan');
  assert.ok(page.url().startsWith(base));
});

test('failed offline setup is visible and can be retried without leaving the page', async t => {
  const context = await browser.newContext();
  t.after(()=>context.close());
  const page=await context.newPage();
  page.setDefaultTimeout(12000);
  let fail = true;
  await context.route('**/sw.js', route=>fail?route.fulfill({status:503,body:'Unavailable'}):route.continue());
  await page.goto(base);
  await page.getByRole('button',{name:'Архив заметок',exact:true}).click();
  const retry=page.getByRole('button',{name:'Повторить загрузку для офлайн-режима'});
  await retry.waitFor();
  fail=false;
  await retry.click();
  await page.getByText('Приложение готово к запуску без сети.',{exact:true}).waitFor();
  await context.setOffline(true);
  await page.reload();
  await page.getByText('Сохранено',{exact:true}).waitFor();
});

test('wheel navigation in Move cannot send a note to a hidden parent', async t => {
  const open = await notebook(t);
  const {page,btn} = await open();
  await page.setViewportSize({width:1090,height:520});
  await btn('Идеи').click();
  await btn('Действия со страницей').click();
  await page.getByRole('menuitem',{name:'Переместить в…'}).click();
  const field = page.getByRole('textbox',{name:'Найти страницу'});
  await field.press('ArrowDown');
  const rect = await field.boundingBox();
  await page.mouse.move(rect.x+rect.width*0.7,rect.y+rect.height+35);
  await page.mouse.wheel(0,1500);
  await page.waitForFunction(() => {
    const el=document.querySelector('[aria-label="Найти страницу"]');
    const row=document.getElementById(el.getAttribute('aria-activedescendant'));
    return row && !row.innerText.includes('Планы на неделю') && row.getBoundingClientRect().top>=el.getBoundingClientRect().bottom;
  });
  await field.press('Enter');
  assert.equal(await page.getByRole('link',{name:'Планы на неделю',exact:true}).count(),0);
});

test('back releases the old tree button and the next space cannot reopen it', async t => {
  const open = await notebook(t);
  const {page,btn,title} = await open();
  await btn('Дневник').click();
  await btn('Идеи').click();
  await page.keyboard.press('Control+[');
  await page.waitForFunction(()=>location.hash==='#note=journal');
  await page.keyboard.press('Space');
  assert.equal(await title.inputValue(),'Дневник');
});
