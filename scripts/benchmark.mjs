// Use an ephemeral Chromium profile and port. Never open the owner's notebook.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { chromium } from 'playwright';
import { webServer } from './serve.mjs';

const browser = await chromium.launch();
const server = webServer().listen(0, '127.0.0.1');
try {
  await once(server, 'listening');
  const page = await browser.newPage({ viewport: { width: 1360, height: 840 } });
  await page.goto('http://127.0.0.1:' + server.address().port);
  const ready = page.getByText('Сохранено', {exact: true});
  await ready.waitFor();
  await page.evaluate(async () => {
    await navigator.serviceWorker.ready;
    const request = indexedDB.open('listy');
    const db = await new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const tx = db.transaction(['notes','meta'], 'readwrite');
    const notes = tx.objectStore('notes');
    const now = Date.now();
    notes.clear();
    for (let i = 0; i < 10000; ++i) {
      const id = 'p' + i;
      notes.put(JSON.stringify({
        id, parentId: i % 100 ? 'p' + (i - i % 100) : null,
        title: 'Заметка ' + i, favorite: false, order: i, createdAt: now, updatedAt: now,
        deletedAt: null, icon: '', cover: '', blocks: [
          {id: 'a', type: 'text', text: 'План прогулки, день ' + i},
          {id: 'b', type: 'todo', text: 'Взять камеру', checked:false},
        ],
      }), id);
    }
    tx.objectStore('meta').put(JSON.stringify({selectedId:'p1',expanded:['p0']}), 'ui');
    await new Promise((resolve, reject) => {
      tx.oncomplete = resolve;
      tx.onabort = () => reject(tx.error);
    });
    db.close();
  });
  await page.reload();
  const title = page.getByRole('textbox', {name:'Название'});
  assert.equal(await title.inputValue(), 'Заметка 1');
  const opened = await page.evaluate(() => performance.now());
  const body = page.getByRole('textbox').nth(1);
  await body.focus();
  await body.press('End');
  const samples = await body.evaluate(async field => {
    const times = [];
    const change = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
    for (let i = 0; i < 55; ++i) {
      await new Promise(requestAnimationFrame);
      const start = performance.now();
      change.call(field, field.value + 'а');
      field.dispatchEvent(new InputEvent('input', { bubbles:true, inputType:'insertText', data:'а' }));
      await Promise.resolve();
      if (i >= 5) times.push(performance.now() - start);
    }
    return times.sort((a,b) => a-b);
  });
  await ready.waitFor();
  await page.reload();
  assert((await body.inputValue()).endsWith('а'.repeat(55)));
  await page.keyboard.press('Control+k');
  const search = page.getByRole('textbox', {name:'Поиск'});
  await search.waitFor();
  const start = performance.now();
  await search.fill('прогулки 9999');
  await page.getByText('Заметка 9999', {exact:true}).waitFor();
  console.table({
    'Заметок': 10000,
    'Перезагрузка до чтения заголовка, мс': Math.round(opened),
    'Обработка input без отрисовки, медиана, мс': samples[25].toFixed(2),
    'Обработка input без отрисовки, p95, мс': samples[47].toFixed(2),
    'Поиск до появления результата с учётом Playwright, мс': Math.round(performance.now()-start),
  });
} finally {
  await browser.close();
  server.close();
}
