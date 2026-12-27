#!/usr/bin/env node
// npm run desktop — собрать локальный статический экспорт и открыть его в нативном окне Electron.
// Флаг --no-build (или LISTY_SKIP_BUILD=1) запускает уже собранный dist/ без пересборки.
import { existsSync } from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { buildWeb, root, run } from './lib.mjs';

const args = process.argv.slice(2);
const skipBuild = args.includes('--no-build') || process.env.LISTY_SKIP_BUILD === '1';
const electronArgs = args.filter((a) => a !== '--no-build');

if (!skipBuild || !existsSync(path.join(root, 'dist', 'index.html'))) await buildWeb();

const electron = createRequire(import.meta.url)('electron');
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
console.log('› Запуск окна «Листы» …');
await run(electron, [path.join(root, 'desktop', 'main.cjs'), ...electronArgs], {
  env,
  shell: false,
});
