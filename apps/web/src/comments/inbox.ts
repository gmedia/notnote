import { formatRequestError } from '../api.js';
import type { PageVisibility } from '../page-access.js';
import type { Schedule } from '../schedule.js';
import type { CommentClient } from './client.js';
import { isPageGone } from './failures.js';
import { Polling } from './polling.js';
import type { InboxEntry } from './types.js';

export const COUNT_POLL_MS = 30_000;
export const OPEN_INBOX_POLL_MS = 10_000;

export interface InboxState {
  readonly unread: number;
  /** Null until the inbox was opened and answered. */
  readonly entries: readonly InboxEntry[] | null;
  readonly nextCursor: string | null;
  /** Why the list could not be read. The next answer clears it. */
  readonly error: string | null;
  /** Why entries were not marked as read. The next try clears it. */
  readonly changeError: string | null;
}

const EMPTY: InboxState = {
  unread: 0,
  entries: null,
  nextCursor: null,
  error: null,
  changeError: null,
};

export interface InboxOptions {
  readonly client: CommentClient;
  readonly schedule?: Schedule;
  readonly visibility?: PageVisibility;
}

/** The inbox of one user in one workspace. After `stop` no answer changes anything. */
export class Inbox {
  private state = EMPTY;
  private readonly listeners = new Set<() => void>();
  private readonly polling: Polling;
  private stopped = true;
  private isOpen = false;
  /** Counts changes, so that a read that started before one does not undo it. */
  private version = 0;
  /** Changes that the API has not answered; a read may miss them. */
  private changing = 0;
  private pages = 1;

  constructor(private readonly options: InboxOptions) {
    this.polling = new Polling({
      run: (signal) => this.read(signal),
      intervalMs: () => (this.isOpen ? OPEN_INBOX_POLL_MS : COUNT_POLL_MS),
      ...(options.schedule === undefined ? {} : { schedule: options.schedule }),
      ...(options.visibility === undefined ? {} : { visibility: options.visibility }),
    });
  }

  readonly getState = (): InboxState => this.state;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  };

  start(): void {
    this.stopped = false;
    this.polling.start();
  }

  stop(): void {
    this.stopped = true;
    this.polling.stop();
    this.state = EMPTY;
  }

  setOpen(isOpen: boolean): void {
    if (isOpen === this.isOpen) return;
    this.isOpen = isOpen;
    this.version += 1;
    this.pages = 1;
    // Entries of a page that was closed to the user meanwhile must not show up at the next opening.
    this.set({ entries: null, nextCursor: null, error: null, changeError: null });
    if (isOpen) void this.polling.now();
  }

  /**
   * Reads again after access to a page ended. What was read before can hold that page, so it is
   * dropped at once, and so is the answer of a read that is still on its way.
   */
  refresh(): void {
    this.version += 1;
    this.set(EMPTY);
    void this.polling.now();
  }

  async loadMore(): Promise<void> {
    this.pages += 1;
    await this.polling.now();
  }

  async markRead(entryId: string): Promise<void> {
    const entry = this.state.entries?.find((item) => item.id === entryId);
    if (entry === undefined || entry.readAt !== null) return;
    this.show((item) => item.id === entryId, Math.max(this.state.unread - 1, 0));
    await this.change(() => this.options.client.markRead(entryId), 'Could not mark as read');
  }

  async markAllRead(): Promise<void> {
    this.show(() => true, 0);
    await this.change(() => this.options.client.markAllRead(), 'Could not mark all as read');
  }

  private async change(run: () => Promise<void>, failure: string): Promise<void> {
    this.version += 1;
    this.changing += 1;
    try {
      await run();
    } catch (error) {
      this.set({ changeError: `${failure}: ${formatRequestError(error)}` });
    } finally {
      this.changing -= 1;
    }
    await this.polling.now();
  }

  /** Shows entries as read before the API has answered. */
  private show(isRead: (entry: InboxEntry) => boolean, unread: number): void {
    const readAt = new Date().toISOString();
    const entries =
      this.state.entries?.map((item) =>
        item.readAt === null && isRead(item) ? { ...item, readAt } : item,
      ) ?? null;
    this.set({ entries, unread, changeError: null });
  }

  private async read(signal: AbortSignal): Promise<void> {
    const version = this.version;
    const isStale = (): boolean =>
      this.stopped || signal.aborted || this.changing > 0 || version !== this.version;
    const { client } = this.options;
    try {
      const unread = await client.countUnread(signal);
      if (isStale()) return;
      this.set({ unread });
      if (!this.isOpen) return;
      const entries: InboxEntry[] = [];
      let cursor: string | null = null;
      for (let page = 0; page < this.pages; page += 1) {
        const answer: Awaited<ReturnType<CommentClient['listInbox']>> = await client.listInbox(
          cursor,
          signal,
        );
        entries.push(...answer.entries);
        cursor = answer.nextCursor;
        if (cursor === null) break;
      }
      if (isStale() || !this.isOpen) return;
      this.set({ entries, nextCursor: cursor, error: null });
    } catch (error) {
      if (isStale()) return;
      if (isPageGone(error)) this.set(EMPTY);
      else if (this.isOpen) this.set({ error: 'The inbox could not be loaded. Trying again.' });
    }
  }

  private set(change: Partial<InboxState>): void {
    if (this.stopped) return;
    const next = { ...this.state, ...change };
    if (JSON.stringify(next) === JSON.stringify(this.state)) return;
    this.state = next;
    for (const listener of [...this.listeners]) listener();
  }
}
