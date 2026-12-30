import { contentSaveKey } from './content-save-outbox.js';
import type { ContentSaveTarget } from './content-save-outbox.js';
import { describeFileError } from './file-client.js';
import type { FileClient, StoredFile } from './file-client.js';
import { contentUnloadGuard } from './unload-guard.js';
import type { UnloadGuard } from './unload-guard.js';

/** What is uploaded: a file of the user, or a copy of a file that the user can read. */
export type UploadSource =
  | {
      readonly kind: 'file';
      readonly file: Blob;
      /** The same bytes with the type of an image that was found in them. Null for other files. */
      readonly preview: Blob | null;
    }
  | { readonly kind: 'copy'; readonly pageId: string; readonly fileId: string };

export interface NewUpload {
  /** The same ID is in the block that waits for the file. */
  readonly id: string;
  readonly target: ContentSaveTarget;
  readonly name: string;
  readonly source: UploadSource;
  readonly client: FileClient;
}

/**
 * - `waiting`: others go first.
 * - `sending`: the bytes are on their way.
 * - `placing`: the file is stored, and its block in the page does not know it yet.
 * - `unplaced`: the block is gone, for example after undo. Undo in any tab can bring it back, so the
 *   upload waits for it as long as this tab is open, also when the user has left the page.
 */
export type UploadStatus = 'waiting' | 'sending' | 'placing' | 'unplaced' | 'failed';

export interface UploadView {
  readonly id: string;
  readonly target: ContentSaveTarget;
  readonly name: string;
  readonly source: UploadSource;
  readonly status: UploadStatus;
  /** From 0 to 1. */
  readonly progress: number;
  /** Why it failed. */
  readonly message: string;
  readonly canRetry: boolean;
  /**
   * A change of the stored page with this file was sent. Its answer can get lost although the page
   * has the file, so from then on the file is never deleted here. At worst it stays unused.
   */
  readonly mayBeInPage: boolean;
}

/** Puts a stored file into the block that waits for it. False if no block waits for it or has it. */
export type PlaceFile = (uploadId: string, file: StoredFile) => boolean;

export interface FileUploadsOptions {
  readonly guard?: Pick<UnloadGuard, 'setHeld'>;
  /** Does the same for a page that is not open. Without it, such a file waits for its page. */
  readonly placeInClosedPage?: PlaceInClosedPage;
}

/**
 * `claim` must be called directly before the page is changed. When it returns false, the upload was
 * cancelled, its file is gone, and the page must stay as it is.
 */
export type PlaceInClosedPage = (
  upload: UploadView,
  file: StoredFile,
  claim: () => boolean,
) => Promise<boolean>;

interface Entry extends NewUpload {
  status: UploadStatus;
  progress: number;
  message: string;
  canRetry: boolean;
  mayBeInPage: boolean;
  file: StoredFile | null;
  controller: AbortController;
}

const MAX_PARALLEL = 3;

/** An own source of IDs, because `crypto.randomUUID` only exists on pages with HTTPS. */
export function createUploadId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * The uploads of this tab. They do not belong to an editor: a user can go to another page, and the
 * upload goes on and still finds its block. Only closing the tab ends it, and the browser asks before.
 */
export class FileUploads {
  private readonly entries = new Map<string, Entry>();
  private readonly listeners = new Set<() => void>();
  private readonly openPages = new Map<string, PlaceFile>();
  private failed: readonly UploadView[] = [];

  constructor(private readonly options: FileUploadsOptions = {}) {}

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  get(id: string): UploadView | undefined {
    return this.entries.get(id);
  }

  /** Failed uploads of pages that are not open. In an open page the block shows the failure. */
  readonly getFailed = (): readonly UploadView[] => this.failed;

  add(upload: NewUpload): void {
    this.entries.set(upload.id, {
      ...upload,
      status: 'waiting',
      progress: 0,
      message: '',
      canRetry: false,
      mayBeInPage: false,
      file: null,
      controller: new AbortController(),
    });
    this.startNext();
  }

  retry(id: string): void {
    const entry = this.entries.get(id);
    if (entry?.status !== 'failed') return;
    entry.controller = new AbortController();
    if (entry.file !== null) void this.place(entry, entry.file);
    else {
      entry.status = 'waiting';
      entry.progress = 0;
      this.startNext();
    }
  }

  /** Ends an upload and forgets it. The caller removes the block. */
  cancel(id: string): void {
    const entry = this.entries.get(id);
    if (entry === undefined) return;
    this.entries.delete(id);
    entry.controller.abort();
    this.removeFile(entry);
    this.startNext();
  }

  /** Says that a page is open, and how to reach its blocks. Returns how to say that it is closed. */
  openPage(target: ContentSaveTarget, place: PlaceFile): () => void {
    const key = contentSaveKey(target);
    this.openPages.set(key, place);
    this.placeWaiting(target);
    this.changed();
    return () => {
      if (this.openPages.get(key) !== place) return;
      this.openPages.delete(key);
      this.changed();
    };
  }

  /**
   * Tries again to place files in an open page. Call it when blocks have appeared, for example after
   * redo, or with the change of an earlier try whose answer was lost.
   */
  placeWaiting(target: ContentSaveTarget): void {
    const place = this.openPages.get(contentSaveKey(target));
    if (place === undefined) return;
    let isChanged = false;
    for (const { id, file, status } of this.of(target)) {
      if (file === null || (status !== 'unplaced' && status !== 'failed')) continue;
      if (place(id, file)) isChanged = this.entries.delete(id);
    }
    if (isChanged) this.changed();
  }

  private of(target: ContentSaveTarget): Entry[] {
    const key = contentSaveKey(target);
    return [...this.entries.values()].filter((entry) => contentSaveKey(entry.target) === key);
  }

  private startNext(): void {
    const entries = [...this.entries.values()];
    let free = MAX_PARALLEL - entries.filter(({ status }) => status === 'sending').length;
    for (const entry of entries) {
      if (free <= 0) break;
      if (entry.status !== 'waiting') continue;
      free -= 1;
      void this.send(entry);
    }
    this.changed();
  }

  private isCurrent(entry: Entry): boolean {
    return this.entries.get(entry.id) === entry;
  }

  private async send(entry: Entry): Promise<void> {
    const { client, source, target, name } = entry;
    const { signal } = entry.controller;
    entry.status = 'sending';
    try {
      const file =
        source.kind === 'file'
          ? source.file
          : await client.download(source.pageId, source.fileId, signal);
      const onProgress = (part: number): void => {
        entry.progress = part;
        this.changed();
      };
      entry.file = await client.upload(target.pageId, file, name, { signal, onProgress });
    } catch (error) {
      this.fail(entry, error);
      return;
    }
    if (this.isCurrent(entry)) {
      await this.place(entry, entry.file);
      this.startNext();
    } else this.removeFile(entry);
  }

  private async place(entry: Entry, file: StoredFile): Promise<void> {
    entry.status = 'placing';
    this.changed();
    const placeHere = this.openPages.get(contentSaveKey(entry.target));
    if (placeHere !== undefined) {
      if (placeHere(entry.id, file)) this.entries.delete(entry.id);
      else entry.status = 'unplaced';
      this.changed();
      return;
    }
    const claim = (): boolean => {
      if (!this.isCurrent(entry)) return false;
      entry.mayBeInPage = true;
      return true;
    };
    try {
      const isPlaced = (await this.options.placeInClosedPage?.(entry, file, claim)) ?? false;
      if (!this.isCurrent(entry)) return;
      entry.status = 'unplaced';
      // The page may have been opened again meanwhile, from content without the file.
      this.placeWaiting(entry.target);
      if (isPlaced) this.entries.delete(entry.id);
      this.changed();
    } catch (error) {
      this.fail(entry, error);
    }
  }

  private fail(entry: Entry, error: unknown): void {
    if (!this.isCurrent(entry)) return;
    entry.status = 'failed';
    Object.assign(entry, describeFileError(error));
    this.startNext();
  }

  /** Deletes the file of an upload that the user has cancelled, unless a page can show it. */
  private removeFile({ client, file, mayBeInPage }: Entry): void {
    if (file === null || mayBeInPage) return;
    client.remove(file.pageId, file.id).catch(() => {
      // The file stays without a block until its page is deleted. Nobody has to act on that.
    });
  }

  private changed(): void {
    const entries = [...this.entries.values()];
    const isAtRisk = entries.some(({ status }) => status !== 'unplaced');
    (this.options.guard ?? contentUnloadGuard).setHeld(this, isAtRisk);
    const failed = entries.filter(
      ({ status, target }) => status === 'failed' && !this.openPages.has(contentSaveKey(target)),
    );
    if (failed.length > 0 || this.failed.length > 0)
      this.failed = failed.map((entry) => ({ ...entry }));
    for (const listener of [...this.listeners]) listener();
  }
}
