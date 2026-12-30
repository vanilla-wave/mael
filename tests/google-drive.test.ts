// Google Drive specifics, against the fake Drive server in fake-drive.ts.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { CloudError, type CloudFile, type CloudProvider } from '../src/sync/provider';
import { DRIVE_SCOPE, googleDriveProvider } from '../src/sync/google/drive';
import { FakeDrive } from './fake-drive';

const bytes = (text: string) => new TextEncoder().encode(text);
const FOLDER_MIME = 'application/vnd.google-apps.folder';

async function withDrive(run: (drive: FakeDrive, provider: CloudProvider) => Promise<void>, pageSize = 100) {
  const drive = await new FakeDrive().start();
  try {
    await run(drive, googleDriveProvider({ fetch: drive.fetch, pageSize }));
  } finally {
    await drive.stop();
  }
}

async function drain(provider: CloudProvider, cursor: string | null) {
  const files: CloudFile[] = [];
  const removed: string[] = [];
  for (;;) {
    const result = await provider.changes(cursor);
    files.push(...result.files);
    removed.push(...result.removed);
    cursor = result.cursor;
    if (!result.more) return { files, removed, cursor };
  }
}

const names = (files: CloudFile[]) => files.map((f) => f.name).sort();
const isKind = (kind: CloudError['kind']) => (e: unknown) => e instanceof CloudError && e.kind === kind;
const upload = (r: { method: string; path: string }) => r.method === 'POST' && r.path === '/upload/drive/v3/files';
const feed = (r: { path: string }) => r.path === '/drive/v3/changes';

test('asks only for drive.file', () => {
  assert.equal(DRIVE_SCOPE, 'https://www.googleapis.com/auth/drive.file');
});

test('files go to one visible folder and are tagged, not recognised by name', () =>
  withDrive(async (drive, p) => {
    const a = await p.create('a', bytes('1'));
    await p.create('b', bytes('2'));
    const folders = drive.tagged('sync-folder');
    assert.equal(folders.length, 1);
    assert.equal(folders[0].mimeType, FOLDER_MIME);
    assert.deepEqual(folders[0].parents, [], 'folder is in My Drive, not in appDataFolder');
    assert.deepEqual(drive.tagged('sync-file').map((f) => f.parents), [[folders[0].id], [folders[0].id]]);
    // A file named like ours but without the tag is not ours.
    drive.add({ name: 'a', parents: [folders[0].id], data: bytes('stranger') });
    const listed = await drain(p, null);
    assert.deepEqual(names(listed.files), ['a', 'b']);
    assert.ok(listed.files.some((f) => f.id === a.id));
  }));

test('a renamed or moved folder keeps working, and a new device reuses it', () =>
  withDrive(async (drive, p) => {
    await p.create('a', bytes('1'));
    const [folder] = drive.tagged('sync-folder');
    const elsewhere = drive.add({ name: 'Archive', mimeType: FOLDER_MIME });
    drive.update(folder.id, { name: 'renamed', parents: [elsewhere.id] });
    const fresh = googleDriveProvider({ fetch: drive.fetch });
    await fresh.create('b', bytes('2'));
    await p.create('c', bytes('3'));
    assert.equal(drive.tagged('sync-folder').length, 1);
    assert.deepEqual(names((await drain(fresh, null)).files), ['a', 'b', 'c']);
  }));

test('two folders made by two devices at once: files in both are found, new ones go to the oldest', () =>
  withDrive(async (drive, p) => {
    const tag = { mael: 'sync-folder' };
    const first = drive.add({ name: 'mael', mimeType: FOLDER_MIME, appProperties: tag });
    const second = drive.add({ name: 'mael', mimeType: FOLDER_MIME, appProperties: tag });
    drive.add({ name: 'x', parents: [second.id], appProperties: { mael: 'sync-file' }, data: bytes('x') });
    drive.add({ name: 'y', parents: [first.id], appProperties: { mael: 'sync-file' }, data: bytes('y') });
    const { cursor } = await drain(p, null);
    const made = await p.create('z', bytes('z'));
    assert.deepEqual(drive.files.get(made.id)!.parents, [first.id]);
    assert.deepEqual(names((await drain(p, null)).files), ['x', 'y', 'z']);
    assert.deepEqual(names((await drain(p, cursor)).files), ['z']);
  }));

test('devices connecting at the same moment may make two folders, and still see each other', () =>
  withDrive(async (drive) => {
    const one = googleDriveProvider({ fetch: drive.fetch });
    const two = googleDriveProvider({ fetch: drive.fetch });
    await Promise.all([one.create('from one', bytes('1')), two.create('from two', bytes('2'))]);
    assert.ok(drive.tagged('sync-folder').length >= 1);
    assert.deepEqual(names((await drain(one, null)).files), ['from one', 'from two']);
  }));

test('concurrent creates on one device make one folder', () =>
  withDrive(async (drive, p) => {
    await Promise.all([p.create('a', bytes('1')), p.create('b', bytes('2')), p.create('c', bytes('3'))]);
    assert.equal(drive.tagged('sync-folder').length, 1);
  }));

test('a trashed folder is not written into: the next file goes to a new folder', () =>
  withDrive(async (drive, p) => {
    await p.create('a', bytes('1'));
    const [old] = drive.tagged('sync-folder');
    drive.update(old.id, { explicitlyTrashed: true });
    const b = await p.create('b', bytes('2'));
    const file = drive.files.get(b.id)!;
    assert.notEqual(file.parents[0], old.id);
    assert.equal(drive.trashed(file), false);
    assert.deepEqual(names((await drain(p, null)).files), ['b']);
  }));

test('a permanently deleted folder is replaced', () =>
  withDrive(async (drive, p) => {
    await p.create('a', bytes('1'));
    drive.destroy(drive.tagged('sync-folder')[0].id);
    await p.create('b', bytes('2'));
    assert.equal(drive.tagged('sync-folder').length, 1);
    assert.deepEqual(names((await drain(p, null)).files), ['b']);
  }));

test('trashed and deleted files come back as removed', () =>
  withDrive(async (drive, p) => {
    const a = await p.create('a', bytes('1'));
    const b = await p.create('b', bytes('2'));
    const c = await p.create('c', bytes('3'));
    const { cursor } = await drain(p, null);
    drive.update(a.id, { explicitlyTrashed: true });
    drive.destroy(b.id);
    drive.update(c.id, { app: false });
    const later = await drain(p, cursor);
    assert.deepEqual(later.removed.sort(), [a.id, b.id, c.id].sort());
    assert.deepEqual(later.files, []);
    assert.deepEqual(names((await drain(p, null)).files), []);
  }));

test('files that are not ours are never reported', () =>
  withDrive(async (drive, p) => {
    const { cursor } = await drain(p, null);
    // Shared by another person whose copy of the app tagged it the same way.
    drive.add({ name: 'theirs', owner: 'someone', appProperties: { mael: 'sync-file' }, data: bytes('x') });
    // Created by the user in the Drive UI: invisible to a drive.file app.
    drive.add({ name: 'outside', app: false, data: bytes('x') });
    // The app's own folder, and an untagged file.
    drive.add({ name: 'mael', mimeType: FOLDER_MIME, appProperties: { mael: 'sync-folder' } });
    drive.add({ name: 'untagged', data: bytes('x') });
    assert.deepEqual((await drain(p, cursor)).files, []);
    assert.deepEqual((await drain(p, null)).files, []);
  }));

test('the first listing misses nothing written while it runs', () =>
  withDrive(async (drive, p) => {
    await p.create('before', bytes('1'));
    const other = googleDriveProvider({ fetch: drive.fetch });
    let during: Promise<unknown> = Promise.resolve();
    // Another device writes right after the last listing page was answered.
    drive.after(
      (r) => r.path === '/drive/v3/files' && r.method === 'GET' && r.query.get('q')!.includes('sync-file'),
      () => (during = other.create('during', bytes('2'))),
    );
    const first = drive.requests.length;
    const listed = await p.changes(null);
    assert.equal(drive.requests[first].path, '/drive/v3/changes/startPageToken');
    await during;
    const rest = await drain(p, listed.cursor);
    assert.deepEqual(names([...listed.files, ...rest.files]).filter((n, i, all) => all.indexOf(n) === i), ['before', 'during']);
  }));

test('a daily check with nothing new is one request, whatever the history', () =>
  withDrive(async (drive, p) => {
    for (let i = 0; i < 30; i++) await p.create(`f${i}`, bytes(String(i)));
    for (let i = 0; i < 10; i++) await p.remove((await p.create(`g${i}`, bytes(String(i)))).id);
    const { cursor } = await drain(p, null);
    const before = drive.requests.length;
    const quiet = await p.changes(cursor);
    assert.deepEqual([quiet.files, quiet.removed, quiet.more], [[], [], false]);
    assert.equal(drive.requests.length - before, 1);
    assert.equal(drive.requests.at(-1)!.path, '/drive/v3/changes');
  }, 5));

test('a create whose answer was lost succeeds on repeat without a second file', () =>
  withDrive(async (drive, p) => {
    drive.lose(upload);
    await assert.rejects(p.create('packet', bytes('payload')), isKind('offline'));
    assert.equal(drive.tagged('sync-file').length, 1, 'the lost create did reach Drive');
    const file = await p.create('packet', bytes('payload'));
    assert.deepEqual(file, { id: drive.tagged('sync-file')[0].id, name: 'packet', size: 7 });
    assert.equal(drive.tagged('sync-file').length, 1);
    assert.equal(drive.requests.filter(upload).length, 2);
  }));

test('a lost folder create is repeated with the same id', () =>
  withDrive(async (drive, p) => {
    drive.lose((r) => r.method === 'POST' && r.path === '/drive/v3/files');
    // The listing does not yet show the folder, as a search index may lag.
    drive.fail((r) => r.path === '/drive/v3/files' && r.method === 'GET', { status: 200, body: { files: [] } });
    await assert.rejects(p.create('a', bytes('1')), isKind('offline'));
    drive.fail((r) => r.path === '/drive/v3/files' && r.method === 'GET', { status: 200, body: { files: [] } });
    await p.create('a', bytes('1'));
    assert.equal(drive.tagged('sync-folder').length, 1);
  }));

test('a failed create with different bytes under the same name gets a new id', () =>
  withDrive(async (drive, p) => {
    drive.fail(upload, { status: 503, body: {} });
    await assert.rejects(p.create('packet', bytes('one')), isKind('rate'));
    const two = await p.create('packet', bytes('two'));
    assert.deepEqual(await p.read(two.id), bytes('two'));
  }));

test('errors map to kinds, and 403 is told apart by reason', () =>
  withDrive(async (drive, p) => {
    const { cursor } = await drain(p, null);
    const body = (status: number, reason: string, domain = 'global') => ({
      error: { errors: [{ domain, reason, message: 'm' }], code: status, message: 'm' },
    });
    const cases: Array<[number, unknown, Record<string, string>, CloudError['kind'], number | undefined]> = [
      [401, body(401, 'authError'), {}, 'auth', undefined],
      [403, body(403, 'userRateLimitExceeded', 'usageLimits'), { 'Retry-After': '7' }, 'rate', 7],
      [403, body(403, 'rateLimitExceeded', 'usageLimits'), {}, 'rate', undefined],
      [403, body(403, 'storageQuotaExceeded'), {}, 'full', undefined],
      [403, body(403, 'insufficientFilePermissions'), {}, 'other', undefined],
      [403, body(403, 'appNotAuthorizedToFile'), {}, 'other', undefined],
      [403, { error: { code: 403, status: 'PERMISSION_DENIED', details: [{ reason: 'rateLimitExceeded' }] } }, {}, 'rate', undefined],
      [403, 'not json', {}, 'other', undefined],
      [429, body(429, 'rateLimitExceeded', 'usageLimits'), { 'Retry-After': new Date(Date.now() + 30_000).toUTCString() }, 'rate', 30],
      [404, body(404, 'notFound'), {}, 'missing', undefined],
      [500, {}, {}, 'rate', undefined],
      [503, {}, { 'Retry-After': '2' }, 'rate', 2],
    ];
    for (const [status, reply, headers, kind, retryAfter] of cases) {
      drive.fail(feed, { status, body: reply, headers });
      await assert.rejects(p.changes(cursor), (e) => {
        assert.ok(e instanceof CloudError, String(e));
        assert.equal(e.kind, kind, `${status} ${JSON.stringify(reply)}`);
        if (retryAfter === undefined) assert.equal(e.retryAfter, undefined);
        else assert.ok(Math.abs(e.retryAfter! - retryAfter) <= 1, `retryAfter ${e.retryAfter}`);
        return true;
      });
    }
    drive.lose(feed);
    await assert.rejects(p.changes(cursor), isKind('offline'));
    drive.fail(upload, { status: 403, body: body(403, 'storageQuotaExceeded') });
    await assert.rejects(p.create('x', bytes('x')), isKind('full'));
  }));

test('an expired token is "auth", and the refreshed one works', () =>
  withDrive(async (drive) => {
    const p = googleDriveProvider({ fetch: drive.fetchAs('token-1') });
    const { cursor } = await drain(p, null);
    drive.token = 'token-2';
    await assert.rejects(p.changes(cursor), isKind('auth'));
    await assert.rejects(p.create('x', bytes('x')), isKind('auth'));
    const refreshed = googleDriveProvider({ fetch: drive.fetchAs('token-2') });
    assert.deepEqual((await refreshed.changes(cursor)).files, []);
  }));

test('a rejected page token is "cursor"', () =>
  withDrive(async (_drive, p) => {
    await assert.rejects(p.changes(JSON.stringify(['feed', '424242'])), isKind('cursor'));
    await assert.rejects(p.changes(JSON.stringify(['list', '1', 'garbage'])), isKind('cursor'));
  }));

test('abort stops a request in flight', () =>
  withDrive(async (drive, p) => {
    const f = await p.create('x', bytes('x'));
    const { cursor } = await drain(p, null);
    const calls: Array<[(r: { method: string; path: string }) => boolean, (s: AbortSignal) => Promise<unknown>]> = [
      [feed, (s) => p.changes(cursor, s)],
      [(r) => r.method === 'GET' && r.path.startsWith('/drive/v3/files/'), (s) => p.read(f.id, s)],
      [upload, (s) => p.create('y', bytes('y'), s)],
      [(r) => r.method === 'DELETE', (s) => p.remove(f.id, s)],
    ];
    for (const [match, call] of calls) {
      drive.stall(match);
      const controller = new AbortController();
      const pending = call(controller.signal);
      setTimeout(() => controller.abort(), 20);
      const late = new Promise((_, reject) => setTimeout(() => reject(new Error('not aborted in time')), 2000).unref());
      await assert.rejects(Promise.race([pending, late]), (e) => e instanceof Error && e.name === 'AbortError' && !(e instanceof CloudError));
    }
  }));

test('neither file contents nor headers reach an error or the console', () =>
  withDrive(async (drive, p) => {
    const secret = 'SECRET-CONTENTS-' + Math.random();
    drive.token = 'TOKEN-' + Math.random();
    const logged: unknown[] = [];
    const saved = { ...console };
    for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) console[level] = (...args: unknown[]) => void logged.push(args);
    try {
      const errors: unknown[] = [];
      const echo = { error: { code: 400, message: secret + drive.token, errors: [{ reason: secret, message: secret }] } };
      drive.fail(upload, { status: 400, body: echo });
      await p.create('x', bytes(secret)).catch((e) => errors.push(e));
      drive.fail(upload, { status: 403, body: echo });
      await p.create('x', bytes(secret)).catch((e) => errors.push(e));
      drive.lose(upload);
      await p.create('y', bytes(secret)).catch((e) => errors.push(e));
      const f = await p.create('z', bytes(secret));
      drive.fail((r) => r.method === 'GET' && r.path.includes(f.id), { status: 500, body: echo });
      await p.read(f.id).catch((e) => errors.push(e));
      assert.equal(errors.length, 4);
      for (const e of errors) {
        const text = JSON.stringify(e) + String(e) + (e as Error).stack + JSON.stringify((e as Error).cause ?? null);
        assert.ok(!text.includes(secret), text);
        assert.ok(!text.includes(drive.token), text);
        assert.ok(!text.toLowerCase().includes('authorization'), text);
      }
      assert.deepEqual(logged, []);
    } finally {
      Object.assign(console, saved);
    }
  }));

test('sync code uses no API missing from Hermes or a browser', () => {
  const dir = join(__dirname, '../src/sync');
  const sources: string[] = [];
  const walk = (d: string) => {
    for (const entry of readdirSync(d, { withFileTypes: true })) {
      if (entry.isDirectory()) walk(join(d, entry.name));
      else sources.push(readFileSync(join(d, entry.name), 'utf8'));
    }
  };
  walk(dir);
  // Comments may name what is avoided; only code counts.
  const code = sources.join('\n').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
  const banned = [
    /\bBuffer\b/,
    /\bprocess\./,
    /\brequire\(/,
    /from 'node:/,
    /\bTextDecoder\b/,
    /\bBlob\b/,
    /\bFormData\b/,
    /\bDOMException\b/,
    /\bcrypto\b/,
    /\bstructuredClone\b/,
    /AbortSignal\.(any|timeout)/,
    /\.throwIfAborted\(/,
    /\bconsole\./,
    /\bReadableStream\b/,
  ];
  for (const pattern of banned) assert.ok(!pattern.test(code), `src/sync uses ${pattern}`);
});
