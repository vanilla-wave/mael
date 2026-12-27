// Dragging notes in the sidebar tree, with real mouse movement in an isolated browser profile.
// LISTY_WEB_DIR selects a web export other than dist.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { chromium } from 'playwright';
import serveStatic from 'serve-static';
import { webServer } from '../scripts/serve.mjs';

const ROW = '[draggable=true]';
let browser, server;
before(async () => {
  const directory = process.env.LISTY_WEB_DIR;
  if (directory) {
    const serve = serveStatic(resolve(directory), { redirect: false });
    server = createServer((req, res) => serve(req, res, () => { res.writeHead(404); res.end(); }));
  } else server = webServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  browser = await chromium.launch();
});
after(async () => {
  await browser?.close();
  server?.close();
});

/** Opens a notebook made only of `tree`: { name: { child: {} } }. Branches start expanded except `closed`. */
async function open(t, tree, closed = [], options = {}) {
  const page = await browser.newPage({ viewport: { width: 1100, height: 700 }, ...options });
  page.setDefaultTimeout(4000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  t.after(async () => {
    await page.close();
    assert.deepEqual(errors, []);
  });
  const notes = [];
  const expanded = [];
  const walk = (level, parentId) => Object.entries(level).forEach(([id, kids], order) => {
    notes.push({
      id, parentId, order, title: id, icon: '', cover: '', blocks: [], favorite: false,
      deletedAt: null, createdAt: 1, updatedAt: 1,
    });
    if (Object.keys(kids).length && !closed.includes(id)) expanded.push(id);
    walk(kids, id);
  });
  walk(tree, null);

  const saved = () => page.getByText('Сохранено', { exact: true }).waitFor();
  await page.goto('http://127.0.0.1:' + server.address().port);
  await saved();
  await page.evaluate(({ notes, ui }) => new Promise((done, fail) => {
    const req = indexedDB.open('listy');
    req.onerror = () => fail(req.error);
    req.onsuccess = () => {
      const tx = req.result.transaction(['notes', 'meta'], 'readwrite');
      tx.objectStore('notes').clear();
      for (const note of notes) tx.objectStore('notes').put(JSON.stringify(note), note.id);
      tx.objectStore('meta').put(JSON.stringify(ui), 'ui');
      tx.oncomplete = () => { req.result.close(); done(); };
      tx.onabort = () => fail(tx.error);
    };
  }), { notes, ui: { selectedId: notes[0].id, expanded } });
  await page.reload();
  const row = (id) => page.locator(`${ROW}[aria-label="${id}"]`);
  await row(notes[0].id).waitFor();

  /** Visible rows as "parent/child" paths, read back from the indents. */
  const shape = () => page.locator(ROW).evaluateAll((rows) => {
    const path = [];
    return rows.map((el) => {
      const indent = parseFloat(getComputedStyle(el).paddingLeft);
      while (path.length && path.at(-1).indent >= indent) path.pop();
      path.push({ indent, name: el.getAttribute('aria-label') });
      return path.map((p) => p.name).join('/');
    });
  });
  const lines = () => page.locator(ROW).evaluateAll((rows) => rows.flatMap((el) => [...el.children]
    .filter((c) => getComputedStyle(c).position === 'absolute' && c.getBoundingClientRect().height === 2)
    .map((c) => ({ y: c.getBoundingClientRect().top + 1, x: c.getBoundingClientRect().left }))));
  const box = async (id) => {
    const b = await row(id).boundingBox();
    return { ...b, at: (part) => b.y + b.height * part };
  };
  const grab = async (id) => {
    const b = await box(id);
    const x = b.x + 100;
    await page.mouse.move(x, b.at(0.5));
    await page.mouse.down();
    await page.mouse.move(x + 2, b.at(0.5) + 4, { steps: 2 });
    return x;
  };
  /** The usual path: along the rows, then a small settling movement. */
  const carry = async (x, y) => {
    await page.mouse.move(x, y, { steps: 12 });
    await page.mouse.move(x, y);
  };
  const drag = async (id, target, part, dx = 0) => {
    const x = await grab(id);
    await carry(x + dx, (await box(target)).at(part));
    await page.mouse.up();
  };
  return { page, row, shape, lines, box, grab, carry, drag, saved };
}

const TREE = { a: { a1: { deep: {} }, a2: {} }, b: {}, c: {}, d: { d1: {} } };

test('the floating note has rounded corners, stays clear of the pointer and vanishes on cancel or drop', async t => {
  const { page, row, box, grab, carry, shape } = await open(t, TREE);
  const preview = page.getByTestId('note-drag-preview');
  // A browser screenshot omits the OS drag image. Inspect the actual handoff
  // as well: an ordinary row snapshot has opaque corner triangles on X11.
  await page.evaluate(() => {
    const original = DataTransfer.prototype.setDragImage;
    DataTransfer.prototype.setDragImage = function (image, x, y) {
      window.dragImage = [image.isConnected, image.width, image.height, x, y];
      original.call(this, image, x, y);
    };
  });
  const x = await grab('a');
  const y = (await box('b')).at(0.5);
  await carry(x, y);
  assert.deepEqual(await page.evaluate(() => window.dragImage), [true, 1, 1, 0, 0]);
  await preview.waitFor();
  assert.equal(await preview.innerText(), 'a');
  assert.equal(await preview.getByRole('button', { includeHidden: true }).count(), 0);
  assert.ok(await preview.evaluate(node => {
    const css = getComputedStyle(node);
    return parseFloat(css.borderRadius) > 0 && css.pointerEvents === 'none' && node.getAttribute('aria-hidden') === 'true';
  }));
  const rect = await preview.boundingBox();
  assert.ok(rect.y > y && rect.x > x);
  assert.ok(await row('b').evaluate((node, point) => node.contains(document.elementFromPoint(...point)), [x,y]));
  await carry(1080, 680);
  const nearEdge = await preview.boundingBox();
  assert.ok(nearEdge.x > 600 && nearEdge.y > 500 && nearEdge.x + nearEdge.width <= 1100 && nearEdge.y + nearEdge.height <= 700);
  await page.keyboard.press('Escape');
  await page.mouse.up();
  await preview.waitFor({ state: 'detached' });
  const again = await grab('c');
  await carry(again, y);
  await preview.waitFor();
  assert.equal(await preview.innerText(), 'c');
  await page.mouse.up();
  await preview.waitFor({ state: 'detached' });
  assert.ok((await shape()).includes('b/c'));
});

test('the full insertion line clears the selected row below it from either side', async t => {
  const { page, row, box, grab, carry, lines } = await open(t, TREE);
  await row('a1').click();
  const x = await grab('c');
  const edge = (await box('a1')).y;
  for (const y of [edge - 3, edge + 3]) {
    await carry(x, y);
    await page.waitForFunction(sel => [...document.querySelectorAll(sel)].some(r =>
      [...r.children].some(c => c.getBoundingClientRect().height === 2)), ROW);
    const [line] = await lines();
    assert.equal(line.y + 1, edge, 'The following row would cover the lower half of the line');
  }
  await page.mouse.up();
});

test('the gap below an expanded parent is one place, marked at the pointer', async (t) => {
  const { page, shape, lines, box, grab, carry, drag } = await open(t, TREE, ['d']);
  const x = await grab('c');
  const seen = [];
  for (const [id, part] of [['a', 0.9], ['a1', 0.1]]) {
    const y = (await box(id)).at(part);
    await carry(x, y);
    await page.waitForFunction((sel) => [...document.querySelectorAll(sel)].some((r) =>
      [...r.children].some((c) => c.getBoundingClientRect().height === 2)), ROW);
    const found = await lines();
    assert.equal(found.length, 1);
    assert.ok(Math.abs(found[0].y - y) < 8, `line ${found[0].y} is away from the pointer ${y}`);
    seen.push(found[0]);
  }
  assert.deepEqual(seen[0], seen[1], 'both sides of the gap show the same line');
  await page.keyboard.press('Escape');
  await page.mouse.up();
  await drag('c', 'a', 0.9);
  assert.deepEqual(await shape(), ['a', 'a/c', 'a/a1', 'a/a1/deep', 'a/a2', 'b', 'd']);
});

test('a vertical drag keeps the level, a sideways one leaves the branch or enters it', async (t) => {
  const { page, shape, drag } = await open(t, TREE, ['d']);
  await drag('c', 'a2', 0.9);
  assert.deepEqual(await shape(), ['a', 'a/a1', 'a/a1/deep', 'a/a2', 'c', 'b', 'd']);
  await drag('b', 'a2', 0.9, 40);
  assert.deepEqual(await shape(), ['a', 'a/a1', 'a/a1/deep', 'a/a2', 'a/b', 'c', 'd']);
  await drag('deep', 'b', 0.9, -60);
  assert.deepEqual(await shape(), ['a', 'a/a1', 'a/a2', 'a/b', 'deep', 'c', 'd']);
  await page.getByRole('button', { name: 'Отменить', exact: true }).last().click();
  assert.deepEqual(await shape(), ['a', 'a/a1', 'a/a1/deep', 'a/a2', 'a/b', 'c', 'd']);
});

test('pulling a note left over its own row takes it out, one level or all of them', async (t) => {
  const { page, shape, drag, saved, row } = await open(t, { a: { b: { c: {} } }, z: {} });
  await drag('c', 'c', 0.6);
  assert.deepEqual(await shape(), ['a', 'a/b', 'a/b/c', 'z'], 'a small movement changes nothing');
  await drag('c', 'c', 0.6, -30);
  assert.deepEqual(await shape(), ['a', 'a/b', 'a/c', 'z']);
  await drag('c', 'c', 0.6, -85);
  assert.deepEqual(await shape(), ['a', 'a/b', 'c', 'z']);
  await saved();
  await page.reload();
  await row('a').waitFor();
  assert.deepEqual(await shape(), ['a', 'a/b', 'c', 'z']);
});

test('the marker does not blink on the way across rows', async (t) => {
  // The selected first row has a background of its own, so the path stays below it.
  const { page, box, grab } = await open(t, { selected: {}, a: {}, b: {}, c: {}, d: {}, e: {} });
  const x = await grab('e');
  const end = (await box('a')).at(0.1);
  const blank = [];
  for (let y = (await box('c')).at(0.9); y > end; y -= 2) {
    await page.mouse.move(x, y);
    const marked = await page.evaluate((sel) => new Promise((done) => requestAnimationFrame(() => {
      done([...document.querySelectorAll(sel)].some((r) =>
        [...r.children].some((c) => c.getBoundingClientRect().height === 2) ||
        ('abcd'.includes(r.getAttribute('aria-label')) && getComputedStyle(r).backgroundColor !== 'rgba(0, 0, 0, 0)')));
    })), ROW);
    if (!marked) blank.push(Math.round(y));
  }
  await page.mouse.up();
  assert.deepEqual(blank, []);
});

test('dropping into a closed branch opens it, dropping into itself changes nothing', async (t) => {
  const { shape, drag } = await open(t, TREE, ['d']);
  await drag('a', 'a2', 0.5);
  await drag('a', 'deep', 0.9, -60);
  assert.deepEqual(await shape(), ['a', 'a/a1', 'a/a1/deep', 'a/a2', 'b', 'c', 'd']);
  await drag('b', 'd', 0.5);
  assert.deepEqual(await shape(), ['a', 'a/a1', 'a/a1/deep', 'a/a2', 'c', 'd', 'd/d1', 'd/b']);
});

test('the list scrolls at its edge and accepts a note whose row is long gone', async (t) => {
  const names = Array.from({ length: 200 }, (_, i) => 'n' + i);
  const { page, row, box, grab, carry, shape, drag } = await open(t, Object.fromEntries(names.map((n) => [n, {}])));
  const bottom = await row('n0').evaluate((el) => {
    let list = el.parentElement;
    while (!(list.scrollHeight > list.clientHeight + 5 && /auto|scroll/.test(getComputedStyle(list).overflowY))) list = list.parentElement;
    list.dataset.testList = '';
    return list.getBoundingClientRect().bottom;
  });
  // The first rows always stay mounted, so start further down.
  await page.locator('[data-test-list]').evaluate((list) => { list.scrollTop = 60 * 34; });
  await row('n65').waitFor();
  const x = await grab('n65');
  await carry(x, bottom - 5);
  await page.waitForFunction((sel) => !document.querySelector(`${sel}[aria-label="n65"]`), ROW, { timeout: 15000 });
  await carry(x, bottom - 200);
  const target = await page.evaluate(([px, py]) => document.elementFromPoint(px, py).closest('[draggable=true]').getAttribute('aria-label'), [x, bottom - 200]);
  await carry(x, (await box(target)).at(0.9));
  await page.mouse.up();
  const after = await shape();
  assert.equal(after[after.indexOf(target) + 1], 'n65');
  // The next drag starts clean.
  await drag(target, 'n65', 0.9);
  const swapped = await shape();
  assert.equal(swapped[swapped.indexOf('n65') + 1], target);
});

test('the root target puts a deep note at the end of the top level', async (t) => {
  const { page, shape, grab, carry } = await open(t, TREE);
  const root = page.locator('[data-root-drop="header"]');
  const x = await grab('deep');
  // A free spot of the target: it may also wrap the rows.
  const y = await root.evaluate((el, px) => {
    const r = el.getBoundingClientRect();
    for (let at = Math.min(r.bottom, innerHeight) - 3; at > r.top; at -= 3) {
      const hit = document.elementFromPoint(px, at);
      if (hit && el.contains(hit) && !hit.closest('[draggable=true]')) return at;
    }
    return null;
  }, x);
  assert.notEqual(y, null);
  await carry(x, y);
  await page.mouse.up();
  assert.deepEqual(await shape(), ['a', 'a/a1', 'a/a2', 'b', 'c', 'd', 'd/d1', 'deep']);
});

test('holding a mouse on a touchscreen PC starts a drag without opening a touch menu', async t => {
  const { page, box, shape, carry } = await open(t, { a: {}, b: {}, c: {} }, [], { hasTouch: true });
  const b = await box('b');
  await page.mouse.move(b.x + 95, b.at(0.5));
  await page.mouse.down();
  await page.waitForTimeout(470);
  await carry(b.x + 95, (await box('c')).at(0.9));
  await page.mouse.up();
  assert.equal(await page.getByRole('menuitem').count(), 0);
  assert.deepEqual(await shape(), ['a','c','b']);
});

test('free space beneath the last tree row moves a child to the workspace root', async t => {
  const { page, box, shape, grab, carry } = await open(t, TREE);
  const last = await box('d1');
  const x = await grab('deep');
  await carry(x, last.y + last.height + 55);
  await page.mouse.up();
  assert.deepEqual(await shape(), ['a','a/a1','a/a2','b','c','d','d/d1','deep']);
});

test('the outdent marker stays beside the pointer on a tall expanded branch', async t => {
  const kids = Object.fromEntries(Array.from({length: 28}, (_, i) => ['n' + i, {}]));
  const { page, box, lines, grab, carry, shape } = await open(t, { a: { b: kids }, z: {} });
  const x = await grab('b');
  const b = await box('b');
  await carry(x - 50, b.at(0.5));
  await page.waitForFunction(sel => [...document.querySelector(sel).children].some(c => c.getBoundingClientRect().height === 2),
    ROW + '[aria-label="b"]');
  const [line] = await lines();
  assert.ok(Math.abs(line.y - b.y) < 2);
  assert.equal(line.x, (await box('a')).x + 6);
  await page.mouse.up();
  assert.deepEqual((await shape()).slice(0, 3), ['a','b','b/n0']);
  await page.getByRole('button',{ name:'Отменить', exact:true }).click();
  assert.deepEqual((await shape()).slice(0, 3), ['a','a/b','a/b/n0']);
});

test('scrolling beneath a stationary pointer updates both the target and the final drop', async t => {
  const notes = Object.fromEntries(Array.from({length: 75}, (_, i) => ['n' + i, {}]));
  const { page, row, box, grab, carry, shape } = await open(t, notes);
  const x = await grab('n1');
  const target = await box('n7');
  await carry(x, target.at(0.5));
  await row('n7').evaluate((node, dy) => {
    let list = node.parentElement;
    while (!/auto|scroll/.test(getComputedStyle(list).overflowY)) list = list.parentElement;
    list.scrollTop += dy;
  }, 20 * target.height);
  await page.waitForFunction(sel => getComputedStyle(document.querySelector(sel)).backgroundColor !== 'rgba(0, 0, 0, 0)',
    ROW + '[aria-label="n27"]');
  await page.mouse.up();
  assert.ok((await shape()).includes('n27/n1'));
});

test('Enter after tabbing to a row and scrolling follows the highlighted destination', async t => {
  const notes = Object.fromEntries(Array.from({length: 30}, (_, i) => ['n' + i, {}]));
  const { page } = await open(t, notes, [], { viewport: { width:1100, height:460 } });
  await page.getByRole('button', { name:'Действия со страницей', exact:true }).first().click();
  await page.getByRole('menuitem', { name:'Переместить в…' }).click();
  const input = page.getByRole('textbox', { name:'Найти страницу' });
  await input.focus();
  await page.keyboard.press('Tab');
  await page.keyboard.press('Tab');
  await input.evaluate(el => { document.getElementById(el.getAttribute('aria-controls')).scrollTop = 900; });
  await page.waitForFunction(() => {
    const field = document.querySelector('[aria-label="Найти страницу"]');
    const active = document.getElementById(field.getAttribute('aria-activedescendant'));
    return active?.innerText.startsWith('n21');
  });
  await page.keyboard.press('Enter');
  await page.getByRole('link', { name:'n21', exact:true }).waitFor();
});
