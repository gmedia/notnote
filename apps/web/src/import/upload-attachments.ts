import type { EditorDocument, EditorNode } from '@notnote/editor';
import { ApiClientError, isValidStubSubject, parseErrorMessage } from '../api.js';
import type { FileSettings, StoredFile } from '../file-client.js';
import { storedFileAttributes } from '../editor/file-blocks.js';
import type { PlannedAttachment } from './attachments.js';
import { isAttachmentPlaceholder } from './attachments.js';

/** Default API limit (`DEFAULT_MAX_FILE_BYTES` on the API) when settings cannot be read. */
export const DEFAULT_IMPORT_MAX_FILE_BYTES = 20 * 1024 * 1024;

/** The slice of the file client an import needs; never exposes `remove`. */
export interface ImportFileUploader {
  settings(): Promise<FileSettings>;
  upload(pageId: string, data: Uint8Array, name: string, signal?: AbortSignal): Promise<StoredFile>;
}

export interface HttpImportUploaderOptions {
  readonly workspaceId: string;
  readonly subject: string;
  readonly baseUrl?: string;
  readonly fetchImpl?: typeof fetch;
  readonly signal?: AbortSignal;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Uploads bytes to the page-scoped files endpoint used by the editor (`POST .../pages/:id/files`),
 * with the same headers and response shape as `file-client.ts` over `fetch` so `fetchImpl` and
 * `AbortSignal` behave like every other request of the import.
 */
export function createHttpImportUploader(options: HttpImportUploaderOptions): ImportFileUploader {
  const { subject, workspaceId } = options;
  if (!isValidStubSubject(subject)) throw new Error('Invalid stub subject');
  const base = (options.baseUrl ?? '').replace(/\/+$/, '');
  const fetchImpl: typeof fetch =
    options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
  const authorization = `Bearer stub:${subject}`;

  const send = async (url: string, init: RequestInit, signal?: AbortSignal): Promise<Response> => {
    const combined =
      signal === undefined
        ? options.signal
        : options.signal === undefined
          ? signal
          : AbortSignal.any([signal, options.signal]);
    try {
      return await fetchImpl(url, {
        ...init,
        headers: { accept: 'application/json', authorization, ...init.headers },
        ...(combined === undefined ? {} : { signal: combined }),
      });
    } catch (error) {
      if (combined?.aborted === true) throw error;
      throw new ApiClientError('Could not reach the API', 0, 'network_error');
    }
  };

  return {
    async settings() {
      const res = await send(`${base}/v1/file-settings`, { method: 'GET' });
      if (!res.ok) {
        const failure = await parseErrorMessage(res);
        throw new ApiClientError(failure.message, res.status, failure.code);
      }
      const value: unknown = await res.json();
      if (!isRecord(value)) {
        throw new ApiClientError('Unexpected answer of the API', 200, 'invalid_response');
      }
      const rawMax = value['maxBytes'];
      const maxBytes =
        typeof rawMax === 'number' && Number.isFinite(rawMax) && rawMax > 0
          ? rawMax
          : DEFAULT_IMPORT_MAX_FILE_BYTES;
      return { uploads: value['uploads'] === true, maxBytes };
    },

    async upload(pageId, data, name, signal) {
      const url =
        `${base}/v1/workspaces/${encodeURIComponent(workspaceId)}` +
        `/pages/${encodeURIComponent(pageId)}/files?name=${encodeURIComponent(name)}`;
      const res = await send(
        url,
        {
          method: 'POST',
          headers: { 'content-type': 'application/octet-stream' },
          body: data.slice(),
        },
        signal,
      );
      if (!res.ok) {
        const failure = await parseErrorMessage(res);
        throw new ApiClientError(failure.message, res.status, failure.code);
      }
      const value: unknown = JSON.parse(await res.text());
      if (isRecord(value)) {
        const { id, pageId: storedPageId, name: storedName, type, size } = value;
        if (
          typeof id === 'string' &&
          id !== '' &&
          storedPageId === pageId &&
          typeof storedName === 'string' &&
          typeof type === 'string' &&
          typeof size === 'number'
        ) {
          return { id, pageId, name: storedName, type, size };
        }
      }
      throw new ApiClientError('Unexpected answer of the API', res.status, 'invalid_response');
    },
  };
}

export function isStorageNotConfiguredError(error: unknown): boolean {
  return (
    error instanceof ApiClientError &&
    (error.status === 501 ||
      error.code === 'storage_not_configured' ||
      error.code === 'files_not_configured')
  );
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) {
    throw signal.reason ?? new DOMException('Import aborted', 'AbortError');
  }
}

function fallbackText(node: EditorNode, ref: PlannedAttachment | undefined): string {
  const name =
    ref?.name ?? (typeof node.attrs?.['name'] === 'string' ? node.attrs['name'] : 'File');
  const alt = ref?.alt ?? null;
  return alt !== null && alt !== '' && alt !== name ? `${alt} (${name})` : name || 'File';
}

export interface PlacePageAttachmentsInput {
  readonly document: EditorDocument;
  readonly attachments: readonly PlannedAttachment[];
  /** The real NotNote page ID of this body. Every upload and block `pageId` belongs to it. */
  readonly pageId: string;
  readonly label: string;
  readonly uploader: ImportFileUploader;
  readonly bytesByPath: ReadonlyMap<string, Uint8Array>;
  readonly getSettings: () => Promise<FileSettings | null>;
  readonly signal?: AbortSignal;
  readonly onStorageNotConfigured: () => void;
  readonly onOversize: (path: string, size: number, maxBytes: number) => void;
  readonly onUploadFailed: (name: string, path: string, label: string, error: unknown) => void;
}

export interface PlacedAttachments {
  readonly document: EditorDocument;
  readonly uploadedCount: number;
  readonly uploadedPaths: readonly string[];
}

/**
 * Uploads each referenced ZIP entry once for this page, then rewrites every placeholder in the
 * document to its stored block or, on failure, to plain text naming the file.
 *
 * Never calls DELETE. A failure of one attachment never fails the page; only `signal` aborts.
 */
export async function placePageAttachments(
  input: PlacePageAttachmentsInput,
): Promise<PlacedAttachments> {
  const { signal, uploader } = input;
  if (input.attachments.length === 0) {
    return { document: input.document, uploadedCount: 0, uploadedPaths: [] };
  }
  throwIfAborted(signal);
  const settings = await input.getSettings();
  throwIfAborted(signal);

  const maxBytes = settings?.maxBytes ?? DEFAULT_IMPORT_MAX_FILE_BYTES;
  const refByPath = new Map<string, PlannedAttachment>();
  for (const ref of input.attachments) {
    if (!refByPath.has(ref.path)) refByPath.set(ref.path, ref);
  }

  const uploaded = new Map<string, StoredFile>();
  const uploadedPaths: string[] = [];
  let storageDown = settings !== null && !settings.uploads;
  if (storageDown) input.onStorageNotConfigured();

  for (const [path, ref] of refByPath) {
    throwIfAborted(signal);
    if (storageDown) break;
    const bytes = input.bytesByPath.get(path);
    if (bytes === undefined) {
      input.onUploadFailed(ref.name, path, input.label, new Error('file bytes are missing'));
      continue;
    }
    if (bytes.byteLength > maxBytes) {
      input.onOversize(path, bytes.byteLength, maxBytes);
      continue;
    }
    const shortName = path.slice(path.lastIndexOf('/') + 1) || ref.name;
    try {
      const stored = await uploader.upload(input.pageId, bytes, shortName, signal);
      throwIfAborted(signal);
      uploaded.set(path, { ...stored, pageId: input.pageId });
      uploadedPaths.push(path);
    } catch (error) {
      throwIfAborted(signal);
      if (isStorageNotConfiguredError(error)) {
        input.onStorageNotConfigured();
        break;
      }
      input.onUploadFailed(ref.name, path, input.label, error);
    }
  }

  const refByUploadId = new Map(input.attachments.map((ref) => [ref.uploadId, ref]));
  const visit = (node: EditorNode): EditorNode => {
    if (isAttachmentPlaceholder(node)) {
      const rawUploadId = node.attrs?.['uploadId'];
      const ref = typeof rawUploadId === 'string' ? refByUploadId.get(rawUploadId) : undefined;
      const stored = ref === undefined ? undefined : uploaded.get(ref.path);
      if (stored !== undefined) {
        if (node.type === 'image') {
          return {
            type: 'image',
            attrs: { ...storedFileAttributes('image', stored), alt: ref?.alt ?? null },
          };
        }
        return { type: 'file', attrs: storedFileAttributes('file', stored) };
      }
      return {
        type: 'paragraph',
        content: [{ type: 'text', text: fallbackText(node, ref) }],
      };
    }
    if (node.content === undefined) return node;
    return { ...node, content: node.content.map(visit) };
  };

  return {
    document: { type: 'doc', content: input.document.content.map(visit) },
    uploadedCount: uploadedPaths.length,
    uploadedPaths,
  };
}
