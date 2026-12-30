import type { Readable } from 'node:stream';
import { NotNoteError } from '@notnote/shared';
import { cleanFileName, measureContent, type FileContent } from './file-content.js';
import type { ByteRange, ObjectStorage } from './s3-storage.js';

/** The page that a request names, and who asks. All are UUIDs in lower case. */
export interface FileTarget {
  readonly workspaceId: string;
  readonly pageId: string;
  readonly userId: string;
}

export interface PageFileDto {
  readonly id: string;
  readonly pageId: string;
  readonly name: string;
  readonly type: string;
  readonly size: number;
  readonly sha256: string;
  readonly createdAt: string;
}

/**
 * The records of the files. Every method checks the access to the page with fresh grants. The page
 * must be the one that the file belongs to: another page never opens it.
 */
export interface PageFilesStore {
  /** Needs `edit`. The file stays invisible until `finish`. Returns its new ID. */
  begin(target: FileTarget, name: string): Promise<string>;
  /** Needs `edit` still, because the upload may have taken long. */
  finish(target: FileTarget, fileId: string, content: FileContent): Promise<PageFileDto>;
  /** Forgets an upload that failed. */
  discard(target: FileTarget, fileId: string): Promise<void>;
  /** Needs `read`. */
  find(target: FileTarget, fileId: string): Promise<PageFileDto>;
  /** Needs `edit`. The object is deleted later. */
  remove(target: FileTarget, fileId: string): Promise<void>;
}

export interface Upload {
  readonly name: string;
  readonly size: number;
  readonly body: AsyncIterable<Uint8Array>;
  readonly signal?: AbortSignal;
}

export interface PageFilesOptions {
  readonly store: PageFilesStore;
  readonly storage: ObjectStorage;
  readonly maxBytes: number;
  /** Told about failures of the storage, which a client only sees as a code. */
  readonly onStorageError?: (error: unknown) => void;
}

export interface PageFiles {
  readonly maxBytes: number;
  upload(target: FileTarget, upload: Upload): Promise<PageFileDto>;
  find(target: FileTarget, fileId: string): Promise<PageFileDto>;
  read(
    target: FileTarget,
    file: PageFileDto,
    range?: ByteRange,
    signal?: AbortSignal,
  ): Promise<Readable>;
  remove(target: FileTarget, fileId: string): Promise<void>;
}

/** 20 MB. */
export const DEFAULT_MAX_FILE_BYTES = 20 * 1_048_576;

/** The migration `0005` expects that every upload has ended one hour after it began. */
export const UPLOAD_LIMIT_MS = 30 * 60_000;

/** Only IDs that the server made, so nothing that a user typed is ever part of a key. */
export function storageKey(workspaceId: string, fileId: string): string {
  return `workspaces/${workspaceId}/files/${fileId}`;
}

export function fileNotFound(): NotNoteError {
  return new NotNoteError('file_not_found', 'File not found');
}

export function createPageFiles(options: PageFilesOptions): PageFiles {
  const { store, storage, maxBytes, onStorageError } = options;

  async function fromStorage<T>(
    signal: AbortSignal | undefined,
    run: () => Promise<T>,
  ): Promise<T> {
    try {
      return await run();
    } catch (error) {
      if (error instanceof NotNoteError) throw error;
      // A client that left is not a failure of the storage.
      if (signal?.aborted !== true) onStorageError?.(error);
      throw new NotNoteError('storage_unavailable', 'The file storage did not work. Try again.', {
        cause: error,
      });
    }
  }

  /**
   * The record goes first: as long as it is there, the clean-up finds the object. A failure here is
   * only reported, because the clean-up repeats both steps and the caller needs the first error.
   */
  async function forget(target: FileTarget, fileId: string): Promise<void> {
    try {
      await store.discard(target, fileId);
      await storage.delete(storageKey(target.workspaceId, fileId));
    } catch (error) {
      onStorageError?.(error);
    }
  }

  return {
    maxBytes,

    async upload(target, { name, size, body, signal }) {
      if (size > maxBytes)
        throw new NotNoteError('file_too_large', `A file can have at most ${maxBytes} bytes`);
      const fileId = await store.begin(target, cleanFileName(name));
      const content = measureContent(body);
      const limit = AbortSignal.timeout(UPLOAD_LIMIT_MS);
      const stop = signal === undefined ? limit : AbortSignal.any([signal, limit]);
      try {
        const key = storageKey(target.workspaceId, fileId);
        await fromStorage(signal, () => storage.put(key, content.stream, size, stop));
        return await store.finish(target, fileId, content.read());
      } catch (error) {
        await forget(target, fileId);
        throw error;
      }
    },

    find: (target, fileId) => store.find(target, fileId),

    read: (target, file, range, signal) =>
      fromStorage(signal, () =>
        storage.get(storageKey(target.workspaceId, file.id), range, signal),
      ),

    remove: (target, fileId) => store.remove(target, fileId),
  };
}
