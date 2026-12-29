import { ApiClientError, isValidStubSubject, parseErrorMessage } from './api.js';
import type { HttpApiClientOptions as ClientOpts } from './api.js';
import { REMOTE_ORIGIN } from './collab-client.js';
import { createDoc, encodeVisibleState, replayUpdates, tryApplyUpdate } from './safe-update.js';
import * as Y from 'yjs';

export const CONTENT_FIELD = 'content';
export const APPEND_TIMEOUT_MS = 15_000;
export const CONTENT_LOAD_ORIGIN: symbol = Symbol('notnote-content-load-origin');
type UpdateRow = { readonly seq: string; readonly update: string; readonly createdAt: string };
type LogEntry = { readonly seq: string; readonly update: string };
type FetchFn = (afterSeq: string, limit: number) => Promise<ReplayPage>;
type AppendResult = { readonly seq: string; readonly createdAt: string };
export type ReplayPage = {
  readonly updates: readonly UpdateRow[];
  readonly nextAfterSeq: string;
  /** Missing in answers of an API that never cuts a reply below the limit. */
  readonly hasMore?: boolean;
};
export type ContentSaveState = 'ready' | 'dirty' | 'saving' | 'saved' | 'error';
export interface ContentSaveTrackerOptions<T = string> {
  readonly getEncoded: () => T;
  readonly append: (encoded: T) => Promise<unknown>;
  readonly onChange?: (state: ContentSaveState, saving: boolean) => void;
}
export function encodeBase64(data: Uint8Array): string {
  let s = '';
  for (let i = 0; i < data.length; i += 32768)
    s += String.fromCharCode(...data.subarray(i, i + 32768));
  return btoa(s);
}
export function decodeBase64(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}
export function encodeStateUpdate(document: Y.Doc): string {
  return encodeBase64(encodeVisibleState(document));
}
export function isLocalEditOrigin(origin: unknown): boolean {
  return origin !== REMOTE_ORIGIN && origin !== CONTENT_LOAD_ORIGIN;
}
export function applyLogToDoc(
  document: Y.Doc,
  entries: readonly LogEntry[],
  onFailure?: () => void,
): string {
  if (entries.length === 0) return '0';
  const sorted = [...entries].sort((a, b) => {
    const diff = BigInt(a.seq) - BigInt(b.seq);
    return diff < 0n ? -1 : diff > 0n ? 1 : 0;
  });
  const unreadable = replayUpdates(
    document,
    sorted.map((entry) => decodeBase64(entry.update)),
    CONTENT_LOAD_ORIGIN,
    onFailure,
  );
  if (unreadable > 0) console.error(`Skipped ${unreadable} unreadable page updates`);
  return sorted[sorted.length - 1]?.seq ?? '0';
}
/**
 * Yjs drops all parked rows together with a broken one, also rows of earlier answers. Applying the
 * whole log again brings them back, unless another broken row takes them along once more, so this
 * goes on until nothing new appears.
 */
function recoverDroppedRows(doc: Y.Doc, rows: readonly LogEntry[]): void {
  const updates = rows.map((row) => decodeBase64(row.update));
  let known = '';
  let failed = true;
  while (failed && known !== encodeBase64(Y.encodeStateVector(doc))) {
    known = encodeBase64(Y.encodeStateVector(doc));
    failed = false;
    replayUpdates(doc, updates, CONTENT_LOAD_ORIGIN, () => {
      failed = true;
    });
  }
}
/**
 * Reads the whole update log of a page. The log has no length limit, because live editing stores
 * one row per keystroke. Each answer has to move the cursor forward, so the loop always ends. The API
 * also cuts an answer by its size, so a short one is the end only if `hasMore` does not object.
 */
export async function loadPageContent(doc: Y.Doc, pageFn: FetchFn, limit = 500): Promise<string> {
  let afterSeq = '0';
  let maxSeq = '0';
  const rows: LogEntry[] = [];
  let failed = false;
  for (;;) {
    const p = await pageFn(afterSeq, limit);
    rows.push(...p.updates);
    const max = applyLogToDoc(doc, p.updates, () => {
      failed = true;
    });
    if (p.updates.length > 0 && BigInt(max) > BigInt(maxSeq)) maxSeq = max;
    if (!(p.hasMore ?? p.updates.length >= limit)) {
      if (failed) recoverDroppedRows(doc, rows);
      return maxSeq;
    }
    // More rows may follow, so stopping here would show an incomplete page as complete.
    if (BigInt(p.nextAfterSeq) <= BigInt(afterSeq))
      throw new Error('Page update cursor did not advance');
    afterSeq = p.nextAfterSeq;
  }
}
/** `onLoaded` gets the state vector of the log, without the other content of `doc`. */
export async function loadPageContentAtOnce(
  doc: Y.Doc,
  pageFn: FetchFn,
  limit = 500,
  onLoaded?: (vector: Uint8Array) => void,
): Promise<string> {
  const persisted = createDoc();
  try {
    const seq = await loadPageContent(persisted, pageFn, limit);
    if (!tryApplyUpdate(doc, encodeVisibleState(persisted), CONTENT_LOAD_ORIGIN))
      throw new Error('Stored page content cannot be read');
    onLoaded?.(Y.encodeStateVector(persisted));
    return seq;
  } finally {
    persisted.destroy();
  }
}
export type PageUpdatesClientOptions = ClientOpts & { workspaceId: string; pageId: string };
export type PageUpdatesClient = {
  replay(afterSeq: string, limit?: number, signal?: AbortSignal): Promise<ReplayPage>;
  append(encoded: string): Promise<AppendResult>;
};
export async function withTimeout<T>(
  timeoutMs: number,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`No answer within ${timeoutMs / 1_000} seconds`));
      controller.abort();
    }, timeoutMs);
  });
  try {
    return await Promise.race([run(controller.signal), expired]);
  } finally {
    clearTimeout(timer);
  }
}
export function createPageUpdatesClient(options: PageUpdatesClientOptions): PageUpdatesClient {
  const { subject, workspaceId, pageId } = options;
  if (!isValidStubSubject(subject)) throw new Error('Invalid stub subject');
  const base = (options.baseUrl ?? '').replace(/\/+$/, '');
  const fetchImpl: typeof fetch = options.fetchImpl ?? ((i, init) => globalThis.fetch(i, init));
  const path = `/v1/workspaces/${encodeURIComponent(workspaceId)}/pages/${encodeURIComponent(pageId)}/updates`;
  const send = async <T>(
    method: 'GET' | 'POST',
    url: string,
    body?: string,
    signal?: AbortSignal,
  ): Promise<T> => {
    const auth = `Bearer stub:${subject}`;
    const headers: Record<string, string> = { accept: 'application/json', authorization: auth };
    if (body !== undefined) headers['content-type'] = 'application/json';
    const init: RequestInit = {
      method,
      headers,
      ...(body !== undefined ? { body } : {}),
      ...(signal !== undefined ? { signal } : {}),
    };
    const res = await fetchImpl(`${base}${url}`, init);
    if (!res.ok) {
      const { code } = await parseErrorMessage(res);
      throw new ApiClientError(`Request failed with status ${res.status}`, res.status, code);
    }
    return (await res.json()) as T;
  };
  return {
    replay: (a, limit = 500, signal) =>
      send(
        'GET',
        `${path}?afterSeq=${encodeURIComponent(a)}&limit=${limit}&partial=true`,
        undefined,
        signal,
      ),
    append: (encoded) =>
      withTimeout(APPEND_TIMEOUT_MS, (signal) =>
        send('POST', path, JSON.stringify({ update: encoded }), signal),
      ),
  };
}
export class ContentSaveTracker<T = string> {
  state: ContentSaveState = 'ready';
  private revision = 0;
  private savedRevision = 0;
  private queuedRevision = -1;
  private inFlight: Promise<void> | null = null;
  constructor(private readonly options: ContentSaveTrackerOptions<T>) {}
  get currentRevision(): number {
    return this.revision;
  }
  get isSaving(): boolean {
    return this.inFlight !== null || this.state === 'saving';
  }
  get hasUnsavedEdits(): boolean {
    return this.savedRevision < this.revision;
  }
  get hasUnqueuedEdits(): boolean {
    return this.hasUnsavedEdits && !this.isQueued(this.revision);
  }
  isQueued(revision: number): boolean {
    return this.queuedRevision >= revision;
  }
  markDirty(): void {
    this.revision += 1;
    this.setState('dirty');
  }
  restoreQueued(failed: boolean): number {
    this.revision += 1;
    this.markQueued(this.revision);
    this.setState(failed ? 'error' : 'dirty');
    return this.revision;
  }
  markQueued(revision: number): void {
    this.queuedRevision = Math.max(this.queuedRevision, revision);
  }
  markQueueSaved(revision: number): void {
    this.savedRevision = Math.max(this.savedRevision, revision);
    if (this.inFlight === null) this.setState(this.hasUnsavedEdits ? 'dirty' : 'saved');
  }
  markQueueFailed(revision: number): void {
    if (this.inFlight === null && this.hasUnsavedEdits && this.revision === revision)
      this.setState('error');
  }
  /** `encoded` replaces a new snapshot. It must contain every edit up to now. */
  saveNow(encoded?: T): Promise<void> {
    if (this.inFlight !== null) return this.inFlight;
    const captured = this.revision;
    this.setState('saving');
    const promise = this.options.append(encoded ?? this.options.getEncoded()).then(
      () => {
        this.inFlight = null;
        this.savedRevision = Math.max(this.savedRevision, captured);
        this.setState(this.hasUnsavedEdits ? 'dirty' : 'saved');
      },
      (error: unknown) => {
        this.inFlight = null;
        this.setState('error');
        throw error;
      },
    );
    this.inFlight = promise;
    return promise;
  }
  private setState(next: ContentSaveState): void {
    this.state = next;
    this.options.onChange?.(next, next === 'saving' || this.inFlight !== null);
  }
}
