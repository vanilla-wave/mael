import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { chromium } from 'playwright';
import { webServer } from '../scripts/serve.mjs';

let browser, server;
before(async () => {
  server = webServer().listen(0,'127.0.0.1');
  await once(server,'listening');
  browser = await chromium.launch();
});
after(async () => {
  await browser?.close();
  server?.close();
});

async function open(t, width=1200, height=840) {
  const page = await browser.newPage({viewport:{width,height},locale:'ru-RU'});
  page.setDefaultTimeout(4500);
  const errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  t.after(async()=>{await page.close();assert.deepEqual(errors,[])});
  const btn=name=>page.getByRole('button',{name,exact:true}).first();
  const menu=async name=>{
    await btn('Действия со страницей').click();
    await page.getByRole('menuitem',{name,exact:true}).click();
  };
  const y=async name=>(await btn(name).boundingBox()).y;
  const saved=()=>page.getByText('Сохранено',{exact:true}).waitFor();
  await page.goto('http://127.0.0.1:'+server.address().port);
  await saved();
  return {page,btn,menu,y,saved};
}

test('reorder via page menu can be undone in place, including after the move was saved',async t=>{
  const {page,btn,menu,y,saved}=await open(t);
  await btn('Идеи').click();
  assert.ok(await y('Идеи') < await y('Книжная полка'));
  await menu('Опустить ниже');
  await saved();
  assert.ok(await y('Идеи') > await y('Книжная полка'));
  assert.equal(await btn('Отменить').count(),1,'Порядок изменился, но у переноса нет отмены');
  await btn('Отменить').click();
  await saved();
  await page.reload();
  await saved();
  assert.ok(await y('Идеи') < await y('Книжная полка'));
});

test('sibling destinations with identical names can be told apart by their content', async t => {
  const {page,btn,menu}=await open(t);
  for (const line of ['Компания А','Компания Б']) {
    await btn('Новая заметка').click();
    const title=page.getByRole('textbox',{name:'Название'});
    await title.fill('Встречи');
    await title.press('Enter');
    await page.keyboard.insertText(line);
  }
  await btn('Идеи').click();
  await menu('Переместить в…');
  await page.getByPlaceholder('Найти страницу…').fill('встречи');
  const candidates=await page.getByRole('dialog').getByRole('button').filter({hasText:'Встречи'}).allInnerTexts();
  assert.equal(new Set(candidates).size,2,'Обе папки показаны одинаково');
  assert.match(candidates[0],/Компания А/);
  assert.match(candidates[1],/Компания Б/);
});

test('Enter accepts a single match even with only 180 pixels above the keyboard', async t=>{
  const {page,menu}=await open(t,844,390);
  await menu('Переместить в…');
  const query=page.getByPlaceholder('Найти страницу…');
  await query.fill('Фотоальбом');
  await page.setViewportSize({width:844,height:180});
  // Enter may arrive on the first frame of the software keyboard resize,
  // while the title is visible but the path underneath it is still clipped.
  await page.waitForFunction(()=>window.innerHeight===180);
  await query.press('Enter');
  await page.getByRole('link',{name:'Фотоальбом',exact:true}).waitFor();
});

test('lifting a branch places it after its former parent, then undo returns it', async t=>{
  const {page,menu,btn,y}=await open(t);
  await menu('На уровень выше');
  const parent=page.getByRole('link',{name:'Путешествия',exact:true});
  assert.equal(await parent.count(),0);
  const branch=page.locator('[draggable=true][aria-label="Поездка в Японию"]');
  assert.ok((await branch.boundingBox()).y > await y('Лиссабон'));
  assert.ok((await branch.boundingBox()).y < await y('Проекты'));
  await btn('Отменить').click();
  await parent.waitFor();
  await btn('Список вещей').click();
  await parent.waitFor();
});
