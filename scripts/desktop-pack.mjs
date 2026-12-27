#!/usr/bin/env node
// npm run desktop:pack — упаковка десктопного приложения через electron-builder.
// Без аргументов: распакованная сборка для Linux (release/linux-unpacked).
// Другие цели передаются после «--», например:
//   npm run desktop:pack -- --linux AppImage
//   npm run desktop:pack -- --win nsis portable
//   npm run desktop:pack -- --mac dmg zip      (только на macOS)
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { bin, buildWeb, root, run } from './lib.mjs';

const args = process.argv.slice(2);
const targets = args.length > 0 ? args : ['--linux', 'dir'];

if (process.env.LISTY_SKIP_BUILD !== '1') await buildWeb();

// Отдельные каталоги: оболочка (build/desktop-app) и веб-сборка (build/desktop-web), без node_modules проекта.
const stage = path.join(root, 'build', 'desktop-app');
const stageWeb = path.join(root, 'build', 'desktop-web');
await rm(stage, { recursive: true, force: true });
await rm(stageWeb, { recursive: true, force: true });
await mkdir(stage, { recursive: true });
await cp(path.join(root, 'desktop', 'main.cjs'), path.join(stage, 'main.cjs'));
await cp(path.join(root, 'desktop', 'icon.png'), path.join(stage, 'icon.png'));
await cp(path.join(root, 'dist'), stageWeb, { recursive: true });

const pkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
await writeFile(
  path.join(stage, 'package.json'),
  JSON.stringify(
    {
      name: 'listy',
      productName: 'Листы',
      version: pkg.version,
      description: 'Листы — личные заметки с вложенными страницами',
      author: 'Listy',
      license: 'UNLICENSED',
      private: true,
      main: 'main.cjs',
    },
    null,
    2,
  ) + '\n',
);

// Если собираем только под текущую ОС — берём Electron из node_modules (без скачивания).
const hostFlag = { linux: '--linux', win32: '--win', darwin: '--mac' }[process.platform];
const platformFlags = targets.filter((a) => ['--linux', '--win', '--mac', '-l', '-w', '-m'].includes(a));
const onlyHost = platformFlags.length > 0 && platformFlags.every((f) => f === hostFlag || f === `-${hostFlag[2]}`);
const env = onlyHost ? { LISTY_ELECTRON_DIST: path.join(root, 'node_modules', 'electron', 'dist') } : {};

await run(
  bin('electron-builder'),
  ['--projectDir', stage, '--config', path.join(root, 'desktop', 'electron-builder.config.cjs'), '--publish', 'never', ...targets],
  { env },
);
// Демо-приложение Electron из node_modules не нужно рядом с нашим app.asar.
for (const dir of ['linux-unpacked', 'linux-arm64-unpacked', 'win-unpacked']) {
  await rm(path.join(root, 'release', dir, 'resources', 'default_app.asar'), { force: true });
}
console.log('✓ Готово: см. каталог release/');
