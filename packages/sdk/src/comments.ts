import { NotNoteError } from '@notnote/shared';
import {
  checkedId,
  cursorParam,
  isEmpty,
  isListOf,
  isRecord,
  limitParam,
  read,
  readCursorPages,
  write,
  type WorkspaceReadOptions,
  type WorkspaceWriteOptions,
  type SendRequest,
} from './api-call.js';

export const THREAD_STATES = ['open', 'resolved', 'all'] as const;
export type ThreadState = (typeof THREAD_STATES)[number];

export type CommentPartInput =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'mention'; readonly userId: string };

export interface CommentPerson {
  readonly userId: string;
  /** `null` when the person has no available name, for example after leaving without writing here. */
  readonly displayName: string | null;
}

export interface CommentAnchor {
  readonly id: string;
  readonly quote: string;
}

export interface TextCommentPart {
  readonly type: 'text';
  readonly text: string;
}

export interface MentionCommentPart extends CommentPerson {
  readonly type: 'mention';
}

export type KnownCommentPart = TextCommentPart | MentionCommentPart;

/** A part of a newer API: `type` is its kind, and every other field is `unknown`. */
export type UnknownCommentPart = Readonly<Record<string, unknown>> & { readonly type: string };

export type CommentPart = KnownCommentPart | UnknownCommentPart;

export interface Comment {
  readonly id: string;
  /** `null` for the empty place of a deleted first comment, or when the user no longer exists. */
  readonly author: CommentPerson | null;
  readonly parts: readonly CommentPart[];
  readonly createdAt: string;
  readonly editedAt: string | null;
  readonly deleted: boolean;
}

export interface CommentThread {
  readonly id: string;
  readonly pageId: string;
  readonly anchor: CommentAnchor | null;
  readonly createdAt: string;
  readonly resolvedAt: string | null;
  readonly resolvedBy: CommentPerson | null;
  /** Number of comments of the whole thread, even when this answer holds only some of them. */
  readonly commentCount: number;
}

export interface ThreadWithComments extends CommentThread {
  readonly comments: readonly Comment[];
}

export interface ThreadList {
  readonly threads: readonly ThreadWithComments[];
  /** Cursor of the API to pass as `cursor` of the next answer, or `null` on the last answer. */
  readonly nextCursor: string | null;
}

export interface CreateThreadInput {
  readonly parts: readonly CommentPartInput[];
  readonly anchor?: CommentAnchor | null | undefined;
}

export interface ThreadListOptions extends WorkspaceReadOptions {
  readonly state?: ThreadState | undefined;
  /** Number of comments per answer, from 1 to 100. */
  readonly limit?: number | undefined;
  readonly cursor?: string | undefined;
}

export type CommentNames =
  | Readonly<Record<string, string>>
  | ReadonlyMap<string, string>
  | Iterable<{ readonly userId: string; readonly displayName: string | null }>;

type BodyPart = CommentPart | CommentPartInput;

/**
 * Plain text of a comment (or its `parts`): each text part as written and each mention as `@name`,
 * using `names` (a Record, Map, or iterable of `{ userId, displayName }`) by user ID when given, else
 * the `displayName` of the mention, else `'@'`. An iterable `names` is read once per call. Parts of a
 * kind that this version does not know add nothing. Show the result as text, never as HTML.
 */
export function commentText(
  body: readonly BodyPart[] | { readonly parts: readonly BodyPart[] },
  names?: CommentNames | undefined,
): string {
  const parts: readonly BodyPart[] = isBodyList(body) ? body : body.parts;
  const nameOf = nameLookup(names);
  let text = '';
  for (const part of parts) {
    if (part.type === 'text' && 'text' in part && typeof part.text === 'string') {
      text += part.text;
    } else if (part.type === 'mention' && 'userId' in part && typeof part.userId === 'string') {
      const given = nameOf(part.userId);
      const known =
        given ??
        ('displayName' in part && typeof part.displayName === 'string'
          ? part.displayName
          : undefined);
      text += known === undefined ? '@' : `@${known}`;
    }
  }
  return text;
}

function isBodyList(
  body: readonly BodyPart[] | { readonly parts: readonly BodyPart[] },
): body is readonly BodyPart[] {
  return Array.isArray(body);
}

function isStringRecord(names: CommentNames): names is Readonly<Record<string, string>> {
  return !(names instanceof Map) && !(Symbol.iterator in names);
}

function isStringMap(names: CommentNames): names is ReadonlyMap<string, string> {
  return names instanceof Map;
}

function nameLookup(names: CommentNames | undefined): (userId: string) => string | undefined {
  if (names === undefined) return () => undefined;
  if (isStringRecord(names)) {
    return (userId) => {
      const value: unknown = Object.hasOwn(names, userId) ? names[userId] : undefined;
      return typeof value === 'string' ? value : undefined;
    };
  }
  if (isStringMap(names)) return (userId) => names.get(userId);
  // Materialize an iterable once so a one-shot iterable resolves every mention, in any order.
  const byId = new Map<string, string | null>();
  for (const person of names) {
    if (!byId.has(person.userId)) byId.set(person.userId, person.displayName);
  }
  return (userId) => byId.get(userId) ?? undefined;
}

/** Whether this version knows the kind of the part, and with it its typed fields. */
export function isKnownCommentPart(part: CommentPart): part is KnownCommentPart {
  return part.type === 'text' || part.type === 'mention';
}

type WriteOptions = WorkspaceWriteOptions;

export interface CommentsApi {
  /** One answer of threads; `limit` counts comments, so one thread can span two answers. */
  readonly listThreads: (pageId: string, options: ThreadListOptions) => Promise<ThreadList>;
  readonly createThread: (
    pageId: string,
    input: CreateThreadInput,
    options: WriteOptions,
  ) => Promise<ThreadWithComments>;
  readonly reply: (
    pageId: string,
    threadId: string,
    parts: readonly CommentPartInput[],
    options: WriteOptions,
  ) => Promise<Comment>;
  readonly edit: (
    pageId: string,
    threadId: string,
    commentId: string,
    parts: readonly CommentPartInput[],
    options: WriteOptions,
  ) => Promise<Comment>;
  /** A deleted reply disappears; a deleted first comment with replies leaves an empty place. */
  readonly delete: (
    pageId: string,
    threadId: string,
    commentId: string,
    options: WriteOptions,
  ) => Promise<void>;
  readonly resolve: (
    pageId: string,
    threadId: string,
    options: WriteOptions,
  ) => Promise<CommentThread>;
  readonly reopen: (
    pageId: string,
    threadId: string,
    options: WriteOptions,
  ) => Promise<CommentThread>;
  /**
   * Reads all answers one by one and yields each thread once with the comments of all answers that
   * held it, in order. Stops when `nextCursor` is `null` or a cursor repeats. Not a snapshot.
   */
  readonly allThreads: (
    pageId: string,
    options: ThreadListOptions,
  ) => AsyncGenerator<ThreadWithComments, void, undefined>;
}

export function createCommentsApi(send: SendRequest): CommentsApi {
  const listPage = (
    pageId: string,
    name: string,
    options: ThreadListOptions,
    cursor: string | undefined,
  ): Promise<ThreadList> => {
    const { state } = options;
    if (state !== undefined && !THREAD_STATES.some((known) => known === state)) {
      throw new NotNoteError('invalid_query', `state must be one of ${THREAD_STATES.join(', ')}`);
    }
    const path = threadsPath(options.workspaceId, pageId);
    const query = {
      ...(state !== undefined && { state }),
      ...limitParam(options.limit, MAX_LIST_LIMIT),
      ...cursorParam(cursor),
    };
    return read(send, { name, path, query, accepts: isThreadList }, options);
  };

  return {
    async listThreads(pageId, options) {
      return listPage(pageId, 'comments.listThreads', options, options.cursor);
    },
    async createThread(pageId, input, options) {
      const { parts, anchor } = input;
      const path = threadsPath(options.workspaceId, pageId);
      const json = { parts, ...(anchor !== undefined && { anchor }) };
      return write(
        send,
        {
          name: 'comments.createThread',
          method: 'POST',
          path,
          json,
          accepts: isThreadWithComments,
        },
        options,
      );
    },
    async reply(pageId, threadId, parts, options) {
      const path = `${threadPath(options.workspaceId, pageId, threadId)}/comments`;
      return write(
        send,
        { name: 'comments.reply', method: 'POST', path, json: { parts }, accepts: isComment },
        options,
      );
    },
    async edit(pageId, threadId, commentId, parts, options) {
      const path = commentPath(options.workspaceId, pageId, threadId, commentId);
      return write(
        send,
        { name: 'comments.edit', method: 'PATCH', path, json: { parts }, accepts: isComment },
        options,
      );
    },
    async delete(pageId, threadId, commentId, options) {
      const path = commentPath(options.workspaceId, pageId, threadId, commentId);
      return write(
        send,
        { name: 'comments.delete', method: 'DELETE', path, accepts: isEmpty },
        options,
      );
    },
    async resolve(pageId, threadId, options) {
      const path = `${threadPath(options.workspaceId, pageId, threadId)}/resolve`;
      return write(
        send,
        { name: 'comments.resolve', method: 'POST', path, accepts: isCommentThread },
        options,
      );
    },
    async reopen(pageId, threadId, options) {
      const path = `${threadPath(options.workspaceId, pageId, threadId)}/reopen`;
      return write(
        send,
        { name: 'comments.reopen', method: 'POST', path, accepts: isCommentThread },
        options,
      );
    },
    async *allThreads(pageId, options) {
      let pending: ThreadWithComments | undefined;
      const pages = readCursorPages(
        options.cursor,
        (cursor) => listPage(pageId, 'comments.allThreads', options, cursor),
        options.signal,
      );
      for await (const answer of pages) {
        const batch = joinNeighbors(answer.threads);
        let items = batch;
        if (pending !== undefined) {
          const [head, ...tail] = batch;
          if (head !== undefined && head.id === pending.id) {
            pending = { ...pending, comments: [...pending.comments, ...head.comments] };
            items = [pending, ...tail];
          } else {
            yield pending;
            pending = undefined;
          }
        }
        if (answer.nextCursor === null) {
          for (const thread of items) {
            options.signal?.throwIfAborted();
            yield thread;
          }
          pending = undefined;
        } else {
          pending = items.at(-1);
          const complete = pending === undefined ? [] : items.slice(0, -1);
          for (const thread of complete) {
            options.signal?.throwIfAborted();
            yield thread;
          }
        }
      }
      if (pending !== undefined) {
        options.signal?.throwIfAborted();
        yield pending;
      }
    },
  };
}

const MAX_LIST_LIMIT = 100;

function joinNeighbors(threads: readonly ThreadWithComments[]): ThreadWithComments[] {
  const joined: ThreadWithComments[] = [];
  for (const thread of threads) {
    const last = joined.at(-1);
    if (last?.id === thread.id) {
      joined[joined.length - 1] = {
        ...last,
        comments: [...last.comments, ...thread.comments],
      };
    } else {
      joined.push(thread);
    }
  }
  return joined;
}

function threadsPath(workspaceId: string, pageId: string): string {
  return `/v1/workspaces/${checkedId('workspaceId', workspaceId)}/pages/${checkedId('pageId', pageId)}/threads`;
}

function threadPath(workspaceId: string, pageId: string, threadId: string): string {
  return `${threadsPath(workspaceId, pageId)}/${checkedId('threadId', threadId)}`;
}

function commentPath(
  workspaceId: string,
  pageId: string,
  threadId: string,
  commentId: string,
): string {
  return `${threadPath(workspaceId, pageId, threadId)}/comments/${checkedId('commentId', commentId)}`;
}

function isTextOrNull(value: unknown): value is string | null {
  return value === null || typeof value === 'string';
}

function isCommentPerson(value: unknown): value is CommentPerson {
  return (
    isRecord(value) && typeof value['userId'] === 'string' && isTextOrNull(value['displayName'])
  );
}

function isPersonOrNull(value: unknown): value is CommentPerson | null {
  return value === null || isCommentPerson(value);
}

function isAnchor(value: unknown): value is CommentAnchor | null {
  return (
    value === null ||
    (isRecord(value) && typeof value['id'] === 'string' && typeof value['quote'] === 'string')
  );
}

function isCommentPart(value: unknown): value is CommentPart {
  if (!isRecord(value) || typeof value['type'] !== 'string') return false;
  if (value['type'] === 'text') return typeof value['text'] === 'string';
  if (value['type'] === 'mention') {
    return typeof value['userId'] === 'string' && isTextOrNull(value['displayName']);
  }
  return true;
}

export function isComment(value: unknown): value is Comment {
  return (
    isRecord(value) &&
    typeof value['id'] === 'string' &&
    isPersonOrNull(value['author']) &&
    isListOf(value['parts'], isCommentPart) &&
    typeof value['createdAt'] === 'string' &&
    isTextOrNull(value['editedAt']) &&
    typeof value['deleted'] === 'boolean'
  );
}

function isCommentThread(value: unknown): value is CommentThread {
  return (
    isRecord(value) &&
    typeof value['id'] === 'string' &&
    typeof value['pageId'] === 'string' &&
    isAnchor(value['anchor']) &&
    typeof value['createdAt'] === 'string' &&
    isTextOrNull(value['resolvedAt']) &&
    isPersonOrNull(value['resolvedBy']) &&
    Number.isSafeInteger(value['commentCount']) &&
    Number(value['commentCount']) >= 0
  );
}

function isThreadWithComments(value: unknown): value is ThreadWithComments {
  return isRecord(value) && isCommentThread(value) && isListOf(value['comments'], isComment);
}

function isThreadList(value: unknown): value is ThreadList {
  return (
    isRecord(value) &&
    isListOf(value['threads'], isThreadWithComments) &&
    isTextOrNull(value['nextCursor'])
  );
}
