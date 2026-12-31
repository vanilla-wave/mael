// The queue of sync jobs on its own: order, joining, aborts, lasting jobs, failures, jobs adding jobs.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Jobs } from '../src/sync/jobs';

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
/** A job that runs until released, or until its signal aborts. */
function held() {
  let release = () => {};
  const job = (signal: AbortSignal) => new Promise<string>((resolve, reject) => {
    release = () => resolve('done');
    signal.addEventListener('abort', () => reject(new Error('aborted')));
  });
  return { job, release: () => release() };
}

test('jobs run one at a time, in the order they were added', async () => {
  const jobs = new Jobs();
  const log: string[] = [];
  const first = held();
  const a = jobs.add(async (signal) => (log.push('a start'), await first.job(signal), log.push('a end'), 'a'));
  const b = jobs.add(async () => (log.push('b'), 'b'));
  const c = jobs.add(async () => (log.push('c'), 'c'));
  await tick();
  assert.deepEqual(log, ['a start']);
  assert.ok(jobs.busy);
  first.release();
  assert.deepEqual(await Promise.all([a, b, c]), ['a', 'b', 'c']);
  assert.deepEqual(log, ['a start', 'a end', 'b', 'c']);
  assert.ok(!jobs.busy);
});

test('a job asked for under the name of one waiting joins it; a running one does not', async () => {
  const jobs = new Jobs();
  let runs = 0;
  const first = held();
  const running = jobs.add(first.job, { name: 'look' });
  await tick();
  const one = jobs.add(async () => ++runs, { name: 'look' });
  const two = jobs.add(async () => ++runs, { name: 'look' });
  assert.equal(one, two);
  first.release();
  await running;
  assert.equal(await one, 1);
  assert.equal(runs, 1);
});

test('abort() ends the running job and drops the waiting ones; a job asked for after it is a new one', async () => {
  const jobs = new Jobs();
  const first = held();
  const running = jobs.add(first.job).then(() => 'done', () => 'aborted');
  const waiting = jobs.add(async () => 'ran', { name: 'exchange' });
  await tick();
  jobs.abort();
  assert.equal(await running, 'aborted');
  assert.equal(await waiting, undefined, 'aborted before its turn');
  const again = jobs.add(async () => 'ran', { name: 'exchange' });
  assert.notEqual(again, waiting);
  assert.equal(await again, 'ran');
});

test('abort() spares lasting jobs, running or waiting', async () => {
  const jobs = new Jobs();
  const first = held();
  const running = jobs.add(first.job, { lasting: true });
  const waiting = jobs.add(async () => 'lasting ran', { lasting: true });
  const other = jobs.add(async () => 'other ran');
  await tick();
  jobs.abort();
  first.release();
  assert.equal(await running, 'done');
  assert.equal(await waiting, 'lasting ran');
  assert.equal(await other, undefined);
});

test('a job that throws rejects its own promise and the queue goes on', async () => {
  const jobs = new Jobs();
  const failing = jobs.add(async () => {
    throw new Error('broken');
  });
  const next = jobs.add(async () => 'next');
  await assert.rejects(failing, /broken/);
  assert.equal(await next, 'next');
});

test('a job that adds a job: the new one runs after it, also under its own name', async () => {
  const jobs = new Jobs();
  const log: string[] = [];
  let inner: Promise<unknown> = Promise.resolve();
  await jobs.add(async () => {
    log.push('outer');
    inner = jobs.add(async () => log.push('inner'), { name: 'look' });
  }, { name: 'look' });
  await inner;
  assert.deepEqual(log, ['outer', 'inner']);
});

test('a job that an abort listener adds is a new one, and runs', async () => {
  const jobs = new Jobs();
  let added: Promise<unknown> = Promise.resolve();
  const running = jobs.add((signal) => new Promise((_, reject) => signal.addEventListener('abort', () => {
    added = jobs.add(async () => 'ran');
    reject(new Error('aborted'));
  })));
  await tick();
  jobs.abort();
  await running.catch(() => {});
  assert.equal(await added, 'ran');
});

test('idle is called when the queue runs empty, however the last job ended', async () => {
  let idle = 0;
  const jobs: Jobs = new Jobs(() => {
    assert.ok(!jobs.busy, 'nothing runs or waits');
    idle++;
  });
  await jobs.add(async () => 'done');
  assert.equal(idle, 1);
  await jobs.add(async () => {
    throw new Error('broken');
  }).catch(() => {});
  assert.equal(idle, 2);
  const first = held();
  const a = jobs.add(first.job).catch(() => {});
  const b = jobs.add(async () => 'b');
  await tick();
  jobs.abort();
  await Promise.all([a, b]);
  assert.ok(idle >= 3, 'also after an abort');
});

test('a job that an abort listener adds under the name of a waiting one is a new one, and runs', async () => {
  const jobs = new Jobs();
  let added: Promise<unknown> = Promise.resolve();
  const running = jobs.add((signal) => new Promise((_, reject) => signal.addEventListener('abort', () => {
    added = jobs.add(async () => 'ran', { name: 'look' });
    reject(new Error('aborted'));
  })));
  const waiting = jobs.add(async () => 'old', { name: 'look' });
  await tick();
  jobs.abort();
  await running.catch(() => {});
  assert.equal(await waiting, undefined);
  assert.equal(await added, 'ran');
});
