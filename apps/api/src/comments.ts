import { NotNoteError } from '@notnote/shared';
import { isUuid } from './repository.js';

/** Lengths in UTF-16 code units, like page titles. */
export const MAX_COMMENT_TEXT_LENGTH = 5_000;
export const MAX_COMMENT_MENTIONS = 50;
export const MAX_ANCHOR_QUOTE_LENGTH = 500;
export const MAX_PAGE_THREADS = 1_000;
export const MAX_COMMENTS_PER_ANSWER = 100;
export const MAX_INBOX_LIMIT = 100;
const DEFAULT_INBOX_LIMIT = 50;

export const THREAD_STATES = ['open', 'resolved', 'all'] as const;
export type ThreadState = (typeof THREAD_STATES)[number];
export type NotificationKind = 'mention' | 'reply';

type TextPart = { readonly type: 'text'; readonly text: string };
export type CommentPartInput = TextPart | { readonly type: 'mention'; readonly userId: string };
export interface CommentPersonDto {
  readonly userId: string;
  /** Null when the name is no longer available, see the README. */
  readonly displayName: string | null;
}
export type CommentPartDto = TextPart | ({ readonly type: 'mention' } & CommentPersonDto);

export interface CommentAnchor {
  readonly id: string;
  readonly quote: string;
}
export interface CommentDto {
  readonly id: string;
  /** Null in an empty place, and when the user no longer exists. */
  readonly author: CommentPersonDto | null;
  readonly parts: readonly CommentPartDto[];
  readonly createdAt: string;
  readonly editedAt: string | null;
  /** True for the empty place that a deleted first comment leaves above its replies. */
  readonly deleted: boolean;
}
export interface CommentThreadDto {
  readonly id: string;
  readonly pageId: string;
  readonly anchor: CommentAnchor | null;
  readonly createdAt: string;
  readonly resolvedAt: string | null;
  readonly resolvedBy: CommentPersonDto | null;
  /** All comments of the thread, with the empty place, however many this answer holds. */
  readonly commentCount: number;
}
export interface ThreadWithCommentsDto extends CommentThreadDto {
  readonly comments: readonly CommentDto[];
}
export interface ThreadListDto {
  readonly threads: readonly ThreadWithCommentsDto[];
  readonly nextCursor: string | null;
}
export interface InboxEntryDto {
  readonly id: string;
  readonly kind: NotificationKind;
  readonly createdAt: string;
  readonly readAt: string | null;
  readonly page: { readonly id: string; readonly title: string; readonly icon: string | null };
  readonly threadId: string;
  readonly comment: CommentDto;
}
export interface InboxDto {
  readonly entries: readonly InboxEntryDto[];
  readonly nextCursor: string | null;
}

export interface CreateThreadInput {
  readonly parts: readonly CommentPartInput[];
  readonly anchor: CommentAnchor | null;
}
/** Points at the last comment of the answer before. */
export interface ThreadCursor {
  readonly thread: number;
  readonly comment: number;
}
export interface ThreadQuery {
  readonly state: ThreadState;
  readonly limit: number;
  readonly after: ThreadCursor | null;
}
/** Points at the last entry of the answer before. Postgres times are finer than those of `Date`. */
export interface InboxCursor {
  readonly micros: string;
  readonly id: string;
}
export interface InboxQuery {
  readonly limit: number;
  readonly after: InboxCursor | null;
}

/** All IDs are lowercase UUIDs, as the routes give them. */
export interface InboxTarget {
  readonly userId: string;
  readonly workspaceId: string;
}
export interface PageTarget extends InboxTarget {
  readonly pageId: string;
}
export interface ThreadTarget extends PageTarget {
  readonly threadId: string;
}
export interface CommentTarget extends ThreadTarget {
  readonly commentId: string;
}

export interface CommentStore {
  listThreads(target: PageTarget, query: ThreadQuery): Promise<ThreadListDto>;
  createThread(target: PageTarget, input: CreateThreadInput): Promise<ThreadWithCommentsDto>;
  setResolved(target: ThreadTarget, resolved: boolean): Promise<CommentThreadDto>;
  reply(target: ThreadTarget, parts: readonly CommentPartInput[]): Promise<CommentDto>;
  editComment(target: CommentTarget, parts: readonly CommentPartInput[]): Promise<CommentDto>;
  deleteComment(target: CommentTarget): Promise<void>;
  listInbox(target: InboxTarget, query: InboxQuery): Promise<InboxDto>;
  countUnread(target: InboxTarget): Promise<number>;
  markRead(target: InboxTarget, notificationId: string): Promise<void>;
  markAllRead(target: InboxTarget): Promise<void>;
}

const invalidBody = (message: string): NotNoteError => new NotNoteError('invalid_body', message);
const invalidQuery = (message: string): NotNoteError => new NotNoteError('invalid_query', message);

/** The value as a record if it is an object with exactly these keys. */
function exactRecord(
  value: unknown,
  keys: readonly string[],
): Readonly<Record<string, unknown>> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const record: Readonly<Record<string, unknown>> = { ...value };
  const matches =
    Object.keys(record).length === keys.length && keys.every((key) => Object.hasOwn(record, key));
  return matches ? record : undefined;
}

/** Text that Postgres can store: `\p{Cs}` matches only unpaired surrogates. */
function isStorableText(value: unknown): value is string {
  return typeof value === 'string' && value !== '' && !/[\u0000\p{Cs}]/u.test(value);
}

function parsePart(item: unknown): CommentPartInput {
  const text = exactRecord(item, ['type', 'text']);
  if (text?.['type'] === 'text' && isStorableText(text['text']))
    return { type: 'text', text: text['text'] };
  const mention = exactRecord(item, ['type', 'userId']);
  if (mention?.['type'] === 'mention' && isUuid(mention['userId']))
    return { type: 'mention', userId: mention['userId'].toLowerCase() };
  throw invalidBody(
    'Each part must be { type: "text", text } with non-empty text or { type: "mention", userId }',
  );
}

/** Joins neighboring texts, so that a comment has at most one more text than it has mentions. */
function parseParts(value: unknown): readonly CommentPartInput[] {
  if (!Array.isArray(value)) throw invalidBody('parts must be an array');
  const parts: CommentPartInput[] = [];
  let length = 0;
  let mentions = 0;
  for (const item of value) {
    const part = parsePart(item);
    const last = parts.at(-1);
    if (part.type === 'mention') mentions += 1;
    else length += part.text.length;
    if (length > MAX_COMMENT_TEXT_LENGTH)
      throw invalidBody(`A comment has at most ${MAX_COMMENT_TEXT_LENGTH} characters`);
    if (mentions > MAX_COMMENT_MENTIONS)
      throw invalidBody(`A comment has at most ${MAX_COMMENT_MENTIONS} mentions`);
    if (part.type === 'text' && last?.type === 'text')
      parts[parts.length - 1] = { type: 'text', text: last.text + part.text };
    else parts.push(part);
  }
  if (!parts.some((part) => part.type === 'mention' || part.text.trim() !== ''))
    throw invalidBody('A comment must have text or a mention');
  return parts;
}

function parseAnchor(value: unknown): CommentAnchor | null {
  if (value === undefined || value === null) return null;
  const anchor = exactRecord(value, ['id', 'quote']);
  const { id, quote } = anchor ?? {};
  if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(id))
    throw invalidBody('anchor must be { id, quote } with an id of 1 to 64 letters, digits, _ or -');
  if (!isStorableText(quote) || quote.length > MAX_ANCHOR_QUOTE_LENGTH)
    throw invalidBody(`anchor.quote must have 1 to ${MAX_ANCHOR_QUOTE_LENGTH} characters`);
  return { id, quote };
}

export function parseCommentBody(body: unknown): readonly CommentPartInput[] {
  const record = exactRecord(body, ['parts']);
  if (record === undefined) throw invalidBody('Body must be an object with only parts');
  return parseParts(record['parts']);
}

export function parseCreateThreadBody(body: unknown): CreateThreadInput {
  const record = exactRecord(body, ['parts']) ?? exactRecord(body, ['parts', 'anchor']);
  if (record === undefined)
    throw invalidBody('Body must be an object with parts and optionally anchor');
  return { parts: parseParts(record['parts']), anchor: parseAnchor(record['anchor']) };
}

function parseLimit(raw: string | null, fallback: number, max: number): number {
  if (raw === null) return fallback;
  const limit = Number(raw);
  if (!/^[0-9]{1,3}$/.test(raw) || limit < 1 || limit > max)
    throw invalidQuery(`limit must be a whole number from 1 to ${max}`);
  return limit;
}
const invalidCursor = (): NotNoteError =>
  invalidQuery('cursor must be the nextCursor of an earlier answer');

export function parseThreadQuery(params: URLSearchParams): ThreadQuery {
  const rawState = params.get('state') ?? 'open';
  const state = THREAD_STATES.find((known) => known === rawState);
  if (state === undefined) throw invalidQuery('state must be open, resolved or all');
  const limit = parseLimit(params.get('limit'), MAX_COMMENTS_PER_ANSWER, MAX_COMMENTS_PER_ANSWER);
  const raw = params.get('cursor');
  if (raw === null) return { state, limit, after: null };
  // Nine digits always fit the integer columns that they are compared with.
  const [, thread, comment] = /^([0-9]{1,9})\.([0-9]{1,9})$/.exec(raw) ?? [];
  if (thread === undefined || comment === undefined) throw invalidCursor();
  return { state, limit, after: { thread: Number(thread), comment: Number(comment) } };
}

export function parseInboxQuery(params: URLSearchParams): InboxQuery {
  const limit = parseLimit(params.get('limit'), DEFAULT_INBOX_LIMIT, MAX_INBOX_LIMIT);
  const raw = params.get('cursor');
  if (raw === null) return { limit, after: null };
  const [, micros, id] = /^([0-9]{1,16})\.(.+)$/.exec(raw) ?? [];
  if (micros === undefined || !isUuid(id)) throw invalidCursor();
  return { limit, after: { micros, id: id.toLowerCase() } };
}

export function mentionedUserIds(parts: readonly CommentPartInput[]): ReadonlySet<string> {
  return new Set(parts.flatMap((part) => (part.type === 'mention' ? [part.userId] : [])));
}
/** Editing checks and notifies only these, so a typo can be fixed after somebody lost access. */
export function newMentions(
  before: readonly CommentPartInput[],
  after: readonly CommentPartInput[],
): string[] {
  const known = mentionedUserIds(before);
  return [...mentionedUserIds(after)].filter((userId) => !known.has(userId));
}

/** One comment of the flat, ordered list that answers are cut from. */
export interface ThreadListItem {
  readonly thread: CommentThreadDto;
  readonly comment: CommentDto;
  readonly cursor: ThreadCursor;
}
/** `items` may have one more than `limit`, which only tells that there is more. */
export function toThreadList(items: readonly ThreadListItem[], limit: number): ThreadListDto {
  const threads: { thread: CommentThreadDto; comments: CommentDto[] }[] = [];
  const shown = items.slice(0, limit);
  for (const { thread, comment } of shown) {
    const last = threads.at(-1);
    if (last?.thread.id === thread.id) last.comments.push(comment);
    else threads.push({ thread, comments: [comment] });
  }
  const end = items.length > limit ? shown.at(-1)?.cursor : undefined;
  return {
    threads: threads.map(({ thread, comments }) => ({ ...thread, comments })),
    nextCursor: end === undefined ? null : `${end.thread}.${end.comment}`,
  };
}

export const threadNotFound = (): NotNoteError =>
  new NotNoteError('thread_not_found', 'Thread not found');
export const commentNotFound = (): NotNoteError =>
  new NotNoteError('comment_not_found', 'Comment not found');
export const notificationNotFound = (): NotNoteError =>
  new NotNoteError('notification_not_found', 'Notification not found');
export const threadResolved = (): NotNoteError =>
  new NotNoteError('thread_resolved', 'Reopen the thread before you reply');
export const threadLimitReached = (): NotNoteError =>
  new NotNoteError('thread_limit_reached', `A page has at most ${MAX_PAGE_THREADS} threads`);
/** The same for a restricted member, a stranger and an unknown ID; the ID is the caller's own input. */
export const mentionNotAllowed = (userId: string): NotNoteError =>
  new NotNoteError('mention_not_allowed', `Member ${userId} cannot be mentioned here`);
