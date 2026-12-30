#!/usr/bin/env node
// Run npm run icons after replacing the original square artwork in assets/mael.png.
import { readFile, writeFile } from 'node:fs/promises';
import { chromium } from 'playwright';

const root = new URL('../', import.meta.url);
const source = await readFile(new URL('assets/mael.png', root));

// Android recolours the alpha mask. Keep the boat, cabin window and curling waves
// legible as a single colour inside the adaptive icon's central safe zone.
const monochrome = `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 460 460" fill="white">
  <path d="M139 103 Q181 96 223 106 L188 157 L294 194 L331 155 L329 149 L362 164 L325 224 Q179 205 139 103Z"/>
  <path fill-rule="evenodd" d="M211 137 L259 91 L304 108 L314 154 L289 180 L204 153Z
    M224 125 L214 146 L279 168 L277 143Z"/>
  <path d="M85 179 C17 232 39 354 149 378 C212 392 267 362 287 319
    C212 390 90 347 94 271 C96 230 132 214 143 244
    C158 190 117 166 85 179Z"/>
  <path d="M211 409 C315 425 421 348 407 243 C403 209 376 188 353 209
    C426 264 350 332 356 291 C360 255 306 248 301 287
    C320 271 341 304 302 353 Q269 393 211 409Z"/>
</svg>`;

// The coloured icons always use the supplied pixels. Only the system-themed
// Android variant uses the silhouette.
const outputs = [
  ['assets/icon.png', 1024, 'square'],
  ['assets/icon-rounded.png', 1024, 'rounded'],
  ['assets/icon-favicon.png', 256, 'rounded'],
  ['assets/icon-adaptive.png', 1024, 'adaptive'],
  ['assets/icon-monochrome.png', 1024, 'monochrome'],
  ['assets/icon-splash.png', 512, 'rounded'],
  ['public/icon-256.png', 256, 'rounded'],
  ['public/icon-192.png', 192, 'square'],
  ['public/icon-512.png', 512, 'square'],
  ['public/icon-180.png', 180, 'square'],
  ['desktop/icon.png', 512, 'rounded'],
];

const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 1024, height: 1024 } });
  await page.setContent('<body style="margin:0"><canvas></canvas></body>');
  await page.evaluate(async ({ png, svg }) => {
    const load = async src => {
      const image = new Image();
      image.src = src;
      await image.decode();
      return image;
    };
    const artwork = await load('data:image/png;base64,' + png);
    const mask = await load('data:image/svg+xml,' + encodeURIComponent(svg));
    window.render = (size, shape) => {
      const canvas = document.querySelector('canvas');
      canvas.width = canvas.height = size;
      const ctx = canvas.getContext('2d');
      ctx.imageSmoothingQuality = 'high';
      if (shape === 'rounded') {
        ctx.roundRect(0, 0, size, size, size * 0.225);
        ctx.clip();
      }
      if (shape === 'monochrome') {
        ctx.drawImage(mask, size / 6, size / 6, size * 2 / 3, size * 2 / 3);
      } else if (shape === 'adaptive') {
        // Android masks the centre 72dp of a 108dp layer. Stretch only the
        // outer water into the parallax margin, keeping the boat in proportion.
        const src = [0, 0.08, 0.92, 1].map(f => Math.round(f * artwork.width));
        const dst = [0, 0.19, 0.81, 1].map(f => Math.round(f * size));
        for (let y = 0; y < 3; y++) for (let x = 0; x < 3; x++) {
          ctx.drawImage(artwork,
            src[x], src[y], src[x + 1] - src[x], src[y + 1] - src[y],
            dst[x], dst[y], dst[x + 1] - dst[x], dst[y + 1] - dst[y]);
        }
      } else {
        ctx.drawImage(artwork, 0, 0, size, size);
      }
    };
  }, { png: source.toString('base64'), svg: monochrome });
  for (const [file, size, shape] of outputs) {
    await page.evaluate(([size, shape]) => window.render(size, shape), [size, shape]);
    const png = await page.screenshot({
      clip: { x: 0, y: 0, width: size, height: size },
      omitBackground: shape === 'rounded' || shape === 'monochrome',
    });
    await writeFile(new URL(file, root), png);
    console.log(`✓ ${file} (${size}×${size})`);
  }
} finally {
  await browser.close();
}
