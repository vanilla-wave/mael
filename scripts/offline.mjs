#!/usr/bin/env node
// Делает статический web-экспорт «Листов» устанавливаемым PWA, работающим офлайн.
// Запуск после `expo export --platform web`: node scripts/offline.mjs [--dist dist] [--icon assets/icon.png] [--config app.json]
// Пишет в dist: manifest.webmanifest, иконки, register-sw.js, sw.js и патчит index.html.
// Service worker предкэширует только файлы экспорта (версия — хэш содержимого) и не трогает данные
// пользователя (IndexedDB) и любые запросы вне списка. Expo dev и Electron не затрагиваются:
// файлы существуют только в этом экспорте, а регистрация пропускается под Electron и вне https/localhost.
import { createHash } from 'node:crypto';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32, deflateSync, inflateSync } from 'node:zlib';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const GENERATED = {
  manifest: 'manifest.webmanifest',
  register: 'register-sw.js',
  worker: 'sw.js',
  apple: 'apple-touch-icon.png',
};
const ICONS = [
  [GENERATED.apple, 180],
  ['icon-192.png', 192],
  ['icon-512.png', 512],
];
const MARK_START = '<!-- listy-offline -->';
const MARK_END = '<!-- /listy-offline -->';
// Не предкэшируем сам worker, карты исходников, служебные и скрытые файлы.
const SKIP = (rel) =>
  rel === GENERATED.worker || rel === 'metadata.json' || rel.endsWith('.map') || rel.split('/').some((s) => s.startsWith('.'));

// ---------- PNG: минимальное чтение/запись 8-битных RGB(A) без зависимостей ----------

const PNG_SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

export function decodePng(buf) {
  if (!buf.subarray(0, 8).equals(PNG_SIG)) throw new Error('icon: not a PNG file');
  let pos = 8;
  let ihdr;
  const idat = [];
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('latin1', pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') ihdr = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    pos += 12 + len;
  }
  if (!ihdr) throw new Error('icon: PNG without IHDR');
  const width = ihdr.readUInt32BE(0);
  const height = ihdr.readUInt32BE(4);
  const [depth, colorType, , , interlace] = ihdr.subarray(8, 13);
  if (depth !== 8 || (colorType !== 2 && colorType !== 6) || interlace !== 0) {
    throw new Error('icon: only 8-bit non-interlaced RGB/RGBA PNG is supported');
  }
  const bpp = colorType === 6 ? 4 : 3;
  const stride = width * bpp;
  const raw = inflateSync(Buffer.concat(idat));
  const px = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const out = y * stride;
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? px[out + x - bpp] : 0;
      const b = y > 0 ? px[out - stride + x] : 0;
      const c = x >= bpp && y > 0 ? px[out - stride + x - bpp] : 0;
      let v = line[x];
      if (filter === 1) v += a;
      else if (filter === 2) v += b;
      else if (filter === 3) v += (a + b) >> 1;
      else if (filter === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
        v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      } else if (filter !== 0) throw new Error('icon: bad PNG filter');
      px[out + x] = v & 255;
    }
  }
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0, j = 0; i < width * height; i++, j += bpp) {
    rgba.set(px.subarray(j, j + 3), i * 4);
    rgba[i * 4 + 3] = bpp === 4 ? px[j + 3] : 255;
  }
  return { width, height, rgba };
}

export function encodePng({ width, height, rgba }) {
  const opaque = rgba.every((v, i) => i % 4 !== 3 || v === 255);
  const bpp = opaque ? 3 : 4;
  const stride = width * bpp;
  const raw = Buffer.alloc((stride + 1) * height);
  let prev = Buffer.alloc(stride);
  for (let y = 0; y < height; y++) {
    const line = Buffer.alloc(stride);
    for (let x = 0; x < width; x++) {
      for (let c = 0; c < bpp; c++) line[x * bpp + c] = rgba[(y * width + x) * 4 + c];
    }
    const o = y * (stride + 1);
    raw[o] = 2; // фильтр Up
    for (let x = 0; x < stride; x++) raw[o + 1 + x] = (line[x] - prev[x]) & 255;
    prev = line;
  }
  const chunk = (type, data) => {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(data.length, 0);
    head.write(type, 4, 'latin1');
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
    return Buffer.concat([head, data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr.set([8, opaque ? 2 : 6, 0, 0, 0], 8);
  return Buffer.concat([
    PNG_SIG,
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// Уменьшение усреднением по площади (с премультипликацией альфы).
export function resize(img, size) {
  const weights = (from, to) => {
    const k = from / to;
    return Array.from({ length: to }, (_, i) => {
      const lo = i * k, hi = lo + k, taps = [];
      for (let s = Math.floor(lo); s < Math.min(from, Math.ceil(hi)); s++) {
        taps.push([s, (Math.min(hi, s + 1) - Math.max(lo, s)) / k]);
      }
      return taps;
    });
  };
  const { width: w, height: h, rgba } = img;
  const pre = new Float64Array(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    const a = rgba[i * 4 + 3] / 255;
    pre.set([rgba[i * 4] * a, rgba[i * 4 + 1] * a, rgba[i * 4 + 2] * a, rgba[i * 4 + 3]], i * 4);
  }
  const wx = weights(w, size), wy = weights(h, size);
  const mid = new Float64Array(size * h * 4);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < size; x++)
      for (const [s, f] of wx[x]) for (let c = 0; c < 4; c++) mid[(y * size + x) * 4 + c] += pre[(y * w + s) * 4 + c] * f;
  const out = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) {
      const v = [0, 0, 0, 0];
      for (const [s, f] of wy[y]) for (let c = 0; c < 4; c++) v[c] += mid[(s * size + x) * 4 + c] * f;
      const a = v[3] / 255;
      for (let c = 0; c < 3; c++) out[(y * size + x) * 4 + c] = a > 0 ? Math.round(Math.min(255, v[c] / a)) : 0;
      out[(y * size + x) * 4 + 3] = Math.round(v[3]);
    }
  return { width: size, height: size, rgba: out };
}

// ---------- Генерируемые файлы ----------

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
  if (!('serviceWorker' in navigator) || !window.isSecureContext) return;
  if (/\\bElectron\\//.test(navigator.userAgent) || (window.process && window.process.versions && window.process.versions.electron)) return;
  if (location.protocol !== 'https:' && location.protocol !== 'http:') return;
  window.addEventListener('load', function () {
    navigator.serviceWorker.register('/${GENERATED.worker}', { scope: '/', updateViaCache: 'none' }).catch(function (e) {
      console.warn('Листы: офлайн-режим недоступен', e);
    });
  });
})();
`;

// Тело worker'а. Новая версия ставится в отдельный кэш, проверяя хэш каждого файла,
// и включается только когда закрыты все вкладки старой версии (без skipWaiting) —
// страница никогда не получает смесь файлов разных сборок.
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
    }));
  })().catch(async (e) => {
    await caches.delete(CACHE);
    throw e;
  }));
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

const urlFor = (rel) => (rel === 'index.html' ? '/' : new URL('/' + rel, 'http://x').pathname);
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

export async function buildOffline({ distDir, iconPath, app }) {
  const indexPath = path.join(distDir, 'index.html');
  const html = await readFile(indexPath, 'utf8').catch(() => {
    throw new Error(`${indexPath} not found: run "expo export --platform web" first`);
  });
  const img = decodePng(await readFile(iconPath));
  if (img.width !== img.height || img.width < 512) throw new Error('icon: expected a square PNG of at least 512x512');

  for (const [name, size] of ICONS) await writeFile(path.join(distDir, name), encodePng(resize(img, size)));
  await writeFile(path.join(distDir, GENERATED.manifest), JSON.stringify(manifestFor(app), null, 2) + '\n');
  await writeFile(path.join(distDir, GENERATED.register), REGISTER);
  await writeFile(indexPath, patchHtml(html, app));

  const entries = [];
  for (const rel of (await listFiles(distDir)).filter((r) => !SKIP(r)).sort()) {
    entries.push([urlFor(rel), sha256(await readFile(path.join(distDir, rel)))]);
  }
  const version = sha256(entries.map((e) => e.join(' ')).join('\n')).slice(0, 16);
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
  const opts = { dist: 'dist', icon: 'assets/icon.png', config: 'app.json' };
  for (const k in opts) opts[k] = path.join(root, opts[k]);
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i]?.replace(/^--/, '');
    if (!(key in opts) || argv[i + 1] === undefined) throw new Error(`usage: node scripts/offline.mjs [--dist DIR] [--icon PNG] [--config app.json]`);
    opts[key] = path.resolve(argv[i + 1]);
  }
  const { version, files } = await buildOffline({
    distDir: opts.dist,
    iconPath: opts.icon,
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
