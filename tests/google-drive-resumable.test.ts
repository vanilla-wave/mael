// Files above 5 MB go to Drive in a resumable session, against the fake Drive in fake-drive.ts.
// https://developers.google.com/workspace/drive/api/guides/manage-uploads#resumable
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CloudError, type AuthorizedFetch, type CloudFile, type CloudProvider } from '../src/sync/provider';
import { MULTIPART_MAX, googleDriveProvider } from '../src/sync/google/drive';
import { DEFAULT_LIMITS, requestLimits } from '../src/sync/limits';
import { FakeDrive } from './fake-drive';
import { settled, until } from './support/until';

type Seen = { method: string; path: string; query: URLSearchParams };

const isKind = (kind: CloudError['kind']) => (e: unknown) => e instanceof CloudError && e.kind === kind;
/** Equal bytes, without a diff of megabytes on failure. */
const same = (a: Uint8Array, b: Uint8Array, what = 'bytes') => assert.ok(Buffer.from(a).equals(Buffer.from(b)), `${what} differ`);
const isAbort = (e: unknown) => e instanceof Error && e.name === 'AbortError' && !(e instanceof CloudError);
const start = (r: Seen) => r.method === 'POST' && r.path === '/upload/drive/v3/files' && r.query.get('uploadType') === 'resumable';
const put = (r: Seen) => r.method === 'PUT';
/** A PUT that carries bytes, not the question how many arrived. */
const bytes = (r: Seen & { length?: number }) => r.method === 'PUT' && !!r.length;
const kinds = (drive: FakeDrive) => drive.requests.map((r) => `${r.method} ${r.path}${r.query.has('uploadType') ? ' ' + r.query.get('uploadType') : ''}`);

/** Bytes that differ along the whole file, so a shifted or cut copy never compares equal. */
function large(size = MULTIPART_MAX + 1): Uint8Array {
  const data = new Uint8Array(size);
  // No period shorter than 16 MB: a piece sent from the wrong place never reads the same.
  for (let i = 0; i < size; i++) data[i] = (i * 31 + (i >> 8) + (i >> 16) * 7) & 0xff;
  return data;
}

/** The pause before asking a session again, without waiting; an abort still ends it. */
const instant = async (_ms: number, signal?: AbortSignal) => {
  if (signal?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
};

async function withDrive(run: (drive: FakeDrive, provider: CloudProvider) => Promise<void>) {
  const drive = await new FakeDrive().start();
  try {
    await run(drive, googleDriveProvider({ fetch: drive.fetch, wait: instant }));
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
      assert.deepEqual(file, { id: file.id, name: 'small', size, created: file.created });
      assert.equal(typeof file.created, 'number', "the time Drive's own clock made it");
      assert.deepEqual(kinds(drive).filter((k) => k.startsWith('POST /upload') || k.startsWith('PUT')), ['POST /upload/drive/v3/files multipart']);
      same(await p.read(file.id), data);
    }
    drive.requests = [];
    const data = large();
    const file = await p.create('big', data);
    assert.deepEqual(file, { id: file.id, name: 'big', size: MULTIPART_MAX + 1, created: file.created });
    assert.equal(typeof file.created, 'number');
    assert.deepEqual(kinds(drive), [
      'POST /upload/drive/v3/files resumable',
      'PUT /upload/drive/v3/files resumable',
      // The last answer has only the default fields: size, trash and the time Drive made it are asked for.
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

/** The PUTs of one session: `bytes` with a body, `state` the question how many arrived. */
const puts = (drive: FakeDrive) => drive.puts.map((r) => (r.range?.startsWith('bytes */') ? 'state' : r.range ? `rest ${r.range}` : 'bytes'));

test('an upload cut off in the middle goes on where Drive says it got to, in the same session', () =>
  withDrive(async (drive, p) => {
    const data = large();
    drive.cut(put, Math.floor(data.length / 2));
    const file = await p.create('big', data);
    assert.equal(drive.sessions.size, 1);
    // The fake keeps whole 256 KB pieces of a cut body; the rest starts where its Range said.
    const held = Math.floor(data.length / 2 / (256 * 1024)) * 256 * 1024;
    assert.deepEqual(puts(drive), ['bytes', 'state', `rest bytes ${held}-${data.length - 1}/${data.length}`]);
    assert.deepEqual((await listed(p)).map((f) => f.id), [file.id]);
    same(await p.read(file.id), data);
  }));

test('a line that breaks every megabyte still gets the file through; half a file is never one', () =>
  withDrive(async (drive, p) => {
    const data = large(5_500_000);
    let seen = 0;
    for (let i = 0; i < 5; i++) drive.cut(bytes, 1_000_000);
    drive.afterEach = () => {
      if (drive.tagged('sync-file').length === 0) seen++;
    };
    const file = await p.create('big', data);
    assert.ok(seen > 5, 'every cut left no file');
    assert.equal(drive.sessions.size, 1);
    assert.equal(puts(drive).filter((k) => k === 'state').length, 5);
    same(await p.read(file.id), data);
  }));

test('two tries in a row without a byte more end as offline, with no file', () =>
  withDrive(async (drive) => {
    // A line on which no byte of a body gets through.
    const p = googleDriveProvider({
      fetch: (url, init) => (init?.method === 'PUT' && init.body ? Promise.reject(new TypeError('fetch failed')) : drive.fetch(url, init)),
    });
    await assert.rejects(p.create('big', large()), isKind('offline'));
    assert.equal(drive.tagged('sync-file').length, 0);
    assert.deepEqual(puts(drive), ['state', 'state']);
  }));

/**
 * A provider whose session answers come from `answer`: the start is Drive's, the bytes and the
 * questions go to `answer` with their Content-Range, and what it returns is the reply.
 */
function scripted(drive: FakeDrive, answer: (range: string | null, body: number) => Response | Promise<Response>) {
  const seen: Array<string | null> = [];
  const waits: number[] = [];
  const fetch: AuthorizedFetch = async (url, init) => {
    if (init?.method !== 'PUT') return drive.fetch(url, init);
    const range = new Headers(init.headers).get('content-range');
    seen.push(range);
    return answer(range, (init.body as Uint8Array | undefined)?.length ?? 0);
  };
  const wait = async (ms: number) => void waits.push(ms);
  return { p: googleDriveProvider({ fetch, wait }), seen, waits };
}
const incomplete = (range?: string) => new Response(null, { status: 308, headers: range ? { Range: range } : {} });

test('a Range that goes back and forth ends after two rounds without a byte beyond the best', () =>
  withDrive(async (drive) => {
    let n = 0;
    const { p, seen } = scripted(drive, (range) =>
      range?.startsWith('bytes */') ? incomplete(n++ % 2 ? 'bytes=0-262143' : 'bytes=0-524287') : Promise.reject(new TypeError('cut')),
    );
    await assert.rejects(p.create('big', large()), isKind('offline'));
    assert.ok(seen.length <= 8, String(seen));
    // It goes on from what Drive says it holds, even below the best.
    assert.ok(seen.includes(`bytes 262144-${MULTIPART_MAX}/${MULTIPART_MAX + 1}`), String(seen));
  }));

test('a 308 that names every byte is asked again, never answered with an empty piece past the end', () =>
  withDrive(async (drive) => {
    const total = MULTIPART_MAX + 1;
    const { p, seen, waits } = scripted(drive, () => incomplete(`bytes=0-${total - 1}`));
    await assert.rejects(p.create('big', large()), isKind('offline'));
    assert.ok(!seen.some((r) => r === `bytes ${total}-${total - 1}/${total}`), String(seen));
    assert.deepEqual(seen.slice(1), Array(seen.length - 1).fill(`bytes */${total}`));
    assert.ok(waits.length >= 1);
  }));

test('a Range past the total is an unusable state, not a piece', () =>
  withDrive(async (drive) => {
    const { p, seen } = scripted(drive, () => incomplete(`bytes=0-${MULTIPART_MAX + 5}`));
    await assert.rejects(p.create('big', large()), isKind('other'));
    assert.equal(seen.length, 1);
  }));

test('a byte more each time is no progress: two such rounds end the call', () =>
  withDrive(async (drive) => {
    let held = 0;
    const { p, seen } = scripted(drive, () => incomplete(`bytes=0-${held++}`));
    await assert.rejects(p.create('big', large()), isKind('offline'));
    assert.equal(seen.length, 2);
  }));

test('two small steps that make 256 KB together are progress', () =>
  withDrive(async (drive) => {
    const total = MULTIPART_MAX + 1;
    const steps = [150_000, 300_000, 450_000, 600_000];
    const { p, seen } = scripted(drive, (range) => {
      if (range?.startsWith('bytes */')) return Promise.reject(new TypeError('cut'));
      const held = steps.shift();
      return held === undefined ? new Response(JSON.stringify({ id: 'f', name: 'big', size: String(total), trashed: false, createdTime: '2026-01-01T00:00:00.000Z' }), { status: 200 }) : incomplete(`bytes=0-${held - 1}`);
    });
    const file = await p.create('big', large());
    assert.equal(file.id, 'f');
    assert.equal(seen.length, 5);
  }));

test('a line that breaks every 300 KB still gets an 8 MB file through in one session', () =>
  withDrive(async (drive, p) => {
    const data = large(8_000_000);
    for (let i = 0; i < 40; i++) drive.cut(bytes, 300_000);
    const file = await p.create('big', data);
    assert.equal(drive.sessions.size, 1);
    same(await p.read(file.id), data);
  }));

test('a 5xx whose body was cut off on its way still brings its Retry-After', () =>
  withDrive(async (drive) => {
    const limits = requestLimits({ now: () => 0, setTimer: () => 0, clearTimer: () => {} });
    const broken: AuthorizedFetch = async (url, init) => {
      const response = await drive.fetch(url, init);
      if (init?.method !== 'PUT') return response;
      const body = new ReadableStream({ start: (c) => c.error(new TypeError('cut')) });
      return new Response(body, { status: 503, headers: { 'Retry-After': '9' } });
    };
    const p = googleDriveProvider({ fetch: (url, init) => limits.send(url, init, broken), wait: instant });
    const error = await p.create('big', large()).catch((e) => e);
    assert.ok(isKind('rate')(error) && error.retryAfter === 9, String(error));
  }));

test('a question how far it got that fails itself is asked again after a pause, and the file goes on', () =>
  withDrive(async (drive) => {
    const data = large();
    drive.cut(bytes, 1_000_000);
    drive.lose((r) => r.method === 'PUT' && !r.length);
    const waits: number[] = [];
    const p = googleDriveProvider({ fetch: drive.fetch, wait: async (ms) => void waits.push(ms) });
    const file = await p.create('big', data);
    assert.deepEqual(puts(drive).slice(0, 3), ['bytes', 'state', 'state']);
    assert.equal(waits.length, 1);
    same(await p.read(file.id), data);
    assert.equal(drive.sessions.size, 1);
  }));

test('the answer with the file cut off on its way: the question finds the file, nothing is sent again', () =>
  withDrive(async (drive) => {
    const data = large();
    let first = true;
    const fetch: AuthorizedFetch = async (url, init) => {
      const response = await drive.fetch(url, init);
      if (!(init?.method === 'PUT' && response.ok && first)) return response;
      first = false;
      return { ok: true, status: 200, headers: response.headers, text: () => Promise.reject(new TypeError('cut')) } as unknown as Response;
    };
    const p = googleDriveProvider({ fetch, wait: instant });
    const file = await p.create('big', data);
    assert.deepEqual(puts(drive), ['bytes', 'state']);
    assert.deepEqual(drive.tagged('sync-file').map((f) => f.id), [file.id]);
  }));

test('a wait for the pause ends with the abort', () =>
  withDrive(async (drive) => {
    const controller = new AbortController();
    // Every PUT fails, so the second question waits the plain timer's pause.
    const p = googleDriveProvider({
      fetch: async (url, init) => (init?.method === 'PUT' ? Promise.reject(new TypeError('cut')) : drive.fetch(url, init)),
    });
    const pending = p.create('big', large(), controller.signal);
    setTimeout(() => controller.abort(), 100);
    const late = new Promise((_, reject) => setTimeout(() => reject(new Error('not aborted in time')), 1500).unref());
    await assert.rejects(Promise.race([pending, late]), isAbort);
  }));

test('a lost answer to the start is offline; to the bytes, the file is found whole and not sent again', () =>
  withDrive(async (drive, p) => {
    const data = large();
    drive.lose(start);
    await assert.rejects(p.create('big', data), isKind('offline'));
    assert.equal(drive.tagged('sync-file').length, 0, 'a session alone is no file');
    drive.puts = [];
    drive.lose(put);
    const file = await p.create('big', data);
    assert.deepEqual(puts(drive), ['bytes', 'state']);
    assert.deepEqual(drive.tagged('sync-file').map((f) => f.id), [file.id]);
    same(await p.read(file.id), data);
  }));

test('a 5xx on the bytes is resumed; a 5xx that stays ends as rate with its Retry-After', () =>
  withDrive(async (drive, p) => {
    const data = large();
    drive.fail(put, { status: 503, body: {} });
    const file = await p.create('big', data);
    assert.deepEqual(puts(drive), ['bytes', 'state', `rest bytes 0-${data.length - 1}/${data.length}`]);
    same(await p.read(file.id), data);
    // Told when to come back: the engine waits, nothing more goes to the session now.
    drive.puts = [];
    drive.fail(put, { status: 500, body: {}, headers: { 'Retry-After': '9' } });
    const error = await p.create('big', data).catch((e) => e);
    assert.ok(isKind('rate')(error) && error.retryAfter === 9, String(error));
    assert.deepEqual(puts(drive), ['bytes']);
    assert.equal(drive.tagged('sync-file').length, 1);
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
      'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&upload_id=SECRET',
      'https://www.googleapis.com/upload/drive/v3/files?upload_id=SECRET',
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
      drive.after(start, () => {
        for (let i = 0; i < 2; i++) drive.fail(put, { status: 503, body: echo() });
      });
      await p.create('big', data).catch((e) => errors.push(e));
      // Cut off, and the question how far it got fails too.
      drive.cut(put, 100);
      drive.after(start, () => drive.fail(put, { status: 503, body: echo() }));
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
      // A 5xx is resumed: the question how far it got answers the same.
      for (let i = 0; i < (status >= 500 ? 2 : 1); i++) drive.fail(put, { status, body: reply, headers });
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

test('a 401 on either step is renewed by the sign-in; the session it spent gives 404, and a new one carries the file', () =>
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
    // The guide: after a 4xx during an upload, start a new session. The fake ends the old one.
    assert.deepEqual(puts(drive), ['bytes', 'bytes', 'bytes', 'bytes'], 'sent, refused, spent, new');
    assert.equal(drive.requests.filter(start).length, 4);
    for (const file of [one, two]) same(await p.read(file.id), data);
    assert.equal(drive.tagged('sync-file').length, 3);
  }));

test('the file is up before its size is asked: a failure there neither drops the folder nor sends it again', () =>
  withDrive(async (drive, p) => {
    await p.create('a', large(1));
    const described = (r: Seen) => r.method === 'GET' && /^\/drive\/v3\/files\/[^/]+$/.test(r.path);
    drive.fail(described, { status: 404, body: {} });
    const file = await p.create('big', large());
    assert.equal(drive.files.get(file.id)?.parents[0], drive.tagged('sync-folder')[0].id);
    for (let i = 0; i < 2; i++) drive.fail(described, { status: 503, body: {} });
    await assert.rejects(p.create('big', large()), isKind('rate'));
    assert.equal(drive.tagged('sync-folder').length, 1);
    assert.equal(drive.requests.filter(start).length, 2, 'nothing was sent again');
    assert.equal(drive.tagged('sync-file').length, 3, 'the one not described stays as a duplicate');
  }));

test('a Drive that took the bytes but would not take back a file of another size says why', () =>
  withDrive(async (drive, p) => {
    await p.create('a', large(1));
    const decoy = drive.add({ name: 'big', appProperties: { mael: 'sync-file' }, data: large(10) });
    drive.fail(put, { status: 200, body: { id: decoy.id, name: 'big', size: '10', trashed: false } });
    drive.fail((r) => r.method === 'DELETE', { status: 429, body: {}, headers: { 'Retry-After': '4' } });
    const error = await p.create('big', large()).catch((e) => e);
    assert.ok(isKind('rate')(error) && error.retryAfter === 4, String(error));
  }));

test('abort at every step is AbortError and leaves no file', () =>
  withDrive(async (drive, p) => {
    await p.create('a', large(1));
    const steps = [start, put, (r: Seen) => r.method === 'GET' && r.path.startsWith('/drive/v3/files/')];
    for (const step of steps) {
      const controller = new AbortController();
      // The abort once that step reached Drive: a timer may come before it on a busy machine.
      let reached = false;
      void drive.stall(step).then(() => (reached = true));
      const pending = p.create('big', large(), controller.signal);
      const ended = settled(pending);
      await until('the step reaches Drive', () => reached, { gone: () => ended() && 'the upload ended first' });
      controller.abort();
      await until('the upload ends on the abort', ended, 3000);
      await assert.rejects(pending, isAbort);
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
