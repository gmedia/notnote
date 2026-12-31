import { NotNoteError } from '@notnote/shared';
import {
  checkedId,
  invalidResponse,
  isEmpty,
  isRecord,
  read,
  write,
  writeBytes,
  type ExchangeRequest,
  type SdkReadOptions,
  type SdkWriteOptions,
  type SendRequest,
} from './api-call.js';

/** What the API measured and stored for one file (`PageFileDto` of the API). */
export interface PageFile {
  readonly id: string;
  readonly pageId: string;
  readonly name: string;
  readonly type: string;
  readonly size: number;
  readonly sha256: string;
  readonly createdAt: string;
}

export interface UploadFileInput {
  /** Raw file bytes as a `Blob` or `Uint8Array`. Sent as the request body, never multipart or JSON. */
  readonly body: Blob | Uint8Array;
  /** Sent in the `name` query parameter. The server cleans it and caps it at 200 characters. */
  readonly name: string;
}

export interface DownloadedFile {
  readonly bytes: Uint8Array;
  /** Value of the `Content-Type` header, or `null` when the response had none. */
  readonly contentType: string | null;
  /** File name from `Content-Disposition` (`filename*` preferred), or `null` when absent. */
  readonly name: string | null;
  /** Value of the `ETag` header (the quoted SHA-256 on this API), or `null` when absent. */
  readonly etag: string | null;
}

/**
 * Files of pages. File routes live below a workspace and a page, so both IDs come first.
 * There is no list-files route on the API, so this group does not have `list`. Check
 * `GET /v1/file-settings` with `client.request` when you need to know whether storage is configured.
 */
export interface FilesApi {
  /**
   * Uploads a file with `POST .../files?name=...` and raw bytes as body. `Uint8Array` and `Blob`
   * bodies let fetch set `Content-Length` itself (the API requires it); a sent `Content-Type` is
   * ignored by the API, which detects the type from the bytes. Never repeated automatically.
   */
  readonly upload: (
    workspaceId: string,
    pageId: string,
    input: UploadFileInput,
    options?: SdkWriteOptions,
  ) => Promise<PageFile>;
  /** Reads `PageFile` metadata from `GET .../files/:fileId/details`. */
  readonly details: (
    workspaceId: string,
    pageId: string,
    fileId: string,
    options?: SdkReadOptions,
  ) => Promise<PageFile>;
  /**
   * Downloads all bytes of a file from `GET .../files/:fileId` with their `Content-Type`, name and
   * `ETag`. Retries transient failures according to `maxRetries` like other reads.
   */
  readonly download: (
    workspaceId: string,
    pageId: string,
    fileId: string,
    options?: SdkReadOptions,
  ) => Promise<DownloadedFile>;
  /** Deletes a file from its page (`DELETE .../files/:fileId`). Never repeated automatically. */
  readonly delete: (
    workspaceId: string,
    pageId: string,
    fileId: string,
    options?: SdkWriteOptions,
  ) => Promise<void>;
}

export function createFilesApi(send: SendRequest, exchange: ExchangeRequest): FilesApi {
  return {
    async upload(workspaceId, pageId, input, options) {
      const path = filesPath(workspaceId, pageId);
      if (typeof input !== 'object' || input === null || typeof input.name !== 'string') {
        throw new NotNoteError('invalid_input', 'input must have a string name and a body');
      }
      const { body, name } = input;
      if (!(body instanceof Uint8Array) && !(body instanceof Blob)) {
        throw new NotNoteError('invalid_input', 'body must be a Blob or Uint8Array');
      }
      const contentType =
        body instanceof Blob && body.type !== '' ? body.type : 'application/octet-stream';
      options?.signal?.throwIfAborted();
      const bytes = body instanceof Uint8Array ? body : new Uint8Array(await body.arrayBuffer());
      options?.signal?.throwIfAborted();
      return writeBytes(
        send,
        {
          name: 'files.upload',
          path,
          body: bytes,
          headers: { 'content-type': contentType },
          query: { name },
          accepts: isPageFile,
        },
        { signal: options?.signal, timeoutMs: options?.timeoutMs },
      );
    },
    async details(workspaceId, pageId, fileId, options) {
      return read(
        send,
        {
          name: 'files.details',
          path: `${filePath(workspaceId, pageId, fileId)}/details`,
          accepts: isPageFile,
        },
        options,
      );
    },
    async download(workspaceId, pageId, fileId, options) {
      const path = filePath(workspaceId, pageId, fileId);
      const { signal = null, timeoutMs, maxRetries } = options ?? {};
      const answer = await exchange(path, {
        method: 'GET',
        responseType: 'bytes',
        signal,
        timeoutMs,
        maxRetries,
      });
      if (answer.status !== 200 || !(answer.value instanceof Uint8Array)) {
        throw invalidResponse('files.download');
      }
      const headers = answer.headers;
      return {
        bytes: answer.value,
        contentType: headers?.get('content-type') ?? null,
        name: fileNameOfDisposition(headers?.get('content-disposition') ?? null),
        etag: headers?.get('etag') ?? null,
      };
    },
    async delete(workspaceId, pageId, fileId, options) {
      return write(
        send,
        {
          name: 'files.delete',
          method: 'DELETE',
          path: filePath(workspaceId, pageId, fileId),
          accepts: isEmpty,
        },
        options,
      );
    },
  };
}

function filesPath(workspaceId: string, pageId: string): string {
  const workspace = checkedId('workspaceId', workspaceId);
  return `/v1/workspaces/${workspace}/pages/${checkedId('pageId', pageId)}/files`;
}

function filePath(workspaceId: string, pageId: string, fileId: string): string {
  return `${filesPath(workspaceId, pageId)}/${checkedId('fileId', fileId)}`;
}

function isPageFile(value: unknown): value is PageFile {
  return (
    isRecord(value) &&
    typeof value['id'] === 'string' &&
    typeof value['pageId'] === 'string' &&
    typeof value['name'] === 'string' &&
    typeof value['type'] === 'string' &&
    typeof value['size'] === 'number' &&
    Number.isSafeInteger(value['size']) &&
    value['size'] >= 0 &&
    typeof value['sha256'] === 'string' &&
    typeof value['createdAt'] === 'string'
  );
}

/** Reads the name from a `Content-Disposition` value such as `attachment; filename="a"; filename*=UTF-8''b`. */
function fileNameOfDisposition(disposition: string | null): string | null {
  if (disposition === null) return null;
  const encodedKey = "filename*=UTF-8''";
  const encodedStart = disposition.indexOf(encodedKey);
  if (encodedStart !== -1) {
    const start = encodedStart + encodedKey.length;
    const semicolon = disposition.indexOf(';', start);
    const raw = disposition.slice(start, semicolon === -1 ? disposition.length : semicolon).trim();
    try {
      return decodeURIComponent(raw);
    } catch {
      // Fall through to the plain ASCII filename when the encoded one is malformed.
    }
  }
  const plainKey = 'filename="';
  const plainStart = disposition.indexOf(plainKey);
  if (plainStart === -1) return null;
  const start = plainStart + plainKey.length;
  const end = disposition.indexOf('"', start);
  return end === -1 ? null : disposition.slice(start, end);
}
