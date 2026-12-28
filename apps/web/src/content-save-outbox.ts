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

interface StoredFailure {
  readonly input: PendingContentSaveInput;
  readonly message: string;
}

const DEFAULT_RETRY_DELAYS_MS: readonly number[] = [250, 500, 1_000];

function describeError(error: unknown): string {
  return error instanceof Error && error.message !== '' ? error.message : 'Request failed';
}

function defaultLogFailure(failure: FailedContentSave): void {
  console.error(`Content save failed after retries: ${failure.message}`);
}

export function contentSaveKey(
  input: Pick<PendingContentSaveInput, 'workspaceId' | 'pageId' | 'subject'>,
): string {
  return `${input.workspaceId}:${input.pageId}:${input.subject}`;
}

export class ContentSaveOutbox {
  private readonly retryDelaysMs: readonly number[];
  private readonly onFailure: (failure: FailedContentSave) => void;
  private readonly chains = new Map<string, Promise<void>>();
  private readonly failed = new Map<string, StoredFailure>();
  private readonly listeners = new Set<() => void>();
  private failedSnapshot: readonly FailedContentSave[] = [];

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

  enqueue(input: PendingContentSaveInput): Promise<ContentSaveResult> {
    const key = contentSaveKey(input);
    const prev = this.chains.get(key) ?? Promise.resolve();
    const run = prev.then(() => this.runAndRecord(key, input));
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

  retry(key: string): Promise<ContentSaveResult> {
    const stored = this.failed.get(key);
    if (stored === undefined) return Promise.resolve({ state: 'saved' });
    return this.enqueue(stored.input);
  }

  async retryAll(): Promise<void> {
    const keys = [...this.failed.keys()];
    await Promise.all(keys.map((key) => this.retry(key)));
  }

  private async runWithRetries(input: PendingContentSaveInput): Promise<ContentSaveResult> {
    for (let attempt = 0; ; attempt += 1) {
      try {
        await input.client.append(input.encoded);
        return { state: 'saved' };
      } catch (error) {
        const message = describeError(error);
        const delay = this.retryDelaysMs[attempt];
        if (delay === undefined) return { state: 'error', message };
        await new Promise<void>((resolve) => setTimeout(resolve, delay));
      }
    }
  }

  private async runAndRecord(
    key: string,
    input: PendingContentSaveInput,
  ): Promise<ContentSaveResult> {
    const result = await this.runWithRetries(input);
    if (result.state === 'saved') {
      if (this.failed.delete(key)) {
        this.rebuildSnapshot();
        this.notify();
      }
      return result;
    }
    this.failed.set(key, { input, message: result.message });
    this.rebuildSnapshot();
    this.notify();
    const failure = this.failedSnapshot.find((item) => item.key === key);
    if (failure !== undefined) this.onFailure(failure);
    return result;
  }

  private rebuildSnapshot(): void {
    this.failedSnapshot = [...this.failed.entries()].map(([key, entry]) => ({
      key,
      workspaceId: entry.input.workspaceId,
      pageId: entry.input.pageId,
      subject: entry.input.subject,
      message: entry.message,
    }));
  }

  private notify(): void {
    for (const listener of [...this.listeners]) listener();
  }
}

export const contentSaveOutbox = new ContentSaveOutbox();

export interface PersistContentSaveOptions {
  readonly isMounted: () => boolean;
  readonly saveMounted: () => Promise<void>;
  readonly onMountedError: () => void;
  readonly outbox: ContentSaveOutbox;
  readonly pending: PendingContentSaveInput;
}

export async function persistContentSave(options: PersistContentSaveOptions): Promise<void> {
  if (options.isMounted()) {
    try {
      await options.saveMounted();
    } catch {
      options.onMountedError();
    }
    return;
  }
  await options.outbox.enqueue(options.pending);
}
