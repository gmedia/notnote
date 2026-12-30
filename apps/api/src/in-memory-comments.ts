import { atLeast, type AccessLevel } from '@notnote/permissions';
import { NotNoteError } from '@notnote/shared';
import {
  MAX_PAGE_THREADS,
  commentNotFound,
  mentionNotAllowed,
  mentionedUserIds,
  newMentions,
  notificationNotFound,
  threadLimitReached,
  threadNotFound,
  threadResolved,
  toThreadList,
  type CommentAnchor,
  type CommentDto,
  type CommentPartInput,
  type CommentPersonDto,
  type CommentStore,
  type CommentTarget,
  type CommentThreadDto,
  type InboxEntryDto,
  type InboxTarget,
  type NotificationKind,
  type PageTarget,
  type ThreadTarget,
} from './comments.js';
import type { PageDto } from './repository.js';

interface MemoryComment {
  readonly id: string;
  /** Like the column: 1 opened the thread, everything else is a reply. */
  readonly position: number;
  authorId: string | null;
  parts: readonly CommentPartInput[];
  readonly createdAt: string;
  editedAt: string | null;
  deleted: boolean;
}
interface MemoryThread {
  readonly id: string;
  readonly pageId: string;
  readonly position: number;
  readonly anchor: CommentAnchor | null;
  readonly createdAt: string;
  resolved: { readonly at: string; readonly by: string } | null;
  comments: MemoryComment[];
}
interface MemoryNotification {
  readonly id: string;
  readonly workspaceId: string;
  readonly userId: string;
  readonly thread: MemoryThread;
  readonly comment: MemoryComment;
  readonly kind: NotificationKind;
  readonly createdAt: string;
  readAt: string | null;
}

export interface MemoryCommentContext {
  readonly now: () => Date;
  readonly createId: () => string;
  isMember(userId: string, workspaceId: string): boolean;
  /** The page if it is in this workspace and not in the trash. */
  findPage(workspaceId: string, pageId: string): PageDto | undefined;
  pageLevel(workspaceId: string, pageId: string, userId: string): AccessLevel;
}
export interface MemoryComments extends CommentStore {
  /** Stands in for the foreign keys that remove the comments of a deleted page. */
  forgetPage(pageId: string): void;
}

// Postgres provisions stub users with their ID as display name, so this store shows the same.
const person = (userId: string): CommentPersonDto => ({ userId, displayName: userId });

function toCommentDto(comment: MemoryComment): CommentDto {
  const { id, authorId, parts, createdAt, editedAt, deleted } = comment;
  return {
    id,
    author: authorId === null ? null : person(authorId),
    parts: parts.map((part) =>
      part.type === 'text' ? part : { type: part.type, ...person(part.userId) },
    ),
    createdAt,
    editedAt,
    deleted,
  };
}
function toThreadDto(thread: MemoryThread): CommentThreadDto {
  const { id, pageId, anchor, createdAt, resolved, comments } = thread;
  return {
    id,
    pageId,
    anchor,
    createdAt,
    resolvedAt: resolved?.at ?? null,
    resolvedBy: resolved === null ? null : person(resolved.by),
    commentCount: comments.length,
  };
}
const nextPosition = (items: readonly { readonly position: number }[]): number =>
  (items.at(-1)?.position ?? 0) + 1;
const toMicros = (time: string): number => Date.parse(time) * 1_000;

/** Follows `postgres-comments.ts` and `postgres-inbox.ts` step by step, so both give the same errors. */
export function createInMemoryComments(context: MemoryCommentContext): MemoryComments {
  /** Both lists are in the order of creation. */
  let threads: MemoryThread[] = [];
  let notifications: MemoryNotification[] = [];
  const stamp = (): string => context.now().toISOString();
  const createId = (): string => context.createId().toLowerCase();

  function requireMember({ userId, workspaceId }: InboxTarget): void {
    if (!context.isMember(userId, workspaceId))
      throw new NotNoteError('workspace_not_found', 'Workspace not found');
  }
  function readablePage(workspaceId: string, pageId: string, userId: string): PageDto | undefined {
    const page = context.findPage(workspaceId, pageId);
    if (page === undefined) return undefined;
    return context.pageLevel(workspaceId, pageId, userId) === 'none' ? undefined : page;
  }
  function requirePage(target: PageTarget, required: AccessLevel): AccessLevel {
    const { workspaceId, pageId, userId } = target;
    requireMember(target);
    if (readablePage(workspaceId, pageId, userId) === undefined)
      throw new NotNoteError('page_not_found', 'Page not found');
    const level = context.pageLevel(workspaceId, pageId, userId);
    if (!atLeast(level, required)) throw new NotNoteError('forbidden', 'Forbidden');
    return level;
  }
  function requireThread({ pageId, threadId }: ThreadTarget): MemoryThread {
    const thread = threads.find((each) => each.id === threadId && each.pageId === pageId);
    if (thread === undefined) throw threadNotFound();
    return thread;
  }
  function requireComment(thread: MemoryThread, { commentId }: CommentTarget): MemoryComment {
    const comment = thread.comments.find((each) => each.id === commentId && !each.deleted);
    if (comment === undefined) throw commentNotFound();
    return comment;
  }
  function requireMentionable({ workspaceId, pageId }: PageTarget, ids: Iterable<string>): void {
    for (const id of ids)
      if (!context.isMember(id, workspaceId) || readablePage(workspaceId, pageId, id) === undefined)
        throw mentionNotAllowed(id);
  }
  function notify(
    { userId, workspaceId }: PageTarget,
    about: { readonly thread: MemoryThread; readonly comment: MemoryComment },
    recipients: ReadonlyMap<string, NotificationKind>,
  ): void {
    const createdAt = stamp();
    for (const [recipient, kind] of recipients) {
      const known = notifications.some(
        (each) => each.comment === about.comment && each.userId === recipient,
      );
      if (recipient === userId || known) continue;
      const entry = { id: createId(), workspaceId, userId: recipient, kind, createdAt };
      notifications.push({ ...entry, ...about, readAt: null });
    }
  }
  const asMentions = (ids: Iterable<string>): Map<string, NotificationKind> =>
    new Map([...ids].map((id) => [id, 'mention']));
  function addComment(
    thread: MemoryThread,
    userId: string,
    parts: readonly CommentPartInput[],
  ): MemoryComment {
    const comment: MemoryComment = {
      id: createId(),
      position: nextPosition(thread.comments),
      authorId: userId,
      parts,
      createdAt: stamp(),
      editedAt: null,
      deleted: false,
    };
    thread.comments.push(comment);
    return comment;
  }
  function forgetComments(gone: (thread: MemoryThread, comment: MemoryComment) => boolean): void {
    notifications = notifications.filter(({ thread, comment }) => !gone(thread, comment));
  }

  /** The entries the user may see now, newest first. */
  function visibleEntries({ userId, workspaceId }: InboxTarget) {
    return notifications
      .flatMap((entry) => {
        if (entry.userId !== userId || entry.workspaceId !== workspaceId) return [];
        const page = readablePage(workspaceId, entry.thread.pageId, userId);
        return page === undefined ? [] : [{ entry, page }];
      })
      .sort(
        ({ entry: a }, { entry: b }) =>
          toMicros(b.createdAt) - toMicros(a.createdAt) || (a.id < b.id ? 1 : -1),
      );
  }

  return {
    async listThreads(target, { state, limit, after }) {
      requirePage(target, 'read');
      const items = threads
        .filter(({ pageId, resolved }) => {
          if (pageId !== target.pageId) return false;
          return state === 'all' || (state === 'resolved') === (resolved !== null);
        })
        .flatMap((thread) =>
          thread.comments.map((comment) => ({
            thread: toThreadDto(thread),
            comment: toCommentDto(comment),
            cursor: { thread: thread.position, comment: comment.position },
          })),
        )
        .filter(
          ({ cursor }) =>
            after === null ||
            cursor.thread > after.thread ||
            (cursor.thread === after.thread && cursor.comment > after.comment),
        );
      return toThreadList(items, limit);
    },

    async createThread(target, { parts, anchor }) {
      requirePage(target, 'comment');
      const mentions = mentionedUserIds(parts);
      requireMentionable(target, mentions);
      const onPage = threads.filter(({ pageId }) => pageId === target.pageId);
      if (onPage.length >= MAX_PAGE_THREADS) throw threadLimitReached();
      const thread: MemoryThread = {
        id: createId(),
        pageId: target.pageId,
        position: nextPosition(onPage),
        anchor,
        createdAt: stamp(),
        resolved: null,
        comments: [],
      };
      threads.push(thread);
      const comment = addComment(thread, target.userId, parts);
      notify(target, { thread, comment }, asMentions(mentions));
      return { ...toThreadDto(thread), comments: [toCommentDto(comment)] };
    },

    async setResolved(target, resolved) {
      requirePage(target, 'comment');
      const thread = requireThread(target);
      if (!resolved) thread.resolved = null;
      else thread.resolved ??= { at: stamp(), by: target.userId };
      return toThreadDto(thread);
    },

    async reply(target, parts) {
      requirePage(target, 'comment');
      const thread = requireThread(target);
      if (thread.resolved !== null) throw threadResolved();
      const mentions = mentionedUserIds(parts);
      requireMentionable(target, mentions);
      const recipients = new Map<string, NotificationKind>();
      for (const { authorId } of thread.comments)
        if (authorId !== null && context.isMember(authorId, target.workspaceId))
          recipients.set(authorId, 'reply');
      for (const id of mentions) recipients.set(id, 'mention');
      const comment = addComment(thread, target.userId, parts);
      notify(target, { thread, comment }, recipients);
      return toCommentDto(comment);
    },

    async editComment(target, parts) {
      requirePage(target, 'comment');
      const thread = requireThread(target);
      const comment = requireComment(thread, target);
      if (comment.authorId !== target.userId) throw new NotNoteError('forbidden', 'Forbidden');
      const added = newMentions(comment.parts, parts);
      requireMentionable(target, added);
      comment.parts = parts;
      comment.editedAt = stamp();
      notify(target, { thread, comment }, asMentions(added));
      return toCommentDto(comment);
    },

    async deleteComment(target) {
      const level = requirePage(target, 'comment');
      const thread = requireThread(target);
      const comment = requireComment(thread, target);
      if (comment.authorId !== target.userId && !atLeast(level, 'manage'))
        throw new NotNoteError('forbidden', 'Forbidden');
      if (!thread.comments.some((each) => each !== comment && !each.deleted)) {
        threads = threads.filter((each) => each !== thread);
        forgetComments((of) => of === thread);
        return;
      }
      if (comment.position === 1)
        Object.assign(comment, { authorId: null, parts: [], editedAt: null, deleted: true });
      else thread.comments = thread.comments.filter((each) => each !== comment);
      forgetComments((_, of) => of === comment);
    },

    async listInbox(target, { limit, after }) {
      requireMember(target);
      const entries = visibleEntries(target).filter(({ entry }) => {
        if (after === null) return true;
        const age = toMicros(entry.createdAt) - Number(after.micros);
        return age < 0 || (age === 0 && entry.id < after.id);
      });
      const shown = entries.slice(0, limit);
      const last = entries.length > limit ? shown.at(-1)?.entry : undefined;
      return {
        entries: shown.map(({ entry, page }): InboxEntryDto => {
          const { id, kind, createdAt, readAt, thread, comment } = entry;
          return {
            id,
            kind,
            createdAt,
            readAt,
            page: { id: page.id, title: page.title, icon: page.icon },
            threadId: thread.id,
            comment: toCommentDto(comment),
          };
        }),
        nextCursor: last === undefined ? null : `${toMicros(last.createdAt)}.${last.id}`,
      };
    },

    async countUnread(target) {
      requireMember(target);
      return visibleEntries(target).filter(({ entry }) => entry.readAt === null).length;
    },

    async markRead(target, notificationId) {
      requireMember(target);
      const found = visibleEntries(target).find(({ entry }) => entry.id === notificationId);
      if (found === undefined) throw notificationNotFound();
      found.entry.readAt ??= stamp();
    },

    async markAllRead(target) {
      requireMember(target);
      const readAt = stamp();
      for (const { entry } of visibleEntries(target)) entry.readAt ??= readAt;
    },

    forgetPage(pageId) {
      threads = threads.filter((thread) => thread.pageId !== pageId);
      forgetComments((thread) => thread.pageId === pageId);
    },
  };
}
