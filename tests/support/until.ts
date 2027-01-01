import assert from 'node:assert/strict';

type Reason = string | false | null | undefined;
type Limit = number | { ms?: number; gone?: () => Reason | Promise<Reason> };

/**
 * The one way the tests wait for something to happen: looks every 10 ms until `check` holds. Fails with
 * what it waited for once `ms` (default 4 s) have passed, or at once when `gone` gives a reason why it
 * can no longer happen.
 */
export async function until(what: string, check: () => boolean | Promise<boolean>, limit: Limit = {}): Promise<void> {
  const { ms = 4000, gone } = typeof limit === 'number' ? { ms: limit } : limit;
  const end = Date.now() + ms;
  for (;;) {
    if (await check()) return;
    const why = await gone?.();
    if (why) assert.fail(`cannot happen any more: ${what} (${why})`);
    if (Date.now() > end) assert.fail(`timed out: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** Whether a promise has settled yet, for a `gone` of `until`. */
export function settled(promise: Promise<unknown>): () => boolean {
  let done = false;
  promise.then(() => (done = true), () => (done = true));
  return () => done;
}
