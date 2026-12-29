import { isAccessDenied } from './api.js';
import type { PageUpdatesClient } from './page-content-sync.js';

export type ContentSaveResult =
  { readonly state: 'saved' } | { readonly state: 'error'; readonly message: string };

export interface PendingContentSaveInput {
  readonly workspaceId: string;
  readonly pageId: string;
  readonly subject: string;
  readonly encoded: string;
  readonly client: PageUpdatesClient;
}

export type ContentSaveTarget = Pick<PendingContentSaveInput, 'workspaceId' | 'pageId' | 'subject'>;

export interface FailedContentSave {
  readonly key: string;
  readonly workspaceId: string;
  readonly pageId: string;
  readonly subject: string;
  readonly message: string;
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
  /** The server refuses this user, so only the user may cause another attempt. */
  denied: boolean;
}

interface FailedAttempt {
  readonly state: 'error';
  readonly message: string;
  readonly denied: boolean;
}

const DEFAULT_RETRY_DELAYS_MS: readonly number[] = [250, 500, 1_000];
const HELD_MESSAGE =
  'You lost access before the server confirmed this text, so it may not have been saved.';

function describeError(error: unknown): string {
  return error instanceof Error && error.message !== '' ? error.message : 'Request failed';
}

function defaultLogFailure(failure: FailedContentSave): void {
  console.error(`Content save failed after retries: ${failure.message}`);
}

export function contentSaveKey(input: ContentSaveTarget): string {
  return `${input.workspaceId}:${input.pageId}:${input.subject}`;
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

  /** Keeps text of a user who lost access: it is reported like a failed save but never sent. */
  hold(input: PendingContentSaveInput): ContentSaveResult {
    const key = contentSaveKey(input);
    this.addPending(key, input);
    this.addFailure(key, { input, message: HELD_MESSAGE, denied: true });
    return { state: 'error', message: HELD_MESSAGE };
  }

  retry(key: string): Promise<ContentSaveResult> {
    if (!this.failed.has(key)) return Promise.resolve({ state: 'saved' });
    return this.schedule(key, async () => {
      const queued = [...(this.failed.get(key) ?? [])];
      let firstError: string | null = null;
      for (const entry of queued) {
        const result = await this.runWithRetries(entry.input);
        if (result.state === 'saved') {
          if (this.removeEntry(key, entry)) {
            this.rebuildSnapshot();
            this.notify();
            this.settle(entry.input, 'saved');
          }
          continue;
        }
        if (firstError === null) firstError = result.message;
        if (this.discardedInputs.has(entry.input)) continue;
        const messageChanged = entry.message !== result.message;
        entry.message = result.message;
        entry.denied = result.denied;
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

  async retryAll(): Promise<void> {
    const keys = [...this.failed.keys()];
    await Promise.all(keys.map((key) => this.retry(key)));
  }

  /** For retries without a user action. */
  async retryAllowed(): Promise<void> {
    const allowed = [...this.failed].filter(([, entries]) => !entries.some(({ denied }) => denied));
    await Promise.all(allowed.map(([key]) => this.retry(key)));
  }

  private async runWithRetries(
    input: PendingContentSaveInput,
  ): Promise<{ readonly state: 'saved' } | FailedAttempt> {
    for (let attempt = 0; ; attempt += 1) {
      if (this.discardedInputs.has(input))
        return { state: 'error', message: 'Page was deleted', denied: true };
      try {
        await input.client.append(input.encoded);
        return { state: 'saved' };
      } catch (error) {
        const message = describeError(error);
        const denied = isAccessDenied(error);
        const delay = this.retryDelaysMs[attempt];
        if (denied || delay === undefined) return { state: 'error', message, denied };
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
      return result;
    }
    const { message, denied } = result;
    if (!this.discardedInputs.has(input)) {
      const entry: StoredFailure = { input, message, denied };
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

  private removeEntry(key: string, entry: StoredFailure): boolean {
    const queue = this.failed.get(key);
    if (queue === undefined) return false;
    const index = queue.indexOf(entry);
    if (index === -1) return false;
    queue.splice(index, 1);
    if (queue.length === 0) this.failed.delete(key);
    return true;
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
    };
  }

  private notify(): void {
    for (const listener of [...this.listeners]) listener();
  }
}

export const contentSaveOutbox = new ContentSaveOutbox();

export function appendWithConcurrentFlush<T>(
  encoded: string,
  append: (encoded: string) => Promise<T>,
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
    return options.outbox.enqueue(options.pending);
  }
}
