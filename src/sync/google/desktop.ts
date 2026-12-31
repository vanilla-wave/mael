// GoogleSignIn in the Electron window, over the bridge desktop/preload.cjs exposes as
// window.maelGoogle. The window has no network: the main process signs in, keeps the tokens
// and sends each Drive request; here a request is described and the answer rebuilt.
import { abortError, CloudError, untilAborted, type AuthorizedFetch } from '../provider';
import type { GoogleAccount, GoogleSignIn } from './signin';

type Failure = { kind: CloudError['kind'] | 'abort'; message: string; retryAfter?: number };
type Result<T> = { value: T; error?: undefined } | { error: Failure };

export type DriveRequest = { url: string; method: string; headers: [string, string][]; body: string | Uint8Array | null };
export type DriveAnswer = { status: number; headers: [string, string][]; body: Uint8Array<ArrayBuffer> };

/** window.maelGoogle. Ids name a running call, so `abort(id)` can stop it in the main process. */
export type DesktopBridge = {
  available: boolean;
  account(): Promise<Result<GoogleAccount | null>>;
  signIn(id: number): Promise<Result<GoogleAccount>>;
  signOut(): Promise<Result<null>>;
  fetch(id: number, request: DriveRequest): Promise<Result<DriveAnswer>>;
  abort(id: number): void;
};

// Ids of running calls, for the whole page: two adapters over one bridge must not share one.
let next = 0;

const KINDS = new Set<string>(['auth', 'offline', 'full', 'rate', 'missing', 'cursor', 'other']);
// Statuses a Response must be built without a body for.
const NO_BODY = new Set([204, 205, 304]);

function unwrap<T>(result: Result<T>): T {
  if (!result.error) return result.value;
  const { kind, message, retryAfter } = result.error;
  if (kind === 'abort') throw abortError();
  throw new CloudError(KINDS.has(kind) ? kind : 'other', message, retryAfter);
}

function requestBody(body: RequestInit['body']): string | Uint8Array | null {
  if (body === undefined || body === null) return null;
  if (typeof body === 'string') return body;
  if (body instanceof ArrayBuffer) return new Uint8Array(body.slice(0));
  if (ArrayBuffer.isView(body)) return new Uint8Array(body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength));
  throw new CloudError('other', 'Unsupported request body');
}

/** The desktop GoogleSignIn, or null outside the Electron window. */
export function desktopGoogleSignIn(
  bridge: DesktopBridge | undefined = (globalThis as { maelGoogle?: DesktopBridge }).maelGoogle,
): GoogleSignIn | null {
  if (!bridge) return null;
  const main = bridge;

  /** Runs one call that `signal` can stop, here and in the main process. */
  async function cancellable<T>(call: (id: number) => Promise<Result<T>>, signal?: AbortSignal | null): Promise<T> {
    if (signal?.aborted) throw abortError();
    const id = ++next;
    const stop = () => main.abort(id);
    signal?.addEventListener('abort', stop);
    try {
      const result = await untilAborted(call(id), signal ?? undefined);
      if (signal?.aborted) throw abortError();
      return unwrap(result);
    } finally {
      signal?.removeEventListener('abort', stop);
    }
  }

  const authorizedFetch: AuthorizedFetch = async (url, init = {}) => {
    const request: DriveRequest = {
      url,
      method: (init.method ?? 'GET').toUpperCase(),
      headers: [...new Headers(init.headers).entries()],
      body: requestBody(init.body),
    };
    const answer = await cancellable((id) => main.fetch(id, request), init.signal);
    return new Response(NO_BODY.has(answer.status) ? null : answer.body, { status: answer.status, headers: answer.headers });
  };

  return {
    available: main.available === true,
    account: async () => unwrap(await main.account()),
    signIn: (signal) => cancellable((id) => main.signIn(id), signal),
    signOut: async () => {
      unwrap(await main.signOut());
    },
    fetch: authorizedFetch,
  };
}
