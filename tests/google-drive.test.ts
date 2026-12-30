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
    // Trash is not removal: a stays listed until Drive deletes it, and so does the first try
    // at b that landed in the trashed folder, a duplicate the contract allows.
    assert.deepEqual([...new Set(names((await drain(p, null)).files))], ['a', 'b']);
  }));

test('a permanently deleted folder is replaced', () =>
  withDrive(async (drive, p) => {
    await p.create('a', bytes('1'));
    drive.destroy(drive.tagged('sync-folder')[0].id);
    await p.create('b', bytes('2'));
    assert.equal(drive.tagged('sync-folder').length, 1);
    assert.deepEqual(names((await drain(p, null)).files), ['b']);
  }));

test('deleted files and lost access come back as removed; trashed files are still there', () =>
  withDrive(async (drive, p) => {
    const a = await p.create('a', bytes('1'));
    const b = await p.create('b', bytes('2'));
    const c = await p.create('c', bytes('3'));
    const { cursor } = await drain(p, null);
    drive.update(a.id, { explicitlyTrashed: true });
    drive.destroy(b.id);
    drive.update(c.id, { app: false });
    const later = await drain(p, cursor);
    assert.deepEqual(later.removed.sort(), [b.id, c.id].sort());
    assert.deepEqual(names(later.files), ['a']);
    assert.deepEqual(names((await drain(p, null)).files), ['a']);
    assert.deepEqual(await p.read(a.id), bytes('1'));
  }));

test('files that are not ours are never reported', () =>
  withDrive(async (drive, p) => {
    const { cursor } = await drain(p, null);
    // Shared by another person whose copy of the app tagged it the same way.
    drive.add({ name: 'theirs', owner: 'someone', appProperties: { mael: 'sync-file' }, data: bytes('x') });
    // Created by the user in the Drive UI: invisible to a drive.file app.
    drive.add({ name: 'outside', app: false, data: bytes('x') });
    // A folder shared by someone else, tagged the same way, and an untagged file.
    drive.add({ name: 'mael', owner: 'someone', mimeType: FOLDER_MIME, appProperties: { mael: 'sync-folder' } });
    drive.add({ name: 'untagged', data: bytes('x') });
    assert.deepEqual((await drain(p, cursor)).files, []);
    assert.deepEqual((await drain(p, null)).files, []);
  }));

test('trashing and restoring the folder, or a folder above it, removes nothing', () =>
  withDrive(async (drive, p) => {
    const one = googleDriveProvider({ fetch: drive.fetch });
    await one.create('a', bytes('1'));
    let { cursor } = await drain(p, null);
    await one.create('b', bytes('2'));
    const [folder] = drive.tagged('sync-folder');
    // Read after the trash, the create of b still shows b.
    drive.update(folder.id, { explicitlyTrashed: true });
    let later = await drain(p, cursor);
    assert.deepEqual([names(later.files), later.removed], [['b'], []]);
    drive.update(folder.id, { explicitlyTrashed: false });
    later = await drain(p, later.cursor);
    assert.deepEqual(later.removed, []);
    // A folder of the user's own, which this app cannot see, trashed with ours inside.
    const above = drive.add({ name: 'Archive', mimeType: FOLDER_MIME, app: false });
    drive.update(folder.id, { parents: [above.id] });
    cursor = (await drain(p, later.cursor)).cursor;
    drive.update(above.id, { explicitlyTrashed: true });
    assert.deepEqual((await drain(p, cursor)).removed, []);
    assert.deepEqual(names((await drain(p, null)).files), ['a', 'b']);
    drive.update(above.id, { explicitlyTrashed: false });
    assert.deepEqual(names((await drain(p, null)).files), ['a', 'b']);
  }));

const listingAcross = (drive: FakeDrive, p: CloudProvider, between: Array<(served: CloudFile[]) => void | Promise<void>>, count = 6) => async () => {
  const made: CloudFile[] = [];
  for (let i = 0; i < count; i++) made.push(await p.create(`f${i}`, bytes(String(i))));
  const seen: CloudFile[] = [];
  let result = await p.changes(null);
  seen.push(...result.files);
  for (const step of between) {
    await step(seen);
    result = await p.changes(result.cursor);
    seen.push(...result.files);
  }
  const rest = await drain(p, result.cursor);
  return { made, listed: new Set([...seen, ...rest.files].map((f) => f.name)), rest };
};

test('a removal while listing pages does not hide a file not listed yet', () =>
  withDrive(async (drive, p) => {
    let gone = '';
    const { made, listed, rest } = await listingAcross(drive, p, [(served) => p.remove((gone = served[0].id))])();
    for (const f of made.filter((f) => f.id !== gone)) assert.ok(listed.has(f.name), f.name);
    assert.ok(rest.removed.includes(gone));
  }, 2));

test('a file trashed and restored while listing pages hides nothing', () =>
  withDrive(async (drive, p) => {
    const { made, listed } = await listingAcross(drive, p, [
      (served) => drive.update(served[0].id, { explicitlyTrashed: true }),
      (served) => drive.update(served[0].id, { explicitlyTrashed: false }),
    ])();
    assert.deepEqual([...listed].sort(), made.map((f) => f.name).sort());
  }, 2));

test('files made at one moment are all listed, through Drive tokens where times cannot move on', () =>
  withDrive(async (drive, p) => {
    drive.tick = 0;
    const { made, listed } = await listingAcross(drive, p, [], 5)();
    assert.deepEqual([...listed].sort(), made.map((f) => f.name).sort());
  }, 2));

test('one file per page with a removal between pages hides nothing', () =>
  withDrive(async (drive, p) => {
    let gone = '';
    const { made, listed } = await listingAcross(drive, p, [(served) => p.remove((gone = served[0].id))], 4)();
    for (const f of made.filter((f) => f.id !== gone)) assert.ok(listed.has(f.name), f.name);
  }, 1));

test('several files a second, pages ending inside a second, and removals between them', () =>
  withDrive(async (drive, p) => {
    drive.tick = 300;
    const steps = [0, 1, 2].map(() => async (served: CloudFile[]) => {
      const keep = served.filter((f) => drive.files.has(f.id));
      if (keep.length) await p.remove(keep[keep.length - 1].id);
    });
    const { made, listed } = await listingAcross(drive, p, steps, 9)();
    for (const f of made.filter((f) => drive.files.has(f.id))) assert.ok(listed.has(f.name), f.name);
  }, 2));

test('the listing moves by modification time, never by orderBy=createdTime', () =>
  withDrive(async (drive, p) => {
    await p.create('a', bytes('1'));
    await drain(p, null);
    const lists = drive.requests.filter((r) => r.method === 'GET' && r.path === '/drive/v3/files');
    assert.ok(lists.length >= 2);
    for (const r of lists) assert.notEqual(r.query.get('orderBy'), 'createdTime');
  }));

test('new files are created without the domain default visibility', () =>
  withDrive(async (drive, p) => {
    await p.create('a', bytes('1'));
    const creates = drive.requests.filter((r) => r.method === 'POST');
    assert.equal(creates.length, 2);
    for (const r of creates) assert.equal(r.query.get('ignoreDefaultVisibility'), 'true', r.path);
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

test('a repeat whose earlier file was deleted since gets a new id', () =>
  withDrive(async (drive, p) => {
    drive.lose(upload);
    await assert.rejects(p.create('packet', bytes('payload')), isKind('offline'));
    drive.destroy(drive.tagged('sync-file')[0].id);
    const file = await p.create('packet', bytes('payload'));
    assert.deepEqual(await p.read(file.id), bytes('payload'));
    assert.equal(drive.tagged('sync-file').length, 1);
  }));

test('a lost create whose folder was deleted since is made in a new folder', () =>
  withDrive(async (drive, p) => {
    await p.create('a', bytes('1'));
    drive.lose(upload);
    await assert.rejects(p.create('b', bytes('2')), isKind('offline'));
    drive.destroy(drive.tagged('sync-folder')[0].id);
    const b = await p.create('b', bytes('2'));
    assert.deepEqual(await p.read(b.id), bytes('2'));
    assert.equal(drive.tagged('sync-folder').length, 1);
  }));

test('abort as a successful answer arrives is AbortError', async () => {
  const controller = new AbortController();
  const p = googleDriveProvider({
    fetch: async () => {
      controller.abort();
      return new Response(new Uint8Array([1, 2, 3]), { status: 200 });
    },
  });
  await assert.rejects(p.read('id', controller.signal), (e) => e instanceof Error && e.name === 'AbortError' && !(e instanceof CloudError));
});

test('a folder found after a lost folder create is not made again once trashed', () =>
  withDrive(async (drive, p) => {
    const listFolders = (r: { method: string; path: string; query: URLSearchParams }) =>
      r.method === 'GET' && r.path === '/drive/v3/files' && r.query.get('q')!.includes('sync-folder');
    drive.lose((r) => r.method === 'POST' && r.path === '/drive/v3/files');
    drive.fail(listFolders, { status: 200, body: { files: [] } });
    await assert.rejects(p.create('a', bytes('1')), isKind('offline'));
    await p.create('a', bytes('1'));
    const [old] = drive.tagged('sync-folder');
    drive.update(old.id, { explicitlyTrashed: true });
    const b = await p.create('b', bytes('2'));
    assert.equal(drive.trashed(drive.files.get(b.id)!), false);
    assert.notEqual(drive.files.get(b.id)!.parents[0], old.id);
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
      [403, body(403, 'insufficientPermissions'), {}, 'auth', undefined],
      [403, { error: { code: 403, status: 'PERMISSION_DENIED', details: [{ reason: 'ACCESS_TOKEN_SCOPE_INSUFFICIENT' }] } }, {}, 'auth', undefined],
      [400, { error: { code: 400, message: 'm' } }, {}, 'cursor', undefined],
      [403, { error: { code: 403, status: 'PERMISSION_DENIED', details: [{ reason: 'rateLimitExceeded' }] } }, {}, 'rate', undefined],
      [403, 'not json', {}, 'other', undefined],
      [429, body(429, 'rateLimitExceeded', 'usageLimits'), { 'Retry-After': new Date(Date.now() + 30_000).toUTCString() }, 'rate', 30],
      [404, body(404, 'notFound'), {}, 'cursor', undefined],
      [408, {}, {}, 'rate', undefined],
      [410, body(410, 'deleted'), {}, 'cursor', undefined],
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
    // Without a page token, 404 is a missing file.
    await assert.rejects(p.read('no-such-file'), isKind('missing'));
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

test('a sign-in failure reaches the caller as it is', async () => {
  const p = googleDriveProvider({
    fetch: async () => {
      throw new CloudError('auth', 'Sign in again');
    },
  });
  await assert.rejects(p.changes(null), isKind('auth'));
  await assert.rejects(p.create('x', bytes('x')), isKind('auth'));
});

test('a 400 without a page token is not "cursor"', async () => {
  const p = googleDriveProvider({ fetch: async () => new Response(JSON.stringify({ error: { code: 400 } }), { status: 400 }) });
  await assert.rejects(p.changes(null), isKind('other'));
});

test('abort while an error body is still arriving is AbortError', async () => {
  const p = googleDriveProvider({
    fetch: async (_url, init) =>
      new Response(
        new ReadableStream({
          start(controller) {
            init?.signal?.addEventListener('abort', () => controller.error(new Error('aborted')));
          },
        }),
        { status: 503 },
      ),
  });
  const controller = new AbortController();
  const pending = p.changes(JSON.stringify(['feed', '1']), controller.signal);
  setTimeout(() => controller.abort(), 20);
  await assert.rejects(pending, (e) => e instanceof Error && e.name === 'AbortError' && !(e instanceof CloudError));
});

test('an already aborted call sends nothing', () =>
  withDrive(async (drive, p) => {
    const controller = new AbortController();
    controller.abort();
    const aborted = (e: unknown) => e instanceof Error && e.name === 'AbortError' && !(e instanceof CloudError);
    await assert.rejects(p.create('x', bytes('x'), controller.signal), aborted);
    await assert.rejects(p.changes('not a cursor', controller.signal), aborted);
    await assert.rejects(p.changes(null, controller.signal), aborted);
    assert.equal(drive.requests.length, 0);
  }));

test('a folder lookup nobody waits for any more is stopped, and the next create starts afresh', () =>
  withDrive(async (drive, p) => {
    const lookup = (r: { method: string; path: string }) => r.method === 'GET' && r.path === '/drive/v3/files';
    drive.stall(lookup);
    const controller = new AbortController();
    const first = p.create('a', bytes('1'), controller.signal);
    while (!drive.requests.some(lookup)) await new Promise((resolve) => setTimeout(resolve, 2));
    controller.abort();
    await assert.rejects(first, (e) => e instanceof Error && e.name === 'AbortError');
    const late = new Promise((_, reject) => setTimeout(() => reject(new Error('still waiting on the stalled lookup')), 2000).unref());
    await Promise.race([p.create('b', bytes('2')), late]);
    assert.equal(drive.tagged('sync-folder').length, 1);
  }));

test('a rejected page token is "cursor"', () =>
  withDrive(async (_drive, p) => {
    await assert.rejects(p.changes(JSON.stringify(['feed', '424242'])), isKind('cursor'));
    await assert.rejects(p.changes(JSON.stringify(['list', '1', '', 'from', 'garbage'])), isKind('cursor'));
    await assert.rejects(p.changes(JSON.stringify(['list', '1', "x' or name contains 'y", 'from', ''])), isKind('cursor'));
    await assert.rejects(p.changes(JSON.stringify(['list', '1', '', 'within', ''])), isKind('cursor'));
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
