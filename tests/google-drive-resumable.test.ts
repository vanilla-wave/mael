// Files above 5 MB go to Drive in a resumable session, against the fake Drive in fake-drive.ts.
// https://developers.google.com/workspace/drive/api/guides/manage-uploads#resumable
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CloudError, type AuthorizedFetch, type CloudFile, type CloudProvider } from '../src/sync/provider';
import { MULTIPART_MAX, googleDriveProvider } from '../src/sync/google/drive';
import { DEFAULT_LIMITS, requestLimits } from '../src/sync/limits';
import { FakeDrive } from './fake-drive';

type Seen = { method: string; path: string; query: URLSearchParams };

const isKind = (kind: CloudError['kind']) => (e: unknown) => e instanceof CloudError && e.kind === kind;
/** Equal bytes, without a diff of megabytes on failure. */
const same = (a: Uint8Array, b: Uint8Array, what = 'bytes') => assert.ok(Buffer.from(a).equals(Buffer.from(b)), `${what} differ`);
const isAbort = (e: unknown) => e instanceof Error && e.name === 'AbortError' && !(e instanceof CloudError);
const start = (r: Seen) => r.method === 'POST' && r.path === '/upload/drive/v3/files' && r.query.get('uploadType') === 'resumable';
const put = (r: Seen) => r.method === 'PUT';
const kinds = (drive: FakeDrive) => drive.requests.map((r) => `${r.method} ${r.path}${r.query.has('uploadType') ? ' ' + r.query.get('uploadType') : ''}`);

/** Bytes that differ along the whole file, so a shifted or cut copy never compares equal. */
function large(size = MULTIPART_MAX + 1): Uint8Array {
  const data = new Uint8Array(size);
  for (let i = 0; i < size; i++) data[i] = (i * 31 + (i >> 8)) & 0xff;
  return data;
}

async function withDrive(run: (drive: FakeDrive, provider: CloudProvider) => Promise<void>) {
  const drive = await new FakeDrive().start();
  try {
    await run(drive, googleDriveProvider({ fetch: drive.fetch }));
  } finally {
    await drive.stop();
  }
}

async function listed(provider: CloudProvider): Promise<CloudFile[]> {
  const files: CloudFile[] = [];
  for (let cursor: string | null = null; ; ) {
    const page = await provider.changes(cursor);
    files.push(...page.files);
    cursor = page.cursor;
    if (!page.more) return files;
  }
}

test('up to 5 MB, empty included, is one multipart request; one byte more is a session', () =>
  withDrive(async (drive, p) => {
    for (const size of [0, MULTIPART_MAX]) {
      drive.requests = [];
      const data = large(size);
      const file = await p.create('small', data);
      assert.deepEqual(file, { id: file.id, name: 'small', size });
      assert.deepEqual(kinds(drive).filter((k) => k.startsWith('POST /upload') || k.startsWith('PUT')), ['POST /upload/drive/v3/files multipart']);
      same(await p.read(file.id), data);
    }
    drive.requests = [];
    const data = large();
    const file = await p.create('big', data);
    assert.deepEqual(file, { id: file.id, name: 'big', size: MULTIPART_MAX + 1 });
    assert.deepEqual(kinds(drive), [
      'POST /upload/drive/v3/files resumable',
      'PUT /upload/drive/v3/files resumable',
      // The last answer has only the default fields: size and trash are asked for.
      `GET /drive/v3/files/${file.id}`,
    ]);
    same(await p.read(file.id), data);
    const made = drive.files.get(file.id)!;
    assert.equal(made.appProperties.mael, 'sync-file');
    assert.deepEqual(made.parents, [drive.tagged('sync-folder')[0].id]);
  }));

test('when the start\'s fields reach the last answer, nothing more is asked', () =>
  withDrive(async (drive, p) => {
    drive.keepSessionFields = true;
    await p.create('big', large());
    assert.ok(!drive.requests.some((r) => r.method === 'GET' && r.path.startsWith('/drive/v3/files/')));
  }));

test('an upload cut off in the middle leaves no file, and the next attempt starts a new session', () =>
  withDrive(async (drive, p) => {
    const data = large();
    drive.cut(put, Math.floor(data.length / 2));
    await assert.rejects(p.create('big', data), isKind('offline'));
    assert.equal(drive.tagged('sync-file').length, 0, 'half the bytes are not a file');
    assert.deepEqual(await listed(p), []);
    const file = await p.create('big', data);
    assert.equal(drive.sessions.size, 2);
    assert.deepEqual((await listed(p)).map((f) => f.id), [file.id]);
    same(await p.read(file.id), data);
  }));

test('a session that received part of the file answers 308; that is a cut, not a file', async () => {
  const drive = await new FakeDrive().start();
  try {
    // A fetch that declares the whole body but sends half: the state Drive keeps after a cut.
    const half: AuthorizedFetch = (url, init) =>
      drive.fetch(url, init?.method === 'PUT' ? { ...init, body: (init.body as Uint8Array<ArrayBuffer>).subarray(0, 1000) } : init);
    const p = googleDriveProvider({ fetch: half });
    await assert.rejects(p.create('big', large()), isKind('offline'));
    assert.equal(drive.tagged('sync-file').length, 0);
  } finally {
    await drive.stop();
  }
});

test('a lost answer at either step: the repeat may leave a duplicate, each whole', () =>
  withDrive(async (drive, p) => {
    const data = large();
    drive.lose(start);
    await assert.rejects(p.create('big', data), isKind('offline'));
    assert.equal(drive.tagged('sync-file').length, 0, 'a session alone is no file');
    drive.lose(put);
    await assert.rejects(p.create('big', data), isKind('offline'));
    assert.equal(drive.tagged('sync-file').length, 1, 'the lost upload did reach Drive');
    await p.create('big', data);
    assert.equal(drive.tagged('sync-file').length, 2);
    for (const f of drive.tagged('sync-file')) same(await p.read(f.id), data);
  }));

for (const status of [404, 410] as const) {
  test(`a session ended with ${status} is started again in the same folder`, () =>
    withDrive(async (drive, p) => {
      await p.create('a', large(1));
      drive.after(start, () => drive.endSessions(status));
      const file = await p.create('big', large());
      assert.equal(drive.tagged('sync-folder').length, 1, 'a dead session says nothing about the folder');
      assert.deepEqual(drive.tagged('sync-file').map((f) => f.id).includes(file.id), true);
      assert.equal(drive.tagged('sync-file').length, 2);
    }));
}

test('sessions that keep ending give up after a few, without making folders', () =>
  withDrive(async (drive, p) => {
    for (let i = 0; i < 10; i++) drive.after(start, () => drive.endSessions(410));
    await assert.rejects(p.create('big', large()), isKind('other'));
    assert.equal(drive.requests.filter(start).length, 4);
    assert.equal(drive.tagged('sync-folder').length, 1);
    assert.equal(drive.tagged('sync-file').length, 0);
  }));

test('a folder deleted between the steps: the file goes to another folder', () =>
  withDrive(async (drive, p) => {
    await p.create('a', large(1));
    const [old] = drive.tagged('sync-folder');
    drive.after(start, () => drive.destroy(old.id));
    const data = large();
    const file = await p.create('big', data);
    const [folder] = drive.tagged('sync-folder');
    assert.notEqual(folder.id, old.id);
    assert.deepEqual(drive.files.get(file.id)?.parents, [folder.id]);
    same(await p.read(file.id), data);
  }));

test('a folder trashed between the steps: the file lands in the trash, and the next goes to a new folder', () =>
  withDrive(async (drive, p) => {
    await p.create('a', large(1));
    const [old] = drive.tagged('sync-folder');
    drive.after(start, () => drive.update(old.id, { explicitlyTrashed: true }));
    const file = await p.create('big', large());
    const folders = drive.tagged('sync-folder');
    assert.equal(folders.length, 2);
    const fresh = folders.find((f) => f.id !== old.id)!;
    assert.deepEqual(drive.files.get(file.id)?.parents, [fresh.id]);
    assert.equal(drive.trashed(drive.files.get(file.id)!), false);
  }));

test('a folder gone before the start is "missing" there, as for a small file', () =>
  withDrive(async (drive, p) => {
    await p.create('a', large(1));
    const [old] = drive.tagged('sync-folder');
    drive.destroy(old.id);
    await p.create('big', large());
    assert.deepEqual(kinds(drive).filter((k) => k.includes('resumable')).slice(-3), [
      'POST /upload/drive/v3/files resumable',
      'POST /upload/drive/v3/files resumable',
      'PUT /upload/drive/v3/files resumable',
    ]);
    assert.equal(drive.tagged('sync-folder').length, 1);
    assert.notEqual(drive.tagged('sync-folder')[0].id, old.id);
  }));

test('a session address that is not Drive\'s upload path gets nothing, and stays out of the error', async () => {
  const drive = await new FakeDrive().start();
  try {
    const bad = [
      null,
      '',
      '/upload/drive/v3/files?uploadType=resumable&upload_id=SECRET',
      'http://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=SECRET',
      'https://www.googleapis.com.evil.example/upload/drive/v3/files?uploadType=resumable&upload_id=SECRET',
      'https://evil.example/upload/drive/v3/files?uploadType=resumable&upload_id=SECRET',
      'https://SECRET@www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=SECRET',
      'https://www.googleapis.com:8443/upload/drive/v3/files?uploadType=resumable&upload_id=SECRET',
      'https://www.googleapis.com/drive/v3/files?uploadType=resumable&upload_id=SECRET',
      'https://www.googleapis.com/upload/drive/v3/files/x?uploadType=resumable&upload_id=SECRET',
      'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable',
      'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=SECRET#x',
    ];
    for (const location of bad) {
      const sent: string[] = [];
      const fetch: AuthorizedFetch = async (url, init) => {
        sent.push(url);
        const response = await drive.fetch(url, init);
        if (!url.includes('uploadType=resumable') || init?.method !== 'POST') return response;
        const headers = new Headers(response.headers);
        if (location === null) headers.delete('location');
        else headers.set('location', location);
        return new Response(null, { status: response.status, headers });
      };
      const error = await googleDriveProvider({ fetch }).create('big', large()).catch((e) => e);
      assert.ok(isKind('other')(error), String(location));
      const text = `${error.message} ${error.stack} ${JSON.stringify(error)}`;
      assert.ok(!text.includes('SECRET') && !text.includes('evil'), text);
      assert.ok(sent.every((url) => !url.includes('SECRET') && url.startsWith('https://www.googleapis.com/')), String(location));
      assert.ok(!sent.some((url) => url.includes('upload_id')), 'nothing went to the address');
    }
  } finally {
    await drive.stop();
  }
});

test('the session address and the contents reach no error and no log', () =>
  withDrive(async (drive, p) => {
    const logged: unknown[] = [];
    const saved = { ...console };
    for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) console[level] = (...args: unknown[]) => void logged.push(args);
    try {
      const errors: Error[] = [];
      const data = large();
      const echo = () => {
        const address = [...drive.sessions.keys()].join(' ');
        return { error: { code: 400, message: address, errors: [{ reason: 'badRequest', message: address }] } };
      };
      drive.after(start, () => drive.fail(put, { status: 400, body: echo() }));
      await p.create('big', data).catch((e) => errors.push(e));
      drive.after(start, () => drive.fail(put, { status: 503, body: echo() }));
      await p.create('big', data).catch((e) => errors.push(e));
      drive.cut(put, 100);
      await p.create('big', data).catch((e) => errors.push(e));
      assert.equal(errors.length, 3);
      for (const e of errors) {
        const text = `${e.message} ${e.stack} ${JSON.stringify(e)}`;
        for (const id of drive.sessions.keys()) assert.ok(!text.includes(id), text);
        assert.ok(!text.includes('upload_id') && !text.includes(drive.token), text);
      }
      assert.deepEqual(logged, []);
    } finally {
      Object.assign(console, saved);
    }
  }));

test('answers to the bytes map to the same kinds as any request', () =>
  withDrive(async (drive, p) => {
    const body = (status: number, reason: string) => ({ error: { errors: [{ reason, message: 'm' }], code: status, message: 'm' } });
    const cases: Array<[number, unknown, Record<string, string>, CloudError['kind'], number | undefined]> = [
      [401, body(401, 'authError'), {}, 'auth', undefined],
      [403, body(403, 'userRateLimitExceeded'), { 'Retry-After': '7' }, 'rate', 7],
      [403, body(403, 'storageQuotaExceeded'), {}, 'full', undefined],
      [429, body(429, 'rateLimitExceeded'), { 'Retry-After': '3' }, 'rate', 3],
      [500, body(500, 'backendError'), {}, 'rate', undefined],
      [503, {}, {}, 'rate', undefined],
      [400, body(400, 'badRequest'), {}, 'other', undefined],
    ];
    for (const [status, reply, headers, kind, retryAfter] of cases) {
      drive.fail(put, { status, body: reply, headers });
      const error = await p.create('big', large()).catch((e) => e);
      assert.ok(isKind(kind)(error), `${status} gave ${error}`);
      assert.equal(error.retryAfter, retryAfter, String(status));
    }
    assert.equal(drive.tagged('sync-file').length, 0);
  }));

test('a file Drive stored at another size is taken back and never returned', () =>
  withDrive(async (drive, p) => {
    await p.create('a', large(1));
    const decoy = drive.add({ name: 'big', appProperties: { mael: 'sync-file' }, data: large(10) });
    drive.fail(put, { status: 200, body: { id: decoy.id, name: 'big', size: '10', trashed: false } });
    await assert.rejects(p.create('big', large()), isKind('other'));
    assert.ok(!drive.files.has(decoy.id));
  }));

test('a 401 on either step, renewed and repeated once by the sign-in, uploads one whole file', () =>
  withDrive(async (drive) => {
    // As every sign-in but the web's does: a 401 renews the token and repeats the request once.
    const renewing: AuthorizedFetch = async (url, init) => {
      const first = await drive.fetchAs(held)(url, init);
      if (first.status !== 401) return first;
      held = drive.token;
      return drive.fetchAs(held)(url, init);
    };
    let held = drive.token;
    const p = googleDriveProvider({ fetch: renewing });
    const data = large();
    await p.create('a', large(1));
    drive.token = 'token-2';
    const one = await p.create('big', data);
    drive.after(start, () => (drive.token = 'token-3'));
    const two = await p.create('big', data);
    assert.deepEqual(drive.requests.filter(put).length, 3, 'the refused PUT was sent again');
    for (const file of [one, two]) same(await p.read(file.id), data);
    assert.equal(drive.tagged('sync-file').length, 3);
  }));

test('abort at every step is AbortError and leaves no file', () =>
  withDrive(async (drive, p) => {
    await p.create('a', large(1));
    const steps = [start, put, (r: Seen) => r.method === 'GET' && r.path.startsWith('/drive/v3/files/')];
    for (const step of steps) {
      drive.stall(step);
      const controller = new AbortController();
      const pending = p.create('big', large(), controller.signal);
      setTimeout(() => controller.abort(), 50);
      const late = new Promise((_, reject) => setTimeout(() => reject(new Error('not aborted in time')), 3000).unref());
      await assert.rejects(Promise.race([pending, late]), isAbort);
    }
    // An abort as the start answers: the bytes never go.
    const controller = new AbortController();
    drive.after(start, () => controller.abort());
    const puts = drive.requests.filter(put).length;
    await assert.rejects(p.create('big', large(), controller.signal), isAbort);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(drive.requests.filter(put).length, puts);
    assert.deepEqual(drive.tagged('sync-file').length, 2, 'only the stalled last step had made its file');
  }));

test('the time limit for the bytes follows from their size', () =>
  withDrive(async (drive) => {
    const timers: number[] = [];
    const clock = { now: () => 0, setTimer: (_run: () => void, ms: number) => timers.push(ms), clearTimer: () => {} };
    const limits = requestLimits(clock);
    const p = googleDriveProvider({ fetch: (url, init) => limits.send(url, init, drive.fetch) });
    const data = large();
    await p.create('big', data);
    const per = (bytes: number) => DEFAULT_LIMITS.request + DEFAULT_LIMITS.per10KB * Math.ceil(bytes / 10_000);
    assert.ok(timers.includes(per(data.length)), `the PUT got ${timers}`);
    assert.ok(Math.max(...timers.filter((t) => t !== per(data.length))) < per(100_000), 'the rest are short');
  }));
