import type { PageVisibility } from '../page-access.js';
import type { Schedule } from '../schedule.js';
import type { CommentClient } from './client.js';
import type { CommentDraft, SendResult } from './drafts.js';
import { commentErrorMessage, isForbidden, isPageGone, refusedMention } from './failures.js';
import { toParts, UNKNOWN_NAME } from './mention-text.js';
import { Polling } from './polling.js';
import type { CommentThread, Member } from './types.js';

export const PANEL_POLL_MS = 5_000;
export const CLOSED_POLL_MS = 20_000;

export interface PageCommentsState {
  /** Null until the first answer. */
  readonly threads: readonly CommentThread[] | null;
  readonly error: string | null;
  /** `unknown` until the API has answered; only `write` shows a way to write. */
  readonly access: 'unknown' | 'read' | 'write';
  /** Who can be offered for a mention. */
  readonly members: readonly Member[] | null;
}

const EMPTY: PageCommentsState = { threads: null, error: null, access: 'unknown', members: null };
const GONE: PageCommentsState = { ...EMPTY, error: 'Comments are not available.' };

export interface PageCommentsOptions {
  readonly client: CommentClient;
  readonly pageId: string;
  /** The IDs of the members that have no access to this page. Only a manager can ask. */
  readonly deniedMembers?: () => Promise<ReadonlySet<string>>;
  readonly schedule?: Schedule;
  readonly visibility?: PageVisibility;
}

/** The comments of the open page. After `stop` no answer changes anything. */
export class PageComments {
  private state = EMPTY;
  private readonly listeners = new Set<() => void>();
  private readonly polling: Polling;
  private stopped = true;
  private startedReads = 0;
  /** The newest read whose answer is shown. */
  private shownRead = 0;
  private isPanelOpen = false;
  private loadingMembers = false;
  /** The members that the API refused in a mention. Others than managers learn it only then. */
  private readonly refused = new Set<string>();

  constructor(private readonly options: PageCommentsOptions) {
    this.polling = new Polling({
      run: (signal) => this.read(signal),
      intervalMs: () => (this.isPanelOpen ? PANEL_POLL_MS : CLOSED_POLL_MS),
      ...(options.schedule === undefined ? {} : { schedule: options.schedule }),
      ...(options.visibility === undefined ? {} : { visibility: options.visibility }),
    });
  }

  readonly getState = (): PageCommentsState => this.state;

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

  setPanelOpen(isOpen: boolean): void {
    const wasOpen = this.isPanelOpen;
    this.isPanelOpen = isOpen;
    if (isOpen && !wasOpen) void this.polling.now();
  }

  /** Reads at once, for example for a thread that is newer than the last answer. */
  async refresh(): Promise<void> {
    if (!this.stopped) await this.read(new AbortController().signal);
  }

  /** Asked at every `@`, because members and grants change. The last answer stays until then. */
  async loadMembers(): Promise<void> {
    if (this.stopped || this.loadingMembers) return;
    this.loadingMembers = true;
    try {
      const [members, denied] = await Promise.all([
        this.options.client.listMembers(),
        this.options.deniedMembers?.().catch(() => new Set<string>()) ?? new Set<string>(),
      ]);
      const isAllowed = ({ userId }: Member): boolean =>
        !denied.has(userId) && !this.refused.has(userId);
      this.set({ members: members.filter(isAllowed) });
    } catch {
      // The next `@` asks again. An empty list says that nobody can be offered now.
      this.set({ members: this.state.members ?? [] });
    } finally {
      this.loadingMembers = false;
    }
  }

  send(draft: CommentDraft): Promise<SendResult> {
    const { client, pageId } = this.options;
    const parts = toParts(draft.value);
    const { target } = draft;
    return this.change(async () => {
      if (target.kind === 'new') await client.createThread(pageId, parts, draft.anchor);
      else if (target.kind === 'reply') await client.reply(pageId, target.threadId, parts);
      else await client.editComment(pageId, target.threadId, target.commentId, parts);
    });
  }

  remove(threadId: string, commentId: string): Promise<SendResult> {
    return this.change(() =>
      this.options.client.deleteComment(this.options.pageId, threadId, commentId),
    );
  }

  setResolved(threadId: string, resolved: boolean): Promise<SendResult> {
    return this.change(() =>
      this.options.client.setResolved(this.options.pageId, threadId, resolved),
    );
  }

  /** The new state is read before the change counts as done, so nothing flickers away. */
  private async change(run: () => Promise<void>): Promise<SendResult> {
    try {
      await run();
    } catch (error) {
      // Before the refused member leaves the list, which has the name.
      const message = commentErrorMessage(error, (userId) => this.nameOf(userId));
      this.react(error);
      return { ok: false, message };
    }
    await this.refresh();
    return { ok: true };
  }

  private nameOf(userId: string): string {
    const member = this.state.members?.find((known) => known.userId === userId);
    return member?.displayName ?? UNKNOWN_NAME;
  }

  private react(error: unknown): void {
    if (this.stopped) return;
    // The access check of the page closes it; the comments only have to leave the screen.
    if (isPageGone(error)) {
      this.set(GONE);
      return;
    }
    if (isForbidden(error)) this.set({ access: 'read' });
    const refused = refusedMention(error);
    if (refused !== null) {
      this.refused.add(refused);
      const members = this.state.members?.filter(({ userId }) => userId !== refused) ?? null;
      this.set({ members });
    }
    void this.polling.now();
  }

  private async read(signal: AbortSignal): Promise<void> {
    this.startedReads += 1;
    const read = this.startedReads;
    // Answers can come in another order than the reads started; an older one never replaces a newer.
    const isStale = (): boolean => this.stopped || signal.aborted || read < this.shownRead;
    const { client, pageId } = this.options;
    try {
      const [threads, mayComment] = await Promise.all([
        client.listThreads(pageId, signal),
        client.mayComment(pageId, signal),
      ]);
      if (isStale()) return;
      this.shownRead = read;
      this.set({ threads, access: mayComment ? 'write' : 'read', error: null });
    } catch (error) {
      if (isStale()) return;
      this.shownRead = read;
      if (isPageGone(error) || isForbidden(error)) {
        this.set(GONE);
        return;
      }
      this.set({ error: 'Comments could not be loaded. Trying again.' });
    }
  }

  private set(change: Partial<PageCommentsState>): void {
    if (this.stopped) return;
    const next = { ...this.state, ...change };
    // The same answer again must not render the page anew.
    if (JSON.stringify(next) === JSON.stringify(this.state)) return;
    this.state = next;
    for (const listener of [...this.listeners]) listener();
  }
}
