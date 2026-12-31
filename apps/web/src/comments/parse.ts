import type {
  Comment,
  CommentAnchor,
  CommentPart,
  CommentPerson,
  CommentThread,
  InboxEntry,
  Member,
} from './types.js';

/** Answers of the API are read field by field, so that a wrong one fails here and not on screen. */
export class InvalidAnswerError extends Error {
  constructor() {
    super('The API sent an answer that cannot be read');
    this.name = 'InvalidAnswerError';
  }
}

type Json = Readonly<Record<string, unknown>>;

function record(value: unknown): Json {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new InvalidAnswerError();
  }
  return value as Json;
}

function text(value: unknown): string {
  if (typeof value !== 'string') throw new InvalidAnswerError();
  return value;
}

function textOrNull(value: unknown): string | null {
  return value === null ? null : text(value);
}

function list<T>(value: unknown, parse: (item: unknown) => T): readonly T[] {
  if (!Array.isArray(value)) throw new InvalidAnswerError();
  return value.map(parse);
}

function person(value: unknown): CommentPerson {
  const { userId, displayName } = record(value);
  return { userId: text(userId), displayName: textOrNull(displayName) };
}

function part(value: unknown): CommentPart {
  const item = record(value);
  if (item['type'] === 'text') return { type: 'text', text: text(item['text']) };
  if (item['type'] === 'mention') return { type: 'mention', ...person(item) };
  throw new InvalidAnswerError();
}

export function parseComment(value: unknown): Comment {
  const item = record(value);
  return {
    id: text(item['id']),
    author: item['author'] === null ? null : person(item['author']),
    parts: list(item['parts'], part),
    createdAt: text(item['createdAt']),
    editedAt: textOrNull(item['editedAt']),
    deleted: item['deleted'] === true,
  };
}

function anchor(value: unknown): CommentAnchor | null {
  if (value === null) return null;
  const item = record(value);
  return { id: text(item['id']), quote: text(item['quote']) };
}

function thread(value: unknown): CommentThread {
  const item = record(value);
  const commentCount = item['commentCount'];
  if (typeof commentCount !== 'number') throw new InvalidAnswerError();
  return {
    id: text(item['id']),
    anchor: anchor(item['anchor']),
    createdAt: text(item['createdAt']),
    resolvedAt: textOrNull(item['resolvedAt']),
    resolvedBy: item['resolvedBy'] === null ? null : person(item['resolvedBy']),
    commentCount,
    comments: list(item['comments'], parseComment),
  };
}

export function parseThreadList(value: unknown): {
  readonly threads: readonly CommentThread[];
  readonly nextCursor: string | null;
} {
  const item = record(value);
  return { threads: list(item['threads'], thread), nextCursor: textOrNull(item['nextCursor']) };
}

function entry(value: unknown): InboxEntry {
  const item = record(value);
  const page = record(item['page']);
  const kind = item['kind'];
  if (kind !== 'mention' && kind !== 'reply') throw new InvalidAnswerError();
  return {
    id: text(item['id']),
    kind,
    createdAt: text(item['createdAt']),
    readAt: textOrNull(item['readAt']),
    page: { id: text(page['id']), title: text(page['title']), icon: textOrNull(page['icon']) },
    threadId: text(item['threadId']),
    comment: parseComment(item['comment']),
  };
}

export function parseInbox(value: unknown): {
  readonly entries: readonly InboxEntry[];
  readonly nextCursor: string | null;
} {
  const item = record(value);
  return { entries: list(item['entries'], entry), nextCursor: textOrNull(item['nextCursor']) };
}

export function parseCount(value: unknown): number {
  const count = record(value)['count'];
  if (typeof count !== 'number') throw new InvalidAnswerError();
  return count;
}

export function parseMembers(value: unknown): readonly Member[] {
  return list(record(value)['members'], (item) => {
    const { userId, displayName } = record(item);
    return { userId: text(userId), displayName: text(displayName) };
  });
}
