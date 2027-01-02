// Screenshots of everything a person sees of sync, for looking at the screens, not a test. Run by hand:
//   node scripts/sync-shots.mjs [dir]   (default: a new temporary directory; DIST=<dir> reuses a test build)
// Makes a test build (a client id for a fake Google and the test handle), fakes Google at the network
// layer and serves Drive from the fake Drive of the tests, then walks through every state: wide, 390 and
// 320 px wide, light and dark. The flow (signing in, the offer, connecting, disconnecting) runs for real;
// the statuses only the cloud's trouble brings (full, another account, update, damaged) are given to
// the screen through the handle's view(), the one thing the screens read. Made-up accounts only.
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { largeNotebook } from './large-notebook.mjs';
import { webServer } from './serve.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file';
const ALICE = { permissionId: '0123alice', emailAddress: 'alice@example.com' };
const BOB = { permissionId: '0456bob', emailAddress: 'bob@example.com' };
const SIZES = [['wide', 1280, 850], ['390', 390, 844], ['320', 320, 640]];
const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-headers': 'authorization, content-type, content-range, x-upload-content-length',
  'access-control-allow-methods': 'GET, POST, PUT, DELETE, PATCH',
  'access-control-expose-headers': 'location, range',
};
const FAKE_GIS = `window.google = { accounts: { oauth2: {
  initTokenClient(config) {
    return { requestAccessToken() {
      const popup = window.blockNextWindow ? (window.blockNextWindow = false, null)
        : window.open('https://accounts.google.com/o/oauth2/v2/auth?scope=' + encodeURIComponent(config.scope), 'g_auth', 'popup');
      if (!popup) return config.error_callback?.({ type: 'popup_failed_to_open' });
      const timer = setInterval(() => popup.closed && (stop(), config.error_callback?.({ type: 'popup_closed' })), 50);
      const onMessage = (event) => event.origin === 'https://accounts.google.com' && (stop(), config.callback(event.data));
      const stop = () => { clearInterval(timer); removeEventListener('message', onMessage); };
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
// The handle, once the app sets it: view() can be given a status, and its listeners told.
const FORCE = `(() => {
  let sync;
  const listeners = new Set();
  Object.defineProperty(window, 'maelSync', { configurable: true, get: () => sync, set(s) {
    const { view, subscribe, disconnect } = s;
    s.view = () => window.forcedView ?? view();
    s.subscribe = (l) => { listeners.add(l); const off = subscribe(l); return () => { listeners.delete(l); off(); }; };
    window.force = (v) => { window.forcedView = v; for (const l of [...listeners]) l(); };
    // holdDisconnect(): the next disconnect waits; failDisconnect() then rejects it.
    window.holdDisconnect = () => { s.disconnect = () => new Promise((_, reject) => (window.failDisconnect = () => { s.disconnect = disconnect; reject(new Error('storage')); })); };
    sync = s;
  } });
})();`;

const out = path.resolve(process.argv[2] ?? (await mkdtemp(path.join(tmpdir(), 'mael-sync-shots-'))));
await mkdir(out, { recursive: true });
const started = Date.now();

let work = null;
let dist = process.env.DIST;
let drive = null;
let server = null;
let browser = null;
// From here on, whatever fails, the build folder, the fake Drive, the server and the browser go.
try {
  if (!dist) {
    work = await mkdtemp(path.join(tmpdir(), 'mael-sync-shots-build-'));
    dist = path.join(work, 'dist');
    const env = { ...process.env, TMPDIR: work, EXPO_NO_TELEMETRY: '1', EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID: 'test.apps.googleusercontent.com', EXPO_PUBLIC_MAEL_SYNC_HANDLE: '1' };
    const run = promisify(execFile);
    await run(process.execPath, [path.join(root, 'node_modules/expo/bin/cli'), 'export', '--platform', 'web', '--output-dir', dist, '--max-workers', '3'], { cwd: root, env, maxBuffer: 64 << 20 });
    await run(process.execPath, [path.join(root, 'scripts/offline.mjs'), '--dist', dist], { cwd: root, env });
  }
  const bundled = await build({ entryPoints: [path.join(root, 'tests/fake-drive.ts')], bundle: true, write: false, format: 'esm', platform: 'node', logLevel: 'silent' });
  const { FakeDrive } = await import('data:text/javascript,' + encodeURIComponent(bundled.outputFiles[0].text));
  drive = await new FakeDrive().start();
  server = webServer(dist + '/').listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  browser = await chromium.launch();

  const FOLDER = { name: 'mael', mimeType: 'application/vnd.google-apps.folder', appProperties: { mael: 'sync-folder' } };
  const folder = () => [...drive.files.values()].find((f) => f.mimeType === FOLDER.mimeType) ?? drive.add(FOLDER);
  function freshCloud() {
    drive.files.clear();
    drive.rules.length = 0;
    drive.user = { ...ALICE };
  }

  /** A browser profile: `net.down` cuts Google's API off; `net.hold`, a promise, holds uploads, `net.list` the listing. */
  async function profile() {
    const context = await browser.newContext({ locale: 'ru-RU', viewport: { width: 1280, height: 850 } });
    context.setDefaultTimeout(20000);
    await context.clock.install();
    await context.addInitScript(FORCE);
    const net = { down: false, hold: null, list: null };
    await context.route('https://accounts.google.com/**', (route) => {
      const url = new URL(route.request().url());
      if (url.pathname === '/gsi/client') return route.fulfill({ contentType: 'text/javascript', body: FAKE_GIS });
      if (url.pathname === '/o/oauth2/v2/auth') return route.fulfill({ contentType: 'text/html', body: consent(drive.token) });
      return route.fulfill({ status: 404 });
    });
    await context.route('https://www.googleapis.com/**', async (route) => {
      const request = route.request();
      if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: CORS });
      if (net.down) return route.abort('internetdisconnected');
      const url = new URL(request.url());
      if (net.hold && request.method() !== 'GET' && url.pathname.startsWith('/upload/')) await net.hold;
      if (net.list && (url.pathname.startsWith('/drive/v3/files') || url.pathname.startsWith('/drive/v3/changes'))) await net.list;
      const headers = Object.fromEntries(Object.entries(request.headers()).filter(([name]) => ['authorization', 'content-type', 'content-range', 'x-upload-content-length'].includes(name)));
      const answer = await fetch(drive.origin + url.pathname + url.search, {
        method: request.method(), headers, body: ['GET', 'HEAD'].includes(request.method()) ? undefined : request.postDataBuffer(),
      });
      return route.fulfill({ status: answer.status, headers: { ...Object.fromEntries(answer.headers), ...CORS }, body: Buffer.from(await answer.arrayBuffer()) }).catch(() => {});
    });
    const page = await context.newPage();
    await page.goto(base);
    await page.getByText('Сохранено', { exact: true }).waitFor();
    return { context, page, net };
  }
  /** A promise and its release. */
  function gate() {
    let open;
    const held = new Promise((resolve) => (open = resolve));
    return [held, open];
  }

  const settings = (page) => page.getByRole('dialog', { name: 'Рабочее пространство' });
  const button = (page, name) => settings(page).getByRole('button', { name, exact: true });
  const until = (page, state) => page.waitForFunction((state) => {
    const s = window.maelSync.view().status;
    return s.state === state && (state !== 'synced' || s.unsent === 0);
  }, state, { timeout: 20000, polling: 50 });
  async function openSettings(page) {
    if (await settings(page).count()) return;
    await page.getByRole('button', { name: 'Настройки пространства' }).click();
    await settings(page).getByText('Синхронизация', { exact: true }).waitFor();
  }
  async function closeSettings(page) {
    if (!(await settings(page).count())) return;
    await page.keyboard.press('Escape');
    await settings(page).waitFor({ state: 'detached' });
  }
  async function signInWindow(page, name) {
    const popup = page.waitForEvent('popup');
    await button(page, name).click();
    return popup;
  }
  async function allow(popup) {
    const closed = popup.waitForEvent('close');
    await popup.getByRole('button', { name: 'Allow' }).click();
    await closed;
  }
  async function rename(page, to) {
    const title = page.getByRole('textbox', { name: 'Название' });
    await title.fill(to);
    await page.getByText('Сохранено', { exact: true }).waitFor();
  }
  const frames = (page) => page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));

  /** The section in sight: its end, and its label too when the card is not taller than the window. */
  async function reveal(page) {
    await page.evaluate(() => {
      const dialog = document.querySelector('[role=dialog][aria-label="Рабочее пространство"]');
      const label = dialog && [...dialog.querySelectorAll('[role=heading]')].find((el) => el.textContent === 'Синхронизация');
      if (!label) return;
      label.parentElement.scrollIntoView({ block: 'end' });
      let box = label.parentElement.parentElement;
      while (box && !(box.scrollHeight > box.clientHeight && getComputedStyle(box).overflowY !== 'visible')) box = box.parentElement;
      if (box && label.getBoundingClientRect().top < box.getBoundingClientRect().top) label.scrollIntoView({ block: 'start' });
    });
  }

  let count = 0;
  /** Every size and theme of the page as it is; `before` runs after each resize (a hover, say). */
  async function shot(page, name, { before, section = true } = {}) {
    for (const [size, width, height] of SIZES) {
      await page.setViewportSize({ width, height });
      await frames(page);
      if (section) await reveal(page);
      if (before) await before();
      for (const scheme of ['light', 'dark']) {
        await page.emulateMedia({ colorScheme: scheme });
        await frames(page);
        await page.waitForTimeout(120);
        await page.screenshot({ path: path.join(out, `${name}.${size}.${scheme}.png`) });
        count++;
      }
    }
    await page.setViewportSize({ width: 1280, height: 850 });
    await page.emulateMedia({ colorScheme: 'light' });
    await frames(page);
  }
  const forced = (page, status, account = ALICE) =>
    page.evaluate(([status, account]) => window.force({ status: { synced: Date.now() - 3 * 3600_000, unsent: 0, ...status }, account: account && { id: account.permissionId, email: account.emailAddress } }), [status, account]);
  const unforced = (page) => page.evaluate(() => window.force(undefined));

  // The first device: the whole flow, and every status.
  freshCloud();
  const a = await profile();
  await openSettings(a.page);
  await shot(a.page, '01-off');
  const first = await signInWindow(a.page, 'Подключить Google Drive');
  await shot(a.page, '02-signing-in');
  await first.close();
  await button(a.page, 'Отмена').waitFor({ state: 'detached' });
  await a.page.evaluate(() => (window.blockNextWindow = true));
  await button(a.page, 'Подключить Google Drive').click();
  await settings(a.page).getByRole('alert').waitFor();
  await shot(a.page, '03-window-blocked');
  await allow(await signInWindow(a.page, 'Подключить Google Drive'));
  await button(a.page, 'Подключить').waitFor();
  await shot(a.page, '04-offer-empty-cloud');
  const [listed, list] = gate();
  a.net.list = listed;
  await button(a.page, 'Подключить').click();
  await button(a.page, 'Отключить').waitFor();
  await shot(a.page, '05-connecting');
  a.net.list = null;
  list();
  await until(a.page, 'synced');
  await shot(a.page, '06-synced');
  await button(a.page, 'Отключить').click();
  await a.page.getByRole('dialog', { name: 'Отключить синхронизацию?' }).waitFor();
  await shot(a.page, '07-disconnect-confirm', { section: false });
  await a.page.getByRole('dialog', { name: 'Отключить синхронизацию?' }).getByRole('button', { name: 'Отмена' }).click();

  await closeSettings(a.page);
  const [held, release] = gate();
  a.net.hold = held;
  await rename(a.page, 'Поездка в Японию весной');
  await until(a.page, 'working');
  await openSettings(a.page);
  await shot(a.page, '08-working-unsent');
  a.net.hold = null;
  release();
  await until(a.page, 'synced');

  await closeSettings(a.page);
  a.net.down = true;
  await rename(a.page, 'Поездка в Японию');
  await until(a.page, 'offline');
  await openSettings(a.page);
  await shot(a.page, '09-offline');
  await button(a.page, 'Отключить').click();
  await shot(a.page, '10-disconnect-confirm-unsent', { section: false });
  await a.page.getByRole('dialog', { name: 'Отключить синхронизацию?' }).getByRole('button', { name: 'Отмена' }).click();
  await closeSettings(a.page);
  await a.page.clock.fastForward('06:00');
  const late = a.page.getByRole('button', { name: 'Изменения давно не отправлены в Google Drive. Настройки синхронизации' });
  await late.waitFor();
  await shot(a.page, '11-unsent-long-sign', { section: false, before: () => late.hover() });
  a.net.down = false;
  await a.page.evaluate(() => window.dispatchEvent(new Event('online')));
  await until(a.page, 'synced');

  // The statuses of the cloud's trouble.
  const trouble = [
    ['12-full', { state: 'full', unsent: 3 }, 'В Google Drive закончилось место'],
    ['13-other-account', { state: 'account' }, 'Пространство подключено к другому аккаунту'],
    ['14-update', { state: 'update' }, 'Нужно обновить mael'],
    ['15-damaged-file', { state: 'damaged', file: 'p.x.1.json' }, null],
    ['16-damaged-page', { state: 'damaged', page: 'weekly' }, null],
    ['17-damaged-page-gone', { state: 'damaged', page: 'nowhere' }, null],
  ];
  for (const [name, state, sign] of trouble) {
    await forced(a.page, state);
    if (sign) {
      const mark = a.page.getByRole('button', { name: sign + '. Настройки синхронизации' });
      await shot(a.page, name + '-sign', { section: false, before: () => mark.hover() });
    }
    await openSettings(a.page);
    await shot(a.page, name);
    await closeSettings(a.page);
  }
  await unforced(a.page);

  // Disconnecting, and a disconnect that fails.
  await openSettings(a.page);
  await a.page.evaluate(() => window.holdDisconnect());
  await button(a.page, 'Отключить').click();
  await a.page.getByRole('dialog', { name: 'Отключить синхронизацию?' }).getByRole('button', { name: 'Отключить' }).click();
  await a.page.getByRole('dialog', { name: 'Отключить синхронизацию?' }).waitFor({ state: 'detached' });
  await shot(a.page, '18-disconnecting');
  await a.page.evaluate(() => window.failDisconnect());
  await settings(a.page).getByRole('alert').waitFor();
  await shot(a.page, '19-disconnect-failed');
  await closeSettings(a.page);

  // After a reload the sign-in is gone: sign in again, with the wrong account first.
  await a.page.reload();
  await a.page.getByText('Сохранено', { exact: true }).waitFor();
  await until(a.page, 'signin');
  const again = a.page.getByRole('button', { name: 'Нужно снова войти в Google. Настройки синхронизации' });
  await shot(a.page, '20-signin-sign', { section: false, before: () => again.hover() });
  await openSettings(a.page);
  await shot(a.page, '21-signin');
  drive.user = { ...BOB };
  const wrong = await signInWindow(a.page, 'Войти снова');
  await shot(a.page, '22-signin-window');
  await allow(wrong);
  await settings(a.page).getByRole('alert').waitFor();
  await shot(a.page, '23-signin-wrong-account');
  drive.user = { ...ALICE };
  await allow(await signInWindow(a.page, 'Войти снова'));
  await until(a.page, 'synced');
  await a.page.context().close();

  // A second device: a cloud with pages, then one whose count is incomplete.
  const b = await profile();
  await openSettings(b.page);
  await allow(await signInWindow(b.page, 'Подключить Google Drive'));
  await button(b.page, 'Подключить').waitFor();
  await shot(b.page, '24-offer-cloud-has-pages');
  await button(b.page, 'Отмена').click();
  await button(b.page, 'Подключить Google Drive').waitFor();
  drive.add({ name: 'p.brokendevice.1.json', parents: [folder().id], appProperties: { mael: 'sync-file' }, data: new TextEncoder().encode('{"not":"a packet"}') });
  await allow(await signInWindow(b.page, 'Подключить Google Drive'));
  await button(b.page, 'Подключить').waitFor();
  await shot(b.page, '25-offer-incomplete-count');
  await button(b.page, 'Отмена').click();
  await button(b.page, 'Подключить Google Drive').waitFor();
  freshCloud();
  drive.add({ name: 'p.brokendevice.1.json', parents: [folder().id], appProperties: { mael: 'sync-file' }, data: new TextEncoder().encode('{"not":"a packet"}') });
  await allow(await signInWindow(b.page, 'Подключить Google Drive'));
  await button(b.page, 'Подключить').waitFor();
  await shot(b.page, '26-offer-uncounted');
  await button(b.page, 'Отмена').click();
  await button(b.page, 'Подключить Google Drive').waitFor();
  freshCloud();
  drive.add({ name: 'p.newerdevice.1.json', parents: [folder().id], appProperties: { mael: 'sync-file' }, data: new Uint8Array([0x1f, 0x8b, 8, 0]) });
  await allow(await signInWindow(b.page, 'Подключить Google Drive'));
  await settings(b.page).getByRole('alert').waitFor();
  await shot(b.page, '27-offer-needs-update');
  await b.context.close();

  // A large notebook's first connection, its uploads held: what shows while it takes time.
  freshCloud();
  const c = await profile();
  const notebook = largeNotebook(2000);
  await c.page.evaluate(async (rows) => {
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
    tx.objectStore('meta').put('shots-' + Date.now(), 'revision');
    await new Promise((resolve) => (tx.oncomplete = resolve));
    db.close();
  }, Object.values(notebook).map((n) => [n.id, JSON.stringify(n)]));
  await c.page.reload();
  await c.page.getByText('Сохранено', { exact: true }).waitFor();
  await openSettings(c.page);
  await allow(await signInWindow(c.page, 'Подключить Google Drive'));
  await button(c.page, 'Подключить').waitFor();
  await shot(c.page, '28-large-offer');
  const [sending] = gate();
  c.net.hold = sending;
  await button(c.page, 'Подключить').click();
  await c.page.waitForFunction(() => window.maelSync.view().status.state === 'working' && window.maelSync.view().status.unsent > 0, null, { timeout: 60000, polling: 100 });
  await shot(c.page, '29-large-first-exchange');
  await c.context.close();

  console.log(`${count} screenshots in ${out}, ${Math.round((Date.now() - started) / 1000)} s`);
} finally {
  await browser?.close();
  server?.close();
  await drive?.stop();
  if (work) await rm(work, { recursive: true, force: true });
}
