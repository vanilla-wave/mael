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
const CHANGE_FIELDS = `nextPageToken,newStartPageToken,changes(changeType,fileId,removed,file(${FILE_FIELDS},ownedByMe,appProperties))`;

type DriveFile = {
  id?: string;
  name?: string;
  size?: string;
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

function parseCursor(cursor: string): { start: string; page?: string } | { token: string } {
  try {
    const parsed: unknown = JSON.parse(cursor);
    if (Array.isArray(parsed) && parsed.every((part) => typeof part === 'string')) {
      if (parsed[0] === 'list' && parsed.length === 3) return { start: parsed[1], page: parsed[2] || undefined };
      if (parsed[0] === 'feed' && parsed.length === 2 && parsed[1]) return { token: parsed[1] };
    }
  } catch {}
  throw new CloudError('cursor', 'Unrecognized sync cursor');
}

export function googleDriveProvider(options: GoogleDriveOptions): CloudProvider {
  const authorizedFetch = options.fetch;
  const pageSize = Math.min(1000, options.pageSize ?? 1000);
  let ids: string[] = [];
  let folder: Promise<string> | null = null;
  let folderId: string | null = null;
  let pendingFolder: string | null = null;
  /** Ids of creates that may have reached Drive without an answer, by name. */
  const pending = new Map<string, { id: string; data: Uint8Array }>();

  /** One request. Resolves with an OK response, or one whose status is in `accept`. */
  async function send(url: string, init: RequestInit, signal?: AbortSignal, accept: number[] = []): Promise<Response> {
    throwIfAborted(signal);
    let response: Response;
    try {
      response = await authorizedFetch(url, signal ? { ...init, signal } : init);
    } catch {
      throwIfAborted(signal);
      throw new CloudError('offline', 'Google Drive is unreachable');
    }
    if (response.ok || accept.includes(response.status)) return response;
    throw await driveError(response);
  }

  async function body<T>(read: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    try {
      return await read();
    } catch {
      throwIfAborted(signal);
      throw new CloudError('offline', 'Google Drive response was cut off');
    }
  }

  async function json<T>(url: string, init: RequestInit, signal?: AbortSignal): Promise<T> {
    const response = await send(url, init, signal);
    const text = await body(() => response.text(), signal);
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new CloudError('other', 'Google Drive answered with malformed JSON');
    }
  }

  const get = <T>(url: string, signal?: AbortSignal) => json<T>(url, { method: 'GET' }, signal);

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
  async function findOrMakeFolder(): Promise<string> {
    const found = await get<{ files?: DriveFile[] }>(
      `${API}/files${query({ q: FOLDER_QUERY, orderBy: 'createdTime', pageSize: 1, spaces: 'drive', fields: 'files(id)' })}`,
    );
    const existing = found.files?.[0]?.id;
    if (existing) return existing;
    const id = pendingFolder ?? (pendingFolder = await newId());
    await send(
      `${API}/files${query({ fields: 'id' })}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=UTF-8' },
        body: JSON.stringify({ id, name: FOLDER_NAME, mimeType: FOLDER_MIME, appProperties: { [KEY]: FOLDER } }),
      },
      undefined,
      [409],
    );
    pendingFolder = null;
    return id;
  }

  /** Shared by concurrent creates so one provider never makes two folders. */
  function currentFolder(signal?: AbortSignal): Promise<string> {
    if (!folder) {
      const lookup = findOrMakeFolder();
      folder = lookup;
      lookup.then(
        (id) => {
          if (folder === lookup) folderId = id;
        },
        () => {
          if (folder === lookup) folder = null;
        },
      );
    }
    return abortable(folder, signal);
  }

  function forgetFolder(id?: string) {
    if (id === undefined || id === folderId) {
      folder = null;
      folderId = null;
    }
  }

  async function upload(id: string, name: string, data: Uint8Array, parent: string, signal?: AbortSignal): Promise<DriveFile> {
    const metadata = { id, name, parents: [parent], mimeType: 'application/octet-stream', appProperties: { [KEY]: FILE } };
    const { body: payload, type } = multipart(metadata, data);
    const response = await send(
      `${UPLOAD}/files${query({ uploadType: 'multipart', fields: FILE_FIELDS })}`,
      { method: 'POST', headers: { 'Content-Type': type }, body: payload },
      signal,
      [409],
    );
    // 409: a create with this id already succeeded and only its answer was lost.
    if (response.status === 409) {
      return get<DriveFile>(`${API}/files/${encodeURIComponent(id)}${query({ fields: FILE_FIELDS })}`, signal);
    }
    const text = await body(() => response.text(), signal);
    try {
      return JSON.parse(text) as DriveFile;
    } catch {
      throw new CloudError('other', 'Google Drive answered with malformed JSON');
    }
  }

  async function listPage(start: string, page: string | undefined, signal?: AbortSignal): Promise<CloudChanges> {
    const result = await get<{ files?: DriveFile[]; nextPageToken?: string; incompleteSearch?: boolean }>(
      `${API}/files${query({
        q: FILES_QUERY,
        pageSize,
        pageToken: page,
        spaces: 'drive',
        fields: 'nextPageToken,incompleteSearch,files(id,name,size)',
      })}`,
      signal,
    );
    if (result.incompleteSearch) throw new CloudError('other', 'Google Drive returned an incomplete listing');
    const files = (result.files ?? []).filter((f) => f.id).map((f) => cloudFile(f, { name: '', size: 0 }));
    // After the last page, read the feed from the token taken before listing: anything
    // written while listing is reported there, possibly a second time.
    const cursor = result.nextPageToken ? ['list', start, result.nextPageToken] : ['feed', start];
    return { files, removed: [], cursor: JSON.stringify(cursor), more: true };
  }

  async function feedPage(token: string, signal?: AbortSignal): Promise<CloudChanges> {
    const result = await get<{ changes?: DriveChange[]; nextPageToken?: string; newStartPageToken?: string }>(
      `${API}/changes${query({ pageToken: token, pageSize, includeRemoved: true, spaces: 'drive', fields: CHANGE_FIELDS })}`,
      signal,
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
        forgetFolder(id);
        removed.push(id);
        continue;
      }
      if (!file) continue;
      const tag = file.appProperties?.[KEY];
      if (tag === FOLDER && file.trashed) forgetFolder(id);
      // Files shared by someone else may carry the same property; only the user's own are ours.
      if (tag !== FILE || file.ownedByMe !== true) continue;
      if (file.trashed) removed.push(id);
      else files.push(cloudFile(file, { name: '', size: 0 }));
    }
    const next = result.nextPageToken ?? result.newStartPageToken;
    if (!next) throw new CloudError('other', 'Google Drive returned no page token');
    return { files, removed, cursor: JSON.stringify(['feed', next]), more: !!result.nextPageToken };
  }

  return {
    async changes(cursor, signal) {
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
      // The same name and bytes after a failed attempt reuse its id: if that attempt reached
      // Drive, the repeat gets 409 instead of making a second file.
      const earlier = pending.get(name);
      let id = earlier && sameBytes(earlier.data, data) ? earlier.id : await newId(signal);
      pending.set(name, { id, data: data.slice() });
      for (let attempt = 0; ; attempt++) {
        const parent = await currentFolder(signal);
        let file: DriveFile;
        try {
          file = await upload(id, name, data, parent, signal);
        } catch (error) {
          // The folder was deleted since we found it: find or make another once.
          if (attempt === 0 && error instanceof CloudError && error.kind === 'missing') {
            forgetFolder(parent);
            continue;
          }
          throw error;
        }
        // A file in a trashed folder is trashed too, and other devices would see it removed.
        if (file.trashed && attempt === 0) {
          forgetFolder(parent);
          id = await newId(signal);
          pending.set(name, { id, data: data.slice() });
          continue;
        }
        pending.delete(name);
        if (file.trashed) throw new CloudError('other', 'Google Drive put the new file in the trash');
        return cloudFile({ ...file, id: file.id ?? id }, { name, size: data.length });
      }
    },

    async remove(id, signal) {
      // Already gone counts as done, so a repeat after a lost answer succeeds.
      await send(`${API}/files/${encodeURIComponent(id)}`, { method: 'DELETE' }, signal, [404]);
    },
  };
}
