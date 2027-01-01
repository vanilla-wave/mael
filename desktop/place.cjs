// Where this installation runs, for sync: the same on every start on this computer for this user, another
// after the app's folder is copied to another computer or account, or restored from a backup. Only a hash
// leaves this module.
'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');

const run = (file, args) => new Promise((resolve, reject) => {
  execFile(file, args, { encoding: 'utf8', timeout: 2000, windowsHide: true }, (error, out) => (error ? reject(error) : resolve(out)));
});

/** The id the system gives this computer, or '' when it cannot be read. */
async function machineId(platform = process.platform) {
  try {
    if (platform === 'linux') {
      for (const file of ['/etc/machine-id', '/var/lib/dbus/machine-id']) {
        const id = (await fs.readFile(file, 'utf8').catch(() => '')).trim();
        if (id) return id;
      }
    }
    if (platform === 'darwin') return /"IOPlatformUUID" = "([^"]+)"/.exec(await run('/usr/sbin/ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice']))?.[1] ?? '';
    if (platform === 'win32') {
      const reg = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'reg.exe');
      return /MachineGuid\s+REG_SZ\s+(\S+)/.exec(await run(reg, ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid']))?.[1] ?? '';
    }
  } catch {
    // Unknown, as below.
  }
  return '';
}

/** The user's cache folder, which backups leave out (Time Machine, File History, Déjà Dup by default). */
function cacheDir(home, platform = process.platform, env = process.env) {
  if (platform === 'darwin') return path.join(home, 'Library', 'Caches', 'mael');
  if (platform === 'win32') return path.join(env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'mael');
  return path.join(env.XDG_CACHE_HOME || path.join(home, '.cache'), 'mael');
}

/** A random marker kept in `dir`, a new one where there is none; '' when it cannot be kept. */
async function marker(dir) {
  const file = path.join(dir, 'place');
  const text = (await fs.readFile(file, 'utf8').catch(() => '')).trim();
  if (text) return text;
  const made = crypto.randomUUID();
  return fs.mkdir(dir, { recursive: true }).then(() => fs.writeFile(file, made)).then(() => made, () => '');
}

/**
 * A hash of the computer's id, the user's home folder, the architecture and a marker in the user's cache
 * folder; nothing that moves with a network. Null when the computer's id or the marker is missing: unknown,
 * so sync changes nothing, rather than a guess two computers could share.
 */
async function placeOf(facts) {
  try {
    const home = facts?.home ?? os.homedir();
    const { machine, arch, mark } = facts ?? { machine: await machineId(), arch: os.arch(), mark: await marker(cacheDir(home)) };
    if (!machine || !mark) return null;
    return crypto.createHash('sha256').update(['mael-place', machine, home, arch, mark].join('\0')).digest('hex').slice(0, 32);
  } catch {
    return null;
  }
}

module.exports = { placeOf, marker, cacheDir };
