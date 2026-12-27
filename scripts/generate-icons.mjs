#!/usr/bin/env node
// Генерирует все иконки «Листов» из одного векторного рисунка.
// Синий скруглённый квадрат #376AC6 и два белых перекрывающихся листа.
// Растеризация — через Chromium из Playwright (npx playwright install chromium).
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BLUE = '#376AC6';
const INK = BLUE;

// Листы в координатах холста 1024×1024; центр композиции — (512, 512).
function sheets({ mono = false } = {}) {
  const sheet = 'M36 0H290L400 110V484Q400 520 364 520H36Q0 520 0 484V36Q0 0 36 0Z';
  const fold = 'M290 0V78Q290 110 322 110H400Z';
  const lines = [
    [64, 150, 168, 34, 0.55],
    [64, 236, 272, 26, 0.3],
    [64, 296, 236, 26, 0.3],
    [64, 356, 256, 26, 0.3],
    [64, 416, 150, 26, 0.3],
  ];
  if (mono) {
    // Монохромная иконка Android 13+: только альфа-канал, детали — вырезы.
    return `
      <defs><mask id="m"><rect width="400" height="520" fill="#fff"/>
        <path d="${fold}" fill="#000"/>
        ${lines.map(([x, y, w, h]) => `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${h / 2}" fill="#000"/>`).join('')}
      </mask></defs>
      <g transform="translate(257 217) rotate(-9 200 260)"><path d="${sheet}" fill="#fff" fill-opacity="0.55"/></g>
      <g transform="translate(357 287)"><path d="${sheet}" fill="#fff" mask="url(#m)"/></g>`;
  }
  return `
    <defs>
      <filter id="s" x="-20%" y="-20%" width="140%" height="140%">
        <feDropShadow dx="0" dy="18" stdDeviation="22" flood-color="#0B2A66" flood-opacity="0.32"/>
      </filter>
    </defs>
    <g transform="translate(257 217) rotate(-9 200 260)">
      <path d="${sheet}" fill="#fff" fill-opacity="0.62"/>
    </g>
    <g transform="translate(357 287)" filter="url(#s)">
      <path d="${sheet}" fill="#fff"/>
      <path d="${fold}" fill="#C7D6F2"/>
      ${lines.map(([x, y, w, h, o]) => `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${h / 2}" fill="${INK}" fill-opacity="${o}"/>`).join('')}
    </g>`;
}

// shape: 'square' — без скругления (iOS скругляет сам), 'rounded' — скруглённый квадрат, 'none' — прозрачный фон.
function svg({ shape, scale = 1, mono = false }) {
  const bg =
    shape === 'square'
      ? `<rect width="1024" height="1024" fill="${BLUE}"/>`
      : shape === 'rounded'
        ? `<rect width="1024" height="1024" rx="230" fill="${BLUE}"/>`
        : '';
  const k = scale;
  const t = 512 * (1 - k);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024">
  ${bg}
  <g transform="translate(${t} ${t}) scale(${k})">${sheets({ mono })}</g>
</svg>
`;
}

const outputs = [
  // [файл, размер, параметры]
  ['assets/icon.png', 1024, { shape: 'square' }], // iOS / базовая иконка Expo
  ['assets/icon-rounded.png', 1024, { shape: 'rounded' }], // десктоп (Electron), PWA
  ['assets/icon-favicon.png', 256, { shape: 'rounded' }], // web.favicon
  ['assets/icon-adaptive.png', 1024, { shape: 'none', scale: 0.66 }], // Android adaptive foreground
  ['assets/icon-monochrome.png', 1024, { shape: 'none', scale: 0.66, mono: true }], // Android themed
  ['assets/icon-splash.png', 1024, { shape: 'none', scale: 1.1 }], // заставка на синем фоне
  ['public/icon-256.png', 256, { shape: 'rounded' }],
  ['public/icon-192.png', 192, { shape: 'square' }],
  ['public/icon-512.png', 512, { shape: 'square' }],
  ['public/icon-180.png', 180, { shape: 'square' }],
  ['desktop/icon.png', 512, { shape: 'rounded' }],
];

await writeFile(path.join(root, 'assets/icon.svg'), svg({ shape: 'rounded' }));

const browser = await chromium.launch();
try {
  const page = await browser.newPage({ deviceScaleFactor: 1 });
  for (const [file, size, opts] of outputs) {
    await page.setViewportSize({ width: size, height: size });
    await page.setContent(
      `<html><body style="margin:0;background:transparent">
        <div style="width:${size}px;height:${size}px">${svg(opts).replace('width="1024" height="1024"', `width="${size}" height="${size}"`)}</div>
      </body></html>`,
    );
    const target = path.join(root, file);
    await mkdir(path.dirname(target), { recursive: true });
    await page.screenshot({ path: target, omitBackground: opts.shape !== 'square', clip: { x: 0, y: 0, width: size, height: size } });
    console.log(`✓ ${file} (${size}×${size})`);
  }
} finally {
  await browser.close();
}
