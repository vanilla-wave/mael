import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import vm from 'node:vm';
import { crc32, deflateSync } from 'node:zlib';

const script = path.resolve(__dirname, '../scripts/offline.mjs');
const ORIGIN = 'https://listy.test';

let tmp: string;
let dist: string;
let icon: string;
let config: string;
let offline: any;

const HTML = `<!DOCTYPE html>
<html lang="ru">
  <head>
    <meta charset="utf-8" />
    <title>Листы</title>
    <link rel="icon" href="/favicon.ico" />
  </head>
  <body>
    <div id="root"></div>
    <script src="/_expo/static/js/web/index-abc123.js" defer></script>
  </body>
</html>
`;

// 512×512 RGBA: левая половина красная, правая — полупрозрачная синяя.
function fixtureIcon(): Buffer {
  const size = 512;
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const o = y * (size * 4 + 1) + 1 + x * 4;
      raw.set(x < size / 2 ? [255, 0, 0, 255] : [0, 0, 255, 128], o);
    }
  }
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([Buffer.from(type), data])));
    return Buffer.concat([len, Buffer.from(type), data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr.set([8, 6, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

async function put(rel: string, content: string | Buffer) {
  const file = path.join(dist, rel);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, content);
}

function run(...args: string[]) {
  return spawnSync(process.execPath, [script, '--dist', dist, '--icon', icon, '--config', config, ...args], {
    encoding: 'utf8',
  });
}

async function workerFiles(): Promise<string[]> {
  const src = await readFile(path.join(dist, 'sw.js'), 'utf8');
  return JSON.parse(src.match(/new Map\((.*)\);/)![1]).map(([url]: [string]) => url);
}

// Минимальная среда service worker'а: Cache Storage в памяти и fetch из dist.
async function loadWorker() {
  const src = await readFile(path.join(dist, 'sw.js'), 'utf8');
  const listeners: Record<string, (e: any) => void> = {};
  const store = new Map<string, Map<string, Response>>();
  const net = { online: true, requests: [] as string[], override: new Map<string, string>() };
  const caches = {
    open: async (name: string) => {
      if (!store.has(name)) store.set(name, new Map());
      const m = store.get(name)!;
      return {
        put: async (key: string, res: Response) => void m.set(key, res),
        match: async (key: string) => m.get(key)?.clone(),
      };
    },
    keys: async () => [...store.keys()],
    delete: async (name: string) => store.delete(name),
  };
  const fetchFake = async (input: string | { url: string }) => {
    const url = new URL(typeof input === 'string' ? input : input.url, ORIGIN);
    net.requests.push(url.pathname);
    if (!net.online) throw new TypeError('offline');
    if (net.override.has(url.pathname)) return new Response(net.override.get(url.pathname));
    const rel = url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname.slice(1));
    try {
      return new Response(await readFile(path.join(dist, rel)), { headers: { Vary: 'Accept' } });
    } catch {
      return new Response('not found', { status: 404 });
    }
  };
  const self = {
    location: new URL('/sw.js', ORIGIN),
    clients: { claim: async () => {} },
    addEventListener: (type: string, fn: (e: any) => void) => (listeners[type] = fn),
  };
  vm.runInNewContext(src, { self, caches, fetch: fetchFake, crypto, Request, Response, Headers, URL, console });
  const lifecycle = async (type: 'install' | 'activate') => {
    let wait: Promise<unknown> = Promise.resolve();
    listeners[type]({ waitUntil: (p: Promise<unknown>) => (wait = p) });
    await wait;
  };
  const request = (url: string, init: { method?: string; mode?: string } = {}) => {
    let response: Promise<Response> | undefined;
    const req = { url: new URL(url, ORIGIN).href, method: init.method ?? 'GET', mode: init.mode ?? 'cors' };
    listeners.fetch({ request: req, respondWith: (r: Promise<Response>) => (response = r) });
    return response;
  };
  return { store, net, lifecycle, request };
}

before(async () => {
  offline = await import(pathToFileURL(script).href);
  tmp = await mkdtemp(path.join(tmpdir(), 'listy-offline-'));
  dist = path.join(tmp, 'dist');
  icon = path.join(tmp, 'icon.png');
  config = path.join(tmp, 'app.json');
  await writeFile(icon, fixtureIcon());
  await writeFile(
    config,
    JSON.stringify({
      expo: {
        name: 'Листы',
        web: { shortName: 'Листы', lang: 'ru', description: 'Заметки', themeColor: '#376AC6', backgroundColor: '#FFFFFF' },
      },
    }),
  );
  await writeFile(path.join(tmp, 'outside.txt'), 'secret');
  await put('index.html', HTML);
  await put('favicon.ico', 'ico');
  await put('metadata.json', '{}');
  await put('.DS_Store', 'x');
  await put('_expo/static/js/web/index-abc123.js', 'console.log("app")');
  await put('_expo/static/js/web/index-abc123.js.map', '{}');
  await put('assets/node_modules/@expo-google-fonts/inter/400Regular/Inter_400Regular.f00d.ttf', 'font');
  await put('assets/src/art/leaf.1234.png', 'png');
  await symlink(path.join(tmp, 'outside.txt'), path.join(dist, 'linked.txt'));
  const res = run();
  assert.equal(res.status, 0, res.stderr);
});

after(async () => {
  await rm(tmp, { recursive: true, force: true });
});

describe('offline build', () => {
  it('writes manifest, icons and registration and patches index.html', async () => {
    const manifest = JSON.parse(await readFile(path.join(dist, 'manifest.webmanifest'), 'utf8'));
    assert.equal(manifest.name, 'Листы');
    assert.equal(manifest.start_url, '/');
    assert.equal(manifest.display, 'standalone');
    assert.deepEqual(
      manifest.icons.map((i: { sizes: string; purpose: string }) => `${i.sizes}:${i.purpose}`),
      ['192x192:any', '512x512:any', '512x512:maskable'],
    );
    for (const [name, size] of [['apple-touch-icon.png', 180], ['icon-192.png', 192], ['icon-512.png', 512]] as const) {
      const img = offline.decodePng(await readFile(path.join(dist, name)));
      assert.equal(img.width, size);
      assert.deepEqual([...img.rgba.slice(0, 4)], [255, 0, 0, 255], `${name} left`);
      const right = (img.width * (img.height >> 1) + img.width - 1) * 4;
      assert.deepEqual([...img.rgba.slice(right, right + 4)], [0, 0, 255, 128], `${name} right`);
    }
    const html = await readFile(path.join(dist, 'index.html'), 'utf8');
    assert.match(html, /<link rel="manifest" href="\/manifest.webmanifest" \/>/);
    assert.match(html, /<link rel="apple-touch-icon" sizes="180x180" href="\/apple-touch-icon.png" \/>/);
    assert.match(html, /<meta name="theme-color" content="#376AC6" \/>/);
    assert.match(html, /<script src="\/register-sw.js" defer><\/script>\s*<!-- \/listy-offline -->\s*<\/head>/);
    assert.match(html, /index-abc123\.js/);
  });

  it('precaches every static file of the export and nothing else', async () => {
    assert.deepEqual((await workerFiles()).sort(), [
      '/',
      '/_expo/static/js/web/index-abc123.js',
      '/apple-touch-icon.png',
      '/assets/node_modules/@expo-google-fonts/inter/400Regular/Inter_400Regular.f00d.ttf',
      '/assets/src/art/leaf.1234.png',
      '/favicon.ico',
      '/icon-192.png',
      '/icon-512.png',
      '/manifest.webmanifest',
      '/register-sw.js',
    ]);
  });

  it('is idempotent and versions by content', async () => {
    const html = await readFile(path.join(dist, 'index.html'), 'utf8');
    const sw = await readFile(path.join(dist, 'sw.js'), 'utf8');
    assert.equal(run().status, 0);
    assert.equal(await readFile(path.join(dist, 'index.html'), 'utf8'), html);
    assert.equal(await readFile(path.join(dist, 'sw.js'), 'utf8'), sw);
    assert.equal(html.match(/rel="manifest"/g)?.length, 1);

    await put('assets/src/art/leaf.1234.png', 'png2');
    assert.equal(run().status, 0);
    const next = await readFile(path.join(dist, 'sw.js'), 'utf8');
    assert.notEqual(next.match(/VERSION = "(\w+)"/)![1], sw.match(/VERSION = "(\w+)"/)![1]);
  });

  it('keeps an existing apple-touch-icon and replaces foreign manifest tags', () => {
    const html = HTML.replace(
      '</head>',
      '<link rel="apple-touch-icon" href="/icon-180.png" /><link rel="manifest" href="/old.json" /><meta name="theme-color" content="#000" /></head>',
    );
    const out = offline.patchHtml(html, { themeColor: '#376AC6', shortName: 'Листы' });
    assert.equal(out.match(/apple-touch-icon/g).length, 1);
    assert.equal(out.match(/rel="manifest"/g).length, 1);
    assert.doesNotMatch(out, /old\.json|#000/);
  });

  it('fails clearly without an export', async () => {
    const res = spawnSync(process.execPath, [script, '--dist', path.join(tmp, 'missing'), '--icon', icon, '--config', config], {
      encoding: 'utf8',
    });
    assert.equal(res.status, 1);
    assert.match(res.stderr, /expo export/);
  });
});

describe('service worker', () => {
  it('serves the app shell and assets offline after install', async () => {
    const sw = await loadWorker();
    await sw.lifecycle('install');
    await sw.lifecycle('activate');
    assert.equal([...sw.store.values()][0].size, (await workerFiles()).length);
    sw.net.online = false;

    const shell = await sw.request('/notes/123', { mode: 'navigate' });
    assert.match(await shell!.text(), /listy-offline/);
    assert.match(await (await sw.request('/index.html'))!.text(), /listy-offline/);
    const font = '/assets/node_modules/@expo-google-fonts/inter/400Regular/Inter_400Regular.f00d.ttf';
    assert.equal(await (await sw.request(font))!.text(), 'font');
    assert.equal(await (await sw.request(font + '?v=1'))!.text(), 'font');
  });

  it('leaves non-precached, non-GET and cross-origin requests to the network', async () => {
    const sw = await loadWorker();
    await sw.lifecycle('install');
    assert.equal(sw.request('/data.json'), undefined);
    assert.equal(sw.request('/sw.js'), undefined);
    assert.equal(sw.request('/', { method: 'POST', mode: 'navigate' }), undefined);
    assert.equal(sw.request('https://cdn.example/icon-192.png'), undefined);
  });

  it('rejects an install with mismatched content and keeps no partial cache', async () => {
    const sw = await loadWorker();
    sw.net.override.set('/favicon.ico', 'tampered');
    await assert.rejects(sw.lifecycle('install'), /content mismatch/);
    assert.equal(sw.store.size, 0);
  });

  it('removes only older Листы caches on activate', async () => {
    const sw = await loadWorker();
    sw.store.set('listy-static-old', new Map());
    sw.store.set('other-app', new Map());
    await sw.lifecycle('install');
    await sw.lifecycle('activate');
    const keys = [...sw.store.keys()];
    assert.equal(keys.length, 2);
    assert.ok(keys.includes('other-app'));
    assert.ok(!keys.includes('listy-static-old'));
  });
});

describe('registration script', () => {
  async function register(userAgent: string, isSecureContext = true) {
    const src = await readFile(path.join(dist, 'register-sw.js'), 'utf8');
    const calls: unknown[][] = [];
    let onload: () => void = () => {};
    const navigator = {
      userAgent,
      serviceWorker: { register: (...args: unknown[]) => (calls.push(args), Promise.resolve()) },
    };
    const window = {
      isSecureContext,
      addEventListener: (type: string, fn: () => void) => type === 'load' && (onload = fn),
    };
    vm.runInNewContext(src, { navigator, window, location: new URL(ORIGIN), console });
    onload();
    return JSON.parse(JSON.stringify(calls)); // объекты из другого vm-контекста
  }

  it('registers /sw.js in a secure browser context', async () => {
    assert.deepEqual(await register('Mozilla/5.0 Safari/605.1.15'), [['/sw.js', { scope: '/', updateViaCache: 'none' }]]);
  });

  it('does nothing under Electron or in an insecure context', async () => {
    assert.deepEqual(await register('Mozilla/5.0 Chrome/140.0 Electron/45.8.2 Safari/537.36'), []);
    assert.deepEqual(await register('Mozilla/5.0 Safari/605.1.15', false), []);
  });
});

// Реальная иконка проекта декодируется и уменьшается (если она есть).
it('handles the project icon', async () => {
  const real = path.resolve(__dirname, '../assets/icon.png');
  const buf = await readFile(real).catch(() => null);
  if (!buf) return;
  const out = offline.decodePng(offline.encodePng(offline.resize(offline.decodePng(buf), 180)));
  assert.equal(out.width, 180);
});
