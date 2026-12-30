// Google Drive as a CloudProvider, over Drive REST v3 with plain fetch.
// Only APIs present in browsers, Electron's main process and Hermes are used:
// fetch, Response.json/arrayBuffer, TextEncoder, Uint8Array and AbortSignal events.
//
// Files live in one visible folder of the user's Drive. Both the folder and the files carry
// an app-private property, so a renamed or moved folder, a second folder made by another
// device, or a file the user moved elsewhere are all still found. Names mean nothing.
import {
  abortable,
  CloudError,
  throwIfAborted,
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

const mine = (value: string) => `appProperties has { key='${KEY}' and value='${value}' } and trashed = false and 'me' in owners`;
const FILES_QUERY = mine(FILE);
const FOLDER_QUERY = mine(FOLDER) + ` and mimeType = '${FOLDER_MIME}'`;
const FILE_FIELDS = 'id,name,size,trashed';
/** A creation time as Drive writes it, safe to put back into a query. */
const TIME = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{1,9})?Z$/;
const CHANGE_FIELDS = `nextPageToken,newStartPageToken,changes(changeType,fileId,removed,file(${FILE_FIELDS},ownedByMe,appProperties))`;

type DriveFile = {
  id?: string;
  name?: string;
  size?: string;
  createdTime?: string;
  trashed?: boolean;
  ownedByMe?: boolean;
  appProperties?: Record<string, string>;
};
type DriveChange = { changeType?: string; fileId?: string; removed?: boolean; file?: DriveFile };

export type GoogleDriveOptions = {
  /** Adds the user's access token. Called with googleapis.com URLs only. */
  fetch: AuthorizedFetch;
  /** Files or changes per page, at most 1000. */
  pageSize?: number;
};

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

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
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

function cloudFile(file: DriveFile, fallback: { name: string; size: number }): CloudFile {
  const size = Number(file.size);
  return {
    id: file.id!,
    name: file.name ?? fallback.name,
    size: file.size !== undefined && Number.isFinite(size) ? size : fallback.size,
  };
}

/** ['list', start token, created at or after, Drive page token] or ['feed', page token]. */
function parseCursor(cursor: string): { start: string; after?: string; page?: string } | { token: string } {
  try {
    const parsed: unknown = JSON.parse(cursor);
    if (Array.isArray(parsed) && parsed.every((part) => typeof part === 'string')) {
      if (parsed[0] === 'list' && parsed.length === 4 && parsed[1] && (parsed[2] === '' || TIME.test(parsed[2]))) {
        return { start: parsed[1], after: parsed[2] || undefined, page: parsed[3] || undefined };
      }
      if (parsed[0] === 'feed' && parsed.length === 2 && parsed[1]) return { token: parsed[1] };
    }
  } catch {}
  throw new CloudError('cursor', 'Unrecognized sync cursor');
}

export function googleDriveProvider(options: GoogleDriveOptions): CloudProvider {
  const authorizedFetch = options.fetch;
  const pageSize = Math.min(1000, options.pageSize ?? 1000);
  let ids: string[] = [];
  let folderId: string | null = null;
  /** The folder lookup in flight, shared by concurrent creates; stopped when nobody waits for it. */
  let lookup: { promise: Promise<string>; stop: AbortController; waiting: number } | null = null;
  /** The id of a folder create that may have reached Drive without an answer. */
  let pendingFolder: string | null = null;
  /** Ids of creates that may have reached Drive without an answer, by name. */
  const pending = new Map<string, { id: string; data: Uint8Array }>();

  /**
   * One request. Resolves with an OK response, or one whose status is in `accept`.
   * `paged`: the request carries a page token, so a 400 means the token was rejected.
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
      response = await authorizedFetch(url, signal ? { ...init, signal } : init);
    } catch (error) {
      throwIfAborted(signal);
      // The sign-in layer says what went wrong itself, for example 'auth' when it cannot refresh.
      if (error instanceof CloudError) throw error;
      throw new CloudError('offline', 'Google Drive is unreachable');
    }
    throwIfAborted(signal);
    if (response.ok || options.accept?.includes(response.status)) return response;
    const error = await driveError(response, options.paged === true);
    throwIfAborted(signal);
    throw error;
  }

  async function body<T>(read: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    let value: T;
    try {
      value = await read();
    } catch {
      throwIfAborted(signal);
      throw new CloudError('offline', 'Google Drive response was cut off');
    }
    // Some fetch implementations finish reading after an abort; the caller asked to stop.
    throwIfAborted(signal);
    return value;
  }

  async function json<T>(url: string, init: RequestInit, signal?: AbortSignal, paged = false): Promise<T> {
    const response = await send(url, init, signal, { paged });
    const text = await body(() => response.text(), signal);
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new CloudError('other', 'Google Drive answered with malformed JSON');
    }
  }

  const get = <T>(url: string, signal?: AbortSignal, paged = false) => json<T>(url, { method: 'GET' }, signal, paged);

  async function newId(signal?: AbortSignal): Promise<string> {
    if (!ids.length) {
      const result = await get<{ ids?: string[] }>(
        `${API}/files/generateIds${query({ count: 20, space: 'drive', type: 'files' })}`,
        signal,
      );
      ids = (result.ids ?? []).filter((id) => typeof id === 'string' && id);
      if (!ids.length) throw new CloudError('other', 'Google Drive generated no file ids');
    }
    return ids.shift()!;
  }

  /** The oldest folder of ours, so devices that each made one converge on the same folder. */
  async function findOrMakeFolder(signal: AbortSignal): Promise<string> {
    const found = await get<{ files?: DriveFile[] }>(
      `${API}/files${query({ q: FOLDER_QUERY, orderBy: 'createdTime', pageSize: 1, spaces: 'drive', fields: 'files(id)' })}`,
      signal,
    );
    const existing = found.files?.[0]?.id;
    if (existing) {
      pendingFolder = null;
      return existing;
    }
    const id = pendingFolder ?? (pendingFolder = await newId(signal));
    await send(
      `${API}/files${query({ fields: 'id', ignoreDefaultVisibility: true })}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=UTF-8' },
        body: JSON.stringify({ id, name: FOLDER_NAME, mimeType: FOLDER_MIME, appProperties: { [KEY]: FOLDER } }),
      },
      signal,
      { accept: [409] },
    );
    pendingFolder = null;
    return id;
  }

  /** Shared by concurrent creates so one provider never makes two folders. */
  async function currentFolder(signal?: AbortSignal): Promise<string> {
    throwIfAborted(signal);
    if (folderId) return folderId;
    if (!lookup) {
      const stop = new AbortController();
      const entry = { promise: findOrMakeFolder(stop.signal), stop, waiting: 0 };
      lookup = entry;
      entry.promise.then(
        (id) => {
          if (lookup === entry) [folderId, lookup] = [id, null];
        },
        () => {
          if (lookup === entry) lookup = null;
        },
      );
    }
    const entry = lookup;
    entry.waiting++;
    try {
      return await abortable(entry.promise, signal);
    } finally {
      // The last caller gave up: stop the lookup rather than leave it hanging for the next one.
      if (--entry.waiting === 0 && signal?.aborted && lookup === entry) {
        lookup = null;
        entry.stop.abort();
      }
    }
  }

  function forgetFolder(id: string) {
    if (id === folderId) folderId = null;
  }

  /** The created file, or null when the id belongs to an earlier attempt whose file is gone since. */
  async function upload(id: string, name: string, data: Uint8Array, parent: string, signal?: AbortSignal): Promise<DriveFile | null> {
    const metadata = { id, name, parents: [parent], mimeType: 'application/octet-stream', appProperties: { [KEY]: FILE } };
    const { body: payload, type } = multipart(metadata, data);
    const response = await send(
      `${UPLOAD}/files${query({ uploadType: 'multipart', fields: FILE_FIELDS, ignoreDefaultVisibility: true })}`,
      { method: 'POST', headers: { 'Content-Type': type }, body: payload },
      signal,
      { accept: [409] },
    );
    // 409: a create with this id already succeeded and only its answer was lost.
    if (response.status === 409) {
      try {
        return await get<DriveFile>(`${API}/files/${encodeURIComponent(id)}${query({ fields: FILE_FIELDS })}`, signal);
      } catch (error) {
        if (error instanceof CloudError && error.kind === 'missing') return null;
        throw error;
      }
    }
    const text = await body(() => response.text(), signal);
    try {
      return JSON.parse(text) as DriveFile;
    } catch {
      throw new CloudError('other', 'Google Drive answered with malformed JSON');
    }
  }

  async function startToken(signal?: AbortSignal): Promise<string> {
    const start = await get<{ startPageToken?: string }>(`${API}/changes/startPageToken`, signal);
    if (!start.startPageToken) throw new CloudError('other', 'Google Drive returned no start page token');
    return start.startPageToken;
  }

  /**
   * One page of the listing, oldest first. Drive does not promise stable page tokens while
   * files come, go or come back, so the next page starts at the last creation time instead,
   * which nothing changes. Files made at that very moment are listed again.
   */
  async function listPage(start: string, after: string | undefined, page: string | undefined, signal?: AbortSignal): Promise<CloudChanges> {
    const result = await get<{ files?: DriveFile[]; nextPageToken?: string; incompleteSearch?: boolean }>(
      `${API}/files${query({
        q: after ? `${FILES_QUERY} and createdTime >= '${after}'` : FILES_QUERY,
        orderBy: 'createdTime',
        pageSize,
        pageToken: page,
        spaces: 'drive',
        fields: 'nextPageToken,incompleteSearch,files(id,name,size,createdTime)',
      })}`,
      signal,
      page !== undefined,
    );
    if (result.incompleteSearch) throw new CloudError('other', 'Google Drive returned an incomplete listing');
    const found = (result.files ?? []).filter((f) => f.id);
    const files = found.map((f) => cloudFile(f, { name: '', size: 0 }));
    // The feed from the start token reports what was written while listing, possibly twice.
    if (!result.nextPageToken) return { files, removed: [], cursor: JSON.stringify(['feed', start]), more: true };
    const last = found[found.length - 1]?.createdTime;
    // Only when no time moves forward (an empty page, or a page made all at one moment) does Drive's token serve.
    const next = last && last !== after && TIME.test(last) ? ['list', start, last, ''] : ['list', start, after ?? '', result.nextPageToken];
    return { files, removed: [], cursor: JSON.stringify(next), more: true };
  }

  async function feedPage(token: string, signal?: AbortSignal): Promise<CloudChanges> {
    const result = await get<{ changes?: DriveChange[]; nextPageToken?: string; newStartPageToken?: string }>(
      `${API}/changes${query({ pageToken: token, pageSize, includeRemoved: true, spaces: 'drive', fields: CHANGE_FIELDS })}`,
      signal,
      true,
    );
    const files: CloudFile[] = [];
    const removed: string[] = [];
    for (const change of result.changes ?? []) {
      // Shared drive entries have no file; this provider lives in My Drive.
      if ((change.changeType && change.changeType !== 'file') || !change.fileId) continue;
      const id = change.fileId;
      const file = change.file;
      // Deleted, or access lost. Without the file there is no telling whose it was.
      if (change.removed) {
        if (id === folderId) {
          forgetFolder(id);
          throw new CloudError('cursor', 'The sync folder is gone; list again');
        }
        removed.push(id);
        continue;
      }
      if (!file) continue;
      const tag = file.appProperties?.[KEY];
      // Files shared by someone else may carry the same property; only the user's own are ours.
      if (file.ownedByMe !== true) continue;
      // Trashing or restoring a folder changes its files without a change of their own,
      // so the feed cannot say what is there now. Rare enough to list everything again.
      if (tag === FOLDER) {
        if (file.trashed) forgetFolder(id);
        throw new CloudError('cursor', 'The sync folder changed; list again');
      }
      if (tag !== FILE) continue;
      if (file.trashed) removed.push(id);
      else files.push(cloudFile(file, { name: '', size: 0 }));
    }
    const next = result.nextPageToken ?? result.newStartPageToken;
    if (!next) throw new CloudError('other', 'Google Drive returned no page token');
    return { files, removed, cursor: JSON.stringify(['feed', next]), more: !!result.nextPageToken };
  }

  return {
    async changes(cursor, signal) {
      throwIfAborted(signal);
      // The start token comes first, so the feed covers everything written during the listing.
      if (cursor === null) return listPage(await startToken(signal), undefined, undefined, signal);
      const parsed = parseCursor(cursor);
      return 'token' in parsed ? feedPage(parsed.token, signal) : listPage(parsed.start, parsed.after, parsed.page, signal);
    },

    async read(id, signal) {
      const response = await send(`${API}/files/${encodeURIComponent(id)}${query({ alt: 'media' })}`, { method: 'GET' }, signal);
      return new Uint8Array(await body(() => response.arrayBuffer(), signal));
    },

    async create(name, data, signal) {
      throwIfAborted(signal);
      // The same name and bytes after a failed attempt reuse its id: if that attempt reached
      // Drive, the repeat gets 409 instead of making a second file.
      const earlier = pending.get(name);
      let id = earlier && sameBytes(earlier.data, data) ? earlier.id : await newId(signal);
      pending.set(name, { id, data: data.slice() });
      // Each failed try removes one cause, and causes can stack: a lost answer, then a deleted folder.
      for (let attempt = 0; attempt < 3; attempt++) {
        const parent = await currentFolder(signal);
        let file: DriveFile | null;
        try {
          file = await upload(id, name, data, parent, signal);
        } catch (error) {
          // The folder was deleted since we found it: find or make another.
          if (error instanceof CloudError && error.kind === 'missing') {
            forgetFolder(parent);
            continue;
          }
          throw error;
        }
        if (file && !file.trashed) {
          pending.delete(name);
          return cloudFile({ ...file, id: file.id ?? id }, { name, size: data.length });
        }
        // A file in a trashed folder is trashed too, and other devices would see it removed.
        if (file) forgetFolder(parent);
        // That file, or one of an earlier attempt deleted since, holds the id: take another.
        id = await newId(signal);
        pending.set(name, { id, data: data.slice() });
      }
      throw new CloudError('other', 'Google Drive did not take the new file');
    },

    async remove(id, signal) {
      // Already gone counts as done, so a repeat after a lost answer succeeds.
      await send(`${API}/files/${encodeURIComponent(id)}`, { method: 'DELETE' }, signal, { accept: [404] });
    },
  };
}
