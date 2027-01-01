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
      return /MachineGuid\s+REG_SZ\s+(\S+)/.exec(await run(reg, ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid', '/reg:64']))?.[1] ?? '';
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
  // Only a plain file: reading a pipe would wait, and keep the app alive after it quits.
  const kind = await fs.stat(file).catch(() => null);
  if (kind && !kind.isFile()) return '';
  const text = kind ? (await fs.readFile(file, 'utf8').catch(() => '')).trim() : '';
  if (text) return text;
  const made = crypto.randomUUID();
  return fs.mkdir(dir, { recursive: true }).then(() => fs.writeFile(file, made)).then(() => made, () => '');
}

/**
 * A hash of the computer's id, the user's home folder, the architecture and a marker in the user's cache
 * folder, kept for this profile folder; nothing that moves with a network. Without a marker, the rest still
 * tells computers apart. Null when the computer's id is missing, or finding it takes too long: unknown,
 * so sync changes nothing, rather than a guess two computers could share.
 */
async function placeOf(facts, profile = '') {
  try {
    const home = facts?.home ?? os.homedir();
    // One marker per profile folder: another folder on this computer is another place.
    const folder = path.join(cacheDir(home), crypto.createHash('sha256').update(profile).digest('hex').slice(0, 16));
    const machine = facts ? facts.machine : await machineId();
    if (!machine) return null;
    const { arch, mark } = facts ?? { arch: os.arch(), mark: await marker(folder) };
    return crypto.createHash('sha256').update(['mael-place', machine, home, arch, mark].join('\0')).digest('hex').slice(0, 32);
  } catch {
    return null;
  }
}

/** placeOf, or null after `ms`: a launch never waits longer for it. */
const placeWithin = (ms, profile) => Promise.race([placeOf(undefined, profile), new Promise((resolve) => setTimeout(resolve, ms, null).unref?.())]);

module.exports = { placeOf, placeWithin, marker, cacheDir };
