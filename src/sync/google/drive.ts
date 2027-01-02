// Google Drive as a CloudProvider, over Drive REST v3 with plain fetch.
// Only APIs present in browsers, Electron's main process and Hermes are used:
// fetch, Response.text/arrayBuffer, TextEncoder, Uint8Array and AbortSignal events.
//
// Files live in one visible folder of the user's Drive. Both the folder and the files carry
// an app-private property, so a renamed or moved folder, a second folder made by another
// device, or a file the user moved elsewhere are all still found. Names mean nothing.
//
// Files above 5 MB go in a resumable session, as Google documents for them; smaller ones in one
// multipart request. https://developers.google.com/workspace/drive/api/guides/manage-uploads
//
// Trash is not removal. A trashed file, or one in a trashed folder, still exists and can be
// read until Drive deletes it, so it stays listed and is never reported removed. Only a
// deletion or lost access is.
import {
  abortError,
  CloudError,
  throwIfAborted,
  untilAborted,
  type AuthorizedFetch,
  type CloudChanges,
  type CloudFile,
  type CloudProvider,
} from '../provider';
import { driveError } from './errors';

/** The only scope the provider needs: files this app created or was given. */
export const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file';

const API = 'https://www.googleapis.com/drive/v3';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3';
const FOLDER_MIME = 'application/vnd.google-apps.folder';
const FOLDER_NAME = 'mael';
const KEY = 'mael';
const FILE = 'sync-file';
const FOLDER = 'sync-folder';

const mine = (value: string) => `appProperties has { key='${KEY}' and value='${value}' } and 'me' in owners`;
const FILES_QUERY = mine(FILE);
// New files never go into a trashed folder: Drive would delete them with it.
const FOLDER_QUERY = mine(FOLDER) + ` and mimeType = '${FOLDER_MIME}' and trashed = false`;
/** Folders tried for one new file, besides the first. */
const ATTEMPTS = 3;
const FILE_FIELDS = 'id,name,size,trashed,createdTime';
/**
 * The largest file sent in one multipart request. Google names multipart for "5 MB or less"; read as
 * 5,000,000 bytes, the smaller reading. A session works at any size, so the choice costs at most one request.
 */
export const MULTIPART_MAX = 5_000_000;
const SESSION_PATH = '/upload/drive/v3/files';
/** Answers to the bytes after which the guide asks to resume the session. */
const SERVER = [500, 502, 503, 504];
/** Progress in a session: Drive holds at least this many bytes more than the best so far, or the whole file. */
const STEP = 256 * 1024;
/** The pause before asking a session its state again, in ms. */
const PAUSE = 2000;
const CHANGE_FIELDS = 'nextPageToken,newStartPageToken,changes(changeType,fileId,removed,time,file(id,name,size,trashed,createdTime,ownedByMe,appProperties))';

type DriveFile = {
  id?: string;
  name?: string;
  size?: string;
  createdTime?: string;
  trashed?: boolean;
  ownedByMe?: boolean;
  appProperties?: Record<string, string>;
};
type DriveChange = { changeType?: string; fileId?: string; removed?: boolean; time?: string; file?: DriveFile };

export type GoogleDriveOptions = {
  /** Adds the user's access token. Called with googleapis.com URLs only. */
  fetch: AuthorizedFetch;
  /** Files or changes per page, at most 1000. */
  pageSize?: number;
  /** Waits `ms`, or rejects with AbortError when `signal` fires. A plain timer by default. */
  wait?: (ms: number, signal?: AbortSignal) => Promise<void>;
};

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError());
    const stop = () => {
      clearTimeout(timer);
      reject(abortError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', stop);
      resolve();
    }, ms);
    signal?.addEventListener('abort', stop, { once: true });
  });
}

function query(params: Record<string, string | number | boolean | undefined>): string {
  const parts: string[] = [];
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) parts.push(encodeURIComponent(key) + '=' + encodeURIComponent(String(value)));
  }
  return parts.length ? '?' + parts.join('&') : '';
}

function bytesIndexOf(data: Uint8Array, pattern: Uint8Array): number {
  outer: for (let i = 0; i + pattern.length <= data.length; i++) {
    for (let j = 0; j < pattern.length; j++) if (data[i + j] !== pattern[j]) continue outer;
    return i;
  }
  return -1;
}

/** A multipart/related body: JSON metadata, then the bytes. Built by hand; Hermes cannot build a Blob from bytes. */
function multipart(metadata: object, data: Uint8Array): { body: Uint8Array<ArrayBuffer>; type: string } {
  const encoder = new TextEncoder();
  let boundary: string;
  do {
    boundary = 'mael' + Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);
  } while (bytesIndexOf(data, encoder.encode(boundary)) >= 0);
  const head = encoder.encode(
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n` +
      `--${boundary}\r\nContent-Type: application/octet-stream\r\n\r\n`,
  );
  const tail = encoder.encode(`\r\n--${boundary}--\r\n`);
  const body = new Uint8Array(head.length + data.length + tail.length);
  body.set(head, 0);
  body.set(data, head.length);
  body.set(tail, head.length + data.length);
  return { body, type: `multipart/related; boundary=${boundary}` };
}

/**
 * The session address a resumable start answered with, once checked: the token goes along to it, so
 * only Drive's own upload path on www.googleapis.com. The address is a secret of its own: it never
 * reaches an error, a log or storage.
 */
function sessionAddress(location: string | null): string {
  let url: URL | null = null;
  try {
    url = location ? new URL(location) : null;
  } catch {}
  if (
    !url ||
    url.protocol !== 'https:' ||
    url.host !== 'www.googleapis.com' ||
    url.username ||
    url.password ||
    url.pathname !== SESSION_PATH ||
    url.hash ||
    url.searchParams.get('uploadType') !== 'resumable' ||
    !url.searchParams.get('upload_id')
  ) {
    throw new CloudError('other', 'Google Drive returned no usable upload address');
  }
  return url.href;
}

/** The bytes a session holds, from the Range of its 308: `bytes=0-<last>`, or none without one. */
function received(range: string | null, total: number): number {
  if (range === null) return 0;
  const m = /^bytes=0-(\d+)$/.exec(range.trim());
  const held = m ? Number(m[1]) + 1 : NaN;
  if (!(held <= total)) throw new CloudError('other', 'Google Drive reported an unusable upload state');
  return held;
}

/** A time of Drive's own clock (RFC 3339), in ms. */
const created = (time: string | undefined) => {
  const ms = time === undefined ? NaN : Date.parse(time);
  return Number.isFinite(ms) ? ms : undefined;
};

function cloudFile(file: DriveFile, fallback: { name: string; size: number }): CloudFile {
  const size = Number(file.size);
  return {
    id: file.id!,
    name: file.name ?? fallback.name,
    size: file.size !== undefined && Number.isFinite(size) ? size : fallback.size,
    ...(file.trashed ? { trashed: true } : {}),
    ...(created(file.createdTime) !== undefined ? { created: created(file.createdTime) } : {}),
  };
}

/** ['list', start token, Drive page token] or ['feed', page token]. */
function parseCursor(cursor: string): { start: string; page?: string } | { token: string } {
  try {
    const parsed: unknown = JSON.parse(cursor);
    if (Array.isArray(parsed) && parsed.every((part) => typeof part === 'string')) {
      if (parsed[0] === 'list' && parsed.length === 3 && parsed[1]) return { start: parsed[1], page: parsed[2] || undefined };
      if (parsed[0] === 'feed' && parsed.length === 2 && parsed[1]) return { token: parsed[1] };
    }
  } catch {}
  throw new CloudError('cursor', 'Unrecognized sync cursor');
}

export function googleDriveProvider(options: GoogleDriveOptions): CloudProvider {
  const authorizedFetch = options.fetch;
  const pageSize = Math.min(1000, options.pageSize ?? 1000);
  const wait = options.wait ?? sleep;
  let folderId: string | null = null;
  /**
   * Folders that refused a new file because they were deleted or trashed. Drive's search may list a
   * folder for a while after it was deleted; those are never picked again by this provider object.
   */
  const dead = new Set<string>();

  /**
   * One request. Resolves with an OK response, or one whose status is in `accept`.
   * `paged`: the request carries a page token, so a client error means the token was rejected.
   */
  async function send(
    url: string,
    init: RequestInit,
    signal?: AbortSignal,
    options: { accept?: number[]; paged?: boolean } = {},
  ): Promise<Response> {
    throwIfAborted(signal);
    let response: Response;
    try {
      // Raced against the signal: the sign-in layer may be waiting on the user and ignore it.
      response = await untilAborted(authorizedFetch(url, signal ? { ...init, signal } : init), signal);
    } catch (error) {
      throwIfAborted(signal);
      // The sign-in layer says what went wrong itself, for example 'auth' when it cannot refresh.
      if (error instanceof CloudError) throw error;
      throw new CloudError('offline', 'Google Drive is unreachable');
    }
    throwIfAborted(signal);
    if (response.ok || options.accept?.includes(response.status)) return response;
    const error = await untilAborted(driveError(response, options.paged === true), signal);
    throwIfAborted(signal);
    throw error;
  }

  async function body<T>(read: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    let value: T;
    try {
      value = await untilAborted(read(), signal);
    } catch {
      throwIfAborted(signal);
      throw new CloudError('offline', 'Google Drive response was cut off');
    }
    // Some fetch implementations finish reading after an abort; the caller asked to stop.
    throwIfAborted(signal);
    return value;
  }

  async function json<T>(url: string, init: RequestInit, signal?: AbortSignal, paged = false): Promise<T> {
    return parse<T>(await send(url, init, signal, { paged }), signal);
  }

  async function parse<T>(response: Response, signal?: AbortSignal): Promise<T> {
    const text = await body(() => response.text(), signal);
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new CloudError('other', 'Google Drive answered with malformed JSON');
    }
  }

  const get = <T>(url: string, signal?: AbortSignal, paged = false) => json<T>(url, { method: 'GET' }, signal, paged);

  /** Our folder: the oldest found, so devices that each made one tend to converge, or a new one. */
  async function currentFolder(signal?: AbortSignal): Promise<string> {
    if (folderId) return folderId;
    const found = await get<{ files?: DriveFile[] }>(
      `${API}/files${query({ q: FOLDER_QUERY, pageSize: 100, spaces: 'drive', fields: 'files(id,createdTime)' })}`,
      signal,
    );
    const folders = (found.files ?? []).filter((f) => f.id && !dead.has(f.id));
    folders.sort((a, b) => ((a.createdTime ?? '') < (b.createdTime ?? '') ? -1 : 1));
    if (folders.length) return (folderId = folders[0].id!);
    // A repeat after a lost answer may make a second folder; that is harmless.
    const made = await json<DriveFile>(
      `${API}/files${query({ fields: 'id', ignoreDefaultVisibility: true })}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=UTF-8' },
        body: JSON.stringify({ name: FOLDER_NAME, mimeType: FOLDER_MIME, appProperties: { [KEY]: FOLDER } }),
      },
      signal,
    );
    if (!made.id) throw new CloudError('other', 'Google Drive returned no folder id');
    return (folderId = made.id);
  }

  /** The new file, or 'ended' when its upload session died and a new one may be started. */
  async function upload(name: string, data: Uint8Array, parent: string, signal?: AbortSignal): Promise<DriveFile | 'ended'> {
    const metadata = { name, parents: [parent], mimeType: 'application/octet-stream', appProperties: { [KEY]: FILE } };
    if (data.length <= MULTIPART_MAX) {
      const { body: payload, type } = multipart(metadata, data);
      return json<DriveFile>(
        `${UPLOAD}/files${query({ uploadType: 'multipart', fields: FILE_FIELDS, ignoreDefaultVisibility: true })}`,
        { method: 'POST', headers: { 'Content-Type': type }, body: payload },
        signal,
      );
    }
    // The session starts with the metadata; a folder that is gone answers 404 here, as a multipart
    // upload does. The declared length keeps Drive from taking fewer bytes for the whole file.
    const started = await send(
      `${UPLOAD}/files${query({ uploadType: 'resumable', fields: FILE_FIELDS, ignoreDefaultVisibility: true })}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=UTF-8', 'X-Upload-Content-Length': String(data.length) },
        body: JSON.stringify(metadata),
      },
      signal,
    );
    return transfer(sessionAddress(started.headers.get('location')), data, signal);
  }

  /**
   * The bytes, into a session. All of them in one request, which the guide calls best. A request that
   * ends before Drive answered (cut off, late, the transport's own limit, or a 5xx) is not the end of
   * the session: as the guide says, ask how many bytes arrived and send the rest, while that makes
   * progress. So a lost answer to a whole file is found complete, not sent again, and a line that
   * breaks now and then still gets every byte through. Nothing of the session outlives this call.
   * The file exists only once every declared byte arrived.
   * https://developers.google.com/workspace/drive/api/guides/manage-uploads#resume-upload
   */
  async function transfer(session: string, data: Uint8Array, signal?: AbortSignal): Promise<DriveFile | 'ended'> {
    const total = data.length;
    const accept = [308, 404, 410, ...SERVER];
    /** Where the bytes go on from: what Drive said it holds. */
    let from = 0;
    /**
     * Where the last progress left Drive. Progress is STEP bytes beyond it, or the whole file; two small
     * steps together count, as `best` stays put until then. Two rounds in a row without progress end
     * the call, so however Drive answers, the requests to one session are bounded by the file's size. A
     * line that carries less than STEP in two rounds does not get a large file through: that is offline.
     */
    let best = 0;
    /** Rounds in a row without progress. */
    let idle = 0;
    let next: 'bytes' | 'state' = 'bytes';
    const incomplete = new CloudError('offline', 'Google Drive received only part of the file');
    let failure = incomplete;
    for (let round = 0; ; round++) {
      let answer: Response | null = null;
      try {
        if (next === 'bytes') {
          // Android's networking refuses a binary body without a Content-Type. After the first try
          // every piece names its place, from zero too, as in the guide.
          const headers: Record<string, string> = { 'Content-Type': 'application/octet-stream' };
          if (round) headers['Content-Range'] = `bytes ${from}-${total - 1}/${total}`;
          // The bytes go as they are, without a copy; every caller's array sits on a plain ArrayBuffer.
          const body = (from ? data.subarray(from) : data) as Uint8Array<ArrayBuffer>;
          answer = await send(session, { method: 'PUT', headers, body }, signal, { accept });
        } else {
          answer = await send(session, { method: 'PUT', headers: { 'Content-Range': `bytes */${total}` } }, signal, { accept });
        }
        if (SERVER.includes(answer.status)) {
          const error = await untilAborted(driveError(answer), signal);
          throwIfAborted(signal);
          // Told when to come back: the engine waits, as after any other request.
          if (error.retryAfter !== undefined) throw error;
          [failure, answer] = [error, null];
        }
        // The file; an answer cut off on its way is asked for again.
        if (answer?.ok) return await parse<DriveFile>(answer, signal);
      } catch (error) {
        if (!(error instanceof CloudError && error.kind === 'offline')) throw error;
        failure = error;
      }
      throwIfAborted(signal);
      const asked = next === 'state';
      if (answer && (answer.status === 404 || answer.status === 410)) return 'ended';
      if (answer && !answer.ok) {
        // 308: how many bytes Drive holds. Never a piece that starts past the end.
        const held = received(answer.headers.get('range'), total);
        if (held > best && (held - best >= STEP || held === total)) [best, idle, failure] = [held, 0, incomplete];
        else idle++;
        from = held;
        next = held < total ? 'bytes' : 'state';
      } else {
        // Cut off, late or a 5xx: ask how far it got. A question that failed itself counts as a
        // round without progress.
        if (asked) idle++;
        next = 'state';
      }
      // Two rounds in a row without progress: the line or Drive is not getting anywhere now.
      if (idle >= 2) throw failure;
      // A question again after a question: a short pause first.
      if (asked && next === 'state') await wait(PAUSE, signal);
    }
  }

  /** A new file's size and trash state, asked twice at most. */
  async function described(id: string, signal?: AbortSignal): Promise<DriveFile> {
    const url = `${API}/files/${encodeURIComponent(id)}${query({ fields: FILE_FIELDS })}`;
    const file = await get<DriveFile>(url, signal).catch((error: unknown) => {
      // Told when to come back: the engine waits.
      if (!(error instanceof CloudError) || error.retryAfter !== undefined || error.kind === 'auth' || error.kind === 'full') throw error;
      return get<DriveFile>(url, signal);
    });
    if (file.size === undefined || file.trashed === undefined) throw new CloudError('other', 'Google Drive did not describe the new file');
    return { ...file, id };
  }

  /** One page of the listing. A file may be missed if files are deleted meanwhile; the engine heals that. */
  async function listPage(start: string, page: string | undefined, signal?: AbortSignal): Promise<CloudChanges> {
    const result = await get<{ files?: DriveFile[]; nextPageToken?: string; incompleteSearch?: boolean }>(
      `${API}/files${query({
        q: FILES_QUERY,
        pageSize,
        pageToken: page,
        spaces: 'drive',
        fields: 'nextPageToken,incompleteSearch,files(id,name,size,trashed,createdTime)',
      })}`,
      signal,
      page !== undefined,
    );
    if (result.incompleteSearch) throw new CloudError('other', 'Google Drive returned an incomplete listing');
    const files = (result.files ?? []).filter((f) => f.id).map((f) => cloudFile(f, { name: '', size: 0 }));
    // After the last page, the feed from the start token reports what changed while listing.
    const cursor = result.nextPageToken ? ['list', start, result.nextPageToken] : ['feed', start];
    return { files, removed: [], cursor: JSON.stringify(cursor), more: true };
  }

  async function feedPage(token: string, signal?: AbortSignal): Promise<CloudChanges> {
    const result = await get<{ changes?: DriveChange[]; nextPageToken?: string; newStartPageToken?: string }>(
      `${API}/changes${query({ pageToken: token, pageSize, includeRemoved: true, spaces: 'drive', fields: CHANGE_FIELDS })}`,
      signal,
      true,
    );
    const files: CloudFile[] = [];
    const removed: string[] = [];
    // The newest time of Drive's own clock among the changes, those of files that are not ours included.
    const times = (result.changes ?? []).map((c) => created(c.time)).filter((t): t is number => t !== undefined);
    for (const change of result.changes ?? []) {
      // Shared drive entries have no file; this provider lives in My Drive.
      if ((change.changeType && change.changeType !== 'file') || !change.fileId) continue;
      // Deleted, or access lost. Without the file there is no telling whose it was.
      if (change.removed) {
        removed.push(change.fileId);
        continue;
      }
      const file = change.file;
      // Files shared by someone else may carry the same property; only the user's own are ours.
      if (!file || file.appProperties?.[KEY] !== FILE || file.ownedByMe !== true) continue;
      files.push(cloudFile(file, { name: '', size: 0 }));
    }
    const next = result.nextPageToken ?? result.newStartPageToken;
    if (!next) throw new CloudError('other', 'Google Drive returned no page token');
    return { files, removed, cursor: JSON.stringify(['feed', next]), more: !!result.nextPageToken, ...(times.length ? { at: Math.max(...times) } : {}) };
  }

  return {
    async changes(cursor, signal) {
      throwIfAborted(signal);
      if (cursor === null) {
        // The start token comes first, so the feed covers everything written during the listing.
        const start = await get<{ startPageToken?: string }>(`${API}/changes/startPageToken`, signal);
        if (!start.startPageToken) throw new CloudError('other', 'Google Drive returned no start page token');
        return listPage(start.startPageToken, undefined, signal);
      }
      const parsed = parseCursor(cursor);
      return 'token' in parsed ? feedPage(parsed.token, signal) : listPage(parsed.start, parsed.page, signal);
    },

    async read(id, signal) {
      const response = await send(`${API}/files/${encodeURIComponent(id)}${query({ alt: 'media' })}`, { method: 'GET' }, signal);
      return new Uint8Array(await body(() => response.arrayBuffer(), signal));
    },

    async create(name, data, signal) {
      throwIfAborted(signal);
      for (let attempt = 0; ; attempt++) {
        const parent = await currentFolder(signal);
        let file: DriveFile | 'ended';
        try {
          file = await upload(name, data, parent, signal);
        } catch (error) {
          // The folder was deleted since we found it: find another, or make one. Search may still
          // list more deleted ones, each tried once.
          if (error instanceof CloudError && error.kind === 'missing') {
            dead.add(parent);
            folderId = null;
            if (attempt < ATTEMPTS) continue;
          }
          throw error;
        }
        // A dead session says nothing about the folder; a new start in it tells.
        if (file === 'ended') {
          if (attempt < ATTEMPTS) continue;
          throw new CloudError('other', 'Google Drive ended every upload session');
        }
        if (!file.id) throw new CloudError('other', 'Google Drive returned no file id');
        // Whether the start's fields reach the last answer of a session is not documented: ask when
        // they did not. The file is up by now; a failure here says nothing about the folder and sends
        // nothing again here. It leaves the file behind as a duplicate, which readers ignore.
        if (file.size === undefined || file.trashed === undefined || file.createdTime === undefined) file = await described(file.id, signal);
        // Never half a file that reads as whole: a file of another size is taken back.
        if (Number(file.size) !== data.length) {
          await send(`${API}/files/${encodeURIComponent(file.id!)}`, { method: 'DELETE' }, signal, { accept: [404] });
          throw new CloudError('other', 'Google Drive stored a file of another size');
        }
        // In a trashed folder the file is trashed too, and Drive would delete it with the folder.
        // It stays behind as a duplicate, which readers ignore.
        if (file.trashed) {
          dead.add(parent);
          folderId = null;
          if (attempt < ATTEMPTS) continue;
          throw new CloudError('other', 'Google Drive put the new file in the trash');
        }
        return cloudFile(file, { name, size: data.length });
      }
    },

    async remove(id, signal) {
      // Already gone counts as done, so a repeat after a lost answer succeeds.
      await send(`${API}/files/${encodeURIComponent(id)}`, { method: 'DELETE' }, signal, { accept: [404] });
    },
  };
}
