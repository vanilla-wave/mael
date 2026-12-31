// Sync in the built web app. A build made here with a test client id connects through the app's own
// sync object (no screen offers it yet, so the page calls it), over Google faked at the network layer:
// Google's token client with a real consent window, and Drive served by the fake Drive in Node.
// The usual build, made without client ids, asks nothing of any other host and holds no test handle.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { webServer } from '../scripts/serve.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file';
const HANDLE = 'maelSync';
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
  drive.user = { permissionId: '0123alice', emailAddress: 'alice@example.com' };

  built = webServer(out + '/').listen(0, '127.0.0.1');
  plain = webServer().listen(0, '127.0.0.1');
  await Promise.all([once(built, 'listening'), once(plain, 'listening')]);
  base = 'http://127.0.0.1:' + built.address().port;
  plainBase = 'http://127.0.0.1:' + plain.address().port;
  browser = await chromium.launch();
});
after(async () => {
  await browser?.close();
  built?.close();
  plain?.close();
  await drive?.stop();
  if (work) await rm(work, { recursive: true, force: true });
});

async function scripts(dir) {
  const found = [];
  for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
    if (entry.isFile() && entry.name.endsWith('.js')) found.push(await readFile(path.join(entry.parentPath, entry.name), 'utf8'));
  }
  return found.join('\n');
}

/** A browser profile of the test build, with Google and Drive faked. */
async function profile(t) {
  const context = await browser.newContext({ locale: 'ru-RU' });
  context.setDefaultTimeout(10000);
  const errors = [];
  const outside = [];
  context.on('page', (page) => page.on('pageerror', (e) => errors.push(e.message)));
  context.on('request', (request) => {
    if (!request.url().startsWith(base + '/')) outside.push(request.url());
  });
  t.after(async () => {
    await context.close();
    assert.deepEqual(errors, []);
  });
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
    const headers = Object.fromEntries(Object.entries(request.headers()).filter(([name]) => ['authorization', 'content-type'].includes(name)));
    const answer = await fetch(drive.origin + url.pathname + url.search, {
      method: request.method(), headers, body: ['GET', 'HEAD'].includes(request.method()) ? undefined : request.postDataBuffer(),
    });
    return route.fulfill({ status: answer.status, headers: { ...Object.fromEntries(answer.headers), ...CORS }, body: Buffer.from(await answer.arrayBuffer()) });
  });
  const page = await context.newPage();
  await page.goto(base);
  await page.getByText('Сохранено', { exact: true }).waitFor();
  return { context, page, outside };
}

/** What a screen will do: get ready, sign in from a click, confirm. */
async function connect(page) {
  await page.evaluate(async (handle) => {
    await window[handle].prepare();
    const button = document.createElement('button');
    button.textContent = 'Подключить';
    button.style.cssText = 'position:fixed;top:0;left:0;z-index:99999';
    button.onclick = () => (window.offer = window[handle].preview());
    document.body.append(button);
  }, HANDLE);
  const popup = page.waitForEvent('popup');
  await page.getByRole('button', { name: 'Подключить' }).click();
  const window_ = await popup;
  const closed = window_.waitForEvent('close');
  await window_.getByRole('button', { name: 'Allow' }).click();
  await closed;
  const counts = await page.evaluate(async () => {
    const offer = await window.offer;
    await offer.connect();
    document.querySelector('button[style*="z-index"]')?.remove();
    return { here: offer.here, cloud: offer.cloud, email: offer.account.email };
  });
  return counts;
}

const view = (page) => page.evaluate((handle) => window[handle].view(), HANDLE);
const until = (page, state) => page.waitForFunction(([handle, state]) => {
  const status = window[handle].view().status;
  return status.state === state && (state !== 'synced' || status.unsent === 0);
}, [HANDLE, state], { timeout: 15000 });

test('connect from the page, an edit reaches the second profile, a reload asks for a sign-in, disconnect', async (t) => {
  assert.ok((await scripts(path.join(work, 'dist'))).includes(HANDLE), 'the test build has the handle');
  const a = await profile(t);
  assert.deepEqual(a.outside, [], 'nothing asked before connecting');
  assert.equal((await view(a.page)).status.state, 'off');

  const first = await connect(a.page);
  assert.equal(first.email, 'alice@example.com');
  assert.equal(first.cloud, 0);
  await until(a.page, 'synced');

  // An edit in the first profile, through the screen.
  await a.page.getByRole('link', { name: 'Путешествия', exact: true }).first().click();
  await a.page.getByRole('textbox', { name: 'Название' }).fill('Путешествия и маршруты');
  await a.page.getByText('Сохранено', { exact: true }).waitFor();
  const sent = () => [...drive.files.values()].some((f) => f.name.startsWith('p.') && Buffer.from(f.data).toString().includes('Путешествия и маршруты'));
  for (let i = 0; !sent(); i++) {
    assert.ok(i < 300, 'the edit reached the cloud');
    await a.page.waitForTimeout(50);
  }
  await until(a.page, 'synced');

  const b = await profile(t);
  const second = await connect(b.page);
  assert.equal(second.cloud, first.here);
  await until(b.page, 'synced');
  await b.page.getByRole('link', { name: 'Путешествия и маршруты', exact: true }).first().waitFor();

  // After a reload the token is gone: sign-in is needed, and nothing goes to Google meanwhile.
  await b.page.reload();
  await b.page.getByText('Сохранено', { exact: true }).waitFor();
  const asked = b.outside.length;
  await until(b.page, 'signin');
  assert.equal((await view(b.page)).account.email, 'alice@example.com');
  await b.page.waitForTimeout(500);
  assert.deepEqual(b.outside.slice(asked), []);

  await b.page.evaluate((handle) => window[handle].disconnect(), HANDLE);
  assert.deepEqual(await view(b.page), { status: { state: 'off', synced: null, unsent: 0 }, account: null });
  const kept = await b.page.evaluate(() => JSON.stringify(Object.entries(localStorage)));
  assert.ok(!kept.includes('alice@example.com'), 'the address went with the connection');
  assert.ok(!kept.includes(drive.token), 'no token stored');
});

test('the usual build without client ids asks no other host and holds no test handle', async (t) => {
  assert.ok(!(await scripts(path.join(root, 'dist'))).includes(HANDLE), 'no handle in the bundle');
  const context = await browser.newContext({ locale: 'ru-RU' });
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
  await page.waitForTimeout(500);
  assert.equal(await page.evaluate((handle) => typeof window[handle], HANDLE), 'undefined');
  assert.deepEqual(requests.filter((url) => !url.startsWith(plainBase + '/')), []);
});
