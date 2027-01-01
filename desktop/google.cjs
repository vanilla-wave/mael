// Google Drive access for the desktop app. Everything here runs in the main process:
// the window has no network and never sees a token. It asks through the preload bridge,
// and this module signs the user in, keeps the tokens and sends the Drive requests.
//
// Sign-in follows Google's flow for desktop apps: the system browser, PKCE and a one-time
// listener on 127.0.0.1 with a random port.
// https://developers.google.com/identity/protocols/oauth2/native-app
//
// No Electron here, so tests run it under Node against fake Google servers;
// main.cjs passes in safeStorage, the browser opener and ipcMain.
'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const http = require('node:http');

const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file';
const ABOUT_URL = 'https://www.googleapis.com/drive/v3/about?fields=user(permissionId%2CemailAddress)';

const APP_ORIGIN = 'listy://app';
const SIGN_IN_TIMEOUT = 10 * 60 * 1000;
const TOKEN_TIMEOUT = 30 * 1000;
// An access token this close to expiry is renewed before use.
const EXPIRY_MARGIN = 60 * 1000;
/** Largest request or answer body carried over IPC, in bytes. */
const MAX_BODY = 64 * 1024 * 1024;

// What the renderer may ask of Drive. Only Drive REST v3 on its one host; the path is
// checked after the URL parser has resolved dots and escapes, and may hold only plain
// segments, so no encoded slash or dot reaches Google either.
const DRIVE_HOST = 'www.googleapis.com';
const DRIVE_PATH = /^\/(upload\/)?drive\/v3(\/[A-Za-z0-9_-]+)+$/;
const METHODS = new Set(['GET', 'POST', 'PATCH', 'DELETE', 'PUT']);
const REQUEST_HEADERS = new Set(['content-type', 'x-upload-content-length', 'content-range']);
const ANSWER_HEADERS = ['content-type', 'retry-after'];
// A resumable upload: the start answers with the session address in Location, and the bytes go
// there with PUT, Content-Range for the rest after a break; a 308 there tells in Range how many
// arrived. Nothing else gets any of these.
// https://developers.google.com/workspace/drive/api/guides/manage-uploads#resumable
const SESSION_PATH = '/upload/drive/v3/files';
const resumable = (url) => url.pathname === SESSION_PATH && url.searchParams.get('uploadType') === 'resumable';

/**
 * A failure that crosses IPC as plain data. `kind` is a CloudError kind, or 'abort'.
 * Messages are fixed text here: never a token, a URL with a code, or a body.
 */
class Failure extends Error {
  constructor(kind, message, retryAfter) {
    super(message);
    this.kind = kind;
    if (retryAfter !== undefined) this.retryAfter = retryAfter;
  }
}

const aborted = () => new Failure('abort', 'The operation was aborted');
const notAllowed = () => new Failure('other', 'Request not allowed');

function throwIfAborted(signal) {
  if (signal?.aborted) throw aborted();
}

/** Settles like `promise`, or rejects as soon as `signal` fires. */
function untilAborted(promise, signal) {
  if (!signal) return promise;
  return new Promise((resolve, reject) => {
    const stop = () => reject(aborted());
    if (signal.aborted) stop();
    signal.addEventListener('abort', stop, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
  });
}

/** Seconds from a Retry-After header, as the Drive provider reads it. */
function retryAfterSeconds(header) {
  if (!header) return undefined;
  const text = header.trim();
  if (/^\d+$/.test(text)) return Number(text);
  const at = Date.parse(text);
  return Number.isNaN(at) ? undefined : Math.max(0, Math.ceil((at - Date.now()) / 1000));
}

const base64url = (bytes) => Buffer.from(bytes).toString('base64url');
const form = (fields) => {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(fields)) if (value !== undefined) params.set(key, value);
  return params.toString();
};
// OAuth error codes are short identifiers; anything else stays out of messages.
const errorCode = (value) => (typeof value === 'string' && /^[a-z_]{1,64}$/.test(value) ? value : 'unknown');

/**
 * Checks a request from the renderer and turns it into fetch arguments, or throws.
 * The shape is { url, method, headers: [name, value][], body: string | Uint8Array | null }.
 */
function driveRequest(request) {
  if (!request || typeof request !== 'object') throw notAllowed();
  const { url: text, method, headers, body } = request;
  if (typeof text !== 'string' || text.length > 16384) throw notAllowed();
  let url;
  try {
    url = new URL(text);
  } catch {
    throw notAllowed();
  }
  if (
    url.protocol !== 'https:' ||
    url.username !== '' ||
    url.password !== '' ||
    url.hostname !== DRIVE_HOST ||
    url.port !== '' ||
    url.hash !== '' ||
    !DRIVE_PATH.test(url.pathname)
  ) {
    throw notAllowed();
  }
  if (typeof method !== 'string' || !METHODS.has(method)) throw notAllowed();
  if (method === 'PUT' && !(resumable(url) && url.searchParams.get('upload_id'))) throw notAllowed();
  if (!Array.isArray(headers)) throw notAllowed();
  const sent = {};
  for (const pair of headers) {
    if (!Array.isArray(pair) || pair.length !== 2) throw notAllowed();
    const [name, value] = pair;
    if (typeof name !== 'string' || typeof value !== 'string') throw notAllowed();
    const key = name.toLowerCase();
    if (!REQUEST_HEADERS.has(key) || key in sent || /[\r\n\0]/.test(value)) throw notAllowed();
    if (key === 'content-range' && method !== 'PUT') throw notAllowed();
    sent[key] = value;
  }
  let payload;
  if (body === null || body === undefined) payload = undefined;
  else if (typeof body === 'string') payload = body;
  else if (body instanceof Uint8Array) payload = body;
  else throw notAllowed();
  if (payload !== undefined && (method === 'GET' || method === 'DELETE')) throw notAllowed();
  if (payload !== undefined && Buffer.byteLength(payload) > MAX_BODY) throw notAllowed();
  // The parsed URL is what was checked, so it is what gets sent.
  const start = method === 'POST' && resumable(url) && !url.searchParams.has('upload_id');
  return { url: url.origin + url.pathname + url.search, method, headers: sent, body: payload, start, session: method === 'PUT' };
}

/** Reads an answer up to MAX_BODY bytes. */
async function readBody(response, signal) {
  const declared = Number(response.headers.get('content-length'));
  if (declared > MAX_BODY) {
    await response.body?.cancel().catch(() => {});
    throw new Failure('other', 'Google Drive answer is too large');
  }
  if (!response.body) return new Uint8Array();
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > MAX_BODY) {
        await reader.cancel().catch(() => {});
        throw new Failure('other', 'Google Drive answer is too large');
      }
      chunks.push(value);
    }
  } catch (error) {
    if (error instanceof Failure) throw error;
    throwIfAborted(signal);
    throw new Failure('offline', 'Google Drive answer was cut off');
  }
  return new Uint8Array(Buffer.concat(chunks));
}

const PAGE = (title, text) =>
  `<!doctype html><html lang="ru"><head><meta charset="utf-8"><title>${title}</title></head>` +
  `<body style="font-family:sans-serif;margin:4em auto;max-width:28em"><h1>${title}</h1><p>${text}</p></body></html>`;
const PAGES = {
  done: PAGE('Готово', 'Google Drive подключён. Вкладку можно закрыть и вернуться в mael.'),
  cancelled: PAGE('Вход отменён', 'Доступ к Google Drive не выдан. Вкладку можно закрыть.'),
  failed: PAGE('Не удалось войти', 'Вернитесь в mael и попробуйте ещё раз.'),
  stale: PAGE('Ссылка устарела', 'Этот ответ не относится к текущему входу. Вернитесь в mael и попробуйте ещё раз.'),
};

function reply(res, status, page) {
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Security-Policy': "default-src 'none'",
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
    Connection: 'close',
  });
  res.end(page);
}

function sameText(a, b) {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

/**
 * The loopback listener for one sign-in. Resolves once listening with the redirect URI and
 * `answer`, which settles with the authorization code. Only a GET to / on our own host with
 * the expected state counts; it gets the one answer and the listener closes. Anything else
 * is turned away and the listener keeps waiting, so another local program cannot end the
 * sign-in. It also closes when `signal` fires or after `timeout`.
 */
function loopback(state, signal, timeout) {
  return new Promise((resolveListening, rejectListening) => {
    if (signal.aborted) return rejectListening(aborted());
    let settle;
    const answer = new Promise((resolve, reject) => {
      settle = { resolve, reject };
    });
    answer.catch(() => {});
    let done = false;
    let host = '';
    const server = http.createServer((req, res) => {
      if (done) return reply(res, 410, PAGES.stale);
      let url;
      try {
        url = new URL(req.url ?? '/', 'http://127.0.0.1');
      } catch {
        return reply(res, 400, PAGES.stale);
      }
      const one = (name) => {
        const values = url.searchParams.getAll(name);
        return values.length === 1 ? values[0] : null;
      };
      if (req.method !== 'GET' || url.pathname !== '/' || req.headers.host !== host) return reply(res, 404, PAGES.stale);
      const given = one('state');
      if (given === null || !sameText(given, state)) return reply(res, 400, PAGES.stale);
      const code = one('code');
      const error = one('error');
      if (code) {
        reply(res, 200, PAGES.done);
        finish(() => settle.resolve(code));
      } else if (error === 'access_denied') {
        reply(res, 200, PAGES.cancelled);
        finish(() => settle.reject(aborted()));
      } else {
        reply(res, 200, PAGES.failed);
        finish(() => settle.reject(new Failure('other', `Google sign-in failed (${errorCode(error)})`)));
      }
    });
    // Stopping before the listener is up also rejects the wait for it; afterwards that is a no-op.
    const onAbort = () =>
      finish(() => {
        settle.reject(aborted());
        rejectListening(aborted());
      });
    const timer = setTimeout(onAbort, timeout);
    function finish(outcome) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      // Stop accepting; the answer just written goes out on a closing connection.
      server.close();
      setImmediate(() => server.closeAllConnections());
      outcome();
    }
    server.on('error', () => {
      finish(() => settle.reject(new Failure('other', 'Could not wait for the Google answer')));
      rejectListening(new Failure('other', 'Could not wait for the Google answer'));
    });
    signal.addEventListener('abort', onAbort, { once: true });
    server.listen(0, '127.0.0.1', () => {
      if (done) return rejectListening(aborted());
      host = `127.0.0.1:${server.address().port}`;
      resolveListening({ redirectUri: `http://${host}`, answer });
    });
  });
}

/**
 * Where the account is kept between launches: encrypted with safeStorage in one file, or
 * nowhere. On Linux without a keyring safeStorage falls back to `basic_text`, a hardcoded
 * key, so then nothing is written and the account lasts for this session only.
 * https://www.electronjs.org/docs/latest/api/safe-storage
 * The selected backend names the desktop, not a keyring that answers: when the keyring
 * daemon is missing, Chromium's async encryptor still seals with its hardcoded key and marks
 * that "v10". On Linux only data a keyring ("v11") or the secret portal ("v12") sealed is written.
 * https://source.chromium.org/chromium/chromium/src/+/main:components/os_crypt/async/browser/
 */
function safeStore(safeStorage, file, platform = process.platform) {
  async function encrypted() {
    try {
      if (!(await safeStorage.isAsyncEncryptionAvailable())) return false;
      if (platform !== 'linux') return true;
      const backend = safeStorage.getSelectedStorageBackend();
      return backend !== 'basic_text' && backend !== 'unknown';
    } catch {
      return false;
    }
  }
  const sealed = (data) => platform !== 'linux' || ['v11', 'v12'].includes(data.subarray(0, 3).toString('latin1'));
  // One app instance runs at a time (requestSingleInstanceLock), so one temp name will do.
  const temp = `${file}.tmp`;
  /** Nothing of any account stays on disk; rejects when something does. */
  async function remove() {
    await fs.rm(temp, { force: true });
    await fs.rm(file, { force: true });
  }
  /**
   * Afterwards the disk holds this account or none: never an older one that would come back
   * at the next launch, nor a temp file. Rejects if the account could not be saved.
   */
  async function write(text) {
    try {
      await save(text);
    } catch (error) {
      await remove().catch(() => {});
      throw error;
    }
  }
  async function save(text) {
    const data = (await encrypted()) ? await safeStorage.encryptStringAsync(text) : null;
    if (!data || !sealed(data)) return remove();
    await fs.writeFile(temp, data, { mode: 0o600 });
    await fs.rename(temp, file);
  }
  return {
    async read() {
      let data;
      try {
        data = await fs.readFile(file);
      } catch {
        return null;
      }
      // Without a keyring now, the file stays for a launch that has one.
      if (!(await encrypted())) return null;
      try {
        const { result, shouldReEncrypt } = await safeStorage.decryptStringAsync(data);
        // The same account again: if that fails, the file it was read from still serves.
        if (shouldReEncrypt) await save(result).catch(() => fs.rm(temp, { force: true }).catch(() => {}));
        return result;
      } catch {
        return null;
      }
    },
    write,
    remove,
  };
}

/**
 * The account and its tokens.
 * options: client { clientId, clientSecret? } or null; store from safeStore(); openBrowser(url);
 * fetch, the network (Node's fetch in the app); now(), for tests.
 */
function googleAuth(options) {
  const { client, store, openBrowser } = options;
  const net = options.fetch ?? fetch;
  const now = options.now ?? Date.now;
  const closing = new AbortController();

  /** { account, refreshToken, access: { token, expires } | null, refreshing }; one object per sign-in. */
  let session = null;
  let pending = null;
  let saving = Promise.resolve();
  let loaded = null;

  function load() {
    loaded ??= store
      .read()
      .then((text) => {
        const data = text ? JSON.parse(text) : null;
        const account = data?.account;
        if (account && typeof account.id === 'string' && typeof account.email === 'string') {
          session = {
            account: { id: account.id, email: account.email },
            refreshToken: typeof data.refreshToken === 'string' ? data.refreshToken : null,
            access: null,
            refreshing: null,
          };
        }
      })
      .catch(() => {});
    return loaded;
  }

  /**
   * Writes go one after another, so the last state wins on disk. Rejects when the disk does;
   * a failed save only means the account lasts for this session, so most callers ignore it.
   */
  function persist(value) {
    const text = value && JSON.stringify({ version: 1, account: value.account, refreshToken: value.refreshToken });
    saving = saving.catch(() => {}).then(() => (text ? store.write(text) : store.remove()));
    return saving;
  }
  const ignore = () => {};

  /** POSTs a form to Google's OAuth endpoints. Network trouble is 'offline'. */
  async function post(url, fields, signal) {
    const timeout = AbortSignal.any([closing.signal, AbortSignal.timeout(TOKEN_TIMEOUT), ...(signal ? [signal] : [])]);
    let response;
    let body;
    try {
      response = await net(url, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: form(fields),
        redirect: 'error',
        signal: timeout,
      });
      body = await response.json().catch(() => ({}));
    } catch {
      throwIfAborted(signal);
      throwIfAborted(closing.signal);
      throw new Failure('offline', 'Google sign-in is unreachable');
    }
    return { response, body: body && typeof body === 'object' ? body : {} };
  }

  function tokenFailure(response, body) {
    if (response.status === 429 || response.status >= 500) {
      return new Failure('rate', `Google sign-in answered ${response.status}`, retryAfterSeconds(response.headers.get('retry-after')));
    }
    return new Failure('other', `Google sign-in answered ${response.status} (${errorCode(body.error)})`);
  }

  async function refresh(current) {
    const { response, body } = await post(TOKEN_URL, {
      client_id: client.clientId,
      client_secret: client.clientSecret,
      grant_type: 'refresh_token',
      refresh_token: current.refreshToken,
    });
    if (!response.ok) {
      // Expired, revoked, or the account is gone: only signing in again helps.
      if (body.error === 'invalid_grant') {
        if (session === current) {
          current.refreshToken = null;
          current.access = null;
          await persist(current).catch(ignore);
        }
        throw new Failure('auth', 'Google access expired or was revoked');
      }
      throw tokenFailure(response, body);
    }
    if (typeof body.access_token !== 'string' || !body.access_token) throw new Failure('other', 'Google sign-in returned no token');
    const access = { token: body.access_token, expires: now() + Math.max(0, Number(body.expires_in) || 0) * 1000 };
    if (session === current) {
      current.access = access;
      if (typeof body.refresh_token === 'string' && body.refresh_token && body.refresh_token !== current.refreshToken) {
        current.refreshToken = body.refresh_token;
        await persist(current).catch(ignore);
      }
    }
    return access.token;
  }

  /**
   * A valid access token for `owner`, the session a request began in. Callers share one
   * refresh; each can stop waiting on its own signal. Once the user signs out or connects
   * another account, the old session's requests get 'auth' and never another account's token.
   */
  async function accessToken(owner, signal) {
    throwIfAborted(signal);
    if (!owner || session !== owner) throw new Failure('auth', 'Not signed in to this Google account');
    if (owner.access && owner.access.expires - EXPIRY_MARGIN > now()) return owner.access.token;
    if (!owner.refreshToken || !client) throw new Failure('auth', 'Google access expired or was revoked');
    owner.refreshing ??= refresh(owner).finally(() => {
      owner.refreshing = null;
    });
    const token = await untilAborted(owner.refreshing, signal);
    if (session !== owner) throw new Failure('auth', 'Not signed in to this Google account');
    return token;
  }

  async function about(token, signal) {
    let response;
    let body;
    try {
      response = await net(ABOUT_URL, { headers: { authorization: `Bearer ${token}` }, redirect: 'manual', signal });
      body = response.ok ? await response.json() : null;
    } catch {
      throwIfAborted(signal);
      throw new Failure('offline', 'Google Drive is unreachable');
    }
    if (response.status === 401 || response.status === 403) throw new Failure('auth', `Google Drive answered ${response.status}`);
    if (!response.ok) throw new Failure(response.status >= 500 ? 'rate' : 'other', `Google Drive answered ${response.status}`);
    const user = body?.user;
    if (typeof user?.permissionId !== 'string' || !user.permissionId || typeof user.emailAddress !== 'string') {
      throw new Failure('other', 'Google Drive returned no account');
    }
    return { id: user.permissionId, email: user.emailAddress };
  }

  async function signIn(signal) {
    if (!client) throw new Failure('other', 'Google sign-in is not configured for this build');
    await load();
    // A newer sign-in replaces one still waiting, and its listener closes.
    pending?.abort();
    const attempt = new AbortController();
    pending = attempt;
    const stop = AbortSignal.any([attempt.signal, closing.signal, ...(signal ? [signal] : [])]);
    try {
      const verifier = base64url(crypto.randomBytes(48));
      const state = base64url(crypto.randomBytes(32));
      const challenge = base64url(crypto.createHash('sha256').update(verifier).digest());
      const { redirectUri, answer } = await loopback(state, stop, options.timeout ?? SIGN_IN_TIMEOUT);
      const url = new URL(AUTH_URL);
      url.search = form({
        client_id: client.clientId,
        redirect_uri: redirectUri,
        response_type: 'code',
        scope: DRIVE_SCOPE,
        code_challenge: challenge,
        code_challenge_method: 'S256',
        state,
      });
      try {
        await openBrowser(url.toString());
      } catch {
        attempt.abort();
        throw new Failure('other', 'Could not open the browser');
      }
      const code = await answer;
      const { response, body } = await post(
        TOKEN_URL,
        {
          client_id: client.clientId,
          client_secret: client.clientSecret,
          code,
          code_verifier: verifier,
          grant_type: 'authorization_code',
          redirect_uri: redirectUri,
        },
        stop,
      );
      if (!response.ok) throw tokenFailure(response, body);
      if (typeof body.access_token !== 'string' || !body.access_token) throw new Failure('other', 'Google sign-in returned no token');
      // With granular consent the user may untick Drive; the scope list says what was granted.
      const granted = typeof body.scope === 'string' ? body.scope.split(' ') : [];
      if (!granted.includes(DRIVE_SCOPE)) throw new Failure('auth', 'Google Drive access was not granted');
      const account = await about(body.access_token, stop);
      throwIfAborted(stop);
      session = {
        account,
        // Google always returns one to installed apps; without it access lasts an hour.
        refreshToken: typeof body.refresh_token === 'string' && body.refresh_token ? body.refresh_token : null,
        access: { token: body.access_token, expires: now() + Math.max(0, Number(body.expires_in) || 0) * 1000 },
        refreshing: null,
      };
      await persist(session).catch(ignore);
      return account;
    } catch (error) {
      // Tokens of an attempt that did not finish are only dropped, never revoked: see signOut.
      if (error instanceof Failure && error.kind !== 'abort') throw error;
      throwIfAborted(stop);
      throw error instanceof Failure ? error : new Failure('other', 'Google sign-in failed');
    } finally {
      if (pending === attempt) pending = null;
      attempt.abort();
    }
  }

  /**
   * Forgets the account here, never revoking: Google revokes for the whole project, which
   * would cut off the user's other devices too.
   * https://developers.google.com/identity/protocols/oauth2/native-app#tokenrevoke
   * If the saved account cannot be deleted its refresh token is still on disk, so this rejects.
   */
  async function signOut() {
    await load();
    pending?.abort();
    session = null;
    await persist(null).catch(() => {
      throw new Failure('other', 'Could not forget the Google account on this device');
    });
  }

  /** Sends one checked request to Drive with the user's token, without following redirects. */
  async function drive(request, signal) {
    const checked = driveRequest(request);
    const stop = signal ? AbortSignal.any([signal, closing.signal]) : closing.signal;
    await load();
    const owner = session;
    for (let attempt = 0; ; attempt++) {
      const token = await accessToken(owner, stop);
      let response;
      try {
        response = await net(checked.url, {
          method: checked.method,
          headers: { ...checked.headers, authorization: `Bearer ${token}` },
          body: checked.body,
          redirect: 'manual',
          signal: stop,
        });
      } catch {
        throwIfAborted(stop);
        throw new Failure('offline', 'Google Drive is unreachable');
      }
      // Google may revoke a token before it expires: renew once and try again.
      if (response.status === 401 && attempt === 0) {
        await response.body?.cancel().catch(() => {});
        if (owner.access?.token === token) owner.access = null;
        continue;
      }
      const headers = [];
      const names = checked.start && response.ok ? [...ANSWER_HEADERS, 'location']
        : checked.session && response.status === 308 ? [...ANSWER_HEADERS, 'range'] : ANSWER_HEADERS;
      for (const name of names) {
        const value = response.headers.get(name);
        if (value !== null) headers.push([name, value]);
      }
      const body = await readBody(response, stop);
      throwIfAborted(stop);
      return { status: response.status, headers, body };
    }
  }

  return {
    available: !!client,
    async account() {
      await load();
      return session ? { ...session.account } : null;
    },
    signIn,
    signOut,
    fetch: drive,
    /** On quit: closes a waiting listener and stops every request. */
    close() {
      closing.abort();
      pending?.abort();
    },
  };
}

/** True for IPC from the app's own top frame at listy://app in the given window's contents. */
function fromAppFrame(event, contents) {
  const frame = event?.senderFrame;
  return !!contents && event.sender === contents && !!frame && frame.parent === null && frame.origin === APP_ORIGIN;
}

const CHANNELS = {
  account: 'google:account',
  signIn: 'google:sign-in',
  signOut: 'google:sign-out',
  fetch: 'google:fetch',
  abort: 'google:abort',
};

/**
 * Answers the preload bridge. Every answer is { value } or { error: { kind, message, retryAfter? } },
 * since Electron keeps only the message of a thrown error. `trusted(event)` decides who is heard.
 */
function serveIpc(ipcMain, auth, trusted) {
  const running = new Map();
  const watched = new WeakSet();
  const key = (event, id) => `${event.sender.id}:${id}`;

  async function answer(work) {
    try {
      return { value: await work() };
    } catch (error) {
      if (error instanceof Failure) {
        const out = { kind: error.kind, message: error.message };
        if (error.retryAfter !== undefined) out.retryAfter = error.retryAfter;
        return { error: out };
      }
      return { error: { kind: 'other', message: 'Google request failed' } };
    }
  }

  /**
   * Calls of a page stop with it: when its window closes, its renderer dies, or another
   * document replaces it. `did-navigate` fires once a main-frame navigation has committed,
   * before the new document runs; a navigation that will-navigate cancels never gets there.
   * https://www.electronjs.org/docs/latest/api/web-contents#event-did-navigate
   * The next page counts ids from 1 again, so they are freed at once.
   */
  function watch(sender) {
    if (watched.has(sender)) return;
    watched.add(sender);
    const prefix = `${sender.id}:`;
    const stopAll = () => {
      for (const [name, c] of running) {
        if (name.startsWith(prefix)) {
          c.abort();
          running.delete(name);
        }
      }
    };
    sender.on('did-navigate', stopAll);
    sender.on('render-process-gone', stopAll);
    sender.once('destroyed', stopAll);
  }

  function cancellable(event, id, work) {
    if (!Number.isSafeInteger(id) || id < 0) return answer(() => Promise.reject(notAllowed()));
    const k = key(event, id);
    if (running.has(k)) return answer(() => Promise.reject(notAllowed()));
    const controller = new AbortController();
    running.set(k, controller);
    watch(event.sender);
    return answer(() => work(controller.signal)).finally(() => {
      if (running.get(k) === controller) running.delete(k);
    });
  }

  const refused = { error: { kind: 'other', message: 'Not allowed' } };
  const handle = (channel, run) =>
    ipcMain.handle(channel, (event, ...args) => (trusted(event) ? run(event, ...args) : refused));

  handle(CHANNELS.account, () => answer(() => auth.account()));
  handle(CHANNELS.signIn, (event, id) => cancellable(event, id, (signal) => auth.signIn(signal)));
  handle(CHANNELS.signOut, () => answer(() => auth.signOut().then(() => null)));
  handle(CHANNELS.fetch, (event, id, request) => cancellable(event, id, (signal) => auth.fetch(request, signal)));
  ipcMain.on(CHANNELS.abort, (event, id) => {
    if (trusted(event)) running.get(key(event, id))?.abort();
  });
}

module.exports = { googleAuth, safeStore, serveIpc, fromAppFrame, driveRequest, CHANNELS, MAX_BODY, DRIVE_SCOPE };
