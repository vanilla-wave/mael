#!/usr/bin/env node
// npm run desktop:pack — упаковка десктопного приложения через electron-builder.
// Без аргументов: распакованная сборка для Linux (release/linux-unpacked).
// Другие цели передаются после «--», например:
//   npm run desktop:pack -- --linux AppImage
//   npm run desktop:pack -- --win nsis portable
//   npm run desktop:pack -- --mac dmg zip      (только на macOS)
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildWeb, root, run } from './lib.mjs';

const args = process.argv.slice(2);
const targets = args.length > 0 ? args : ['--linux', 'dir'];

if (process.env.LISTY_SKIP_BUILD !== '1') await buildWeb();

// Отдельные каталоги: оболочка (build/desktop-app) и веб-сборка (build/desktop-web), без node_modules проекта.
const stage = path.join(root, 'build', 'desktop-app');
const stageWeb = path.join(root, 'build', 'desktop-web');
await rm(stage, { recursive: true, force: true });
await rm(stageWeb, { recursive: true, force: true });
await mkdir(stage, { recursive: true });
for (const file of ['main.cjs', 'google.cjs', 'place.cjs', 'preload.cjs']) {
  await cp(path.join(root, 'desktop', file), path.join(stage, file));
}
// Клиент Google для входа в Drive берётся из окружения сборки и в репозиторий не попадает.
// Google называет секрет desktop-клиента неконфиденциальным, поэтому он лежит в пакете.
if (process.env.MAEL_GOOGLE_DESKTOP_CLIENT_ID) {
  await writeFile(
    path.join(stage, 'google-client.json'),
    JSON.stringify({
      clientId: process.env.MAEL_GOOGLE_DESKTOP_CLIENT_ID,
      clientSecret: process.env.MAEL_GOOGLE_DESKTOP_CLIENT_SECRET || undefined,
    }) + '\n',
  );
}
await cp(path.join(root, 'desktop', 'icon.png'), path.join(stage, 'icon.png'));
await cp(path.join(root, 'dist'), stageWeb, { recursive: true });

const pkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
await writeFile(
  path.join(stage, 'package.json'),
  JSON.stringify(
    {
      name: pkg.name,
      productName: pkg.name,
      version: pkg.version,
      description: 'mael — личные заметки с вложенными страницами',
      author: pkg.author,
      license: 'UNLICENSED',
      private: true,
      main: 'main.cjs',
    },
    null,
    2,
  ) + '\n',
);

const builder = fileURLToPath(import.meta.resolve('electron-builder/cli.js'));
await run(process.execPath, [
  builder, '--projectDir', stage, '--config', path.join(root, 'desktop', 'electron-builder.config.cjs'),
  '--publish', 'never', ...targets,
]);
console.log('✓ Готово: см. каталог release/');
