// Sync in the built web app, through its settings. A build made here with a test client id, over Google
// faked at the network layer: Google's token client with a real consent window, and Drive served by the
// fake Drive in Node. The page's sync object (the test handle) is read to wait for a status; a test
// that needs a failure or a count replaces one of its methods.
// The usual build, made without client ids, shows nothing of sync, asks nothing of any other host and
// holds no test handle. MAEL_SHOTS=<dir> saves a screenshot of every state, wide and narrow, light and dark.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { webServer } from '../scripts/serve.mjs';
import { until as holds } from './support/until.ts';

const root = fileURLToPath(new URL('..', import.meta.url));
const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file';
const HANDLE = 'maelSync';
const SHOTS = process.env.MAEL_SHOTS;
const ALICE = { permissionId: '0123alice', emailAddress: 'alice@example.com' };
const BOB = { permissionId: '0456bob', emailAddress: 'bob@example.com' };
const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-headers': 'authorization, content-type',
  'access-control-allow-methods': 'GET, POST, DELETE, PATCH',
};

// Google's documented token client, opening a real window that answers its opener.
const FAKE_GIS = `window.google = { accounts: { oauth2: {
  initTokenClient(config) {
    return { requestAccessToken() {
      const popup = window.open('https://accounts.google.com/o/oauth2/v2/auth?scope=' + encodeURIComponent(config.scope), 'g_auth', 'popup');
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

let browser, drive, built, plain, base, plainBase, work;
before(async () => {
  // A build with a client id and the handle, in a directory and a Metro cache of its own.
  work = await mkdtemp(path.join(tmpdir(), 'mael-sync-app-'));
  const out = path.join(work, 'dist');
  const env = { ...process.env, TMPDIR: work, EXPO_NO_TELEMETRY: '1', EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID: 'test.apps.googleusercontent.com', EXPO_PUBLIC_MAEL_SYNC_HANDLE: '1' };
  const run = promisify(execFile);
  await run(process.execPath, [path.join(root, 'node_modules/expo/bin/cli'), 'export', '--platform', 'web', '--output-dir', out, '--max-workers', '3'], { cwd: root, env, maxBuffer: 64 << 20 });
  await run(process.execPath, [path.join(root, 'scripts/offline.mjs'), '--dist', out], { cwd: root, env });

  const bundled = await build({ entryPoints: [path.join(root, 'tests/fake-drive.ts')], bundle: true, write: false, format: 'esm', platform: 'node', logLevel: 'silent' });
  const { FakeDrive } = await import('data:text/javascript,' + encodeURIComponent(bundled.outputFiles[0].text));
  drive = await new FakeDrive().start();

  built = webServer(out + '/').listen(0, '127.0.0.1');
  plain = webServer().listen(0, '127.0.0.1');
  await Promise.all([once(built, 'listening'), once(plain, 'listening')]);
  base = 'http://127.0.0.1:' + built.address().port;
  plainBase = 'http://127.0.0.1:' + plain.address().port;
  browser = await chromium.launch();
  if (SHOTS) await mkdir(SHOTS, { recursive: true });
});
after(async () => {
  await browser?.close();
  built?.close();
  plain?.close();
  await drive?.stop();
  if (work) await rm(work, { recursive: true, force: true });
});

/** Every test starts with an empty cloud and Alice signing in. */
function freshCloud() {
  drive.files.clear();
  drive.rules.length = 0;
  drive.user = { ...ALICE };
}

async function scripts(dir) {
  const found = [];
  for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
    if (entry.isFile() && entry.name.endsWith('.js')) found.push(await readFile(path.join(entry.parentPath, entry.name), 'utf8'));
  }
  return found.join('\n');
}

const uploads = (request) => request.method() === 'POST' && new URL(request.url()).pathname.startsWith('/upload/');

/**
 * A browser profile of the test build, with Google and Drive faked. `net.down` cuts Google's API off;
 * `net.hold`, a promise, holds uploads until it settles; `net.fail`, a status, answers uploads with it.
 */
async function profile(t, { clock = false } = {}) {
  const context = await browser.newContext({ locale: 'ru-RU', viewport: { width: 1280, height: 850 } });
  context.setDefaultTimeout(10000);
  const errors = [];
  const outside = [];
  const net = { down: false, hold: null, fail: 0 };
  context.on('page', (page) => page.on('pageerror', (e) => errors.push(e.message)));
  context.on('request', (request) => {
    if (!request.url().startsWith(base + '/')) outside.push(request.url());
  });
  t.after(async () => {
    await context.close();
    assert.deepEqual(errors, []);
  });
  if (clock) await context.clock.install();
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
    if (net.hold && uploads(request)) await net.hold;
    if (net.fail && uploads(request)) return route.fulfill({ status: net.fail, headers: CORS, body: '' });
    const url = new URL(request.url());
    const headers = Object.fromEntries(Object.entries(request.headers()).filter(([name]) => ['authorization', 'content-type'].includes(name)));
    const answer = await fetch(drive.origin + url.pathname + url.search, {
      method: request.method(), headers, body: ['GET', 'HEAD'].includes(request.method()) ? undefined : request.postDataBuffer(),
    });
    return route.fulfill({ status: answer.status, headers: { ...Object.fromEntries(answer.headers), ...CORS }, body: Buffer.from(await answer.arrayBuffer()) }).catch(() => {});
  });
  const page = await context.newPage();
  await page.goto(base);
  await page.getByText('Сохранено', { exact: true }).waitFor();
  return { context, page, outside, net };
}

/** Screenshots of the page as it is, wide and at 320 px, light and dark. */
async function shot(page, name) {
  if (!SHOTS) return;
  const before = page.viewportSize();
  for (const [size, width, height] of [['wide', 1280, 850], ['320', 320, 640]]) {
    await page.setViewportSize({ width, height });
    for (const scheme of ['light', 'dark']) {
      await page.emulateMedia({ colorScheme: scheme });
      await page.waitForTimeout(300);
      await page.screenshot({ path: path.join(SHOTS, `${name}.${size}.${scheme}.png`) });
    }
  }
  await page.setViewportSize(before);
  await page.emulateMedia({ colorScheme: 'light' });
  await page.waitForTimeout(200);
}

const settings = (page) => page.getByRole('dialog', { name: 'Рабочее пространство' });
async function openSettings(page) {
  await page.getByRole('button', { name: 'Настройки пространства' }).click();
  await settings(page).getByText('Синхронизация', { exact: true }).waitFor();
}
const button = (page, name) => settings(page).getByRole('button', { name, exact: true });
/** Waits until the button has not moved for 500 ms: its place is measured at rest. Fails if it still moves after 5 s or leaves the page. */
const atRest = async (page, name) => {
  const it = button(page, name);
  let [at, since, seen] = ['', Date.now(), false];
  await holds(`"${name}" at rest for 500 ms`, async () => {
    const box = (await it.count()) ? await it.boundingBox() : null;
    seen ||= box !== null;
    const now = JSON.stringify(box);
    if (now !== at) [at, since] = [now, Date.now()];
    return box !== null && Date.now() - since >= 500;
  }, { ms: 5000, gone: async () => seen && !(await it.count()) && 'it left the page' });
};
/** A phone whose window is too low for the section to be in sight unless it is scrolled there. */
const PHONE = { width: 320, height: 480 };

/** Presses a button that opens the sign-in window; returns the window. */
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

/** Through the settings: sign in, read the count, confirm. Returns the offer's text. */
async function connect(page, name) {
  await openSettings(page);
  if (name) await shot(page, name + '-not-connected');
  const popup = await signInWindow(page, 'Подключить Google Drive');
  if (name) await shot(page, name + '-signing-in');
  await allow(popup);
  await button(page, 'Подключить').waitFor();
  const offer = await settings(page).innerText();
  if (name) await shot(page, name + '-offer');
  await button(page, 'Подключить').click();
  await settings(page).getByText('Всё синхронизировано').waitFor({ timeout: 15000 });
  return offer;
}

const view = (page) => page.evaluate((handle) => window[handle].view(), HANDLE);
const until = (page, state) => holds(`the status is ${state}`, () => page.evaluate(([handle, state]) => {
  const status = window[handle].view().status;
  return status.state === state && (state !== 'synced' || status.unsent === 0);
}, [HANDLE, state]), 15000);
const counted = (text, where) => Number(new RegExp(where + ' — (\\d+) страниц').exec(text)?.[1] ?? 0);

/** Edits a page title through the screen, settings closed. */
async function rename(page, from, to) {
  const title = page.getByRole('textbox', { name: 'Название' });
  // The open page's own link is its last crumb, which shows the path instead.
  if (await title.inputValue().catch(() => '') !== from) await page.getByRole('link', { name: from, exact: true }).first().click();
  await title.fill(to);
  await page.getByText('Сохранено', { exact: true }).waitFor();
}

test('connect from the settings with a count, an edit reaches the second profile, a reload asks for a sign-in, disconnect with its confirmation', async (t) => {
  freshCloud();
  assert.ok((await scripts(path.join(work, 'dist'))).includes(HANDLE), 'the test build has the handle');
  const a = await profile(t);
  await a.page.getByText('Это пример.', { exact: false }).waitFor();
  assert.equal((await view(a.page)).status.state, 'off');
  await openSettings(a.page);
  assert.deepEqual(a.outside.filter((url) => !url.includes('/gsi/client')), [], 'nothing but the sign-in script asked before connecting');
  const before = await settings(a.page).innerText();
  assert.match(before, /в папке «mael» на вашем Google Drive/);
  assert.match(before, /Технически Google может их прочитать\./);
  await a.page.keyboard.press('Escape');

  const first = await connect(a.page, '01');
  assert.match(first, /alice@example\.com/);
  assert.match(first, /В Google Drive пока нет страниц/);
  assert.match(first, /появятся в Google Drive и останутся здесь/);
  assert.doesNotMatch(first, /объединятся/, 'nothing to merge in an empty cloud');
  const here = counted(first, 'На этом устройстве');
  assert.ok(here > 0);
  // Right after the first exchange the section may still say "Идёт синхронизация…" for a moment.
  await holds('the section names the account and the full exchange', async () =>
    /Google Drive · alice@example\.com[\s\S]*Последняя синхронизация — сегодня в/.test(await settings(a.page).innerText()));
  await shot(a.page, '02-connected-synced');
  await a.page.keyboard.press('Escape');
  // Connected, the example's "only in this browser" is no longer true: it goes.
  assert.equal(await a.page.getByText('Это пример.', { exact: false }).count(), 0);
  await a.page.getByRole('button', { name: 'Архив заметок' }).click();
  await a.page.getByText(/синхронизируются через ваш Google Drive/).waitFor();
  await a.page.keyboard.press('Escape');

  await rename(a.page, 'Путешествия', 'Путешествия и маршруты');
  const sent = () => [...drive.files.values()].some((f) => f.name.startsWith('p.') && Buffer.from(f.data).toString().includes('Путешествия и маршруты'));
  await holds('the edit reaches the cloud', sent, 15000);
  await until(a.page, 'synced');

  const b = await profile(t);
  const second = await connect(b.page, '03');
  assert.equal(counted(second, 'В Google Drive'), here);
  assert.match(second, /объединятся\. Если версии страницы различаются, может появиться её копия/);
  await b.page.keyboard.press('Escape');
  await b.page.getByRole('link', { name: 'Путешествия и маршруты', exact: true }).first().waitFor();

  // After a reload the token is gone: sign-in is needed, and nothing goes to Google meanwhile.
  await b.page.reload();
  await b.page.getByText('Сохранено', { exact: true }).waitFor();
  const asked = b.outside.length;
  await until(b.page, 'signin');
  assert.equal((await view(b.page)).account.email, 'alice@example.com');
  const sign = b.page.getByRole('button', { name: 'Нужно снова войти в Google. Настройки синхронизации' });
  await sign.hover();
  await b.page.getByText('Нужно снова войти в Google', { exact: true }).waitFor();
  await shot(b.page, '04-signin-sign');
  await b.page.waitForTimeout(300);
  assert.deepEqual(b.outside.slice(asked).filter((url) => !url.includes('/gsi/client')), []);
  // On a phone the sign opens the settings scrolled to the section, its button in sight.
  await b.page.setViewportSize(PHONE);
  await sign.click();
  await settings(b.page).getByText('Нужно снова войти в Google').waitFor();
  await atRest(b.page, 'Войти снова');
  const box = await button(b.page, 'Войти снова').boundingBox();
  assert.ok(box && box.y >= 0 && box.y + box.height <= PHONE.height, JSON.stringify(box));
  if (SHOTS) await b.page.screenshot({ path: path.join(SHOTS, '05-signin-opened-from-sign.320.light.png') });
  await b.page.setViewportSize({ width: 1280, height: 850 });
  // "Войти снова" with the wrong account names the right one.
  await shot(b.page, '05-signin-settings');
  drive.user = { ...BOB };
  await allow(await signInWindow(b.page, 'Войти снова'));
  await settings(b.page).getByText('Выбран другой аккаунт. Чтобы синхронизация продолжилась, войдите в аккаунт alice@example.com.').waitFor();
  await shot(b.page, '06-wrong-account');
  assert.doesNotMatch(await b.page.content(), /bob@example\.com|0456bob/, 'the refused account shows nowhere');
  drive.user = { ...ALICE };
  await allow(await signInWindow(b.page, 'Войти снова'));
  await settings(b.page).getByText('Всё синхронизировано').waitFor({ timeout: 15000 });
  assert.equal(await b.page.getByRole('button', { name: /Настройки синхронизации$/ }).count(), 0, 'no sign while synced');

  // Disconnect asks first; "Отмена" there keeps everything.
  const confirm = b.page.getByRole('dialog', { name: 'Отключить синхронизацию?' });
  await button(b.page, 'Отключить').click();
  await confirm.getByText('Синхронизация остановится только на этом устройстве', { exact: false }).waitFor();
  await shot(b.page, '07-disconnect-confirm');
  await confirm.getByRole('button', { name: 'Отмена' }).click();
  assert.equal((await view(b.page)).status.state, 'synced');
  await button(b.page, 'Отключить').click();
  await confirm.getByRole('button', { name: 'Отключить' }).click();
  await button(b.page, 'Подключить Google Drive').waitFor();
  assert.deepEqual(await view(b.page), { status: { state: 'off', synced: null, unsent: 0 }, account: null });
  const kept = await b.page.evaluate(() => JSON.stringify(Object.entries(localStorage)));
  assert.ok(!kept.includes('alice@example.com'), 'the address went with the connection');
  assert.ok(!kept.includes(drive.token), 'no token stored');
  assert.ok([...drive.files.values()].some((f) => f.name.startsWith('p.')), 'the cloud files stay');
});

test('cancel at every step leaves nothing connected; after "Подключить" closing the settings keeps the connection', async (t) => {
  freshCloud();
  const { page, context } = await profile(t);
  let windows = 0;
  context.on('page', () => windows++);
  const idle = async () => {
    await settings(page).locator('[role="button"]:not([aria-disabled="true"])', { hasText: 'Подключить Google Drive' }).waitFor();
    assert.equal(await settings(page).getByRole('alert').count(), 0, 'no error');
    assert.equal((await view(page)).status.state, 'off');
  };
  await openSettings(page);

  // A double press opens one window; "Отмена" while it is open.
  const popup = page.waitForEvent('popup');
  await button(page, 'Подключить Google Drive').dblclick();
  let open = await popup;
  assert.equal(windows, 1);
  assert.equal(await button(page, 'Подключить Google Drive').isDisabled(), true, 'disabled while the window is open');
  await button(page, 'Отмена').click();
  await idle();
  await open.close().catch(() => {});

  // The person closes the window: no error.
  open = await signInWindow(page, 'Подключить Google Drive');
  await open.close();
  await idle();

  // Escape closes the settings during the sign-in.
  open = await signInWindow(page, 'Подключить Google Drive');
  await page.keyboard.press('Escape');
  await settings(page).waitFor({ state: 'detached' });
  await open.close().catch(() => {});
  await openSettings(page);
  await idle();

  // "Отмена" at the offer, on a phone: the offer is scrolled into sight with both its buttons.
  await page.setViewportSize(PHONE);
  const consent = await signInWindow(page, 'Подключить Google Drive');
  // The click scrolled the dialog to its button: back to the top, so that only the offer's own scroll brings it in sight.
  await settings(page).evaluate((root) => { for (const el of [root, ...root.querySelectorAll('*')]) el.scrollTop = 0; });
  await allow(consent);
  // "Подключить", not "Отмена": the sign-in's progress has an "Отмена" of its own before the offer comes.
  await atRest(page, 'Подключить');
  for (const name of ['Подключить', 'Отмена']) {
    const box = await button(page, name).boundingBox();
    assert.ok(box && box.y >= 0 && box.y + box.height <= PHONE.height, name + ' ' + JSON.stringify(box));
  }
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, '03-offer-scrolled.320.light.png') });
  await button(page, 'Отмена').click();
  await idle();
  await page.setViewportSize({ width: 1280, height: 850 });
  await allow(await signInWindow(page, 'Подключить Google Drive'));
  await button(page, 'Подключить').waitFor();
  await page.keyboard.press('Escape');
  await settings(page).waitFor({ state: 'detached' });
  // The sign-out follows a read of storage after the offer was cancelled: waited for.
  await holds('signed out again', async () => (await page.evaluate(() => localStorage.getItem('mael:google-account'))) === null);
  await page.waitForTimeout(300);
  assert.equal((await view(page)).status.state, 'off');
  assert.equal([...drive.files.values()].filter((f) => f.name.startsWith('p.') || f.name.startsWith('s.')).length, 0, 'nothing written');

  // Confirmed with a double press, then the settings close at once: the connection goes on.
  await openSettings(page);
  await allow(await signInWindow(page, 'Подключить Google Drive'));
  await button(page, 'Подключить').dblclick();
  await page.keyboard.press('Escape');
  await until(page, 'synced');
  await openSettings(page);
  await button(page, 'Отключить').waitFor();
  assert.equal(await button(page, 'Отмена').count(), 0, 'after "Подключить" the way back is "Отключить"');
});

test('confirmed on a low window with the offer scrolled to its end, the connected card\'s heading takes the focus in sight', async (t) => {
  // A cloud with pages: the offer says more, and its end lies further down.
  freshCloud();
  await connect((await profile(t)).page);
  const { page } = await profile(t);
  await openSettings(page);
  await allow(await signInWindow(page, 'Подключить Google Drive'));
  await page.setViewportSize({ width: 568, height: 320 });
  await atRest(page, 'Подключить');
  await settings(page).evaluate((root) => { for (const el of [root, ...root.querySelectorAll('*')]) el.scrollTop = el.scrollHeight; });
  await button(page, 'Подключить').click();
  await holds('the connected card\'s heading has the focus', () => page.evaluate(() =>
    document.activeElement?.getAttribute('role') === 'heading' && /^Google Drive/.test(document.activeElement.textContent ?? '')));
  // Within the part of the settings that scrolls, not hidden above or below it.
  const out = await page.evaluate(() => {
    const at = document.activeElement;
    const { top, bottom } = at.getBoundingClientRect();
    let view = { top: 0, bottom: innerHeight };
    for (let el = at.parentElement; el; el = el.parentElement) {
      if (el.scrollHeight > el.clientHeight && getComputedStyle(el).overflowY !== 'visible') { view = el.getBoundingClientRect(); break; }
    }
    return top >= view.top && bottom <= view.bottom ? null : { heading: [top, bottom], view: [view.top, view.bottom] };
  });
  assert.equal(out, null, JSON.stringify(out));
});

test('every status has its words and its next step, and the sign shows only when the person must act', async (t) => {
  freshCloud();
  const { page, net } = await profile(t);
  await connect(page);
  await page.keyboard.press('Escape');
  const sign = page.getByRole('button', { name: /Настройки синхронизации$/ });
  const section = async (state, words, name) => {
    await until(page, state);
    await openSettings(page);
    await settings(page).getByText(words, { exact: false }).first().waitFor();
    await shot(page, name);
    await page.keyboard.press('Escape');
  };

  // Offline: words, no sign (unsent edits only show it after a long time).
  net.down = true;
  await rename(page, 'Путешествия', 'Без сети');
  await section('offline', 'Нет связи с Google Drive', '08-offline');
  assert.equal(await sign.count(), 0);
  net.down = false;
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await until(page, 'synced');

  // Working, with the number of unsent pages.
  let release;
  net.hold = new Promise((resolve) => (release = resolve));
  await rename(page, 'Без сети', 'В пути');
  await until(page, 'working');
  await section('working', 'Ещё не все изменения отправлены в Google Drive.', '09-working-unsent');
  assert.equal(await sign.count(), 0);
  net.hold = null;
  release();
  await until(page, 'synced');

  // Drive is full: red sign, words, it goes on by itself once there is room.
  for (let i = 0; i < 50; i++) {
    drive.fail((r) => r.method === 'POST' && r.path.startsWith('/upload/'), {
      status: 403, body: { error: { errors: [{ domain: 'usageLimits', reason: 'storageQuotaExceeded', message: 'The user\u2019s Drive storage quota has been exceeded.' }], code: 403, message: 'quota' } },
    });
  }
  await rename(page, 'В пути', 'Места нет');
  await until(page, 'full');
  await page.getByRole('button', { name: 'В Google Drive закончилось место. Настройки синхронизации' }).hover();
  await shot(page, '10-full-sign');
  await section('full', 'Освободите место в Google Drive', '11-full');
  drive.rules.length = 0;
  await openSettings(page);
  await button(page, 'Синхронизировать сейчас').click();
  await until(page, 'synced');
  await page.keyboard.press('Escape');

  // A cloud file that does not read.
  const folder = [...drive.files.values()].find((f) => f.mimeType === 'application/vnd.google-apps.folder');
  drive.add({ name: 'p.otherdevice.1.json', parents: [folder.id], appProperties: { mael: 'sync-file' }, data: new TextEncoder().encode('{not a packet') });
  await openSettings(page);
  await button(page, 'Синхронизировать сейчас').click();
  await page.keyboard.press('Escape');
  await section('damaged', 'Заметки на этом устройстве в безопасности', '12-damaged-file');
  assert.equal(await sign.count(), 1);
  // The way to the archive, from the settings.
  await openSettings(page);
  await button(page, 'Сохранить архив…').click();
  await page.getByRole('dialog', { name: /Архив/ }).waitFor();
  await page.keyboard.press('Escape');

  // A file of a newer version: update the app.
  drive.add({ name: 'p.newerdevice.1.json', parents: [folder.id], appProperties: { mael: 'sync-file' }, data: new Uint8Array([0x1f, 0x8b, 8, 0]) });
  await openSettings(page);
  await button(page, 'Синхронизировать сейчас').click();
  await page.keyboard.press('Escape');
  await section('update', 'Нужно обновить mael', '13-update');
  assert.equal(await sign.count(), 1);
  assert.doesNotMatch(await page.content(), new RegExp(drive.token), 'no token in the page');
});

test('a page that cannot be sent is named and opens from the settings', async (t) => {
  freshCloud();
  const { page } = await profile(t);
  await connect(page);
  await page.keyboard.press('Escape');
  // A page storage keeps as it is but sync cannot send: a key no note may carry.
  await page.evaluate(async () => {
    const db = await new Promise((resolve, reject) => {
      const req = indexedDB.open('listy');
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    const tx = db.transaction(['notes', 'pending'], 'readwrite');
    const notes = tx.objectStore('notes');
    const read = notes.get('weekly');
    await new Promise((resolve) => (read.onsuccess = resolve));
    const note = { ...JSON.parse(read.result), title: 'Неотправляемая', valueOf: 1 };
    notes.put(JSON.stringify(note), 'weekly');
    tx.objectStore('pending').put(true, 'weekly');
    await new Promise((resolve) => (tx.oncomplete = resolve));
    db.close();
  });
  await page.reload();
  await page.getByText('Сохранено', { exact: true }).waitFor();
  await until(page, 'signin');
  await openSettings(page);
  await allow(await signInWindow(page, 'Войти снова'));
  await until(page, 'damaged');
  await settings(page).getByText('Страницу «Неотправляемая» не удаётся отправить').waitFor();
  await shot(page, '14-damaged-page');
  await page.keyboard.press('Escape');
  const sign = page.getByRole('button', { name: 'Одну страницу не удаётся отправить. Настройки синхронизации' });
  assert.equal(await sign.count(), 1, 'the sign names no page');
  await sign.click();
  await button(page, 'Открыть страницу').click();
  await settings(page).waitFor({ state: 'detached' });
  await page.waitForFunction(() => [...document.querySelectorAll('textarea,input')].some((f) => f.value === 'Неотправляемая'));
});

test('edits unsent for long show a quiet sign', async (t) => {
  freshCloud();
  const { page, net } = await profile(t, { clock: true });
  await connect(page);
  await page.keyboard.press('Escape');
  net.down = true;
  await rename(page, 'Путешествия', 'Давно не отправлено');
  await page.waitForFunction((handle) => window[handle].view().status.unsent > 0, HANDLE);
  const sign = page.getByRole('button', { name: 'Изменения давно не отправлены в Google Drive. Настройки синхронизации' });
  await page.clock.fastForward('04:00');
  assert.equal(await sign.count(), 0, 'not before five minutes');
  await page.clock.fastForward('01:30');
  await sign.hover();
  await shot(page, '15-unsent-for-long');
  // Moving to the workspace home keeps it: the sign is not made again.
  await page.getByRole('link', { name: /^Пространство «/ }).click();
  await sign.waitFor();
  await sign.click();
  await settings(page).getByText('Есть неотправленные изменения', { exact: false }).waitFor();
});

test('a disconnect that fails after the settings closed says so in a toast; one about a connection that is gone says nothing', async (t) => {
  freshCloud();
  const { page, context } = await profile(t);
  await connect(page);
  // The next disconnect fails, when the test says so.
  const failing = () => page.evaluate((handle) => {
    const sync = window[handle];
    window.realDisconnect ??= sync.disconnect;
    sync.disconnect = () => new Promise((resolve, reject) => (window.failDisconnect = () => reject(new Error('storage'))));
  }, HANDLE);
  const confirmDisconnect = async (where) => {
    await button(where, 'Отключить').click();
    await where.getByRole('dialog', { name: 'Отключить синхронизацию?' }).getByRole('button', { name: 'Отключить' }).click();
  };
  await failing();
  await confirmDisconnect(page);
  await page.keyboard.press('Escape');
  await settings(page).waitFor({ state: 'detached' });
  await page.evaluate(() => window.failDisconnect());
  await page.getByText('Не удалось отключить синхронизацию — она по-прежнему включена. Попробуйте ещё раз.').waitFor();
  // Still connected: "Отключить" is the way to try again; the failure does not wait in the section.
  await openSettings(page);
  assert.equal(await settings(page).getByRole('alert').count(), 0);
  assert.notEqual(await button(page, 'Отключить').getAttribute('aria-disabled'), 'true');

  // Fails late, after another tab disconnected and connected another account: it concerns nobody.
  await failing();
  await confirmDisconnect(page);
  const other = await context.newPage();
  await other.goto(base);
  await other.getByText('Сохранено', { exact: true }).waitFor();
  await openSettings(other);
  await confirmDisconnect(other);
  await button(other, 'Подключить Google Drive').waitFor({ timeout: 15000 });
  drive.user = { ...BOB };
  await allow(await signInWindow(other, 'Подключить Google Drive'));
  await button(other, 'Подключить').click();
  await until(other, 'synced');
  await settings(page).getByText('Google Drive · bob@example.com').waitFor({ timeout: 15000 });
  // The account shows before this page's engine read storage: synced is waited for, not read later.
  await until(page, 'synced');
  await page.evaluate(() => window.failDisconnect());
  await page.waitForTimeout(500);
  assert.equal(await settings(page).getByRole('alert').count(), 0);
  assert.equal(await page.getByText('Не удалось отключить синхронизацию', { exact: false }).count(), 0);
  assert.equal((await view(page)).status.state, 'synced');
});

test('a held Enter that opens the disconnect confirmation does not confirm it; the first focus is "Отмена"', async (t) => {
  freshCloud();
  const { page } = await profile(t);
  await connect(page);
  await button(page, 'Отключить').focus();
  await page.keyboard.down('Enter');
  const asked = page.getByRole('dialog', { name: 'Отключить синхронизацию?' });
  await asked.waitFor();
  for (let i = 0; i < 5; i++) await page.keyboard.down('Enter');
  await page.keyboard.up('Enter');
  await page.waitForTimeout(300);
  assert.equal(await asked.count(), 1, 'still asking');
  assert.equal(await page.evaluate(() => document.activeElement?.textContent), 'Отмена');
  assert.equal((await view(page)).status.state, 'synced');
  // A fresh press does what it says.
  await asked.getByRole('button', { name: 'Отключить' }).focus();
  await page.keyboard.press('Enter');
  await button(page, 'Подключить Google Drive').waitFor({ timeout: 15000 });
});

test('signing in again can be cancelled in the settings; the revoke link opens from the keyboard', async (t) => {
  freshCloud();
  const { page, context } = await profile(t);
  await connect(page);
  await page.reload();
  await page.getByText('Сохранено', { exact: true }).waitFor();
  await until(page, 'signin');
  await openSettings(page);
  const first = await signInWindow(page, 'Войти снова');
  await settings(page).getByText('Войдите в Google в открывшемся окне.').waitFor();
  // A sign-in may take minutes: "Отключить" stays open meanwhile.
  assert.notEqual(await button(page, 'Отключить').getAttribute('aria-disabled'), 'true');
  await button(page, 'Отмена').click();
  await page.waitForFunction(() => {
    const again = [...document.querySelectorAll('[role=button]')].find((b) => b.textContent === 'Войти снова');
    return again && again.getAttribute('aria-disabled') !== 'true';
  });
  assert.equal(await button(page, 'Отмена').count(), 0);
  // The person presses again and right away closes the window left open from before: the new attempt
  // ends with it, quietly. The section is back as it was, its button usable, no error.
  await button(page, 'Войти снова').click();
  await first.close();
  await page.waitForFunction(() => {
    const again = [...document.querySelectorAll('[role=button]')].find((b) => b.textContent === 'Войти снова');
    return again && again.getAttribute('aria-disabled') !== 'true';
  });
  assert.equal(await settings(page).getByRole('alert').count(), 0);
  assert.equal(await settings(page).getByText('Войдите в Google в открывшемся окне.').count(), 0);
  assert.equal((await view(page)).status.state, 'signin');
  // The sign-in notices a closed window a moment later and ends whatever request waits then.
  await page.waitForTimeout(300);
  await allow(await signInWindow(page, 'Войти снова'));
  await until(page, 'synced');

  await context.route('https://myaccount.google.com/**', (route) => route.fulfill({ contentType: 'text/html', body: '<title>Permissions</title>' }));
  await settings(page).getByRole('link', { name: 'Отозвать доступ mael к Google Drive' }).focus();
  const opened = page.waitForEvent('popup');
  await page.keyboard.press('Enter');
  assert.match((await opened).url(), /^https:\/\/myaccount\.google\.com\/permissions/);
});

/** Holds Drive's listing (the count, the first exchange) until the returned function is called. */
async function holdListing(context) {
  let release;
  const held = new Promise((resolve) => (release = resolve));
  await context.route('https://www.googleapis.com/drive/v3/**', async (route) => {
    const at = new URL(route.request().url()).pathname;
    if (route.request().method() !== 'OPTIONS' && (at.startsWith('/drive/v3/files') || at.startsWith('/drive/v3/changes'))) await held;
    return route.fallback();
  });
  return release;
}
const focused = (page) => page.evaluate(() => {
  const at = document.activeElement;
  return { tag: at?.tagName, role: at?.getAttribute('role'), text: at?.textContent ?? '' };
});

test('typing in the name while the count comes keeps the focus and the text there: a space never confirms', async (t) => {
  freshCloud();
  const { page, context } = await profile(t);
  const release = await holdListing(context);
  await openSettings(page);
  await allow(await signInWindow(page, 'Подключить Google Drive'));
  // The sign-in window is gone and the page has its focus back.
  await page.bringToFront();
  await page.waitForTimeout(300);
  const name = settings(page).getByRole('textbox', { name: 'Название пространства' });
  await name.click();
  // The field selects its text on focus, a moment later; a page in the background may be late.
  await page.waitForFunction(() => {
    const at = document.activeElement;
    return at instanceof HTMLInputElement && at.selectionStart === 0 && at.selectionEnd === at.value.length;
  });
  await name.press('End');
  await page.keyboard.type(' ab');
  release();
  await button(page, 'Подключить').waitFor({ timeout: 15000 });
  await page.keyboard.type(' cd');
  assert.match(await name.inputValue(), / ab cd$/);
  assert.equal((await focused(page)).tag, 'INPUT');
  await page.waitForTimeout(500);
  assert.equal((await view(page)).status.state, 'off');
  assert.ok(![...drive.files.values()].some((f) => f.name.startsWith('p.')), 'nothing sent');
});

test('by keyboard: the focus goes to each new card\'s heading, and a space or Enter there confirms nothing', async (t) => {
  freshCloud();
  const { page } = await profile(t);
  await openSettings(page);
  await button(page, 'Подключить Google Drive').focus();
  const popup = page.waitForEvent('popup');
  await page.keyboard.press('Enter');
  await allow(await popup);
  await button(page, 'Подключить').waitFor({ timeout: 15000 });
  await page.bringToFront();
  await page.waitForFunction(() => document.activeElement?.getAttribute('role') === 'heading');
  assert.equal((await focused(page)).text, 'alice@example.com');
  await page.keyboard.press('Space');
  await page.keyboard.press('Enter');
  await page.waitForTimeout(500);
  assert.equal((await view(page)).status.state, 'off');
  // Tab from the heading goes on into the card, to "Подключить"; Enter there connects, and the focus
  // goes to the connection's heading.
  await page.keyboard.press('Tab');
  assert.equal((await focused(page)).text, 'Подключить');
  await page.keyboard.press('Enter');
  await until(page, 'synced');
  await page.waitForFunction(() => document.activeElement?.getAttribute('role') === 'heading');
  assert.match((await focused(page)).text, /^Google Drive/);
  // Disconnecting by keyboard: the focus goes to the start's heading.
  await button(page, 'Отключить').focus();
  await page.keyboard.press('Enter');
  await page.getByRole('dialog', { name: 'Отключить синхронизацию?' }).getByRole('button', { name: 'Отключить' }).press('Enter');
  await button(page, 'Подключить Google Drive').waitFor({ timeout: 15000 });
  await page.waitForFunction(() => document.activeElement?.getAttribute('role') === 'heading');
});

test('"Отключить" pressed while connecting, before the account is known, disconnects once confirmed', async (t) => {
  freshCloud();
  const { page, context } = await profile(t);
  await openSettings(page);
  await allow(await signInWindow(page, 'Подключить Google Drive'));
  await button(page, 'Подключить').waitFor({ timeout: 15000 });
  const release = await holdListing(context);
  await button(page, 'Подключить').click();
  await button(page, 'Отключить').click();
  const asked = page.getByRole('dialog', { name: 'Отключить синхронизацию?' });
  await asked.waitFor();
  release();
  await page.waitForFunction((handle) => window[handle].view().account !== null, HANDLE, { timeout: 15000 });
  await asked.getByRole('button', { name: 'Отключить' }).click();
  await button(page, 'Подключить Google Drive').waitFor({ timeout: 15000 });
  assert.equal((await view(page)).status.state, 'off');
});

test('another tab disconnects while this one waits for the sign-in window: the start is usable at once', async (t) => {
  freshCloud();
  const { page, context } = await profile(t);
  await connect(page);
  await page.reload();
  await page.getByText('Сохранено', { exact: true }).waitFor();
  await until(page, 'signin');
  await openSettings(page);
  const left = await signInWindow(page, 'Войти снова');
  const other = await context.newPage();
  await other.goto(base);
  await other.getByText('Сохранено', { exact: true }).waitFor();
  await openSettings(other);
  await button(other, 'Отключить').click();
  await other.getByRole('dialog', { name: 'Отключить синхронизацию?' }).getByRole('button', { name: 'Отключить' }).click();
  await button(page, 'Подключить Google Drive').waitFor({ timeout: 15000 });
  await page.waitForFunction(() => {
    const start = [...document.querySelectorAll('[role=button]')].find((b) => b.textContent === 'Подключить Google Drive');
    return start && start.getAttribute('aria-disabled') !== 'true';
  });
  assert.equal(await settings(page).getByText('Войдите в Google в открывшемся окне.').count(), 0);
  await left.close();
});

test('a disconnect that fails after another tab disconnected says nothing; focus on "Войти снова" goes to the new heading', async (t) => {
  freshCloud();
  const { page, context } = await profile(t);
  await connect(page);
  await page.evaluate((handle) => {
    const sync = window[handle];
    window.realDisconnect = sync.disconnect;
    sync.disconnect = () => new Promise((resolve, reject) => (window.failDisconnect = () => reject(new Error('storage'))));
  }, HANDLE);
  await button(page, 'Отключить').click();
  await page.getByRole('dialog', { name: 'Отключить синхронизацию?' }).getByRole('button', { name: 'Отключить' }).click();
  const other = await context.newPage();
  await other.goto(base);
  await other.getByText('Сохранено', { exact: true }).waitFor();
  await openSettings(other);
  await button(other, 'Отключить').click();
  await other.getByRole('dialog', { name: 'Отключить синхронизацию?' }).getByRole('button', { name: 'Отключить' }).click();
  await button(page, 'Подключить Google Drive').waitFor({ timeout: 15000 });
  await page.evaluate(() => window.failDisconnect());
  await page.waitForTimeout(500);
  assert.equal(await settings(page).getByRole('alert').count(), 0);
  assert.equal(await page.getByText('Не удалось отключить синхронизацию', { exact: false }).count(), 0);

  // Signing in again, the focus on its button; another tab disconnects: the start's heading takes it.
  await page.evaluate(() => (window.maelSync.disconnect = window.realDisconnect));
  await page.keyboard.press('Escape');
  await connect(page);
  await page.reload();
  await page.getByText('Сохранено', { exact: true }).waitFor();
  await until(page, 'signin');
  await openSettings(page);
  await button(page, 'Войти снова').focus();
  await other.reload();
  await other.getByText('Сохранено', { exact: true }).waitFor();
  await openSettings(other);
  await button(other, 'Отключить').click();
  await other.getByRole('dialog', { name: 'Отключить синхронизацию?' }).getByRole('button', { name: 'Отключить' }).click();
  await button(page, 'Подключить Google Drive').waitFor({ timeout: 15000 });
  await page.waitForFunction(() => document.activeElement?.getAttribute('role') === 'heading');
});

test('a held Enter on "Отмена" closes the confirmation for good; a card changed under it gets the focus back', async (t) => {
  freshCloud();
  const { page, context } = await profile(t);
  await connect(page);
  const asked = page.getByRole('dialog', { name: 'Отключить синхронизацию?' });
  await button(page, 'Отключить').focus();
  await page.keyboard.press('Enter');
  await asked.waitFor();
  // The first focus is "Отмена"; Enter held there closes the dialog, and its repeats open nothing.
  await page.keyboard.down('Enter');
  for (let i = 0; i < 5; i++) await page.keyboard.down('Enter');
  await page.keyboard.up('Enter');
  await page.waitForTimeout(300);
  assert.equal(await asked.count(), 0);
  assert.equal((await view(page)).status.state, 'synced');

  // Another tab disconnects while the confirmation is open: "Отмена" brings the focus to the new card's heading.
  await button(page, 'Отключить').click();
  await asked.waitFor();
  const other = await context.newPage();
  await other.goto(base);
  await other.getByText('Сохранено', { exact: true }).waitFor();
  await openSettings(other);
  await button(other, 'Отключить').click();
  await other.getByRole('dialog', { name: 'Отключить синхронизацию?' }).getByRole('button', { name: 'Отключить' }).click();
  await page.waitForFunction((handle) => window[handle].view().status.state === 'off', HANDLE, { timeout: 15000 });
  await asked.getByRole('button', { name: 'Отмена' }).click();
  await page.waitForFunction(() => document.activeElement?.getAttribute('role') === 'heading');
  assert.match(await page.evaluate(() => document.activeElement?.textContent ?? ''), /^Синхронизируйте заметки/);
});

test('a first exchange that failed and waits: "Синхронизировать сейчас" is there once the connecting is over, and pressing it calls sync()', async (t) => {
  freshCloud();
  const { page, net } = await profile(t);
  await openSettings(page);
  await allow(await signInWindow(page, 'Подключить Google Drive'));
  await button(page, 'Подключить').waitFor({ timeout: 15000 });
  net.fail = 503;
  await button(page, 'Подключить').click();
  // The connection is stored, nothing reached the cloud, and the engine waits before it tries again.
  await page.waitForFunction((handle) => {
    const { status } = window[handle].view();
    return status.state === 'working' && status.synced === null && status.unsent > 0;
  }, HANDLE, { timeout: 15000 });
  await settings(page).getByText('Первая синхронизация…', { exact: true }).waitFor();
  await button(page, 'Синхронизировать сейчас').waitFor({ timeout: 15000 });
  // The engine retries by itself after a while too: what the button adds is the call, counted here. That
  // sync() cuts a backoff short is the engine's own test (sync-engine.test.ts, "the cloud sets the pace").
  await page.evaluate((handle) => {
    const sync = window[handle];
    const real = sync.sync;
    window.syncCalls = 0;
    sync.sync = (...args) => (window.syncCalls++, real.apply(sync, args));
  }, HANDLE);
  net.fail = 0;
  await button(page, 'Синхронизировать сейчас').click();
  assert.equal(await page.evaluate(() => window.syncCalls), 1);
  await until(page, 'synced');
});

test('a cloud of a newer version before connecting asks to update mael, with no retry', async (t) => {
  freshCloud();
  const folder = drive.add({ name: 'mael', mimeType: 'application/vnd.google-apps.folder', appProperties: { mael: 'sync-folder' } });
  drive.add({ name: 'p.newerdevice.1.json', parents: [folder.id], appProperties: { mael: 'sync-file' }, data: new Uint8Array([0x1f, 0x8b, 8, 0]) });
  const { page } = await profile(t);
  await openSettings(page);
  await allow(await signInWindow(page, 'Подключить Google Drive'));
  await settings(page).getByRole('alert').getByText('Обновите приложение', { exact: false }).waitFor({ timeout: 15000 });
  assert.equal(await button(page, 'Попробовать снова').count(), 0);
  // Pressing again cannot help before mael is updated: "Подключить Google Drive" no longer leads, "Готово" does.
  const tone = (name) => button(page, name).evaluate((el) => getComputedStyle(el).backgroundColor);
  assert.notEqual(await tone('Подключить Google Drive'), await tone('Готово'));
  assert.equal(await tone('Готово'), 'rgb(55, 106, 198)');
  assert.equal((await view(page)).status.state, 'off');
});

test('two tabs: connecting in one shows in the other, and so does disconnecting', async (t) => {
  freshCloud();
  const { page, context } = await profile(t);
  const other = await context.newPage();
  await other.goto(base);
  await other.getByText('Сохранено', { exact: true }).waitFor();
  await openSettings(other);
  await connect(page);
  await settings(other).getByText('Google Drive · alice@example.com').waitFor({ timeout: 15000 });
  await button(other, 'Отключить').click();
  await other.getByRole('dialog', { name: 'Отключить синхронизацию?' }).getByRole('button', { name: 'Отключить' }).click();
  await button(page, 'Подключить Google Drive').waitFor({ timeout: 15000 });
});

test('a count that could not read every cloud file says so, and connecting still works', async (t) => {
  freshCloud();
  // A file in the folder that is no packet anyone can read: the count cannot be complete.
  const folder = drive.add({ name: 'mael', mimeType: 'application/vnd.google-apps.folder', appProperties: { mael: 'sync-folder' } });
  drive.add({ name: 'p.brokendevice.1.json', parents: [folder.id], appProperties: { mael: 'sync-file' }, data: new TextEncoder().encode('{"not":"a packet"}') });
  const a = await profile(t);
  await openSettings(a.page);
  await allow(await signInWindow(a.page, 'Подключить Google Drive'));
  await button(a.page, 'Подключить').waitFor({ timeout: 15000 });
  const none = await settings(a.page).innerText();
  assert.match(none, /Не удалось точно посчитать страницы в Google Drive\. Подключить синхронизацию всё равно можно\./);
  assert.doesNotMatch(none, /пока нет страниц/, 'an incomplete count never reads as an empty cloud');
  assert.match(none, /Если версии страницы различаются, может появиться её копия/);
  await shot(a.page, '17-offer-uncounted');
  await button(a.page, 'Подключить').click();
  await settings(a.page).getByText('Google Drive · alice@example.com').waitFor({ timeout: 15000 });
  await a.page.waitForFunction((handle) => window[handle].view().status.state !== 'working', HANDLE, { timeout: 15000 });

  const b = await profile(t);
  await openSettings(b.page);
  await allow(await signInWindow(b.page, 'Подключить Google Drive'));
  await button(b.page, 'Подключить').waitFor({ timeout: 15000 });
  const some = await settings(b.page).innerText();
  // Some pages were read, but an incomplete count is neither the whole nor a lower bound: no number.
  assert.match(some, /Не удалось точно посчитать страницы в Google Drive/);
  assert.doesNotMatch(some, /В Google Drive — \d/, 'never shown as a count');
  assert.doesNotMatch(some, /не меньше/, 'an incomplete count is no lower bound');
  await shot(b.page, '18-offer-as-read');
  await button(b.page, 'Отмена').click();
  await button(b.page, 'Подключить Google Drive').waitFor();
});

test('"Отключить" pressed while connecting asks about that account: once another tab connected another one, confirming disconnects nothing', async (t) => {
  freshCloud();
  const { page, context } = await profile(t);
  await openSettings(page);
  await allow(await signInWindow(page, 'Подключить Google Drive'));
  await button(page, 'Подключить').waitFor({ timeout: 15000 });
  // This tab's listing waits, then fails: its connection to Alice never comes.
  let release;
  const held = new Promise((resolve) => (release = resolve));
  await page.route('https://www.googleapis.com/drive/v3/**', async (route) => {
    const at = new URL(route.request().url()).pathname;
    if (route.request().method() === 'OPTIONS' || !(at.startsWith('/drive/v3/files') || at.startsWith('/drive/v3/changes'))) return route.fallback();
    await held;
    return route.abort('internetdisconnected');
  });
  await button(page, 'Подключить').click();
  await button(page, 'Отключить').click();
  const asked = page.getByRole('dialog', { name: 'Отключить синхронизацию?' });
  await asked.waitFor();
  release();
  await page.waitForFunction((handle) => window[handle].view().status.state === 'off', HANDLE, { timeout: 15000 });

  // Meanwhile another tab connects Bob.
  const other = await context.newPage();
  await other.goto(base);
  await other.getByText('Сохранено', { exact: true }).waitFor();
  drive.user = { ...BOB };
  await connect(other);
  await page.waitForFunction((handle) => window[handle].view().account?.email === 'bob@example.com', HANDLE, { timeout: 15000 });
  await shot(page, '19-disconnect-asked-while-connecting');

  await asked.getByRole('button', { name: 'Отключить' }).click();
  await page.getByText('Пространство теперь подключено к bob@example.com. Чтобы отключить его, нажмите «Отключить» ещё раз.').first().waitFor();
  await shot(page, '20-disconnect-other-account');
  await page.waitForTimeout(500);
  assert.equal((await view(page)).account?.email, 'bob@example.com', 'Bob stays connected');
  assert.notEqual((await view(other)).status.state, 'off');
});

for (const reopen of [false, true]) test(`"Отключить" confirmed while this tab still connects${reopen ? ', in settings opened again' : ''}: another tab's connection to another account stays`, async (t) => {
  freshCloud();
  const { page, context } = await profile(t);
  await openSettings(page);
  await allow(await signInWindow(page, 'Подключить Google Drive'));
  await button(page, 'Подключить').waitFor({ timeout: 15000 });
  // This tab's listing hangs until the end: its join to Alice is under way all along.
  let release;
  const held = new Promise((resolve) => (release = resolve));
  t.after(() => release());
  await page.route('https://www.googleapis.com/drive/v3/**', async (route) => {
    const at = new URL(route.request().url()).pathname;
    if (route.request().method() === 'OPTIONS' || !(at.startsWith('/drive/v3/files') || at.startsWith('/drive/v3/changes'))) return route.fallback();
    await held;
    return route.abort('internetdisconnected').catch(() => {});
  });
  await button(page, 'Подключить').click();
  if (reopen) {
    // Connecting goes on with the settings closed; opened again, they still know which attempt it is.
    await button(page, 'Отключить').waitFor();
    await page.keyboard.press('Escape');
    await openSettings(page);
  }
  await button(page, 'Отключить').click();
  const asked = page.getByRole('dialog', { name: 'Отключить синхронизацию?' });
  await asked.waitFor();

  const other = await context.newPage();
  await other.goto(base);
  await other.getByText('Сохранено', { exact: true }).waitFor();
  drive.user = { ...BOB };
  await connect(other);
  await other.waitForFunction((handle) => window[handle].view().account?.email === 'bob@example.com', HANDLE, { timeout: 15000 });

  await asked.getByRole('button', { name: 'Отключить' }).click();
  await page.getByText('Пространство теперь подключено к bob@example.com. Чтобы отключить его, нажмите «Отключить» ещё раз.').first().waitFor({ timeout: 15000 });
  await page.waitForTimeout(500);
  assert.equal((await view(page)).account?.email, 'bob@example.com', 'Bob stays connected here');
  assert.equal((await view(other)).account?.email, 'bob@example.com', 'and in the other tab');
  assert.notEqual((await view(other)).status.state, 'off');
});

test('the usual build without client ids shows nothing of sync, asks no other host and holds no test handle', async (t) => {
  assert.ok(!(await scripts(path.join(root, 'dist'))).includes(HANDLE), 'no handle in the bundle');
  const context = await browser.newContext({ locale: 'ru-RU', viewport: { width: 1280, height: 850 } });
  t.after(() => context.close());
  const requests = [];
  context.on('request', (request) => requests.push(request.url()));
  const page = await context.newPage();
  await page.goto(plainBase);
  await page.getByText('Сохранено', { exact: true }).waitFor();
  await page.getByRole('textbox', { name: 'Название' }).fill('Без облака');
  await page.getByText('Сохранено', { exact: true }).waitFor();
  await page.reload();
  await page.getByText('Сохранено', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Настройки пространства' }).click();
  await page.getByText('Оформление', { exact: true }).waitFor();
  assert.equal(await page.getByText('Синхронизация', { exact: true }).count(), 0, 'no sync section');
  await shot(page, '16-build-without-ids');
  assert.doesNotMatch(await page.content(), /Google Drive|Синхронизац/);
  await page.keyboard.press('Escape');
  await page.waitForTimeout(500);
  assert.equal(await page.evaluate((handle) => typeof window[handle], HANDLE), 'undefined');
  assert.deepEqual(requests.filter((url) => !url.startsWith(plainBase + '/')), []);
});
