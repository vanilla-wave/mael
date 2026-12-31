// Web Google sign-in in Chromium, inside the exported app served by scripts/serve.mjs with
// its real headers and service worker. Google's hosts are faked at the network layer: the
// script at accounts.google.com/gsi/client implements the documented token client with a
// real popup that answers its opener, and www.googleapis.com answers about.get.
// The app does not offer sign-in yet, so the test loads the module from src itself.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';
import { chromium } from 'playwright';
import { webServer } from '../scripts/serve.mjs';

const TOKEN = 'ya29.fake-web-token';
const ACCOUNT = { id: '01234567890123456789', email: 'someone@example.com' };
const GOOGLE = /^https:\/\/([a-z0-9-]+\.)*(google\.com|googleapis\.com|gstatic\.com)\//;
const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file';

// The documented google.accounts.oauth2 surface, opening a real window.
const FAKE_GIS = `window.google = { accounts: { oauth2: {
  initTokenClient(config) {
    return { requestAccessToken(override = {}) {
      const url = 'https://accounts.google.com/o/oauth2/v2/auth?client_id=' + encodeURIComponent(config.client_id) +
        '&scope=' + encodeURIComponent(config.scope) + '&prompt=' + encodeURIComponent(override.prompt ?? 'select_account') +
        '&login_hint=' + encodeURIComponent(override.login_hint ?? '');
      const popup = window.open(url, 'g_auth', 'popup,width=480,height=600');
      if (!popup) return config.error_callback?.({ type: 'popup_failed_to_open' });
      const timer = setInterval(() => {
        if (!popup.closed) return;
        stop();
        config.error_callback?.({ type: 'popup_closed' });
      }, 50);
      const onMessage = (event) => {
        if (event.origin !== 'https://accounts.google.com') return;
        stop();
        config.callback(event.data);
      };
      const stop = () => { clearInterval(timer); removeEventListener('message', onMessage); };
      addEventListener('message', onMessage);
    } };
  },
  hasGrantedAllScopes(response, ...scopes) { return scopes.every((s) => (response.scope || '').split(' ').includes(s)); },
  revoke() { window.google_test.revoked = true; },
} } };`;

const CONSENT = `<!doctype html><title>Google</title><button id="allow">Allow</button><script>
  document.getElementById('allow').onclick = () => {
    window.opener.postMessage({ access_token: ${JSON.stringify(TOKEN)}, expires_in: 3599, scope: ${JSON.stringify(DRIVE_SCOPE)}, token_type: 'Bearer' }, '*');
    setTimeout(() => window.close(), 100);
  };
</script>`;

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-headers': 'authorization, content-type',
  'access-control-allow-methods': 'GET, POST, DELETE, PATCH',
};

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

async function fakeGoogle(context) {
  const requests = [];
  const authorizations = [];
  context.on('request', (request) => {
    if (GOOGLE.test(request.url())) requests.push(request.url());
  });
  await context.route('https://accounts.google.com/**', (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === '/gsi/client') return route.fulfill({ contentType: 'text/javascript', body: FAKE_GIS });
    if (url.pathname === '/o/oauth2/v2/auth') return route.fulfill({ contentType: 'text/html', body: CONSENT });
    return route.fulfill({ status: 404 });
  });
  await context.route('https://oauth2.googleapis.com/**', (route) => route.fulfill({ headers: CORS, body: '' }));
  await context.route('https://www.googleapis.com/**', (route) => {
    const request = route.request();
    if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: CORS });
    authorizations.push(request.headers().authorization ?? null);
    if (request.headers().authorization !== 'Bearer ' + TOKEN) return route.fulfill({ status: 401, headers: CORS, json: { error: { code: 401 } } });
    const url = new URL(request.url());
    if (url.pathname === '/drive/v3/about') {
      return route.fulfill({ headers: CORS, json: { user: { permissionId: ACCOUNT.id, emailAddress: ACCOUNT.email } } });
    }
    return route.fulfill({ headers: CORS, json: { files: [] } });
  });
  // The module under test, straight from src with its types stripped.
  await context.route(base + '/__test/**', async (route) => {
    const path = new URL(route.request().url()).pathname.slice('/__test/'.length);
    const source = await readFile(new URL('../' + path + '.ts', import.meta.url), 'utf8');
    return route.fulfill({ contentType: 'text/javascript', body: stripTypeScriptTypes(source) });
  });
  return { requests, authorizations };
}

/** Loads the module into the page and adds a button that signs in, as a user gesture would. */
async function mount(page) {
  await page.evaluate(async () => {
    const { webGoogleSignIn, preloadGoogleSignIn } = await import('/__test/src/sync/google/webSignIn');
    const signIn = webGoogleSignIn({ clientId: 'test.apps.googleusercontent.com' });
    const settle = (promise) => promise.then((value) => ({ value }), (e) => ({ error: e.name, kind: e.kind, message: e.message }));
    window.google_test = {
      signIn,
      settle,
      preload: () => preloadGoogleSignIn(),
      account: () => signIn.account(),
      fetch: (url) => settle(signIn.fetch(url).then((r) => r.status)),
    };
    const button = document.createElement('button');
    button.textContent = 'Connect Google Drive';
    button.style.cssText = 'position:fixed;top:0;left:0;z-index:99999';
    button.onclick = () => (window.google_test.result = settle(signIn.signIn()));
    document.body.append(button);
  });
  return page.getByRole('button', { name: 'Connect Google Drive' });
}

test('sign in through a real popup, use the token on googleapis only, then reload and start offline', async (t) => {
  const context = await browser.newContext({ locale: 'ru-RU' });
  t.after(() => context.close());
  const google = await fakeGoogle(context);
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.setDefaultTimeout(8000);

  await page.goto(base);
  await page.getByRole('textbox', { name: 'Название' }).waitFor();
  await page.waitForFunction(() => navigator.serviceWorker.controller?.state === 'activated');
  const connect = await mount(page);
  assert.deepEqual(google.requests, [], 'an unconnected mael makes no request to Google');
  assert.equal(await page.evaluate(() => google_test.account()), null);

  // A closed window settles the call.
  let popup = page.waitForEvent('popup');
  await connect.click();
  await (await popup).close();
  assert.equal((await page.evaluate(() => google_test.result)).error, 'AbortError');
  assert.ok(google.requests.includes('https://accounts.google.com/gsi/client'));

  // The consent window answers its opener: the headers keep window.opener.
  popup = page.waitForEvent('popup');
  await connect.click();
  const consent = await popup;
  assert.equal(new URL(consent.url()).searchParams.get('scope'), DRIVE_SCOPE);
  const closed = consent.waitForEvent('close');
  await consent.getByRole('button', { name: 'Allow' }).click();
  await closed;
  assert.deepEqual((await page.evaluate(() => google_test.result)).value, ACCOUNT);
  assert.deepEqual(await page.evaluate(() => google_test.account()), ACCOUNT);

  assert.deepEqual(await page.evaluate(() => google_test.fetch('https://www.googleapis.com/drive/v3/files')), { value: 200 });
  const outside = await page.evaluate(() => google_test.fetch('https://example.com/drive/v3/files'));
  assert.equal(outside.kind, 'other');
  assert.ok(google.authorizations.every((a) => a === 'Bearer ' + TOKEN));

  // Nothing the page keeps holds the token, and the service worker cached nothing from Google.
  const kept = await page.evaluate(async () => {
    const out = [...Object.values(localStorage), ...Object.values(sessionStorage)];
    for (const name of await caches.keys()) {
      const cache = await caches.open(name);
      for (const request of await cache.keys()) out.push(request.url);
    }
    return out;
  });
  assert.ok(kept.every((v) => !v.includes(TOKEN)));
  assert.ok(kept.every((v) => !GOOGLE.test(v)), 'no Google response in the offline cache');

  // Offline start after a reload: the app opens, nothing is asked of Google.
  const before = google.requests.length;
  await context.setOffline(true);
  await page.reload();
  await page.getByRole('textbox', { name: 'Название' }).waitFor();
  await context.setOffline(false);
  await mount(page);
  assert.deepEqual(await page.evaluate(() => google_test.account()), ACCOUNT);
  const expired = await page.evaluate(() => google_test.fetch('https://www.googleapis.com/drive/v3/files'));
  assert.equal(expired.kind, 'auth');
  assert.doesNotMatch(expired.message, /ya29/);
  assert.deepEqual(google.requests.slice(before), [], 'no request to Google after reload until the user acts');
  assert.equal(context.pages().length, 1, 'no window opened by itself');

  // Preloaded when the user heads for sync settings, the script lets the click ask within its gesture.
  await page.evaluate(() => google_test.preload());
  assert.ok(google.requests.slice(before).includes('https://accounts.google.com/gsi/client'));
  popup = page.waitForEvent('popup');
  const openedAtOnce = await page.evaluate(() => {
    let opened = 0;
    const open = window.open;
    window.open = (...args) => (opened++, open.apply(window, args));
    google_test.result = google_test.settle(google_test.signIn.signIn());
    return opened;
  });
  assert.equal(openedAtOnce, 1);
  const again = await popup;
  const closedAgain = again.waitForEvent('close');
  await again.getByRole('button', { name: 'Allow' }).click();
  await closedAgain;
  assert.deepEqual((await page.evaluate(() => google_test.result)).value, ACCOUNT);

  // Sign-out forgets the account on this device only: no revoke, no request to Google.
  const beforeOut = google.requests.length;
  await page.evaluate(() => google_test.signIn.signOut());
  assert.equal(await page.evaluate(() => google_test.revoked), undefined);
  assert.deepEqual(google.requests.slice(beforeOut), []);
  assert.equal(await page.evaluate(() => google_test.account()), null);
  assert.deepEqual(errors, []);
});
