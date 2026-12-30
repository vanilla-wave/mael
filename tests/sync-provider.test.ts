// One contract, two providers: the in-memory one and Google Drive against a fake Drive server.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { CloudError, memoryProvider, type CloudFile, type CloudProvider } from '../src/sync/provider';
import { googleDriveProvider } from '../src/sync/google/drive';
import { FakeDrive } from './fake-drive';

type Subject = { provider: CloudProvider; stop(): Promise<void> };

const subjects: Array<[string, (pageSize: number) => Promise<Subject>]> = [
  ['memory', async (pageSize) => ({ provider: memoryProvider({ pageSize }), stop: async () => {} })],
  [
    'google drive',
    async (pageSize) => {
      const drive = await new FakeDrive().start();
      return { provider: googleDriveProvider({ fetch: drive.fetch, pageSize }), stop: () => drive.stop() };
    },
  ],
];

const bytes = (text: string) => new TextEncoder().encode(text);

/** Follows `more` to the end, collecting everything reported. */
async function drain(provider: CloudProvider, cursor: string | null, between?: (page: number, files: CloudFile[]) => Promise<void>) {
  const files: CloudFile[] = [];
  const removed: string[] = [];
  for (let page = 0; ; page++) {
    const result = await provider.changes(cursor);
    files.push(...result.files);
    removed.push(...result.removed);
    cursor = result.cursor;
    if (!result.more) return { files, removed, cursor };
    await between?.(page, files);
  }
}

const ids = (files: CloudFile[]) => new Set(files.map((f) => f.id));

for (const [name, make] of subjects) {
  describe(`CloudProvider contract: ${name}`, () => {
    async function withSubject(pageSize: number, run: (p: CloudProvider) => Promise<void>) {
      const subject = await make(pageSize);
      try {
        await run(subject.provider);
      } finally {
        await subject.stop();
      }
    }

    test('an empty cloud lists nothing and ends with a cursor', () =>
      withSubject(10, async (p) => {
        const result = await drain(p, null);
        assert.deepEqual(result.files, []);
        assert.equal(typeof result.cursor, 'string');
        assert.deepEqual((await p.changes(result.cursor)).files, []);
      }));

    test('created files read back byte for byte and are listed from the beginning', () =>
      withSubject(10, async (p) => {
        const all = new Uint8Array(256).map((_, i) => i);
        const a = await p.create('a.packet', all);
        const b = await p.create('b.packet', bytes('second'));
        assert.deepEqual(a, { id: a.id, name: 'a.packet', size: 256 });
        assert.deepEqual(await p.read(a.id), all);
        assert.deepEqual(await p.read(b.id), bytes('second'));
        const listed = await drain(p, null);
        assert.deepEqual(ids(listed.files), new Set([a.id, b.id]));
        assert.deepEqual(listed.files.find((f) => f.id === b.id), b);
      }));

    test('the cursor reports later creates and removes, and nothing twice once caught up', () =>
      withSubject(10, async (p) => {
        const old = await p.create('old', bytes('1'));
        const { cursor } = await drain(p, null);
        const added = await p.create('new', bytes('2'));
        await p.remove(old.id);
        const later = await drain(p, cursor);
        assert.deepEqual(ids(later.files), new Set([added.id]));
        assert.deepEqual(later.removed, [old.id]);
        const quiet = await p.changes(later.cursor);
        assert.deepEqual([quiet.files, quiet.removed, quiet.more], [[], [], false]);
      }));

    test('pages through many files and many changes', () =>
      withSubject(2, async (p) => {
        const first: string[] = [];
        for (let i = 0; i < 5; i++) first.push((await p.create(`f${i}`, bytes(String(i)))).id);
        const listed = await drain(p, null);
        assert.deepEqual(ids(listed.files), new Set(first));
        const next: string[] = [];
        for (let i = 0; i < 5; i++) next.push((await p.create(`g${i}`, bytes(String(i)))).id);
        assert.deepEqual(ids((await drain(p, listed.cursor)).files), new Set(next));
      }));

    test('files written and removed while the first listing pages are not missed', () =>
      withSubject(2, async (p) => {
        const before: CloudFile[] = [];
        for (let i = 0; i < 6; i++) before.push(await p.create(`f${i}`, bytes(String(i))));
        const during: string[] = [];
        let gone = '';
        const result = await drain(p, null, async (page, listed) => {
          // Removing a file already listed must not shift the rest of the listing.
          if (page === 0) {
            gone = listed[0].id;
            await p.remove(gone);
          }
          if (page === 1) during.push((await p.create('during', bytes('x'))).id);
        });
        const seen = ids(result.files);
        for (const f of before) if (f.id !== gone) assert.ok(seen.has(f.id), 'kept file listed');
        assert.ok(seen.has(during[0]), 'file written during listing reported');
        assert.ok(result.removed.includes(gone), 'removal during listing reported');
      }));

    test('the same name twice makes two files', () =>
      withSubject(10, async (p) => {
        const a = await p.create('same', bytes('a'));
        const b = await p.create('same', bytes('b'));
        assert.notEqual(a.id, b.id);
        assert.deepEqual(await p.read(a.id), bytes('a'));
        assert.deepEqual(await p.read(b.id), bytes('b'));
      }));

    test('a missing file is "missing"; removing it again is done', () =>
      withSubject(10, async (p) => {
        const f = await p.create('gone', bytes('x'));
        await p.remove(f.id);
        await p.remove(f.id);
        await assert.rejects(p.read(f.id), (e) => e instanceof CloudError && e.kind === 'missing');
      }));

    test('an unknown cursor is "cursor"', () =>
      withSubject(10, async (p) => {
        for (const bad of ['', 'nonsense', '["feed"]', '["feed","999999999"]', '["feed",999999999,""]']) {
          await assert.rejects(p.changes(bad), (e) => e instanceof CloudError && e.kind === 'cursor', bad);
        }
      }));

    test('an aborted signal rejects every call with AbortError', () =>
      withSubject(10, async (p) => {
        const f = await p.create('x', bytes('x'));
        const controller = new AbortController();
        controller.abort();
        const signal = controller.signal;
        for (const call of [p.changes(null, signal), p.read(f.id, signal), p.create('y', bytes('y'), signal), p.remove(f.id, signal)]) {
          await assert.rejects(call, (e) => e instanceof Error && e.name === 'AbortError' && !(e instanceof CloudError));
        }
        assert.deepEqual(await p.read(f.id), bytes('x'));
      }));
  });
}
