import { contentUnloadGuard } from '../unload-guard.js';
import { EMPTY_TEXT } from './mention-text.js';
import type { MentionText } from './mention-text.js';
import type { CommentAnchor, CommentThread } from './types.js';

/** `new` starts a thread, `reply` answers one and `edit` changes a comment. */
export type DraftTarget =
  | { readonly kind: 'new' }
  | { readonly kind: 'reply'; readonly threadId: string }
  | { readonly kind: 'edit'; readonly threadId: string; readonly commentId: string };

export interface DraftScope {
  readonly subject: string;
  readonly workspaceId: string;
  readonly pageId: string;
}

export interface CommentDraft {
  readonly scope: DraftScope;
  readonly target: DraftTarget;
  readonly value: MentionText;
  /** Only a new thread has one. */
  readonly anchor: CommentAnchor | null;
  readonly isSending: boolean;
  /** Why the last send failed. The text stays until it is sent or discarded. */
  readonly error: string | null;
}

export type SendResult = { readonly ok: true } | { readonly ok: false; readonly message: string };

export function draftKey(
  { subject, workspaceId, pageId }: DraftScope,
  target: DraftTarget,
): string {
  const thread = target.kind === 'new' ? '' : target.threadId;
  const comment = target.kind === 'edit' ? target.commentId : '';
  return JSON.stringify([subject, workspaceId, pageId, target.kind, thread, comment]);
}

export interface StrandedDraft {
  readonly draft: CommentDraft;
  /** Why there is no field for it. */
  readonly reason: string;
}

/** The drafts of a page whose field is gone, because of what others did. Their text must stay seen. */
export function strandedDrafts(
  drafts: readonly CommentDraft[],
  threads: readonly CommentThread[],
  canWrite: boolean,
): readonly StrandedDraft[] {
  const reasonOf = ({ target }: CommentDraft): string | null => {
    if (!canWrite) return 'You can no longer comment on this page.';
    if (target.kind === 'new') return null;
    const thread = threads.find(({ id }) => id === target.threadId);
    if (thread === undefined) return 'The thread it belongs to was deleted.';
    if (target.kind === 'reply') {
      return thread.resolvedAt === null
        ? null
        : 'The thread it belongs to was resolved. Reopen it to send your reply.';
    }
    const comment = thread.comments.find(({ id }) => id === target.commentId);
    return comment === undefined || comment.deleted ? 'The comment was deleted.' : null;
  };
  return drafts.flatMap((draft) => {
    const reason = draft.value.text.trim() === '' ? null : reasonOf(draft);
    return reason === null ? [] : [{ draft, reason }];
  });
}

export type ThreadFilter = 'open' | 'resolved';

/** Whether typed text has its field under the other filter of the panel, so it is not on screen. */
export function hasDraftUnderOtherFilter(
  drafts: readonly CommentDraft[],
  threads: readonly CommentThread[],
  canWrite: boolean,
  filter: ThreadFilter,
): boolean {
  const stranded = new Set(strandedDrafts(drafts, threads, canWrite).map(({ draft }) => draft));
  return drafts.some((draft) => {
    const { target, value } = draft;
    if (value.text.trim() === '' || stranded.has(draft)) return false;
    const isResolved =
      target.kind !== 'new' &&
      threads.find(({ id }) => id === target.threadId)?.resolvedAt !== null;
    return filter !== (isResolved ? 'resolved' : 'open');
  });
}

/**
 * Comments that are typed and not sent. They live outside the panel, so that closing it, leaving the
 * page or a failed send does not lose the text. Memory only: comments are page data.
 */
export class CommentDrafts {
  private readonly drafts = new Map<string, CommentDraft>();
  private readonly listeners = new Set<() => void>();
  private all: readonly CommentDraft[] = [];

  constructor(private readonly onHeldChange: (held: boolean) => void = () => {}) {}

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  };

  get(key: string): CommentDraft | undefined {
    return this.drafts.get(key);
  }

  /** The same array until a draft changes. */
  readonly getAll = (): readonly CommentDraft[] => this.all;

  /** An empty text without a quoted place is no draft. */
  write(scope: DraftScope, target: DraftTarget, value: MentionText): void {
    const key = draftKey(scope, target);
    const previous = this.drafts.get(key);
    const anchor = previous?.anchor ?? null;
    const isEmpty = value.text === '' && anchor === null && target.kind !== 'edit';
    this.put(
      key,
      isEmpty
        ? undefined
        : { scope, target, value, anchor, isSending: previous?.isSending ?? false, error: null },
    );
  }

  /** Puts a new thread at a place in the text, or back to the page. Typed text stays. */
  setAnchor(scope: DraftScope, anchor: CommentAnchor | null): void {
    const target: DraftTarget = { kind: 'new' };
    const key = draftKey(scope, target);
    const previous = this.drafts.get(key);
    const value = previous?.value ?? EMPTY_TEXT;
    const isEmpty = value.text === '' && anchor === null;
    this.put(
      key,
      isEmpty
        ? undefined
        : { scope, target, value, anchor, isSending: previous?.isSending ?? false, error: null },
    );
  }

  discard(key: string): void {
    this.put(key, undefined);
  }

  /** Sends one draft. It goes on when the panel closes; the answer changes only this draft. */
  async send(key: string, run: (draft: CommentDraft) => Promise<SendResult>): Promise<boolean> {
    const draft = this.drafts.get(key);
    if (draft === undefined || draft.isSending) return false;
    this.put(key, { ...draft, isSending: true, error: null });
    const result = await run(draft);
    const current = this.drafts.get(key);
    if (current === undefined) return result.ok;
    if (!result.ok) {
      this.put(key, { ...current, isSending: false, error: result.message });
      return false;
    }
    // What was typed or selected while the first text was on its way stays.
    const isSameText = current.value.text === draft.value.text;
    if (isSameText && current.anchor === draft.anchor) this.put(key, undefined);
    else {
      const value = isSameText ? EMPTY_TEXT : current.value;
      this.put(key, { ...current, value, isSending: false, error: null });
    }
    return true;
  }

  private put(key: string, draft: CommentDraft | undefined): void {
    if (draft === undefined && !this.drafts.has(key)) return;
    if (draft === undefined) this.drafts.delete(key);
    else this.drafts.set(key, draft);
    this.all = [...this.drafts.values()];
    this.onHeldChange(this.all.some(({ value }) => value.text.trim() !== ''));
    for (const listener of [...this.listeners]) listener();
  }
}

export const commentDrafts: CommentDrafts = new CommentDrafts((held) =>
  contentUnloadGuard.setHeld(commentDrafts, held),
);
