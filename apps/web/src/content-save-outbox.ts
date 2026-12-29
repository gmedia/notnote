import { ApiClientError, isAccessDenied } from './api.js';
import { ContentTooLargeError, TOO_LARGE_MESSAGE } from './content-changes.js';
import type { ContentChanges } from './content-changes.js';
import type { PageUpdatesClient } from './page-content-sync.js';

export type ContentSaveResult =
  { readonly state: 'saved' } | { readonly state: 'error'; readonly message: string };

export interface PendingContentSaveInput {
  readonly workspaceId: string;
  readonly pageId: string;
  readonly subject: string;
  /** The whole content. A reopened editor shows it, also before the page has loaded. */
  readonly encoded: string;
  /** What to send. Without it, `encoded` is sent. */
  readonly changes?: ContentChanges;
  /** Older saves whose content this one contains, so they are done when this one is. */
  readonly replaces?: readonly PendingContentSaveInput[];
  readonly client: PageUpdatesClient;
}

export type ContentSaveTarget = Pick<PendingContentSaveInput, 'workspaceId' | 'pageId' | 'subject'>;

export interface FailedContentSave {
  readonly key: string;
  readonly workspaceId: string;
  readonly pageId: string;
  readonly subject: string;
  readonly message: string;
  /** Another attempt cannot succeed, because the change does not fit in the requests of the API. */
  readonly tooLarge: boolean;
}

export interface ContentSaveOutboxOptions {
  readonly retryDelaysMs?: readonly number[];
  readonly onFailure?: (failure: FailedContentSave) => void;
}

export interface ContentSaveEvent {
  readonly type: 'queued' | 'saved' | 'failed' | 'discarded';
  readonly input: PendingContentSaveInput;
}

interface StoredFailure {
  readonly input: PendingContentSaveInput;
  message: string;
  /** The same request would get the same answer, so only the user may cause another attempt. */
  permanent: boolean;
  tooLarge: boolean;
}

interface FailedAttempt {
  readonly state: 'error';
  readonly message: string;
  readonly permanent: boolean;
  readonly tooLarge: boolean;
}

const DEFAULT_RETRY_DELAYS_MS: readonly number[] = [250, 500, 1_000];
const HELD_MESSAGE =
  'You lost access before the server confirmed this text, so it may not have been saved.';

const PERMANENT_STATUSES: ReadonlySet<number> = new Set([400, 403, 404, 413]);

function isPermanentFailure(error: unknown): boolean {
  if (error instanceof ApiClientError) return PERMANENT_STATUSES.has(error.status);
  return error instanceof ContentTooLargeError;
}

function describeError(error: unknown): string {
  if (error instanceof ApiClientError && error.status === 413) return TOO_LARGE_MESSAGE;
  return error instanceof Error && error.message !== '' ? error.message : 'Request failed';
}

function defaultLogFailure(failure: FailedContentSave): void {
  console.error(`Content save failed after retries: ${failure.message}`);
}

export function contentSaveKey(input: ContentSaveTarget): string {
  return `${input.workspaceId}:${input.pageId}:${input.subject}`;
}

export async function sendContentSave(
  { changes, encoded }: Pick<PendingContentSaveInput, 'changes' | 'encoded'>,
  append: PageUpdatesClient['append'],
): Promise<void> {
  if (changes === undefined) await append(encoded);
  else await changes.send(append);
}

export class ContentSaveOutbox {
  private readonly retryDelaysMs: readonly number[];
  private readonly onFailure: (failure: FailedContentSave) => void;
  private readonly chains = new Map<string, Promise<void>>();
  private readonly failed = new Map<string, StoredFailure[]>();
  private readonly listeners = new Set<() => void>();
  private failedSnapshot: readonly FailedContentSave[] = [];
  private readonly pending = new Map<string, PendingContentSaveInput[]>();
  private readonly eventListeners = new Set<(event: ContentSaveEvent) => void>();
  private readonly discardListeners = new Set<(key: string) => void>();
  private readonly discardedInputs = new WeakSet<PendingContentSaveInput>();
  private readonly replacedInputs = new WeakSet<PendingContentSaveInput>();

  constructor(options: ContentSaveOutboxOptions = {}) {
    this.retryDelaysMs = options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
    this.onFailure = options.onFailure ?? defaultLogFailure;
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  readonly getFailed = (): readonly FailedContentSave[] => this.failedSnapshot;

  readonly subscribeEvents = (listener: (event: ContentSaveEvent) => void): (() => void) => {
    this.eventListeners.add(listener);
    return () => {
      this.eventListeners.delete(listener);
    };
  };

  subscribeDiscard(target: ContentSaveTarget, listener: () => void): () => void {
    const targetKey = contentSaveKey(target);
    const onDiscard = (key: string): void => {
      if (key === targetKey) listener();
    };
    this.discardListeners.add(onDiscard);
    return () => {
      this.discardListeners.delete(onDiscard);
    };
  }

  readonly getPendingCount = (): number => {
    let count = 0;
    for (const inputs of this.pending.values()) count += inputs.length;
    return count;
  };

  getPending(target: ContentSaveTarget): readonly PendingContentSaveInput[] {
    return [...(this.pending.get(contentSaveKey(target)) ?? [])];
  }

  isFailed(input: PendingContentSaveInput): boolean {
    const entries = this.failed.get(contentSaveKey(input)) ?? [];
    return entries.some((entry) => entry.input === input);
  }

  discardPage(target: ContentSaveTarget): void {
    const key = contentSaveKey(target);
    const dropped = this.getPending(target);
    for (const input of dropped) this.discardedInputs.add(input);
    for (const listener of [...this.discardListeners]) listener(key);
    const failedChanged = this.failed.delete(key);
    for (const input of dropped) this.settle(input, 'discarded');
    if (failedChanged) {
      this.rebuildSnapshot();
      this.notify();
    }
  }

  enqueue(input: PendingContentSaveInput): Promise<ContentSaveResult> {
    const key = contentSaveKey(input);
    this.addPending(key, input);
    return this.schedule(key, () => this.runNew(key, input));
  }

  /**
   * Keeps text that is not sent again without a user action: it is reported like a failed save.
   * Without an error, the user has lost access.
   */
  hold(input: PendingContentSaveInput, error?: unknown): ContentSaveResult {
    const key = contentSaveKey(input);
    const message = error === undefined ? HELD_MESSAGE : describeError(error);
    const tooLarge = error instanceof ContentTooLargeError;
    this.addPending(key, input);
    this.addFailure(key, { input, message, permanent: true, tooLarge });
    return { state: 'error', message };
  }

  /**
   * Ends the older saves that `input` contains. Without this, a change that was too large would stay
   * reported as unsaved after the user made it smaller and saved the page.
   */
  settleReplaced(input: PendingContentSaveInput): void {
    const key = contentSaveKey(input);
    for (const older of input.replaces ?? []) {
      this.replacedInputs.add(older);
      const entry = this.failed.get(key)?.find((failure) => failure.input === older);
      if (entry !== undefined) this.settleFailure(key, entry);
    }
  }

  retry(key: string, includePermanent = true): Promise<ContentSaveResult> {
    if (!this.failed.has(key)) return Promise.resolve({ state: 'saved' });
    return this.schedule(key, async () => {
      const queued = (this.failed.get(key) ?? []).filter(
        ({ permanent }) => includePermanent || !permanent,
      );
      let firstError: string | null = null;
      for (const entry of queued) {
        const result = await this.runWithRetries(entry.input);
        if (result.state === 'saved') {
          this.settleFailure(key, entry);
          this.settleReplaced(entry.input);
          continue;
        }
        if (firstError === null) firstError = result.message;
        if (this.discardedInputs.has(entry.input)) continue;
        const messageChanged = entry.message !== result.message;
        entry.message = result.message;
        entry.permanent = result.permanent;
        entry.tooLarge = result.tooLarge;
        if (messageChanged) {
          this.rebuildSnapshot();
          this.notify();
        }
        this.onFailure(this.toFailedSave(key, entry));
        this.emit({ type: 'failed', input: entry.input });
      }
      return firstError === null ? { state: 'saved' } : { state: 'error', message: firstError };
    });
  }

  /** With a subject, the saves of other users stay as they are. */
  async retryAll(subject?: string): Promise<void> {
    await this.retryFailed(subject, true);
  }

  /** For retries without a user action. */
  async retryAllowed(subject?: string): Promise<void> {
    await this.retryFailed(subject, false);
  }

  private async retryFailed(subject: string | undefined, includePermanent: boolean): Promise<void> {
    const keys = [...this.failed]
      .filter(([, entries]) => subject === undefined || entries[0]?.input.subject === subject)
      .map(([key]) => key);
    await Promise.all(keys.map((key) => this.retry(key, includePermanent)));
  }

  private async runWithRetries(
    input: PendingContentSaveInput,
  ): Promise<{ readonly state: 'saved' } | FailedAttempt> {
    for (let attempt = 0; ; attempt += 1) {
      if (this.discardedInputs.has(input))
        return { state: 'error', message: 'Page was deleted', permanent: true, tooLarge: false };
      if (this.replacedInputs.has(input)) return { state: 'saved' };
      try {
        await sendContentSave(input, input.client.append);
        return { state: 'saved' };
      } catch (error) {
        if (this.replacedInputs.has(input)) return { state: 'saved' };
        const message = describeError(error);
        const permanent = isPermanentFailure(error);
        const tooLarge = error instanceof ContentTooLargeError;
        const delay = this.retryDelaysMs[attempt];
        if (permanent || delay === undefined)
          return { state: 'error', message, permanent, tooLarge };
        await new Promise<void>((resolve) => setTimeout(resolve, delay));
      }
    }
  }

  private schedule(
    key: string,
    task: () => Promise<ContentSaveResult>,
  ): Promise<ContentSaveResult> {
    const prev = this.chains.get(key) ?? Promise.resolve();
    const run = prev.then(task);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    this.chains.set(key, tail);
    void tail.then(() => {
      if (this.chains.get(key) === tail) this.chains.delete(key);
    });
    return run;
  }

  private async runNew(key: string, input: PendingContentSaveInput): Promise<ContentSaveResult> {
    const result = await this.runWithRetries(input);
    if (result.state === 'saved') {
      this.settle(input, 'saved');
      this.settleReplaced(input);
      return result;
    }
    const { message, permanent, tooLarge } = result;
    if (!this.discardedInputs.has(input)) {
      const entry: StoredFailure = { input, message, permanent, tooLarge };
      this.addFailure(key, entry);
      this.onFailure(this.toFailedSave(key, entry));
    }
    return { state: 'error', message };
  }

  private addPending(key: string, input: PendingContentSaveInput): void {
    const inputs = this.pending.get(key);
    if (inputs === undefined) this.pending.set(key, [input]);
    else inputs.push(input);
    this.emit({ type: 'queued', input });
  }

  private addFailure(key: string, entry: StoredFailure): void {
    const queue = this.failed.get(key);
    if (queue === undefined) this.failed.set(key, [entry]);
    else queue.push(entry);
    this.rebuildSnapshot();
    this.notify();
    this.emit({ type: 'failed', input: entry.input });
  }

  private settle(input: PendingContentSaveInput, type: 'saved' | 'discarded'): void {
    const key = contentSaveKey(input);
    const inputs = this.pending.get(key);
    const index = inputs?.indexOf(input) ?? -1;
    if (inputs === undefined || index === -1) return;
    inputs.splice(index, 1);
    if (inputs.length === 0) this.pending.delete(key);
    this.emit({ type, input });
  }

  private emit(event: ContentSaveEvent): void {
    for (const listener of [...this.eventListeners]) listener(event);
  }

  /** Does nothing if the entry is already gone, for example because its page was deleted. */
  private settleFailure(key: string, entry: StoredFailure): void {
    const queue = this.failed.get(key);
    const index = queue?.indexOf(entry) ?? -1;
    if (queue === undefined || index === -1) return;
    queue.splice(index, 1);
    if (queue.length === 0) this.failed.delete(key);
    this.rebuildSnapshot();
    this.notify();
    this.settle(entry.input, 'saved');
  }

  private rebuildSnapshot(): void {
    const items: FailedContentSave[] = [];
    for (const [key, entries] of this.failed) {
      for (const entry of entries) {
        items.push(this.toFailedSave(key, entry));
      }
    }
    this.failedSnapshot = items;
  }

  private toFailedSave(key: string, entry: StoredFailure): FailedContentSave {
    return {
      key,
      workspaceId: entry.input.workspaceId,
      pageId: entry.input.pageId,
      subject: entry.input.subject,
      message: entry.message,
      tooLarge: entry.tooLarge,
    };
  }

  private notify(): void {
    for (const listener of [...this.listeners]) listener();
  }
}

export const contentSaveOutbox = new ContentSaveOutbox();

export function appendWithConcurrentFlush<T, E = string>(
  encoded: E,
  append: (encoded: E) => Promise<T>,
  flush: () => Promise<void>,
): Promise<T> {
  const appended = append(encoded);
  const flushed = flush();
  return Promise.all([appended, flushed]).then(([result]) => result);
}

export interface RecoverFailedContentSaveOptions {
  readonly save: () => Promise<void>;
  readonly outbox: ContentSaveOutbox;
  readonly pending: PendingContentSaveInput;
  readonly isAlreadyQueued?: () => boolean;
}

export async function recoverFailedContentSave(
  options: RecoverFailedContentSaveOptions,
): Promise<ContentSaveResult> {
  try {
    await options.save();
    return { state: 'saved' };
  } catch (error) {
    if (options.isAlreadyQueued?.() === true) {
      return { state: 'error', message: describeError(error) };
    }
    if (isAccessDenied(error)) return options.outbox.hold(options.pending);
    if (isPermanentFailure(error)) return options.outbox.hold(options.pending, error);
    return options.outbox.enqueue(options.pending);
  }
}
