import { ApiClientError, isValidStubSubject, parseErrorMessage } from './api.js';
import type { HttpApiClientOptions } from './api.js';

/** A file as the server has measured it. */
export interface StoredFile {
  readonly id: string;
  readonly pageId: string;
  readonly name: string;
  readonly type: string;
  readonly size: number;
}

export interface FileSettings {
  /** False when this server has no storage for files. */
  readonly uploads: boolean;
  readonly maxBytes: number;
}

export interface UploadOptions {
  readonly signal: AbortSignal;
  /** Called with the part that was sent, from 0 to 1. */
  readonly onProgress: (part: number) => void;
}

export interface FileClient {
  settings(): Promise<FileSettings>;
  upload(pageId: string, file: Blob, name: string, options: UploadOptions): Promise<StoredFile>;
  /** What the server knows about a file. The page can say something else about it. */
  details(pageId: string, fileId: string): Promise<StoredFile>;
  /** The token goes into a header and never into an address, so a file has no address to share. */
  download(pageId: string, fileId: string, signal?: AbortSignal): Promise<Blob>;
  remove(pageId: string, fileId: string): Promise<void>;
}

export type FileClientOptions = HttpApiClientOptions & { readonly workspaceId: string };

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null;
}

function readStoredFile(text: string): StoredFile {
  const value: unknown = JSON.parse(text);
  if (isRecord(value)) {
    const { id, pageId, name, type, size } = value;
    if (
      typeof id === 'string' &&
      typeof pageId === 'string' &&
      typeof name === 'string' &&
      typeof type === 'string' &&
      typeof size === 'number'
    )
      return { id, pageId, name, type, size };
  }
  throw new ApiClientError('Unexpected answer of the API', 200, null);
}

const unreachable = (): ApiClientError =>
  new ApiClientError('Could not reach the API', 0, 'network_error');

const aborted = (): DOMException => new DOMException('The upload was cancelled', 'AbortError');

export function createFileClient(options: FileClientOptions): FileClient {
  const { subject, workspaceId, baseUrl = '' } = options;
  if (!isValidStubSubject(subject)) throw new Error('Invalid stub subject');
  const fetchImpl: typeof fetch =
    options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
  const base = baseUrl.replace(/\/+$/, '');
  const authorization = `Bearer stub:${subject}`;
  const filesUrl = (pageId: string): string =>
    `${base}/v1/workspaces/${encodeURIComponent(workspaceId)}/pages/${encodeURIComponent(pageId)}/files`;

  const send = async (url: string, method = 'GET', signal?: AbortSignal): Promise<Response> => {
    let response: Response;
    try {
      response = await fetchImpl(url, {
        method,
        headers: { authorization },
        ...(signal === undefined ? {} : { signal }),
      });
    } catch (error) {
      if (signal?.aborted === true) throw error;
      throw unreachable();
    }
    if (response.ok) return response;
    const { message, code } = await parseErrorMessage(response);
    throw new ApiClientError(message, response.status, code);
  };

  return {
    async settings() {
      const value: unknown = await (await send(`${base}/v1/file-settings`)).json();
      if (!isRecord(value) || typeof value['maxBytes'] !== 'number')
        throw new ApiClientError('Unexpected answer of the API', 200, null);
      return { uploads: value['uploads'] === true, maxBytes: value['maxBytes'] };
    },

    // `fetch` cannot tell how much it has sent.
    upload: (pageId, file, name, { signal, onProgress }) =>
      new Promise((resolve, reject) => {
        if (signal.aborted) {
          reject(aborted());
          return;
        }
        const request = new XMLHttpRequest();
        request.open('POST', `${filesUrl(pageId)}?name=${encodeURIComponent(name)}`);
        request.setRequestHeader('authorization', authorization);
        request.setRequestHeader('content-type', 'application/octet-stream');
        request.upload.addEventListener('progress', ({ loaded, total }) => {
          if (total > 0) onProgress(loaded / total);
        });
        request.addEventListener('error', () => reject(unreachable()));
        request.addEventListener('abort', () => reject(aborted()));
        request.addEventListener('load', () => {
          const { status, responseText } = request;
          if (status === 201) {
            try {
              resolve(readStoredFile(responseText));
            } catch (error) {
              reject(error);
            }
            return;
          }
          void parseErrorMessage(new Response(responseText)).then(({ message, code }) =>
            reject(new ApiClientError(message, status, code)),
          );
        });
        signal.addEventListener('abort', () => request.abort(), { once: true });
        request.send(file);
      }),

    async details(pageId, fileId) {
      const url = `${filesUrl(pageId)}/${encodeURIComponent(fileId)}/details`;
      return readStoredFile(await (await send(url)).text());
    },

    async download(pageId, fileId, signal) {
      const url = `${filesUrl(pageId)}/${encodeURIComponent(fileId)}`;
      return (await send(url, 'GET', signal)).blob();
    },

    async remove(pageId, fileId) {
      await send(`${filesUrl(pageId)}/${encodeURIComponent(fileId)}`, 'DELETE');
    },
  };
}

const SIZE_UNITS = ['bytes', 'KB', 'MB', 'GB'] as const;

export function formatFileSize(bytes: number): string {
  let value = bytes;
  let unit = 0;
  while (value >= 1_024 && unit < SIZE_UNITS.length - 1) {
    value /= 1_024;
    unit += 1;
  }
  const digits = unit === 0 || value >= 10 ? 0 : 1;
  return `${Number(value.toFixed(digits))} ${SIZE_UNITS[unit]}`;
}

/** What a person can do about a failure. `canRetry` is false when the same would happen again. */
export function describeFileError(error: unknown): {
  readonly message: string;
  readonly canRetry: boolean;
} {
  const code = error instanceof ApiClientError ? error.code : null;
  switch (code) {
    case 'file_too_large':
      return { message: 'The file is too large for this server.', canRetry: false };
    case 'storage_not_configured':
      return { message: 'This server cannot store files.', canRetry: false };
    case 'forbidden':
      return { message: 'You can no longer edit this page.', canRetry: false };
    case 'page_not_found':
    case 'workspace_not_found':
      return { message: 'The page is gone, or you no longer have access to it.', canRetry: false };
    case 'file_not_found':
      return {
        message: 'The file does not exist, or you do not have access to it.',
        canRetry: false,
      };
    case 'newer_page':
      return {
        message: 'The page was changed with a newer version of NotNote. Reload this tab.',
        canRetry: false,
      };
    case 'network_error':
      return { message: 'The server could not be reached.', canRetry: true };
    case 'storage_unavailable':
      return { message: 'The file storage did not work.', canRetry: true };
    default:
      return { message: 'Something went wrong.', canRetry: true };
  }
}
