import { contentSaveKey } from './content-save-outbox.js';
import type { ContentSaveTarget } from './content-save-outbox.js';
import { downloadBlob } from './csv-download.js';
import { formatFileSize } from './file-client.js';
import type { FileClient, FileSettings, StoredFile } from './file-client.js';
import { createUploadId } from './file-uploads.js';
import type { FileUploads, PlaceFile, UploadSource, UploadView } from './file-uploads.js';

export interface PageFileAccessOptions {
  readonly target: ContentSaveTarget;
  readonly client: FileClient;
  readonly uploads: FileUploads;
}

interface LoadedImage {
  users: number;
  readonly controller: AbortController;
  readonly url: Promise<string>;
}

/**
 * The files of one open page. Images are loaded with the token of the user and shown through object
 * URLs. Closing the page releases all of them, so nothing of a page stays when the access to it ends.
 */
export class PageFileAccess {
  private settings: FileSettings | null = null;
  private readonly images = new Map<string, LoadedImage>();
  private readonly listeners = new Set<() => void>();
  private noticeText = '';
  private isClosed = false;

  constructor(private readonly options: PageFileAccessOptions) {
    options.client.settings().then(
      (settings) => {
        this.settings = settings;
        this.changed();
      },
      () => {
        // Then the server decides about each upload, which it does anyway.
      },
    );
  }

  get pageId(): string {
    return this.options.target.pageId;
  }

  /** False only if the server has said that it stores no files. */
  get canUpload(): boolean {
    return this.settings?.uploads !== false;
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  /** Something that no block can show, for example a file that was not accepted. */
  readonly getNotice = (): string => this.noticeText;

  notify(text: string): void {
    this.noticeText = text;
    this.changed();
  }

  /** Returns the files that may be uploaded, and says why the others are not. */
  accept<T extends { readonly name: string; readonly size: number }>(files: readonly T[]): T[] {
    if (!this.canUpload) {
      this.notify(
        'This server cannot store files. You can insert an image by its address: type /image.',
      );
      return [];
    }
    const maxBytes = this.settings?.maxBytes ?? Number.POSITIVE_INFINITY;
    const tooLarge = files.filter(({ size }) => size > maxBytes).map(({ name }) => `“${name}”`);
    this.notify(
      tooLarge.length === 0
        ? ''
        : `Not uploaded, because a file can have at most ${formatFileSize(maxBytes)}: ${tooLarge.join(', ')}`,
    );
    return files.filter(({ size }) => size <= maxBytes);
  }

  /** Starts an upload. The block with the ID must be in the page before the upload can end. */
  upload(name: string, source: UploadSource, id = createUploadId()): string {
    const { target, client, uploads } = this.options;
    uploads.add({ id, target, client, name, source });
    return id;
  }

  /** The upload of this user and tab with this ID, or undefined if another tab or person has it. */
  uploadOf(id: string): UploadView | undefined {
    const upload = this.options.uploads.get(id);
    if (upload === undefined) return undefined;
    return contentSaveKey(upload.target) === contentSaveKey(this.options.target)
      ? upload
      : undefined;
  }

  /** The source of any upload of this user and tab, for a block that was copied while it was waiting. */
  sourceOf(id: string): UploadSource | undefined {
    const upload = this.options.uploads.get(id);
    return upload?.target.subject === this.options.target.subject ? upload.source : undefined;
  }

  /** Asks the server about a file of any page. Fails if the user may not read that page. */
  detailsOf(pageId: string, fileId: string): Promise<StoredFile> {
    return this.options.client.details(pageId, fileId);
  }

  retry(id: string): void {
    this.options.uploads.retry(id);
  }

  cancel(id: string): void {
    this.options.uploads.cancel(id);
  }

  watchUploads(listener: () => void): () => void {
    return this.options.uploads.subscribe(listener);
  }

  /** Lets finished uploads change the blocks of the open page. */
  openPage(place: PlaceFile): () => void {
    return this.options.uploads.openPage(this.options.target, place);
  }

  placeWaiting(): void {
    this.options.uploads.placeWaiting(this.options.target);
  }

  /** Loads an image and shows it until the returned function is called. */
  showImage(
    fileId: string,
    show: (url: string) => void,
    onError: (error: unknown) => void,
  ): () => void {
    let image = this.images.get(fileId);
    if (image === undefined) {
      const controller = new AbortController();
      const url = this.options.client
        .download(this.pageId, fileId, controller.signal)
        .then((blob) => {
          if (controller.signal.aborted) throw new Error('The image is not needed any more');
          const created = URL.createObjectURL(blob);
          controller.signal.addEventListener('abort', () => URL.revokeObjectURL(created));
          return created;
        });
      image = { users: 0, controller, url };
      this.images.set(fileId, image);
    }
    const shown = image;
    shown.users += 1;
    let isNeeded = true;
    shown.url.then(
      (url) => {
        if (isNeeded) show(url);
      },
      (error: unknown) => {
        // The next one who asks tries again.
        if (this.images.get(fileId) === shown) this.images.delete(fileId);
        if (isNeeded) onError(error);
      },
    );
    return () => {
      if (!isNeeded) return;
      isNeeded = false;
      shown.users -= 1;
      if (shown.users > 0) return;
      if (this.images.get(fileId) === shown) this.images.delete(fileId);
      shown.controller.abort();
    };
  }

  async download(fileId: string, name: string): Promise<void> {
    const blob = await this.options.client.download(this.pageId, fileId);
    if (!this.isClosed) downloadBlob(name, blob);
  }

  close(): void {
    this.isClosed = true;
    for (const { controller } of this.images.values()) controller.abort();
    this.images.clear();
    this.listeners.clear();
  }

  private changed(): void {
    for (const listener of [...this.listeners]) listener();
  }
}
