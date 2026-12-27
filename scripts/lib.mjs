// Общие помощники для скриптов десктопа.
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function run(cmd, args, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      cwd: root,
      stdio: 'inherit',
      env: { EXPO_NO_TELEMETRY: '1', ...process.env, ...env },
    });
    child.on('error', reject);
    child.on('exit', (code, signal) =>
      code === 0 ? resolve() : reject(new Error(`${path.basename(cmd)} завершился с кодом ${code ?? signal}`)),
    );
  });
}

// Refresh the offline web build too. Registration is disabled under Electron.
export function buildWeb() {
  return run(process.execPath, ['--run', 'build:web'], { CI: '1' });
}
