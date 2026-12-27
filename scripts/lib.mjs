// Общие помощники для скриптов десктопа.
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const bin = (name) =>
  path.join(root, 'node_modules', '.bin', process.platform === 'win32' ? `${name}.cmd` : name);

export function run(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      cwd: root,
      stdio: 'inherit',
      shell: process.platform === 'win32',
      ...opts,
      env: { EXPO_NO_TELEMETRY: '1', ...process.env, ...opts.env },
    });
    child.on('error', reject);
    child.on('exit', (code, signal) =>
      code === 0 ? resolve() : reject(new Error(`${path.basename(cmd)} завершился с кодом ${code ?? signal}`)),
    );
  });
}

// Статический экспорт веб-версии в dist/ для десктопа. В отличие от npm run build:web
// без PWA-обвязки (service worker): Electron и так отдаёт файлы локально.
export function buildWeb() {
  console.log('› Сборка веб-версии (expo export) в dist/ …');
  return run(bin('expo'), ['export', '--platform', 'web', '--output-dir', 'dist', '--max-workers', '3'], {
    env: { CI: '1' },
  });
}
