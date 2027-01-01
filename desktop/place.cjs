// Where this installation runs, for sync: the same on every start on this computer for this user, another
// after the app's folder is copied to another computer or account. Only a hash leaves this module.
'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const { execFileSync } = require('node:child_process');

const run = (file, args) => execFileSync(file, args, { encoding: 'utf8', timeout: 2000, windowsHide: true });

/** The id the system gives this computer, or '' when it cannot be read. */
function machineId(platform = process.platform) {
  try {
    if (platform === 'linux') {
      for (const file of ['/etc/machine-id', '/var/lib/dbus/machine-id']) {
        const id = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim() : '';
        if (id) return id;
      }
    }
    if (platform === 'darwin') return /"IOPlatformUUID" = "([^"]+)"/.exec(run('ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice']))?.[1] ?? '';
    if (platform === 'win32') {
      return /MachineGuid\s+REG_SZ\s+(\S+)/.exec(run('reg', ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid']))?.[1] ?? '';
    }
  } catch {
    // Read as unknown: the facts below still tell most computers apart.
  }
  return '';
}

/** A hash of what stays the same on one computer for one user and differs on another; nothing that moves with a network. */
function placeOf(facts = { machine: machineId(), home: os.homedir(), arch: os.arch(), cpu: os.cpus()[0]?.model ?? '' }) {
  const text = ['mael-place', facts.machine, facts.home, facts.arch, facts.machine ? '' : facts.cpu].join('\0');
  return crypto.createHash('sha256').update(text).digest('hex').slice(0, 32);
}

module.exports = { placeOf };
