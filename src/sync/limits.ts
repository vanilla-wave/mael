// Time limits for cloud requests, so that every request ends and the engine's queue goes on. A file
// read has one fixed limit: it covers the slowest line the app promises (24 MB at 10 KB/s). Any other
// request gets a short limit plus the time its upload needs. A read that has run longer than the plain
// wait can be ended by the person (the app comes back, the network returns, "sync now"); the same file
// is spared the next time in a row, and so is a file whose last read took longer than the plain wait and
// arrived, so a long download still gets to its end.
// No clock or timer of its own: the caller passes them, and the tests drive them.

import { CloudError, abortError, untilAborted } from './provider';

export type RequestLimits = {
  /** Any request but a file read, in ms. */
  request: number;
  /** Added to `request` for every 10 KB of an upload, in ms. */
  per10KB: number;
  /** The transfer of a file read, body included, in ms; `request` comes on top. */
  read: number;
  /** A file read that ran longer than this may be ended by cut(), in ms. */
  cutAfter: number;
};

export const DEFAULT_LIMITS: RequestLimits = { request: 120_000, per10KB: 1000, read: 2_400_000, cutAfter: 300_000 };

export type LimitClock = {
  now(): number;
  setTimer(run: () => void, ms: number): unknown;
  clearTimer(timer: unknown): void;
};

/** Statuses a Response is built without a body for. */
const NO_BODY = new Set([204, 205, 304]);

/** The size of a request body, in bytes as far as it is known. */
function size(body: RequestInit['body']): number {
  if (!body) return 0;
  if (typeof body === 'string') return new TextEncoder().encode(body).length;
  if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) return body.byteLength;
  return 0;
}

/** A Drive file read: `files/<id>?alt=media`, and its id. */
function fileOf(url: string): string | null {
  if (!/[?&]alt=media(&|$)/.test(url)) return null;
  return /\/files\/([^/?]+)/.exec(url)?.[1] ?? '';
}

export function requestLimits(clock: LimitClock, limits: RequestLimits = DEFAULT_LIMITS) {
  const reading = new Set<{ file: string; begun: number; spared: boolean; cut(): void }>();
  /**
   * Files whose last read cut() ended, or took longer than `cutAfter` and arrived: their next read runs to
   * its limit. The latest hundred.
   */
  const spared = new Set<string>();
  const spare = (file: string) => {
    spared.add(file);
    if (spared.size > 100) spared.delete(spared.values().next().value!);
  };

  return {
    /**
     * Sends one request through `fetch`, and reads its answer whole, within its limit: late, it ends as
     * CloudError 'offline'. An abort of the caller's signal rejects with AbortError. Files come back as
     * bytes, other answers as text, which every platform's Response decodes as UTF-8.
     */
    async send(url: string, init: RequestInit | undefined, fetch: (url: string, init: RequestInit) => Promise<Response>): Promise<Response> {
      const outer = init?.signal ?? undefined;
      if (outer?.aborted) throw abortError();
      const file = fileOf(url);
      const controller = new AbortController();
      const stop = () => controller.abort();
      outer?.addEventListener('abort', stop);
      let late = false;
      const expire = () => {
        late = true;
        controller.abort();
      };
      // A file read gets its transfer time plus a request's own, as an upload does.
      const timer = clock.setTimer(expire, limits.request + (file === null ? limits.per10KB * Math.ceil(size(init?.body) / 10_000) : limits.read));
      const entry = file === null ? null : {
        file,
        begun: clock.now(),
        // Spared once: the read after it may be cut again.
        spared: spared.delete(file),
        cut: () => {
          // Gone from the reads under way at once: a second cut() in the same turn does not count it again.
          reading.delete(entry!);
          spare(file);
          expire();
        },
      };
      if (entry) reading.add(entry);
      try {
        // Ended also when the fetch does not listen to the signal.
        const response = await untilAborted(fetch(url, { ...init, signal: controller.signal }), controller.signal);
        const body = NO_BODY.has(response.status) ? null
          : await untilAborted<ArrayBuffer | string>(file === null ? response.text() : response.arrayBuffer(), controller.signal).catch((e) => {
            // An error whose body was cut off: its status and Retry-After still say what happened.
            if (response.ok || controller.signal.aborted) throw e;
            return null;
          });
        // A long file stays long: a preview that reads it again is not cut there.
        if (entry && response.ok && clock.now() - entry.begun > limits.cutAfter) spare(entry.file);
        return new Response(body, { status: response.status, headers: response.headers });
      } catch (e) {
        if (late && !outer?.aborted) throw new CloudError('offline', 'Google Drive did not answer in time');
        throw e;
      } finally {
        if (entry) reading.delete(entry);
        clock.clearTimer(timer);
        outer?.removeEventListener('abort', stop);
      }
    },

    /** Ends the file reads that ran longer than `cutAfter`, but not a spared one (see above). How many. */
    cut(): number {
      let ended = 0;
      for (const entry of [...reading]) {
        if (entry.spared || clock.now() - entry.begun <= limits.cutAfter) continue;
        entry.cut();
        ended++;
      }
      return ended;
    },
  };
}
