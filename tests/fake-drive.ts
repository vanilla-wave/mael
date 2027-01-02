// A Drive REST v3 server for tests, following the documented behaviour:
// https://developers.google.com/workspace/drive/api/reference/rest/v3
// Where the documentation is silent the fake picks the stricter choice, and says so.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { AuthorizedFetch } from '../src/sync/provider';

const FOLDER_MIME = 'application/vnd.google-apps.folder';
const ORIGIN = 'https://www.googleapis.com';

export type FakeFile = {
  id: string;
  name: string;
  mimeType: string;
  parents: string[];
  appProperties: Record<string, string>;
  /** Trashed explicitly; children of a trashed folder are trashed implicitly. */
  explicitlyTrashed: boolean;
  owner: string;
  /** drive.file: the app sees only files it created or was given. */
  app: boolean;
  data: Uint8Array;
  created: number;
};

type Request = { method: string; path: string; query: URLSearchParams; /** Bytes of its body. */ length: number };
type Reply = { status: number; body?: unknown; headers?: Record<string, string> };
type Rule = {
  match: (r: Request) => boolean;
  action: 'fail' | 'lose' | 'stall' | 'after' | 'cut';
  reply?: Reply;
  run?: () => void;
  keep?: number;
};

/**
 * A resumable upload session, as the upload guide describes it:
 * https://developers.google.com/workspace/drive/api/guides/manage-uploads#resumable
 */
type Session = {
  metadata: Record<string, unknown>;
  /** X-Upload-Content-Length of the start, if it was sent. */
  total: number | null;
  /** The fields of the start: kept only if `keepSessionFields`, see there. */
  fields: string | null;
  received: Uint8Array;
  /** The file, once every byte arrived. */
  file: string | null;
  /** Expired or ended: every later request gets this status. */
  ended: 404 | 410 | null;
};

const CHUNK = 256 * 1024;

function error(status: number, reason: string, message: string, extra: Record<string, string> = {}): Reply {
  // The documented error body: error.errors[] with domain, reason and message, plus code and message.
  return { status, body: { error: { errors: [{ domain: 'global', reason, message, ...extra }], code: status, message } } };
}

const notFound = (id: string) => error(404, 'notFound', `File not found: ${id}.`, { locationType: 'parameter', location: 'fileId' });

type FieldTree = Map<string, FieldTree | null>;

/** Parses a `fields` selector like "nextPageToken,files(id,name)". */
function parseFields(text: string): FieldTree {
  const tree: FieldTree = new Map();
  let i = 0;
  function level(into: FieldTree) {
    while (i < text.length) {
      let name = '';
      while (i < text.length && !',()'.includes(text[i])) name += text[i++];
      name = name.trim();
      if (text[i] === '(') {
        i++;
        const sub: FieldTree = new Map();
        level(sub);
        into.set(name, sub);
      } else if (name) into.set(name, null);
      if (text[i] === ',') i++;
      else if (text[i] === ')') {
        i++;
        return;
      }
    }
  }
  level(tree);
  return tree;
}

function project(value: unknown, tree: FieldTree | null): unknown {
  if (tree === null || value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((v) => project(v, tree));
  if (tree.has('*')) return value;
  const out: Record<string, unknown> = {};
  for (const [key, sub] of tree) {
    const v = (value as Record<string, unknown>)[key];
    if (v !== undefined) out[key] = project(v, sub);
  }
  return out;
}

const DEFAULT_FILE = 'kind,id,name,mimeType';

export class FakeDrive {
  token = 'token-1';
  files = new Map<string, FakeFile>();
  /** Change log: one entry per write, newest last. Positions start at 1. */
  log: string[] = [];
  /** Every request served, in order. */
  requests: Request[] = [];
  private rules: Rule[] = [];
  private created = 0;
  /** The account about.get reports. */
  user = { permissionId: '04812345678901234567', emailAddress: 'reader@example.com' };
  private server: Server | null = null;
  /** Upload sessions by upload_id. */
  sessions = new Map<string, Session>();
  /**
   * Whether the query of a session's start (fields) applies to its last answer. Not documented: by
   * default the fake drops it, and the last answer has only the default fields.
   */
  keepSessionFields = false;
  /** The PUTs to sessions, with their Content-Range. */
  puts: Array<{ range?: string }> = [];
  /** Runs after every request, answered or not. */
  afterEach: (() => void) | null = null;
  /** Where the server listens, standing in for https://www.googleapis.com. */
  origin = '';

  /** The fetch a sign-in layer would hand to the provider: real HTTP, token added here. */
  fetch: AuthorizedFetch = (url, init) => this.fetchAs(this.token)(url, init);

  /** A fetch holding one token, as a sign-in layer would until it refreshes. */
  fetchAs(token: string): AuthorizedFetch {
    return (url, init) => {
      if (!url.startsWith(ORIGIN + '/')) throw new Error('Unexpected URL origin');
      const headers = new Headers(init?.headers);
      headers.set('Authorization', 'Bearer ' + token);
      return fetch(this.origin + url.slice(ORIGIN.length), { ...init, headers });
    };
  }

  async start(): Promise<this> {
    this.server = createServer((req, res) => void this.handle(req, res));
    await new Promise<void>((resolve) => this.server!.listen(0, '127.0.0.1', resolve));
    this.origin = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    return this;
  }

  async stop(): Promise<void> {
    this.server?.closeAllConnections();
    await new Promise<void>((resolve) => this.server?.close(() => resolve()) ?? resolve());
  }

  // ---- What the test controls: injected faults ----

  /** The next matching request gets this answer instead. */
  fail(match: (r: Request) => boolean, reply: Reply) {
    this.rules.push({ match, action: 'fail', reply });
  }
  /** The next matching request is carried out, then the connection drops before any answer. */
  lose(match: (r: Request) => boolean) {
    this.rules.push({ match, action: 'lose' });
  }
  /** The next matching request never gets an answer. Resolves once it arrived, its body read whole. */
  stall(match: (r: Request) => boolean): Promise<void> {
    return new Promise((run) => this.rules.push({ match, action: 'stall', run }));
  }
  /** Forgets the faults no request met yet. A stall among them is an error: its test waited for nothing. */
  clearRules() {
    const stalls = this.rules.filter((r) => r.action === 'stall').length;
    this.rules.length = 0;
    if (stalls) throw new Error(`${stalls} stall(s) no request met`);
  }
  /**
   * The next matching request's connection breaks after `keep` bytes of its body: the server acts on
   * those, as on a body that ended there, and no answer arrives.
   */
  cut(match: (r: Request) => boolean, keep: number) {
    this.rules.push({ match, action: 'cut', keep });
  }
  /** Ends every open session: 404 as after a week without use (documented), or 410. */
  endSessions(status: 404 | 410 = 404) {
    for (const session of this.sessions.values()) if (!session.file) session.ended = status;
  }
  /** Runs `run` right after the next matching request was answered. */
  after(match: (r: Request) => boolean, run: () => void) {
    this.rules.push({ match, action: 'after', run });
  }

  // ---- What the user or another app does in Drive ----

  /** Adds a file directly, as another device of this app or the Drive UI would. */
  add(file: Partial<FakeFile> & { name: string }): FakeFile {
    const id = file.id ?? this.newId();
    const full: FakeFile = {
      mimeType: 'application/octet-stream',
      parents: [],
      appProperties: {},
      explicitlyTrashed: false,
      owner: 'me',
      app: true,
      data: new Uint8Array(),
      ...file,
      id,
      created: ++this.created,
    };
    this.files.set(id, full);
    this.touch(id);
    return full;
  }
  update(id: string, change: Partial<Pick<FakeFile, 'name' | 'parents' | 'explicitlyTrashed' | 'app'>>) {
    Object.assign(this.files.get(id)!, change);
    this.touch(id);
  }
  /**
   * Permanent delete, as from the Drive UI: descendants owned by the user go too. `linger`: search
   * goes on listing the file for a while, as an index that has not caught up would; nothing else
   * finds it. Drive does not promise search results are current; the fake takes the stricter choice.
   */
  destroy(id: string, options: { linger?: boolean } = {}) {
    for (const child of [...this.files.values()]) if (child.parents.includes(id) && child.owner === 'me') this.destroy(child.id);
    const file = this.files.get(id);
    if (options.linger && file) this.lingering.set(id, file);
    this.files.delete(id);
    this.touch(id);
  }
  /** Deleted files search still lists. */
  lingering = new Map<string, FakeFile>();
  /** Files of the given app property value. */
  tagged(value: string): FakeFile[] {
    return [...this.files.values()].filter((f) => f.appProperties.mael === value);
  }

  // ---- Model ----

  private newId(): string {
    let id = '';
    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    for (let i = 0; i < 33; i++) id += chars[Math.floor(Math.random() * chars.length)];
    return id;
  }

  /** Files the app could see at some point; only they ever appear in its change feed. */
  private seen = new Set<string>();

  private touch(id: string) {
    if (this.visible(this.files.get(id))) this.seen.add(id);
    if (this.seen.has(id)) this.log.push(id);
  }

  trashed(file: FakeFile, depth = 0): boolean {
    if (file.explicitlyTrashed) return true;
    if (depth > 100) return false;
    return file.parents.some((p) => {
      const parent = this.files.get(p);
      return parent ? this.trashed(parent, depth + 1) : false;
    });
  }

  /** What the user, through this app, can see. */
  private visible(file: FakeFile | undefined): file is FakeFile {
    return !!file && file.app;
  }

  private resource(file: FakeFile) {
    return {
      kind: 'drive#file',
      id: file.id,
      name: file.name,
      mimeType: file.mimeType,
      parents: file.parents,
      appProperties: file.appProperties,
      trashed: this.trashed(file),
      explicitlyTrashed: file.explicitlyTrashed,
      ownedByMe: file.owner === 'me',
      owners: [{ me: file.owner === 'me', kind: 'drive#user' }],
      createdTime: new Date(Date.UTC(2026, 0, 1, 0, 0, file.created)).toISOString(),
      // size is an int64 string; folders have none.
      ...(file.mimeType === FOLDER_MIME ? {} : { size: String(file.data.length) }),
    };
  }

  // ---- HTTP ----

  private async handle(req: IncomingMessage, res: ServerResponse) {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks);
    const url = new URL(req.url ?? '/', 'http://fake');
    const request: Request = { method: req.method ?? 'GET', path: url.pathname, query: url.searchParams, length: body.length };
    this.requests.push(request);
    if (request.method === 'PUT') this.puts.push({ range: req.headers['content-range'] });
    try {
      await this.respond(req, res, request, body);
    } finally {
      this.afterEach?.();
    }
  }

  private async respond(req: IncomingMessage, res: ServerResponse, request: Request, received: Buffer) {
    let body = received;
    const url = new URL(req.url ?? '/', 'http://fake');

    const index = this.rules.findIndex((r) => r.match(request));
    const rule = index >= 0 ? this.rules.splice(index, 1)[0] : null;
    if (rule?.action === 'stall') return rule.run!();
    // Cut short: the connection broke before the whole body arrived. A cut after it is a lost answer.
    const short = rule?.action === 'cut' && rule.keep! < body.length;
    if (short) body = body.subarray(0, rule.keep);
    let reply: Reply;
    if (rule?.action === 'fail') reply = rule.reply!;
    else if (req.headers.authorization !== 'Bearer ' + this.token) {
      reply = error(401, 'authError', 'Invalid Credentials', { locationType: 'header', location: 'Authorization' });
    } else reply = this.route(request, req.headers, body, short);
    // The guide asks to start a new session after any 4xx during an upload; the fake ends it there.
    if (request.method === 'PUT' && reply.status >= 400 && reply.status < 500) {
      const session = this.sessions.get(url.searchParams.get('upload_id') ?? '');
      if (session && !session.file && !session.ended) session.ended = 404;
    }
    if (rule?.action === 'lose' || rule?.action === 'cut') {
      res.socket?.destroy();
      return;
    }
    const headers: Record<string, string> = { ...reply.headers };
    let payload: Buffer | string = '';
    if (reply.body instanceof Uint8Array) {
      headers['Content-Type'] = 'application/octet-stream';
      payload = Buffer.from(reply.body);
    } else if (reply.body !== undefined) {
      headers['Content-Type'] = 'application/json; charset=UTF-8';
      payload = JSON.stringify(reply.body);
    }
    res.writeHead(reply.status, headers);
    res.end(payload);
    if (rule?.action === 'after') rule.run!();
  }

  private route(r: Request, headers: IncomingMessage['headers'], body: Buffer, cut = false): Reply {
    const { method, path, query } = r;
    const contentType = headers['content-type'] ?? '';
    // Android's networking refuses to send a body without a type; the fake refuses to take one.
    if (body.length && !contentType) return error(400, 'badRequest', 'A body without Content-Type');
    const fields = query.get('fields');
    const one = (file: FakeFile) => ({ status: 200, body: project(this.resource(file), parseFields(fields ?? DEFAULT_FILE)) });
    let m: RegExpMatchArray | null;

    if (method === 'GET' && path === '/drive/v3/changes/startPageToken') {
      return { status: 200, body: { kind: 'drive#startPageToken', startPageToken: String(this.log.length + 1) } };
    }
    if (method === 'GET' && path === '/drive/v3/about') {
      // about.get answers only the fields asked for, and asking is required.
      if (!fields) return error(400, 'required', "The 'fields' parameter is required for this method.");
      const about = { kind: 'drive#about', user: { kind: 'drive#user', displayName: 'Reader', me: true, ...this.user } };
      return { status: 200, body: project(about, parseFields(fields)) };
    }
    if (method === 'GET' && path === '/drive/v3/changes') return this.changes(query);
    if (method === 'GET' && path === '/drive/v3/files') return this.list(query);
    if (method === 'POST' && path === '/drive/v3/files') {
      if (!contentType.startsWith('application/json')) return error(400, 'badRequest', 'Bad Request');
      return this.create(JSON.parse(body.toString('utf8')), new Uint8Array(), one);
    }
    if (method === 'POST' && path === '/upload/drive/v3/files' && query.get('uploadType') === 'resumable') {
      return this.startSession(query, headers, contentType, body);
    }
    if (method === 'PUT' && path === '/upload/drive/v3/files' && query.get('uploadType') === 'resumable') {
      return this.continueSession(query, headers, body, fields, cut);
    }
    if (method === 'POST' && path === '/upload/drive/v3/files') {
      if (query.get('uploadType') !== 'multipart') return error(400, 'badRequest', 'Bad Request');
      const parts = this.multipart(contentType, body);
      if (!parts) return error(400, 'badRequest', 'Malformed multipart body');
      // The guide names multipart for "5 MB or less"; the fake takes the smaller reading.
      if (parts.data.length > 5_000_000) return error(413, 'uploadTooLarge', 'Use a resumable upload');
      return this.create(parts.metadata, parts.data, one);
    }
    if ((m = path.match(/^\/drive\/v3\/files\/([^/]+)$/))) {
      const id = decodeURIComponent(m[1]);
      const file = this.files.get(id);
      if (!this.visible(file)) return notFound(id);
      if (method === 'GET') {
        if (query.get('alt') === 'media') {
          if (file.mimeType === FOLDER_MIME) return error(403, 'fileNotDownloadable', 'Only files with binary content can be downloaded.');
          return { status: 200, body: file.data };
        }
        return one(file);
      }
      if (method === 'DELETE') {
        if (file.owner !== 'me') return error(403, 'insufficientFilePermissions', `The user does not have sufficient permissions for file ${id}.`);
        this.destroy(id);
        return { status: 204 };
      }
    }
    return error(404, 'notFound', 'Not Found');
  }

  private multipart(contentType: string, body: Buffer): { metadata: Record<string, unknown>; data: Uint8Array } | null {
    const boundary = /^multipart\/related;\s*boundary=([^;]+)$/.exec(contentType)?.[1];
    if (!boundary) return null;
    const delimiter = Buffer.from('--' + boundary);
    const first = body.indexOf(delimiter);
    if (first !== 0) return null;
    const second = body.indexOf(Buffer.from('\r\n--' + boundary + '\r\n'), first);
    const end = body.lastIndexOf(Buffer.from('\r\n--' + boundary + '--'));
    if (second < 0 || end < second) return null;
    const part = (from: number, to: number) => {
      const split = body.indexOf('\r\n\r\n', from);
      if (split < 0 || split > to) return null;
      return { head: body.subarray(from, split).toString('utf8'), content: body.subarray(split + 4, to) };
    };
    const meta = part(delimiter.length + 2, second);
    const media = part(second + delimiter.length + 4, end);
    if (!meta || !media) return null;
    if (!/content-type: application\/json/i.test(meta.head) || !/content-type:/i.test(media.head)) return null;
    return { metadata: JSON.parse(meta.content.toString('utf8')), data: new Uint8Array(media.content) };
  }

  /** Why metadata for a new file is refused, or null. */
  private refuse(metadata: Record<string, unknown>): Reply | null {
    // The provider lets Drive assign ids; one it chose itself would be a mistake here.
    if (metadata.id !== undefined) return error(400, 'invalid', 'The provided file ID is not usable.');
    const parents = (metadata.parents as string[] | undefined) ?? [];
    if (parents.length > 1) return error(400, 'badRequest', 'A file can have only one parent.');
    for (const parent of parents) {
      const p = this.files.get(parent);
      if (!this.visible(p) || p.mimeType !== FOLDER_MIME) return notFound(parent);
    }
    return null;
  }

  /** The start: metadata only; 200, an empty body and the session address in Location. */
  private startSession(query: URLSearchParams, headers: IncomingMessage['headers'], contentType: string, body: Buffer): Reply {
    if (!contentType.startsWith('application/json')) return error(400, 'badRequest', 'Bad Request');
    let metadata: Record<string, unknown>;
    try {
      metadata = JSON.parse(body.toString('utf8')) as Record<string, unknown>;
    } catch {
      return error(400, 'badRequest', 'Bad Request');
    }
    const refused = this.refuse(metadata);
    if (refused) return refused;
    const declared = headers['x-upload-content-length'];
    if (declared !== undefined && !/^\d+$/.test(String(declared))) return error(400, 'badRequest', 'Bad Request');
    const id = this.newId();
    this.sessions.set(id, {
      metadata,
      total: declared === undefined ? null : Number(declared),
      fields: query.get('fields'),
      received: new Uint8Array(),
      file: null,
      ended: null,
    });
    return { status: 200, headers: { Location: `${ORIGIN}/upload/drive/v3/files?uploadType=resumable&upload_id=${id}` } };
  }

  /**
   * A PUT to the session: the whole file without Content-Range, a piece with `bytes a-b/total`, or the
   * state with `bytes *\/total` and no body. 308 while bytes are missing, with Range once some arrived.
   * Where the guide is silent the fake refuses (400): a body without Content-Range after bytes arrived,
   * a piece that does not start where the last ended, a declared total that changes.
   */
  private continueSession(query: URLSearchParams, headers: IncomingMessage['headers'], sent: Buffer, fields: string | null, cut: boolean): Reply {
    // A body cut off: Drive keeps what arrived, here only whole 256 KB pieces of it, and the client
    // learns how much from the Range of the next 308.
    const keep = (from: number) => (cut ? Math.max(0, Math.floor((from + sent.length) / CHUNK) * CHUNK - from) : sent.length);
    let body = sent;
    const session = this.sessions.get(query.get('upload_id') ?? '');
    if (!session) return error(404, 'notFound', 'Not Found');
    if (session.ended) return error(session.ended, session.ended === 404 ? 'notFound' : 'gone', 'Upload session ended');
    const answer = (file: FakeFile) => ({
      status: 200,
      body: project(this.resource(file), parseFields((this.keepSessionFields ? session.fields : null) ?? fields ?? DEFAULT_FILE)),
    });
    if (session.file) {
      const file = this.files.get(session.file);
      return file ? answer(file) : notFound(session.file);
    }
    const incomplete = (): Reply => ({
      status: 308,
      headers: session.received.length ? { Range: `bytes=0-${session.received.length - 1}` } : {},
    });
    const range = headers['content-range'];
    let total = session.total;
    let from = 0;
    if (range === undefined) {
      if (session.received.length) return error(400, 'badRequest', 'Bad Request');
    } else {
      const status = /^bytes \*\/(\d+|\*)$/.exec(range);
      const piece = /^bytes (\d+)-(\d+)\/(\d+|\*)$/.exec(range);
      const declared = (status ?? piece)?.at(-1);
      if (!declared) return error(400, 'badRequest', 'Bad Request');
      if (declared !== '*') {
        if (total !== null && total !== Number(declared)) return error(400, 'badRequest', 'Bad Request');
        total = Number(declared);
      }
      if (status) return body.length ? error(400, 'badRequest', 'Bad Request') : incomplete();
      from = Number(piece![1]);
      const to = Number(piece![2]);
      if (from !== session.received.length || (!cut && to - from + 1 !== body.length)) return error(400, 'badRequest', 'Bad Request');
      // Pieces are multiples of 256 KB, except the one that completes the upload.
      if (!cut && (total === null || to + 1 !== total) && body.length % CHUNK !== 0) return error(400, 'badRequest', 'Bad Request');
    }
    body = body.subarray(0, keep(from));
    const received = new Uint8Array(from + body.length);
    received.set(session.received.subarray(0, from), 0);
    received.set(body, from);
    // Without a declared total, a body without Content-Range is the whole file.
    const whole = total ?? (range === undefined ? received.length : null);
    if (whole !== null && received.length > whole) return error(400, 'badRequest', 'Bad Request');
    session.received = received;
    session.total = total;
    if (whole === null || received.length < whole) return incomplete();
    // The file is made only now: a folder deleted since the start refuses it.
    return this.create(session.metadata, received, (file) => {
      session.file = file.id;
      return answer(file);
    });
  }

  private create(metadata: Record<string, unknown>, data: Uint8Array, one: (f: FakeFile) => Reply): Reply {
    const refused = this.refuse(metadata);
    if (refused) return refused;
    const file = this.add({
      id: this.newId(),
      name: (metadata.name as string | undefined) ?? 'Untitled',
      mimeType: (metadata.mimeType as string | undefined) ?? 'application/octet-stream',
      parents: (metadata.parents as string[] | undefined) ?? [],
      appProperties: (metadata.appProperties as Record<string, string> | undefined) ?? {},
      data,
    });
    return one(file);
  }

  private list(query: URLSearchParams): Reply {
    const q = query.get('q') ?? '';
    const tests: Array<(f: FakeFile) => boolean> = [];
    let rest = q.trim();
    const clauses: Array<[RegExp, (m: RegExpMatchArray) => (f: FakeFile) => boolean]> = [
      [/^appProperties has \{ key='([^']*)' and value='([^']*)' \}/, (m) => (f) => f.appProperties[m[1]] === m[2]],
      [/^trashed = (true|false)/, (m) => (f) => this.trashed(f) === (m[1] === 'true')],
      [/^mimeType = '([^']*)'/, (m) => (f) => f.mimeType === m[1]],
      [/^'me' in owners/, () => (f) => f.owner === 'me'],
      [/^'([^']*)' in parents/, (m) => (f) => f.parents.includes(m[1])],
    ];
    while (rest) {
      const clause = clauses.find(([re]) => re.test(rest));
      if (!clause) return error(400, 'invalid', 'Invalid Value', { locationType: 'parameter', location: 'q' });
      const m = rest.match(clause[0])!;
      tests.push(clause[1](m));
      rest = rest.slice(m[0].length).replace(/^ and /, '').trim();
    }
    // The provider sends no orderBy; the documented order is then arbitrary: the fake returns newest first.
    if (query.get('orderBy') !== null) return error(400, 'invalid', 'Invalid Value', { locationType: 'parameter', location: 'orderBy' });
    const sorted = [...this.files.values(), ...this.lingering.values()]
      .filter((f) => this.visible(f) && tests.every((t) => t(f)))
      .sort((a, b) => b.created - a.created);
    const pageSize = Math.min(1000, Number(query.get('pageSize') ?? 100));
    let from = 0;
    const token = query.get('pageToken');
    if (token !== null) {
      // Drive does not promise stable pages when files come and go between them. The fake
      // takes the stricter choice: tokens are offsets, so a removal shifts later files back.
      const offset = /^offset:(\d+)$/.exec(token);
      if (!offset) return error(400, 'invalid', 'Invalid Value', { locationType: 'parameter', location: 'pageToken' });
      from = Number(offset[1]);
    }
    const page = sorted.slice(from, from + pageSize);
    const result: Record<string, unknown> = { kind: 'drive#fileList', incompleteSearch: false, files: page.map((f) => this.resource(f)) };
    if (from + pageSize < sorted.length) result.nextPageToken = 'offset:' + (from + pageSize);
    return { status: 200, body: project(result, parseFields(query.get('fields') ?? `kind,incompleteSearch,nextPageToken,files(${DEFAULT_FILE})`)) };
  }

  private changes(query: URLSearchParams): Reply {
    const token = query.get('pageToken') ?? '';
    const start = /^\d+$/.test(token) ? Number(token) : NaN;
    // Undocumented: how Drive rejects a bad token. Google APIs answer 400 on the parameter.
    if (!(start >= 1 && start <= this.log.length + 1)) {
      return error(400, 'invalid', 'Invalid Value', { locationType: 'parameter', location: 'pageToken' });
    }
    const pageSize = Math.min(1000, Number(query.get('pageSize') ?? 100));
    const includeRemoved = query.get('includeRemoved') === 'true';
    // Each file appears once, at its latest change, with its current state.
    const latest = new Map<string, number>();
    for (let position = start; position <= this.log.length; position++) latest.set(this.log[position - 1], position);
    const entries = [...latest].sort((a, b) => a[1] - b[1]);
    const changes: unknown[] = [];
    let next = this.log.length + 1;
    let more = false;
    for (const [id, position] of entries) {
      const file = this.files.get(id);
      // The time of the change on Drive's own clock: a second a change, never before the file was made.
      const time = new Date(Date.UTC(2026, 0, 1, 0, 0, position)).toISOString();
      const change = this.visible(file)
        ? { kind: 'drive#change', changeType: 'file', fileId: id, removed: false, time, file: this.resource(file) }
        : includeRemoved
          ? { kind: 'drive#change', changeType: 'file', fileId: id, removed: true, time }
          : null;
      if (!change) continue;
      if (changes.length === pageSize) {
        next = position;
        more = true;
        break;
      }
      changes.push(change);
    }
    const result: Record<string, unknown> = { kind: 'drive#changeList', changes };
    if (more) result.nextPageToken = String(next);
    else result.newStartPageToken = String(this.log.length + 1);
    const fields = query.get('fields') ?? `kind,nextPageToken,newStartPageToken,changes(kind,changeType,fileId,removed,time,file(${DEFAULT_FILE}))`;
    return { status: 200, body: project(result, parseFields(fields)) };
  }
}
