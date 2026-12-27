#!/usr/bin/env node
// Делает статический web-экспорт «Листов» устанавливаемым PWA, работающим офлайн.
// Запуск после `expo export --platform web`: node scripts/offline.mjs [--dist dist] [--config app.json]
// Пишет в dist: manifest.webmanifest, register-sw.js, sw.js и патчит index.html.
// Service worker предкэширует только файлы экспорта (версия — хэш содержимого) и не трогает данные
// пользователя (IndexedDB) и любые запросы вне списка. Expo dev и Electron не затрагиваются:
// файлы существуют только в этом экспорте, а регистрация пропускается под Electron и вне https/localhost.
import { createHash } from 'node:crypto';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const GENERATED = {
  manifest: 'manifest.webmanifest',
  register: 'register-sw.js',
  worker: 'sw.js',
  apple: 'icon-180.png',
};
const MARK_START = '<!-- listy-offline -->';
const MARK_END = '<!-- /listy-offline -->';
// Не предкэшируем сам worker, карты исходников, служебные и скрытые файлы.
const SKIP = (rel) =>
  rel === GENERATED.worker || rel === 'metadata.json' || rel.endsWith('.map') || rel.split('/').some((s) => s.startsWith('.'));

const escapeAttr = (s) => String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');

export function manifestFor(app) {
  return {
    id: '/',
    name: app.name,
    short_name: app.shortName,
    description: app.description,
    lang: app.lang,
    dir: 'ltr',
    start_url: '/',
    scope: '/',
    display: 'standalone',
    orientation: 'any',
    theme_color: app.themeColor,
    background_color: app.backgroundColor,
    icons: [
      { src: '/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
      { src: '/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
      { src: '/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
    ],
  };
}

export function patchHtml(html, app) {
  // Убираем прежний блок (повторный запуск) и чужие manifest/theme-color, чтобы не было дублей.
  let out = html.replace(new RegExp(`\\s*${MARK_START}[\\s\\S]*?${MARK_END}`), '');
  out = out.replace(/\s*<link\b[^>]*\brel=["']?manifest["']?[^>]*>/gi, '');
  out = out.replace(/\s*<meta\b[^>]*\bname=["']?theme-color["']?[^>]*>/gi, '');
  const hasApple = /<link\b[^>]*\brel=["']?apple-touch-icon["']?/i.test(out);
  const tags = [
    `<link rel="manifest" href="/${GENERATED.manifest}" />`,
    `<meta name="theme-color" content="${escapeAttr(app.themeColor)}" />`,
    hasApple ? '' : `<link rel="apple-touch-icon" sizes="180x180" href="/${GENERATED.apple}" />`,
    '<meta name="mobile-web-app-capable" content="yes" />',
    '<meta name="apple-mobile-web-app-capable" content="yes" />',
    `<meta name="apple-mobile-web-app-title" content="${escapeAttr(app.shortName)}" />`,
    '<meta name="apple-mobile-web-app-status-bar-style" content="default" />',
    `<script src="/${GENERATED.register}" defer></script>`,
  ].filter(Boolean);
  if (!/<\/head>/i.test(out)) throw new Error('index.html: no </head>');
  const block = `    ${MARK_START}\n${tags.map((t) => `    ${t}\n`).join('')}    ${MARK_END}\n  `;
  return out.replace(/\s*<\/head>/i, `\n${block}</head>`);
}

const REGISTER = `// Регистрация офлайн-кэша «Листов» (только web-экспорт, не Electron и не dev).
(function () {
  function status(value) {
    window.listyOffline = value;
    if (window.dispatchEvent) window.dispatchEvent(new Event('listy-offline'));
  }
  if (!('serviceWorker' in navigator) || !window.isSecureContext) return status('unavailable');
  if (/\\bElectron\\//.test(navigator.userAgent) || (window.process && window.process.versions && window.process.versions.electron)) return;
  if (location.protocol !== 'https:' && location.protocol !== 'http:') return;
  status('pending');
  function register() {
    status('pending');
    navigator.serviceWorker.register('/${GENERATED.worker}', { scope: '/', updateViaCache: 'none' }).then(function (registration) {
      if (!registration) return;
      if (registration.active) status('ready');
      if (registration.installing) {
        const worker = registration.installing;
        worker.addEventListener('statechange', function () {
          if (worker.state === 'redundant' && !registration.active) status('unavailable');
        });
      }
      navigator.serviceWorker.ready.then(function () { status('ready'); });
    }).catch(function (e) {
      status(navigator.serviceWorker.controller ? 'ready' : 'unavailable');
      console.warn('Листы: офлайн-режим недоступен', e);
    });
  }
  window.addEventListener('load', register);
  window.addEventListener('listy-prepare-offline', register);
})();
`;

// Тело worker'а. Новая версия ставится в отдельный кэш, проверяя хэш каждого файла,
// и ждёт закрытия старых вкладок или явного запроса из последней вкладки.
function workerSource(version, entries) {
  return `// Сгенерировано scripts/offline.mjs — не редактировать.
const VERSION = ${JSON.stringify(version)};
const PREFIX = 'listy-static-';
const CACHE = PREFIX + VERSION;
const SHELL = '/';
const FILES = new Map(${JSON.stringify(entries)});

function hex(buf) {
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('');
}

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    // При откате эту версию ещё могут использовать открытые вкладки.
    const existed = await caches.has(CACHE);
    const cache = await caches.open(CACHE);
    await Promise.all(Array.from(FILES, async ([url, sha]) => {
      const res = await fetch(new Request(new URL(url, self.location.origin), { cache: 'reload', credentials: 'same-origin' }));
      if (!res.ok) throw new Error('precache ' + url + ': HTTP ' + res.status);
      const body = await res.arrayBuffer();
      if (hex(await crypto.subtle.digest('SHA-256', body)) !== sha) throw new Error('precache ' + url + ': content mismatch');
      // Новый Response: без признака redirected (Safari не отдаёт такие для навигации)
      // и без Vary, чтобы запрос с любыми заголовками находил запись.
      const headers = new Headers(res.headers);
      headers.delete('Vary');
      await cache.put(url, new Response(body, { status: 200, headers }));
    })).catch(async (e) => {
      if (!existed) await caches.delete(CACHE);
      throw e;
    });
  })());
});

// Только последняя открытая вкладка может применить готовую версию досрочно.
// В том числе учитываем клиентов, которыми ещё управляет старый worker.
self.addEventListener('message', (event) => {
  if (event.data !== 'listy-apply-update' || !event.source?.id || !event.ports[0]) return;
  const reply = event.ports[0];
  event.waitUntil((async () => {
    const tabs = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    if (tabs.length !== 1 || tabs[0].id !== event.source.id) return reply.postMessage('tabs');
    await self.skipWaiting();
  })().catch(() => reply.postMessage('failed')));
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    for (const key of await caches.keys()) if (key.startsWith(PREFIX) && key !== CACHE) await caches.delete(key);
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  let key = url.pathname === '/index.html' ? SHELL : url.pathname;
  if (!FILES.has(key)) {
    if (req.mode !== 'navigate') return; // всё остальное — напрямую в сеть, без кэширования
    key = SHELL; // одностраничное приложение: любая навигация открывает оболочку
  }
  event.respondWith((async () => {
    const cache = await caches.open(CACHE);
    return (await cache.match(key)) || fetch(req);
  })());
});
`;
}

// ---------- Сборка ----------

async function listFiles(dir, prefix = '') {
  const out = [];
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const rel = prefix + e.name;
    if (e.isDirectory()) out.push(...(await listFiles(path.join(dir, e.name), rel + '/')));
    else if (e.isFile()) out.push(rel); // ссылки не разыменовываем: только содержимое dist
  }
  return out;
}

function urlFor(rel) {
  if (rel === 'index.html') return '/';
  // Имена файлов могут содержать буквальные %, # и ?. Сохраняем @ в путях Expo.
  const url = new URL('http://localhost');
  url.pathname = rel.replaceAll('%', '%25').replaceAll('\\', '%5C');
  return url.pathname;
}

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

export async function buildOffline({ distDir, app }) {
  const indexPath = path.join(distDir, 'index.html');
  const html = await readFile(indexPath, 'utf8').catch(() => {
    throw new Error(`${indexPath} not found: run "expo export --platform web" first`);
  });
  await writeFile(path.join(distDir, GENERATED.manifest), JSON.stringify(manifestFor(app), null, 2) + '\n');
  await writeFile(path.join(distDir, GENERATED.register), REGISTER);
  await writeFile(indexPath, patchHtml(html, app));

  const entries = [];
  for (const rel of (await listFiles(distDir)).filter((r) => !SKIP(r)).sort()) {
    entries.push([urlFor(rel), sha256(await readFile(path.join(distDir, rel)))]);
  }
  // Даже при изменении только кода worker'а не трогаем кэш активной версии.
  const version = sha256(workerSource('', entries)).slice(0, 16);
  await writeFile(path.join(distDir, GENERATED.worker), workerSource(version, entries));
  return { version, files: entries.map(([url]) => url) };
}

export async function loadAppConfig(configPath) {
  const expo = JSON.parse(await readFile(configPath, 'utf8')).expo ?? {};
  const web = expo.web ?? {};
  const name = web.name ?? expo.name ?? 'Листы';
  return {
    name,
    shortName: web.shortName ?? name,
    description: web.description ?? '',
    lang: web.lang ?? 'ru',
    themeColor: web.themeColor ?? expo.primaryColor ?? '#376AC6',
    backgroundColor: web.backgroundColor ?? expo.backgroundColor ?? '#FFFFFF',
  };
}

async function main(argv) {
  // По умолчанию — пути проекта; явно переданные — относительно текущего каталога.
  const opts = { dist: 'dist', config: 'app.json' };
  for (const k in opts) opts[k] = path.join(root, opts[k]);
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i]?.replace(/^--/, '');
    if (!(key in opts) || argv[i + 1] === undefined) throw new Error(`usage: node scripts/offline.mjs [--dist DIR] [--config app.json]`);
    opts[key] = path.resolve(argv[i + 1]);
  }
  const { version, files } = await buildOffline({
    distDir: opts.dist,
    app: await loadAppConfig(opts.config),
  });
  console.log(`offline: ${files.length} files precached, version ${version}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((e) => {
    console.error(`offline: ${e.message}`);
    process.exit(1);
  });
}
