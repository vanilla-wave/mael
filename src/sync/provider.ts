// The cloud seen by sync: a flat exchange of immutable files plus a feed of what changed.
// Providers know nothing about notes or packets; readers tolerate duplicate files and
// identify a packet by the id inside it, never by the file name or file id.
// A provider keeps no memory of earlier attempts: a repeat may leave a duplicate file.
// Trash is not removal: a trashed file stays listed and readable until the cloud deletes it.

/**
 * `trashed`: in the trash (or in a trashed folder); it stays readable until the cloud deletes it. `created`: when
 * the cloud made it, in ms of the cloud's own clock, if the cloud tells.
 */
export type CloudFile = { id: string; name: string; size: number; trashed?: boolean; created?: number };
/**
 * `at`: the newest time, in ms of the cloud's own clock, of the changes this page reports (removals included), if
 * the cloud tells. The times of a cloud never come from a device's clock.
 */
export type CloudChanges = { files: CloudFile[]; removed: string[]; cursor: string; more: boolean; at?: number };
export type CloudProvider = {
  /**
   * null: from the beginning. Lists existing files, then reports everything changed since the
   * listing began. A listing may lag in both directions; the feed is complete and in order from its
   * cursor on. `removed` may name files never reported, even ones that were never sync files.
   */
  changes(cursor: string | null, signal?: AbortSignal): Promise<CloudChanges>;
  read(id: string, signal?: AbortSignal): Promise<Uint8Array>;
  /** Files are immutable. A repeat after a lost response may leave a second file with the same name and bytes. */
  create(name: string, data: Uint8Array, signal?: AbortSignal): Promise<CloudFile>;
  remove(id: string, signal?: AbortSignal): Promise<void>;
};

/**
 * auth: access expired or was revoked; sign in again.
 * offline: the cloud could not be reached; retry when the network is back.
 * full: the user's storage is full.
 * rate: the cloud asks to slow down; wait `retryAfter` seconds when given, otherwise back off.
 * missing: the file does not exist or is no longer accessible.
 * cursor: the cursor is no longer accepted; start again from `changes(null)`.
 *
 * Messages carry only a status and the cloud's error reason, never file contents or headers.
 * An aborted call rejects with an error named 'AbortError', not with a CloudError.
 */
export class CloudError extends Error {
  kind: 'auth' | 'offline' | 'full' | 'rate' | 'missing' | 'cursor' | 'other';
  /** Seconds to wait before the next request, when the cloud said so. */
  retryAfter?: number;

  constructor(kind: CloudError['kind'], message: string, retryAfter?: number) {
    super(message);
    this.name = 'CloudError';
    this.kind = kind;
    if (retryAfter !== undefined) this.retryAfter = retryAfter;
  }
}

/**
 * Adds credentials to a request. The provider never sees a token.
 * May reject with a CloudError, such as 'auth' when the token cannot be refreshed; the
 * provider passes it on. Any other rejection counts as the network being unreachable.
 */
export type AuthorizedFetch = (url: string, init?: RequestInit) => Promise<Response>;

/** The error an aborted call rejects with. Hermes has no DOMException, so this is a plain Error. */
export function abortError(): Error {
  const error = new Error('The operation was aborted');
  error.name = 'AbortError';
  return error;
}

export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortError();
}

/**
 * Settles like `promise`, or rejects with AbortError as soon as the signal fires, whichever
 * comes first. For work that may ignore the signal, such as a sign-in waiting on the user.
 */
export function untilAborted<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  return new Promise<T>((resolve, reject) => {
    const stop = () => reject(abortError());
    if (signal.aborted) stop();
    signal.addEventListener('abort', stop);
    const done = () => signal.removeEventListener('abort', stop);
    promise.then(
      (value) => {
        done();
        resolve(value);
      },
      (error) => {
        done();
        reject(error);
      },
    );
  });
}

function parseCursor(cursor: string): [string, number, string] {
  try {
    const parsed: unknown = JSON.parse(cursor);
    if (
      Array.isArray(parsed) &&
      parsed.length === 3 &&
      (parsed[0] === 'list' || parsed[0] === 'feed') &&
      Number.isInteger(parsed[1]) &&
      typeof parsed[2] === 'string'
    ) {
      return parsed as [string, number, string];
    }
  } catch {}
  throw new CloudError('cursor', 'Unrecognized sync cursor');
}

/**
 * A provider kept in memory, for tests and for code that needs a cloud without a network.
 * It keeps the same promises as a real one: listing pages by id order, a feed of every
 * create and remove, and cursors that survive writes made between pages.
 */
/**
 * A cloud in memory, for tests; `trash` puts a file in the trash, as a person does. `now`: the cloud's own clock,
 * which dates files and changes; without it the cloud tells no time.
 */
export function memoryProvider(options: { pageSize?: number; now?: () => number } = {}): CloudProvider & { trash(id: string): void } {
  const pageSize = options.pageSize ?? 100;
  const files = new Map<string, { name: string; data: Uint8Array; trashed?: boolean; created?: number }>();
  const log: string[] = [];
  const times: Array<number | undefined> = [];
  let counter = 0;
  const change = (id: string) => {
    log.push(id);
    times.push(options.now?.());
  };

  const describe = (id: string): CloudFile => {
    const file = files.get(id)!;
    return {
      id, name: file.name, size: file.data.length, ...(file.trashed ? { trashed: true } : {}),
      ...(file.created !== undefined ? { created: file.created } : {}),
    };
  };

  return {
    async changes(cursor, signal) {
      throwIfAborted(signal);
      const [stage, start, position] = cursor === null ? ['list', log.length, ''] : parseCursor(cursor);
      if (start > log.length) throw new CloudError('cursor', 'Unrecognized sync cursor');
      if (stage === 'list') {
        // Ids grow with creation, so "after the last id listed" never skips a file still present.
        const page = [...files.keys()].filter((id) => id > position).sort().slice(0, pageSize);
        const done = page.length < pageSize;
        return {
          files: page.map(describe),
          removed: [],
          cursor: JSON.stringify(done ? ['feed', start, ''] : ['list', start, page[page.length - 1]]),
          more: true,
        };
      }
      const end = Math.min(log.length, start + pageSize);
      const changed = [...new Set(log.slice(start, end))];
      const at = times.slice(start, end).filter((t): t is number => t !== undefined);
      return {
        files: changed.filter((id) => files.has(id)).map(describe),
        removed: changed.filter((id) => !files.has(id)),
        cursor: JSON.stringify(['feed', end, '']),
        more: end < log.length,
        ...(at.length ? { at: Math.max(...at) } : {}),
      };
    },
    async read(id, signal) {
      throwIfAborted(signal);
      const file = files.get(id);
      if (!file) throw new CloudError('missing', 'No such file');
      return file.data.slice();
    },
    async create(name, data, signal) {
      throwIfAborted(signal);
      const id = 'm' + String(++counter).padStart(12, '0');
      files.set(id, { name, data: data.slice(), created: options.now?.() });
      change(id);
      return describe(id);
    },
    async remove(id, signal) {
      throwIfAborted(signal);
      if (files.delete(id)) change(id);
    },
    trash(id) {
      const file = files.get(id);
      if (file && !file.trashed) {
        file.trashed = true;
        change(id);
      }
    },
  };
}
