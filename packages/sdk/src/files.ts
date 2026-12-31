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
  /**
   * Sent both in the `x-file-name` header (as `encodeURIComponent(name)` so any Unicode name is a
   * valid header value) and in the `?name=` query parameter that `uploadFile` in
   * `apps/api/src/file-routes.ts` reads on `main` (`searchParams.get('name')`). Cleaned to <=200 chars
   * by the API. Note: CORS preflight in `server.ts` currently allows `authorization, content-type`.
   */
  readonly name: string;
}

export interface DownloadedFile {
  readonly bytes: Uint8Array;
  /** Value of the `Content-Type` header, or `null` when the response had none. */
  readonly contentType: string | null;
  /**
   * File name from `Content-Disposition` (`filename*` with UTF-8 charset and optional language tag
   * preferred, matched without case, then quoted or unquoted `filename` with `\` escapes decoded),
   * or `null` when absent.
   */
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
   * Uploads a file with `POST .../files?name=...` and raw bytes as body, sending the name in both the
   * `x-file-name` header (`encodeURIComponent(name)`) and `?name=`. `file-routes.ts` on `main` reads
   * `?name=`; sending both keeps that name round-trip exact and satisfies header-based callers. For
   * cross-origin browser calls, `server.ts` CORS preflight currently allows `authorization,
   * content-type`, so an origin policy allowing `x-file-name` is needed there. `Uint8Array` bodies
   * (and converted `Blob` bytes) let fetch set `Content-Length` itself (the API requires it); a sent
   * `Content-Type` is ignored by the API, which detects the type from the bytes. Never retried.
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
          headers: { 'content-type': contentType, 'x-file-name': encodedFileName(name) },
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

/** Percent-encodes a UTF-8 file name so `Headers` accepts it; lone surrogates become U+FFFD. */
function encodedFileName(name: string): string {
  try {
    return encodeURIComponent(name);
  } catch {
    return encodeURIComponent(name.replace(/[\uD800-\uDFFF]/g, '\uFFFD'));
  }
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

/**
 * Reads the name from a `Content-Disposition` value such as `attachment; filename="a"; filename*=UTF-8''b`.
 * Parameter keys and the `filename*` charset match without case, an RFC 5987 language tag between the
 * quotes is accepted, and `filename` may be quoted (with `\"`/`\\` escapes) or unquoted. Malformed or
 * non-UTF-8 `filename*` values (and an empty extended value beside a plain one) fall back to `filename`.
 */
function fileNameOfDisposition(disposition: string | null): string | null {
  if (disposition === null) return null;
  let encoded: string | undefined;
  let plain: string | undefined;
  for (const segment of dispositionSegments(disposition).slice(1)) {
    const equals = segment.indexOf('=');
    if (equals === -1) continue;
    const key = segment.slice(0, equals).trim().toLowerCase();
    const value = segment.slice(equals + 1).trim();
    if (key === 'filename*' && encoded === undefined) {
      encoded = value;
    } else if (key === 'filename' && plain === undefined) {
      plain = value;
    }
  }
  if (encoded !== undefined) {
    const decoded = decodeExtendedFilename(unquoteDispositionValue(encoded));
    if (decoded !== undefined && (decoded !== '' || plain === undefined)) {
      return decoded;
    }
  }
  return plain === undefined ? null : unquoteDispositionValue(plain);
}

/** Decodes `UTF-8'<language>'<percent-encoded>`; returns `undefined` so the caller uses `filename`. */
function decodeExtendedFilename(value: string): string | undefined {
  const firstQuote = value.indexOf("'");
  if (firstQuote === -1 || value.slice(0, firstQuote).toLowerCase() !== 'utf-8') {
    return undefined;
  }
  const secondQuote = value.indexOf("'", firstQuote + 1);
  if (secondQuote === -1) return undefined;
  try {
    return decodeURIComponent(value.slice(secondQuote + 1));
  } catch {
    return undefined;
  }
}

/** Splits a `Content-Disposition` on semicolons outside quotes (first segment is the type). */
function dispositionSegments(disposition: string): string[] {
  const segments: string[] = [];
  let start = 0;
  let quoted = false;
  for (let index = 0; index < disposition.length; index += 1) {
    const char = disposition.charAt(index);
    if (quoted && char === '\\' && index + 1 < disposition.length) {
      index += 1;
    } else if (char === '"') {
      quoted = !quoted;
    } else if (char === ';' && !quoted) {
      segments.push(disposition.slice(start, index));
      start = index + 1;
    }
  }
  segments.push(disposition.slice(start));
  return segments;
}

function unquoteDispositionValue(value: string): string {
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    const inner = value.slice(1, -1);
    let unquoted = '';
    for (let index = 0; index < inner.length; index += 1) {
      const char = inner.charAt(index);
      if (char === '\\' && index + 1 < inner.length) {
        index += 1;
        unquoted += inner.charAt(index);
      } else {
        unquoted += char;
      }
    }
    return unquoted;
  }
  return value;
}
