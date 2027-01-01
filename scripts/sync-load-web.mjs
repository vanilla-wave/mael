// Measures sync on a large notebook in the built web app, in Chromium, at the CPU rates given (1 = as is,
// 4 and 6 = slowed four and six times, standing in for a phone). Google is faked at the network layer and
// Drive is the fake Drive of the tests, as in the browser tests of sync. Run by hand:
//   node scripts/sync-load-web.mjs   (CPU=1,4,6 PAGES=10000 TYPE_MS=60000 CONTROL=1; DIST=<dir> keeps a test build)
// A test build (a client id for a fake Google and the test handle) is made in a temporary directory.
// Prints, per rate: opening until the page can be typed in, not connected and connected; a minute of
// typing while sync runs; connecting (sending everything); a second profile joining; 1000 small packets
// arriving. For each, the longest block of the main thread (long tasks) and the JS heap at its peak.
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { largeNotebook } from './large-notebook.mjs';
import { webServer } from './serve.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const RATES = (process.env.CPU ?? '1,4,6').split(',').map(Number);
const PAGES = Number(process.env.PAGES ?? 10_000);
const TYPE_MS = Number(process.env.TYPE_MS ?? 60_000);
const CONTROL = process.env.CONTROL !== '0';
// OTHERS=0: nobody else sends pages while the person types. STOP=typing: nothing after the minute of typing.
// ONLY=connect: connecting alone, the first device and the second, without typing and what follows.
const OTHERS = process.env.OTHERS !== '0';
const STOP = process.env.STOP;
const ONLY = process.env.ONLY;
const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file';
const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-headers': 'authorization, content-type, content-range, x-upload-content-length',
  'access-control-allow-methods': 'GET, POST, PUT, DELETE, PATCH',
  // Resumable uploads: the session's address and what it holds.
  'access-control-expose-headers': 'location, range',
};
const FAKE_GIS = `window.google = { accounts: { oauth2: {
  initTokenClient(config) {
    return { requestAccessToken() {
      const popup = window.open('https://accounts.google.com/o/oauth2/v2/auth', 'g_auth', 'popup');
      const onMessage = (event) => event.origin === 'https://accounts.google.com' && (removeEventListener('message', onMessage), config.callback(event.data));
      addEventListener('message', onMessage);
    } };
  },
  hasGrantedAllScopes(response, ...scopes) { return scopes.every((s) => (response.scope || '').split(' ').includes(s)); },
} } };`;
const consent = (token) => `<!doctype html><title>Google</title><button id="allow">Allow</button><script>
  document.getElementById('allow').onclick = () => {
    window.opener.postMessage({ access_token: ${JSON.stringify(token)}, expires_in: 3599, scope: ${JSON.stringify(DRIVE_SCOPE)} }, '*');
    setTimeout(() => window.close(), 100);
  };
</script>`;

// What the page records from its first moment: long tasks, key events, frames.
const RECORDER = `(() => {
  const m = (window.__load = { long: [], keys: [], frames: [] });
  new PerformanceObserver((l) => { for (const e of l.getEntries()) m.long.push([e.startTime, e.duration]); }).observe({ type: 'longtask', buffered: true });
  new PerformanceObserver((l) => { for (const e of l.getEntries()) if (e.name === 'keydown') m.keys.push([e.startTime, e.processingStart - e.startTime, e.duration]); })
    .observe({ type: 'event', durationThreshold: 16, buffered: true });
  const frame = (t) => { m.frames.push(t); requestAnimationFrame(frame); };
  requestAnimationFrame(frame);
})();`;

const run = promisify(execFile);
let dist = process.env.DIST;
let work;
if (!dist || !existsSync(path.join(dist, 'index.html'))) {
  work = await mkdtemp(path.join(tmpdir(), 'mael-load-web-'));
  dist = dist ?? path.join(work, 'dist');
  const env = { ...process.env, TMPDIR: work, EXPO_NO_TELEMETRY: '1', EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID: 'test.apps.googleusercontent.com', EXPO_PUBLIC_MAEL_SYNC_HANDLE: '1' };
  console.error('Building the test build…');
  await run(process.execPath, [path.join(root, 'node_modules/expo/bin/cli'), 'export', '--platform', 'web', '--output-dir', dist, '--max-workers', '3'], { cwd: root, env, maxBuffer: 64 << 20 });
  await run(process.execPath, [path.join(root, 'scripts/offline.mjs'), '--dist', dist], { cwd: root, env });
}

// The fake Drive, and the pieces another device needs, from the TypeScript sources.
const bundled = await build({
  stdin: {
    contents: `export { FakeDrive } from './tests/fake-drive'; export { googleDriveProvider } from './src/sync/google/drive';
      export { Replica } from './src/sync/merge'; export { encodePacket, parsePacket } from './src/sync/merge-format';`,
    resolveDir: root, loader: 'ts',
  },
  bundle: true, write: false, format: 'esm', platform: 'node', logLevel: 'silent',
});
const { FakeDrive, googleDriveProvider, Replica, encodePacket, parsePacket } = await import('data:text/javascript,' + encodeURIComponent(bundled.outputFiles[0].text));
const drive = await new FakeDrive().start();
const server = webServer(dist + '/').listen(0, '127.0.0.1');
await once(server, 'listening');
const base = 'http://127.0.0.1:' + server.address().port;
const browser = await chromium.launch();
const notebook = largeNotebook(PAGES);
const ids = Object.keys(notebook);
const notebookJson = JSON.stringify(Object.values(notebook).map((n) => [n.id, JSON.stringify(n)]));
const results = {};

/** A fresh browser profile of the test build at CPU `rate`. */
async function profile(rate) {
  const context = await browser.newContext({ locale: 'ru-RU', viewport: { width: 1280, height: 850 } });
  context.setDefaultTimeout(600_000);
  await context.addInitScript(RECORDER);
  await context.route('https://accounts.google.com/**', (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === '/gsi/client') return route.fulfill({ contentType: 'text/javascript', body: FAKE_GIS });
    if (url.pathname === '/o/oauth2/v2/auth') return route.fulfill({ contentType: 'text/html', body: consent(drive.token) });
    return route.fulfill({ status: 404 });
  });
  await context.route('https://www.googleapis.com/**', async (route) => {
    const request = route.request();
    if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: CORS });
    const url = new URL(request.url());
    const headers = Object.fromEntries(Object.entries(request.headers()).filter(([name]) => ['authorization', 'content-type', 'content-range', 'x-upload-content-length'].includes(name)));
    const answer = await fetch(drive.origin + url.pathname + url.search, {
      method: request.method(), headers, body: ['GET', 'HEAD'].includes(request.method()) ? undefined : request.postDataBuffer(),
    });
    return route.fulfill({ status: answer.status, headers: { ...Object.fromEntries(answer.headers), ...CORS }, body: Buffer.from(await answer.arrayBuffer()) }).catch(() => {});
  });
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  await cdp.send('Performance.enable');
  const slow = () => cdp.send('Emulation.setCPUThrottlingRate', { rate });
  await slow();
  page.on('load', () => void slow().catch(() => {}));
  await page.goto(base);
  await page.getByText('Сохранено', { exact: true }).waitFor();
  return { context, page, cdp };
}

/** The JS heap, sampled until stopped: its peak in MB. */
function heap(cdp) {
  let peak = 0;
  let on = true;
  const loop = (async () => {
    while (on) {
      const { metrics } = await cdp.send('Performance.getMetrics').catch(() => ({ metrics: [] }));
      peak = Math.max(peak, metrics.find((m) => m.name === 'JSHeapUsedSize')?.value ?? 0);
      await new Promise((r) => setTimeout(r, 200));
    }
  })();
  return async () => {
    on = false;
    await loop;
    return Math.round(peak / 1048576);
  };
}

/** Long tasks from page time `from` on: the longest, how many over 50 ms, over 200 ms, and their sum. */
async function blocks(page, from) {
  const long = await page.evaluate((t) => window.__load.long.filter(([s]) => s >= t), from);
  const d = long.map(([, x]) => x);
  return {
    'longest block ms': Math.round(Math.max(0, ...d)),
    'blocks > 50 ms': d.filter((x) => x > 50).length,
    'blocks > 200 ms': d.filter((x) => x > 200).length,
    'blocked ms': Math.round(d.reduce((a, b) => a + b, 0)),
  };
}

const now = (page) => page.evaluate(() => performance.now());
const settings = (page) => page.getByRole('dialog', { name: 'Рабочее пространство' });
const status = (page) => page.evaluate(() => window.maelSync.view().status);
const synced = (page, timeout = 1_200_000) => page.waitForFunction(() => {
  const s = window.maelSync.view().status;
  return s.state === 'synced' && s.unsent === 0;
}, null, { timeout, polling: 250 });

async function connect(page) {
  await page.getByRole('button', { name: 'Настройки пространства' }).click();
  await settings(page).getByText('Синхронизация', { exact: true }).waitFor();
  const popup = page.waitForEvent('popup');
  await settings(page).getByRole('button', { name: 'Подключить Google Drive', exact: true }).click();
  const window = await popup;
  const closed = window.waitForEvent('close');
  await window.getByRole('button', { name: 'Allow' }).click();
  await closed;
  const offer = settings(page).getByRole('button', { name: 'Подключить', exact: true });
  await offer.waitFor();
  const t = await now(page);
  await offer.click();
  await settings(page).getByText('Всё синхронизировано').waitFor({ timeout: 1_200_000 });
  const ms = (await now(page)) - t;
  await page.keyboard.press('Escape');
  return { t, ms };
}

/** Reloads and waits until the open page can be typed in; then watches five seconds more. */
async function open(page, cdp) {
  const stop = heap(cdp);
  await page.reload();
  const title = page.getByRole('textbox', { name: 'Название' });
  await page.waitForFunction(() => {
    const field = document.querySelector('[aria-label="Название"]');
    if (field && field.value && !window.__load.ready) window.__load.ready = performance.now();
    return !!window.__load.ready;
  }, null, { polling: 'raf' });
  await title.waitFor();
  const ready = await page.evaluate(() => window.__load.ready);
  await page.waitForTimeout(5000);
  return { 'until typable ms': Math.round(ready), ...(await blocks(page, 0)), 'heap peak MB': await stop() };
}

/** Puts the notebook into the profile's storage, every page unsent, as on a device that never synced. */
async function fill(page) {
  await page.evaluate(async (json) => {
    const rows = JSON.parse(json);
    const db = await new Promise((resolve, reject) => {
      const r = indexedDB.open('listy');
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
    });
    const tx = db.transaction(['notes', 'meta', 'pending'], 'readwrite');
    tx.objectStore('notes').clear();
    tx.objectStore('pending').clear();
    for (const [id, note] of rows) {
      tx.objectStore('notes').put(note, id);
      tx.objectStore('pending').put(true, id);
    }
    tx.objectStore('meta').put(JSON.stringify({ selectedId: rows[1][0], expanded: [rows[0][0]] }), 'ui');
    tx.objectStore('meta').put('load-' + Date.now(), 'revision');
    await new Promise((resolve, reject) => {
      tx.oncomplete = resolve;
      tx.onabort = () => reject(tx.error);
    });
    db.close();
  }, notebookJson);
}

/** Another device: new pages, one packet each, straight into the cloud folder. */
function otherDevice() {
  const cloud = googleDriveProvider({ fetch: drive.fetch });
  const replica = Replica.create('loadother' + Math.random().toString(36).slice(2, 8));
  let n = 0;
  return async (count = 1, edit) => {
    for (let i = 0; i < count; i++) {
      const id = 'other-' + replica.device + '-' + n++;
      const note = edit ? edit(replica, i) : {
        id, parentId: null, title: 'С другого устройства ' + n, icon: '', cover: '', blocks: [{ id: 'a', type: 'text', text: 'Текст ' + n }],
        favorite: false, deletedAt: null, createdAt: 1, updatedAt: 1, order: 1e6 + n,
      };
      const packet = replica.commit({ [note.id]: note }).packet;
      await cloud.create(`p.${packet.device}.${packet.seq}.json`, new TextEncoder().encode(encodePacket(packet)));
    }
  };
}

/** Types for TYPE_MS, one letter every 150 ms, while another device sends a page every 5 s. */
async function typing(page, cdp, others = true) {
  const body = page.getByRole('textbox').nth(1);
  await body.click();
  await page.keyboard.press('End');
  const other = otherDevice();
  const from = await now(page);
  const stop = heap(cdp);
  const sender = others ? setInterval(() => void other(1).catch(() => {}), 5000) : undefined;
  const letters = Math.floor(TYPE_MS / 150);
  const start = Date.now();
  // A letter is late when the page took more than 50 ms to take it: from sending the key to its input handled.
  const trips = [];
  for (let i = 0; i < letters; i++) {
    const sent = performance.now();
    await page.keyboard.type(i % 12 === 11 ? ' ' : 'а');
    trips.push(performance.now() - sent);
    const wait = start + (i + 1) * 150 - Date.now();
    if (wait > 0) await page.waitForTimeout(wait);
  }
  clearInterval(sender);
  const to = await now(page);
  const { keys, frames } = await page.evaluate((t) => ({ keys: window.__load.keys.filter(([s]) => s >= t), frames: window.__load.frames.filter((s) => s >= t) }), from);
  let lost = 0;
  for (let i = 1; i < frames.length; i++) lost += Math.max(0, Math.round((frames[i] - frames[i - 1]) / (1000 / 60)) - 1);
  const delays = keys.map(([, d]) => d).sort((a, b) => a - b);
  return {
    'letters': letters,
    ...(await blocks(page, from)),
    'letters late > 50 ms': trips.filter((d) => d > 50).length,
    'longest letter ms': Math.round(Math.max(...trips)),
    'longest input delay ms': Math.round(delays.at(-1) ?? 0),
    'longest letter to paint ms': Math.round(Math.max(0, ...keys.map(([, , d]) => d))),
    'frames lost': lost,
    'frames lost %': Math.round((100 * lost) / ((to - from) / (1000 / 60))),
    'heap peak MB': await stop(),
  };
}

try {
  for (const rate of RATES) {
    drive.files.clear();
    const out = (results[`CPU ×${rate}`] = {});
    const a = await profile(rate);
    await fill(a.page);
    out['open, not connected'] = await open(a.page, a.cdp);
    // The same minute of typing without sync: what the app costs by itself.
    if (CONTROL && ONLY !== 'connect') out['typing a minute, not connected'] = await typing(a.page, a.cdp, false);

    let stop = heap(a.cdp);
    const first = await connect(a.page);
    out['first connection (sends everything)'] = { 'ms': Math.round(first.ms), ...(await blocks(a.page, first.t)), 'heap peak MB': await stop() };
    console.error(rate, out);

    if (ONLY !== 'connect') out['typing a minute while sync runs'] = await typing(a.page, a.cdp, OTHERS);
    await synced(a.page);
    console.error(rate, out);
    if (STOP === 'typing') {
      await a.context.close();
      continue;
    }

    // A second profile, fresh, joins: it takes everything in.
    const b = await profile(rate);
    stop = heap(b.cdp);
    const joined = await connect(b.page);
    out['second device joins (takes everything in)'] = { 'ms': Math.round(joined.ms), ...(await blocks(b.page, joined.t)), 'heap peak MB': await stop() };
    await b.context.close();
    console.error(rate, out);
    if (ONLY === 'connect') {
      await a.context.close();
      continue;
    }

    // 1000 small packets from another device, then the first profile exchanges.
    const other = otherDevice();
    await other(1000);
    stop = heap(a.cdp);
    const t = await now(a.page);
    await a.page.evaluate(() => window.maelSync.sync());
    await synced(a.page);
    out['1000 small packets arrive'] = { 'ms': Math.round((await now(a.page)) - t), ...(await blocks(a.page, t)), 'heap peak MB': await stop() };
    console.error(rate, out);

    out['open, connected'] = await open(a.page, a.cdp);
    await a.context.close();
    console.error(rate, out);
  }
  for (const [rate, rows] of Object.entries(results)) {
    console.log(rate);
    console.table(rows);
  }
  console.log(JSON.stringify({ pages: PAGES, results }));
} finally {
  await browser.close();
  server.close();
  await drive.stop();
  if (work && !process.env.DIST) await rm(work, { recursive: true, force: true });
}
