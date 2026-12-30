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
  /** Write counters: creation, and the last change of any kind. */
  created: number;
  modified: number;
};

type Request = { method: string; path: string; query: URLSearchParams };
type Reply = { status: number; body?: unknown; headers?: Record<string, string> };
type Rule = { match: (r: Request) => boolean; action: 'fail' | 'lose' | 'stall' | 'after'; reply?: Reply; run?: () => void };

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
  private generated = new Set<string>();
  /** Every id a file ever had. */
  private used = new Set<string>();
  private rules: Rule[] = [];
  private created = 0;
  private server: Server | null = null;
  private origin = '';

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
  /** The next matching request never gets an answer. */
  stall(match: (r: Request) => boolean) {
    this.rules.push({ match, action: 'stall' });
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
      modified: this.created,
    };
    this.files.set(id, full);
    this.used.add(id);
    this.touch(id);
    return full;
  }
  update(id: string, change: Partial<Pick<FakeFile, 'name' | 'parents' | 'explicitlyTrashed' | 'app'>>) {
    // Undocumented which changes move modifiedTime; the fake moves it on every one.
    Object.assign(this.files.get(id)!, change, { modified: ++this.created });
    this.touch(id);
  }
  /** Permanent delete, as from the Drive UI: descendants owned by the user go too. */
  destroy(id: string) {
    for (const child of [...this.files.values()]) if (child.parents.includes(id)) this.destroy(child.id);
    this.files.delete(id);
    this.touch(id);
  }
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

  /** The time of a write, in ms. */
  time(write: number): number {
    return Date.UTC(2026, 0, 1) + write * this.tick;
  }
  /** Milliseconds between writes; 0 makes every write share one moment. */
  tick = 1000;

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
      createdTime: new Date(this.time(file.created)).toISOString(),
      modifiedTime: new Date(this.time(file.modified)).toISOString(),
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
    const request: Request = { method: req.method ?? 'GET', path: url.pathname, query: url.searchParams };
    this.requests.push(request);

    const index = this.rules.findIndex((r) => r.match(request));
    const rule = index >= 0 ? this.rules.splice(index, 1)[0] : null;
    if (rule?.action === 'stall') return;
    let reply: Reply;
    if (rule?.action === 'fail') reply = rule.reply!;
    else if (req.headers.authorization !== 'Bearer ' + this.token) {
      reply = error(401, 'authError', 'Invalid Credentials', { locationType: 'header', location: 'Authorization' });
    } else reply = this.route(request, req.headers['content-type'] ?? '', body);
    if (rule?.action === 'lose') {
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

  private route(r: Request, contentType: string, body: Buffer): Reply {
    const { method, path, query } = r;
    const fields = query.get('fields');
    const one = (file: FakeFile) => ({ status: 200, body: project(this.resource(file), parseFields(fields ?? DEFAULT_FILE)) });
    let m: RegExpMatchArray | null;

    if (method === 'GET' && path === '/drive/v3/changes/startPageToken') {
      return { status: 200, body: { kind: 'drive#startPageToken', startPageToken: String(this.log.length + 1) } };
    }
    if (method === 'GET' && path === '/drive/v3/changes') return this.changes(query);
    if (method === 'GET' && path === '/drive/v3/files/generateIds') {
      const count = Math.min(1000, Number(query.get('count') ?? 10));
      const ids = Array.from({ length: count }, () => this.newId());
      for (const id of ids) this.generated.add(id);
      return { status: 200, body: { kind: 'drive#generatedIds', space: query.get('space') ?? 'drive', ids } };
    }
    if (method === 'GET' && path === '/drive/v3/files') return this.list(query);
    if (method === 'POST' && path === '/drive/v3/files') {
      if (!contentType.startsWith('application/json')) return error(400, 'badRequest', 'Bad Request');
      return this.create(JSON.parse(body.toString('utf8')), new Uint8Array(), one);
    }
    if (method === 'POST' && path === '/upload/drive/v3/files') {
      if (query.get('uploadType') !== 'multipart') return error(400, 'badRequest', 'Bad Request');
      const parts = this.multipart(contentType, body);
      if (!parts) return error(400, 'badRequest', 'Malformed multipart body');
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

  private create(metadata: Record<string, unknown>, data: Uint8Array, one: (f: FakeFile) => Reply): Reply {
    const id = metadata.id as string | undefined;
    if (id !== undefined) {
      // Documented: a repeat with a used pre-generated id gets 409 and no duplicate.
      // The reason string is not documented; the provider must not depend on it.
      // Undocumented: whether the id of a file deleted since can be used again; the fake refuses.
      if (this.used.has(id)) return error(409, 'duplicate', 'A file already exists with the provided ID.');
      // Undocumented: ids not from generateIds are refused, the strict choice.
      if (!this.generated.has(id)) return error(400, 'invalid', 'The provided file ID is not usable.');
    }
    const parents = (metadata.parents as string[] | undefined) ?? [];
    if (parents.length > 1) return error(400, 'badRequest', 'A file can have only one parent.');
    for (const parent of parents) {
      const p = this.files.get(parent);
      if (!this.visible(p) || p.mimeType !== FOLDER_MIME) return notFound(parent);
    }
    const file = this.add({
      id: id ?? this.newId(),
      name: (metadata.name as string | undefined) ?? 'Untitled',
      mimeType: (metadata.mimeType as string | undefined) ?? 'application/octet-stream',
      parents,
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
      [/^modifiedTime >= '([^']*)'/, (m) => (f) => this.time(f.modified) >= Date.parse(m[1])],
      [/^modifiedTime < '([^']*)'/, (m) => (f) => this.time(f.modified) < Date.parse(m[1])],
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
    const orderBy = query.get('orderBy');
    const keys: Record<string, (f: FakeFile) => number> = { createdTime: (f) => f.created, modifiedTime: (f) => f.modified };
    if (orderBy !== null && !keys[orderBy]) return error(400, 'invalid', 'Invalid Value', { locationType: 'parameter', location: 'orderBy' });
    // Without orderBy the documented order is arbitrary: the fake returns newest first.
    const sorted = [...this.files.values()]
      .filter((f) => this.visible(f) && tests.every((t) => t(f)))
      .sort((a, b) => (orderBy ? keys[orderBy](a) - keys[orderBy](b) : b.created - a.created));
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
      const change = this.visible(file)
        ? { kind: 'drive#change', changeType: 'file', fileId: id, removed: false, time: '', file: this.resource(file) }
        : includeRemoved
          ? { kind: 'drive#change', changeType: 'file', fileId: id, removed: true, time: '' }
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
