import { NotNoteError } from '@notnote/shared';
import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
import {
  commentText,
  createClient,
  isKnownCommentPart,
  isKnownInboxEntry,
  NOTIFICATION_KINDS,
  NotNoteHttpError,
  THREAD_STATES,
  type Comment,
  type CommentPart,
  type InboxEntry,
  type NotNoteClient,
  type NotificationKind,
  type ThreadState,
  type ThreadWithComments,
  type UnknownInboxEntry,
} from '../src/index';

const BASE_URL = 'https://notnote.example';
const MARKER = 'private-response-content';
const AT = '2026-03-01T10:00:00.000Z';
const USER_ID = '88888888-8888-4888-8888-888888888888';
const BUDI_ID = '99999999-9999-4999-8999-999999999999';

const IDS = {
  workspaceId: 'ws-1',
  pageId: 'page-1',
  threadId: 'thread-1',
  commentId: 'comment-1',
  notificationId: 'notification-1',
};
type Ids = typeof IDS;

const PERSON = { userId: USER_ID, displayName: 'Mia' };
const NAMELESS = { userId: BUDI_ID, displayName: null };
const ANCHOR = { id: 'mark_1-A', quote: 'marked text' };
const INPUT_PARTS = [
  { type: 'text', text: 'Please check ' },
  { type: 'mention', userId: BUDI_ID },
] as const;
const COMMENT: Comment = {
  id: IDS.commentId,
  author: PERSON,
  parts: [
    { type: 'text', text: 'Please check ' },
    { type: 'mention', userId: BUDI_ID, displayName: 'Budi' },
  ],
  createdAt: AT,
  editedAt: null,
  deleted: false,
};
const PLACE: Comment = {
  id: 'comment-deleted',
  author: null,
  parts: [],
  createdAt: AT,
  editedAt: null,
  deleted: true,
};
const SUMMARY = {
  id: IDS.threadId,
  pageId: IDS.pageId,
  anchor: ANCHOR,
  createdAt: AT,
  resolvedAt: null,
  resolvedBy: null,
  commentCount: 2,
};
const THREAD = { ...SUMMARY, comments: [COMMENT, PLACE] };
const RESOLVED = { ...SUMMARY, resolvedAt: AT, resolvedBy: NAMELESS };
const THREAD_LIST = { threads: [THREAD], nextCursor: '1.2' };
const PAGE_INFO = { id: IDS.pageId, title: 'Plan', icon: null };
const ENTRY: InboxEntry = {
  id: IDS.notificationId,
  kind: 'mention',
  createdAt: AT,
  readAt: null,
  page: PAGE_INFO,
  threadId: IDS.threadId,
  comment: COMMENT,
};
const INBOX_LIST = { entries: [ENTRY], nextCursor: `1700000000000000.${IDS.notificationId}` };

function omit(value: object, key: string): Record<string, unknown> {
  return Object.fromEntries(Object.entries(value).filter(([name]) => name !== key));
}

const WRONG_PEOPLE: readonly unknown[] = [
  'Mia',
  1,
  [],
  {},
  { displayName: 'Mia' },
  { userId: 1, displayName: 'Mia' },
  { userId: USER_ID, displayName: 5 },
  omit(PERSON, 'displayName'),
];
const WRONG_PARTS: readonly unknown[] = [
  null,
  'text',
  1,
  [],
  {},
  { type: 1 },
  omit({ type: 'text', text: 'a' }, 'type'),
  { type: 'text' },
  { type: 'text', text: 1 },
  { type: 'text', text: null },
  { type: 'mention', userId: USER_ID },
  { type: 'mention', userId: USER_ID, displayName: 3 },
  { type: 'mention', displayName: 'Budi' },
  { type: 'mention', userId: 1, displayName: null },
];
const WRONG_COMMENTS: readonly unknown[] = [
  null,
  'comment',
  [],
  omit(COMMENT, 'author'),
  omit(COMMENT, 'parts'),
  { ...COMMENT, parts: {} },
  { ...COMMENT, parts: 'x' },
  ...WRONG_PEOPLE.map((author) => ({ ...COMMENT, author })),
  ...WRONG_PARTS.map((part) => ({ ...COMMENT, parts: [COMMENT.parts[0], part] })),
  ...[{ id: 1 }, { createdAt: 1 }, { editedAt: 1 }, { deleted: 'yes' }, { author: undefined }].map(
    (change) => ({ ...COMMENT, ...change }),
  ),
];
const WRONG_ANCHORS: readonly unknown[] = [
  'a',
  [],
  {},
  { id: 'a' },
  { quote: 'a' },
  { id: 1, quote: 'a' },
  { id: 'a', quote: 2 },
];
const WRONG_SUMMARIES: readonly unknown[] = [
  null,
  [],
  'thread',
  omit(SUMMARY, 'anchor'),
  omit(SUMMARY, 'resolvedBy'),
  omit(SUMMARY, 'commentCount'),
  ...[{ id: null }, { pageId: 1 }, { createdAt: null }, { resolvedAt: 7 }].map((c) => ({
    ...SUMMARY,
    ...c,
  })),
  ...WRONG_ANCHORS.map((anchor) => ({ ...SUMMARY, anchor })),
  ...WRONG_PEOPLE.filter((p) => p !== null).map((resolvedBy) => ({ ...SUMMARY, resolvedBy })),
  ...[-1, 1.5, '2', null].map((commentCount) => ({ ...SUMMARY, commentCount })),
];
const WRONG_THREADS: readonly unknown[] = [
  ...WRONG_SUMMARIES,
  omit(THREAD, 'comments'),
  { ...THREAD, comments: null },
  { ...THREAD, comments: [WRONG_COMMENTS[0]] },
];
const WRONG_THREAD_LISTS: readonly unknown[] = [
  null,
  [],
  {},
  { threads: [THREAD] },
  { threads: [THREAD], nextCursor: 3 },
  ...WRONG_THREADS.map((t) => ({ threads: [t], nextCursor: null })),
];
const WRONG_PAGES: readonly unknown[] = [
  null,
  'page',
  omit(PAGE_INFO, 'icon'),
  { ...PAGE_INFO, id: 1 },
  { ...PAGE_INFO, title: null },
  { ...PAGE_INFO, icon: 1 },
];
const WRONG_ENTRIES: readonly unknown[] = [
  null,
  'entry',
  [],
  omit(ENTRY, 'kind'),
  omit(ENTRY, 'comment'),
  omit(ENTRY, 'readAt'),
  { ...ENTRY, kind: 1 },
  { ...ENTRY, kind: null },
  { ...ENTRY, threadId: 1 },
  { ...ENTRY, readAt: 3 },
  { ...ENTRY, createdAt: false },
  ...WRONG_PAGES.map((page) => ({ ...ENTRY, page })),
  ...WRONG_COMMENTS.map((comment) => ({ ...ENTRY, comment })),
];
const WRONG_INBOX_LISTS: readonly unknown[] = [
  null,
  {},
  [],
  { entries: [ENTRY] },
  { entries: [], nextCursor: 1 },
  ...WRONG_ENTRIES.map((entry) => ({ entries: [entry], nextCursor: null })),
];
const WRONG_COUNTS: readonly unknown[] = [
  null,
  2,
  {},
  { count: -1 },
  { count: 1.5 },
  { count: '2' },
  { count: null },
];

const THREADS_URL = `/v1/workspaces/${IDS.workspaceId}/pages/${IDS.pageId}/threads`;
const THREAD_URL = `${THREADS_URL}/${IDS.threadId}`;
const COMMENT_URL = `${THREAD_URL}/comments/${IDS.commentId}`;
const INBOX_URL = `/v1/workspaces/${IDS.workspaceId}/inbox`;

interface CallOptions {
  readonly signal?: AbortSignal | null | undefined;
  readonly timeoutMs?: number | undefined;
  readonly maxRetries?: number | undefined;
}

interface MethodCase {
  readonly name: string;
  readonly verb: string;
  readonly path: string;
  readonly status: number;
  readonly body?: unknown;
  readonly answer?: unknown;
  readonly result?: unknown;
  readonly wrong: readonly unknown[];
  readonly ids: readonly (keyof Ids)[];
  readonly call: (client: NotNoteClient, ids: Ids, options?: CallOptions) => Promise<unknown>;
}

const opt = (ids: Ids, o?: CallOptions) => ({ workspaceId: ids.workspaceId, ...o });
const listQ = { state: 'all', limit: 25, cursor: '4.2' } as const;
const inboxQ = { limit: 10, cursor: INBOX_LIST.nextCursor } as const;
const IDS_WS = ['workspaceId'] as const;
const IDS_PAGE = ['workspaceId', 'pageId'] as const;
const IDS_THREAD = ['workspaceId', 'pageId', 'threadId'] as const;
const IDS_COMMENT = ['workspaceId', 'pageId', 'threadId', 'commentId'] as const;
const queryPath = (base: string, q: Record<string, string | number>) =>
  `${base}?${new URLSearchParams(Object.entries(q).map(([k, v]): [string, string] => [k, String(v)])).toString()}`;

const METHODS: readonly MethodCase[] = [
  {
    name: 'comments.listThreads',
    verb: 'GET',
    path: queryPath(THREADS_URL, listQ),
    status: 200,
    answer: THREAD_LIST,
    ids: IDS_PAGE,
    wrong: WRONG_THREAD_LISTS,
    call: (c, ids, o) =>
      c.comments.listThreads(ids.pageId, { workspaceId: ids.workspaceId, ...listQ, ...o }),
  },
  {
    name: 'comments.createThread',
    verb: 'POST',
    path: THREADS_URL,
    body: { parts: INPUT_PARTS, anchor: ANCHOR },
    status: 201,
    answer: THREAD,
    ids: IDS_PAGE,
    wrong: WRONG_THREADS,
    call: (c, ids, o) =>
      c.comments.createThread(ids.pageId, { parts: INPUT_PARTS, anchor: ANCHOR }, opt(ids, o)),
  },
  {
    name: 'comments.reply',
    verb: 'POST',
    path: `${THREAD_URL}/comments`,
    body: { parts: INPUT_PARTS },
    status: 201,
    answer: COMMENT,
    ids: IDS_THREAD,
    wrong: WRONG_COMMENTS,
    call: (c, ids, o) => c.comments.reply(ids.pageId, ids.threadId, INPUT_PARTS, opt(ids, o)),
  },
  {
    name: 'comments.edit',
    verb: 'PATCH',
    path: COMMENT_URL,
    body: { parts: INPUT_PARTS },
    status: 200,
    answer: COMMENT,
    ids: IDS_COMMENT,
    wrong: WRONG_COMMENTS,
    call: (c, ids, o) =>
      c.comments.edit(ids.pageId, ids.threadId, ids.commentId, INPUT_PARTS, opt(ids, o)),
  },
  {
    name: 'comments.delete',
    verb: 'DELETE',
    path: COMMENT_URL,
    status: 204,
    wrong: [null, { deleted: MARKER }],
    ids: IDS_COMMENT,
    call: (c, ids, o) => c.comments.delete(ids.pageId, ids.threadId, ids.commentId, opt(ids, o)),
  },
  {
    name: 'comments.resolve',
    verb: 'POST',
    path: `${THREAD_URL}/resolve`,
    status: 200,
    answer: RESOLVED,
    ids: IDS_THREAD,
    wrong: WRONG_SUMMARIES,
    call: (c, ids, o) => c.comments.resolve(ids.pageId, ids.threadId, opt(ids, o)),
  },
  {
    name: 'comments.reopen',
    verb: 'POST',
    path: `${THREAD_URL}/reopen`,
    status: 200,
    answer: SUMMARY,
    ids: IDS_THREAD,
    wrong: WRONG_SUMMARIES,
    call: (c, ids, o) => c.comments.reopen(ids.pageId, ids.threadId, opt(ids, o)),
  },
  {
    name: 'comments.allThreads',
    verb: 'GET',
    path: queryPath(THREADS_URL, listQ),
    status: 200,
    answer: { ...THREAD_LIST, nextCursor: null },
    result: [THREAD],
    ids: IDS_PAGE,
    wrong: WRONG_THREAD_LISTS,
    call: (c, ids, o) =>
      collect(c.comments.allThreads(ids.pageId, { workspaceId: ids.workspaceId, ...listQ, ...o })),
  },
  {
    name: 'inbox.list',
    verb: 'GET',
    path: queryPath(INBOX_URL, inboxQ),
    status: 200,
    answer: INBOX_LIST,
    ids: IDS_WS,
    wrong: WRONG_INBOX_LISTS,
    call: (c, ids, o) => c.inbox.list({ workspaceId: ids.workspaceId, ...inboxQ, ...o }),
  },
  {
    name: 'inbox.allEntries',
    verb: 'GET',
    path: queryPath(INBOX_URL, inboxQ),
    status: 200,
    answer: { ...INBOX_LIST, nextCursor: null },
    result: [ENTRY],
    ids: IDS_WS,
    wrong: WRONG_INBOX_LISTS,
    call: (c, ids, o) =>
      collect(c.inbox.allEntries({ workspaceId: ids.workspaceId, ...inboxQ, ...o })),
  },
  {
    name: 'inbox.unreadCount',
    verb: 'GET',
    path: `${INBOX_URL}/unread-count`,
    status: 200,
    answer: { count: 3 },
    ids: IDS_WS,
    wrong: WRONG_COUNTS,
    call: (c, ids, o) => c.inbox.unreadCount(opt(ids, o)),
  },
  {
    name: 'inbox.markRead',
    verb: 'POST',
    path: `${INBOX_URL}/${IDS.notificationId}/read`,
    status: 204,
    wrong: [null, { ok: true }],
    ids: ['workspaceId', 'notificationId'],
    call: (c, ids, o) => c.inbox.markRead(ids.notificationId, opt(ids, o)),
  },
  {
    name: 'inbox.markAllRead',
    verb: 'POST',
    path: `${INBOX_URL}/read`,
    status: 204,
    wrong: [null, { ok: true }],
    ids: IDS_WS,
    call: (c, ids, o) => c.inbox.markAllRead(opt(ids, o)),
  },
];

const READS = METHODS.filter(({ verb }) => verb === 'GET');
const WRITES = METHODS.filter(({ verb }) => verb !== 'GET');

function clientWith(fetchImpl: typeof fetch, maxRetries = 0): NotNoteClient {
  return createClient({
    baseUrl: BASE_URL,
    token: 'stub:alice',
    maxRetries,
    fetchImpl,
  });
}

function answering(...answers: readonly (() => Response)[]) {
  const left = [...answers];
  return vi.fn<typeof fetch>(async () => {
    const next = left.shift();
    if (next === undefined) throw new Error('one request too many');
    return next();
  });
}

function okJson(value: unknown, status = 200): () => Response {
  return () => new Response(JSON.stringify(value), { status });
}

async function collect<T>(iterable: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const item of iterable) out.push(item);
  return out;
}

async function errorOf(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => undefined,
    (reason: unknown) => reason,
  );
}

describe.each(METHODS)('$name', (method) => {
  it('sends the method, path and body and returns the answer', async () => {
    const fetchImpl = answering(
      () =>
        new Response(method.answer === undefined ? null : JSON.stringify(method.answer), {
          status: method.status,
        }),
    );
    const result = await method.call(clientWith(fetchImpl), IDS);
    expect(result).toEqual(method.result === undefined ? method.answer : method.result);

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [input, init] = fetchImpl.mock.calls[0] ?? [];
    const request = new Request(String(input), init);
    expect(request.method).toBe(method.verb);
    expect(request.url).toBe(`${BASE_URL}${method.path}`);
    expect(request.headers.get('authorization')).toBe('Bearer stub:alice');
    const text = await request.text();
    expect(text === '' ? undefined : JSON.parse(text)).toEqual(method.body);
  });

  it('refuses a wrong shape without quoting the response or keeping its cause', async () => {
    for (const wrong of method.wrong) {
      const error = await errorOf(method.call(clientWith(answering(okJson(wrong))), IDS));
      expect(error).toBeInstanceOf(NotNoteError);
      expect(error).toMatchObject({ code: 'invalid_response' });
      const message = error instanceof Error ? error.message : '';
      expect(message).toContain(method.name);
      expect(message).not.toContain(MARKER);
      expect(error).not.toHaveProperty('cause');
    }
  });

  it('refuses a non-JSON answer', async () => {
    const error = await errorOf(
      method.call(clientWith(answering(() => new Response(MARKER))), IDS),
    );
    expect(error).toMatchObject({ code: 'invalid_response' });
  });

  it('refuses IDs that could change the path before sending', async () => {
    for (const field of method.ids) {
      for (const id of ['', '.', '..', 'a/b', '%2e%2e', 'a?b', 'a#b', 'a b', 'a\\b', 'a\n']) {
        const fetchImpl = answering(okJson(method.answer ?? null, method.status));
        const error = await errorOf(method.call(clientWith(fetchImpl), { ...IDS, [field]: id }));
        expect(error).toMatchObject({ code: 'invalid_id' });
        expect(fetchImpl).not.toHaveBeenCalled();
      }
    }
  });

  it('passes on signal and timeoutMs and respects an aborted signal', async () => {
    const reason = new Error('caller stopped');
    const fetchImpl = answering(okJson(method.answer ?? null, method.status));
    await expect(
      errorOf(method.call(clientWith(fetchImpl), IDS, { signal: AbortSignal.abort(reason) })),
    ).resolves.toBe(reason);
    expect(fetchImpl).not.toHaveBeenCalled();

    await expect(
      errorOf(method.call(clientWith(fetchImpl), IDS, { timeoutMs: 0 })),
    ).resolves.toMatchObject({ code: 'invalid_timeout' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('leaves API errors and their error codes readable on NotNoteHttpError', async () => {
    for (const [status, payload, expected] of [
      [
        409,
        { error: { code: 'thread_resolved', message: 'Reopen the thread before you reply' } },
        'thread_resolved',
      ],
      [403, { error: 'forbidden' }, 'forbidden'],
      [
        404,
        { error: { code: 'notification_not_found', message: 'Notification not found' } },
        'notification_not_found',
      ],
      [400, { error: { code: 'mention_not_allowed', message: 'No' } }, 'mention_not_allowed'],
    ] as const) {
      const response = new Response(JSON.stringify(payload), { status });
      const error = await errorOf(
        method.call(clientWith(answering(() => response)), IDS, { timeoutMs: 5_000 }),
      );
      expect(error).toBeInstanceOf(NotNoteHttpError);
      if (!(error instanceof NotNoteHttpError)) throw error;
      expect(error).toMatchObject({ code: 'http_error', status });
      expect(error.cause).toBe(response);
      const body: unknown = await error.cause.json();
      const errorField = (body as { error: string | { code: string } }).error;
      expect(typeof errorField === 'string' ? errorField : errorField.code).toBe(expected);
    }
  });
});

describe('retries of comments and inbox methods', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const unavailable = () => new Response('{"error":{"code":"busy"}}', { status: 503 });

  it.each(READS)('$name repeats failed reads with maxRetries', async (method) => {
    const fetchImpl = answering(unavailable, () => okJson(method.answer ?? null, method.status)());
    const result = method.call(clientWith(fetchImpl), IDS, { maxRetries: 1 });
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(result).resolves.toEqual(
      method.result === undefined ? method.answer : method.result,
    );
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it.each(WRITES)('$name is never repeated, even when maxRetries is given', async (method) => {
    for (const fetchImpl of [
      answering(unavailable, () => okJson(method.answer ?? null, method.status)()),
      vi.fn<typeof fetch>(async () => {
        throw new TypeError('connection lost');
      }),
    ]) {
      const result = method.call(clientWith(fetchImpl, 3), IDS, { maxRetries: 3 });
      const checked = expect(errorOf(result)).resolves.toMatchObject({
        code: expect.stringMatching(/^(http|network)_error$/),
      });
      await vi.advanceTimersByTimeAsync(30_000);
      await checked;
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    }
  });

  it('repeats each page of an iterator with maxRetries', async () => {
    const fetchImpl = answering(unavailable, okJson({ ...THREAD_LIST, nextCursor: null }));
    const promise = collect(
      clientWith(fetchImpl).comments.allThreads(IDS.pageId, {
        workspaceId: IDS.workspaceId,
        maxRetries: 1,
      }),
    );
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(promise).resolves.toEqual([THREAD]);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });
});

describe('paging iterators', () => {
  const commentOf = (id: string, text: string): Comment => ({
    ...COMMENT,
    id,
    parts: [{ type: 'text', text }],
  });
  const threadOf = (id: string, comments: readonly Comment[]): ThreadWithComments => ({
    ...SUMMARY,
    id,
    commentCount: comments.length,
    comments,
  });
  const c0 = commentOf('c0', 'zero');
  const c1 = commentOf('c1', 'one');
  const c2 = commentOf('c2', 'two');
  const d0 = commentOf('d0', 'other');
  const d1 = commentOf('d1', 'other again');
  const t1part = (comments: readonly Comment[]) => threadOf('t1', comments);
  const t2 = threadOf('t2', [d0]);

  it('allThreads is lazy, joins a thread across answers and requests cursors in order', async () => {
    const fetchImpl = answering(
      okJson({ threads: [t1part([c0])], nextCursor: '1.1' }),
      okJson({ threads: [t1part([c1])], nextCursor: '1.2' }),
      okJson({ threads: [t1part([c2]), t2], nextCursor: '2.1' }),
      okJson({ threads: [threadOf('t2', [d1])], nextCursor: null }),
    );
    const iterator = clientWith(fetchImpl).comments.allThreads(IDS.pageId, {
      workspaceId: IDS.workspaceId,
      limit: 1,
    });
    expect(fetchImpl).not.toHaveBeenCalled();
    const found = await collect(iterator);
    expect(found.map(({ id }) => id)).toEqual(['t1', 't2']);
    expect(found[0]?.comments.map(({ id }) => id)).toEqual(['c0', 'c1', 'c2']);
    expect(found[1]?.comments.map(({ id }) => id)).toEqual(['d0', 'd1']);
    expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([
      `${BASE_URL}${THREADS_URL}?limit=1`,
      `${BASE_URL}${THREADS_URL}?limit=1&cursor=1.1`,
      `${BASE_URL}${THREADS_URL}?limit=1&cursor=1.2`,
      `${BASE_URL}${THREADS_URL}?limit=1&cursor=2.1`,
    ]);
  });

  it('allThreads yields a finished thread when the next answer starts another thread', async () => {
    const t1 = t1part([c0]);
    const fetchImpl = answering(
      okJson({ threads: [t1], nextCursor: '1.1' }),
      okJson({ threads: [t2], nextCursor: null }),
    );
    const found = await collect(
      clientWith(fetchImpl).comments.allThreads(IDS.pageId, { workspaceId: IDS.workspaceId }),
    );
    expect(found).toEqual([t1, t2]);
  });

  it('allThreads stops when a cursor repeats and yields no thread twice', async () => {
    for (const pages of [
      [
        { threads: [t1part([c0])], nextCursor: 'a' },
        { threads: [t1part([c1])], nextCursor: 'a' },
      ],
      [
        { threads: [t1part([c0])], nextCursor: 'a' },
        { threads: [t1part([c1])], nextCursor: 'b' },
        { threads: [t1part([c2])], nextCursor: 'a' },
      ],
    ]) {
      const fetchImpl = answering(...pages.map((p) => okJson(p)));
      const found = await collect(
        clientWith(fetchImpl).comments.allThreads(IDS.pageId, { workspaceId: IDS.workspaceId }),
      );
      expect(fetchImpl.mock.calls.length).toBe(pages.length);
      expect(found).toHaveLength(1);
      expect(found[0]?.comments.length).toBe(pages.length);
    }
  });

  it('allThreads stops before reusing its starting cursor and flushes what it has', async () => {
    const t1 = t1part([c0]);
    const fetchImpl = answering(okJson({ threads: [t1], nextCursor: 'start' }));
    const found = await collect(
      clientWith(fetchImpl).comments.allThreads(IDS.pageId, {
        workspaceId: IDS.workspaceId,
        cursor: 'start',
      }),
    );
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(found).toEqual([t1]);
  });

  it('allEntries walks all answers, encodes cursors and stops when a cursor repeats', async () => {
    const entry2: InboxEntry = { ...ENTRY, id: 'entry-2', kind: 'reply' };
    const cursor = '999.abc def';
    const fetchImpl = answering(
      okJson({ entries: [ENTRY], nextCursor: cursor }),
      okJson({ entries: [entry2], nextCursor: 'again' }),
      okJson({ entries: [ENTRY], nextCursor: 'again' }),
    );
    const found = await collect(
      clientWith(fetchImpl).inbox.allEntries({ workspaceId: IDS.workspaceId, limit: 2 }),
    );
    expect(found).toEqual([ENTRY, entry2, ENTRY]);
    const urls = fetchImpl.mock.calls.map(([url]) => String(url));
    expect(urls).toHaveLength(3);
    expect(urls.map((url) => new URL(url).searchParams.get('cursor'))).toEqual([
      null,
      cursor,
      'again',
    ]);
    expect(urls.map((url) => new URL(url).searchParams.get('limit'))).toEqual(['2', '2', '2']);
  });

  it('allEntries stops at nextCursor null without a further request and rejects mid-way on a wrong shape', async () => {
    const fetchImpl = answering(okJson({ entries: [ENTRY], nextCursor: null }));
    await expect(
      collect(clientWith(fetchImpl).inbox.allEntries({ workspaceId: IDS.workspaceId })),
    ).resolves.toEqual([ENTRY]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    const failing = answering(
      okJson({ entries: [ENTRY], nextCursor: 'next' }),
      okJson({ entries: [{ ...ENTRY, kind: 7 }], nextCursor: null }),
    );
    await expect(
      collect(clientWith(failing).inbox.allEntries({ workspaceId: IDS.workspaceId })),
    ).rejects.toMatchObject({ code: 'invalid_response' });
  });
});

describe('response shapes of a newer API and commentText', () => {
  it('accepts deleted first comments, nameless people and unknown extra fields', async () => {
    const richThread = {
      ...THREAD,
      extraThreadField: { anything: true },
      resolvedBy: NAMELESS,
      comments: [
        {
          ...COMMENT,
          extraCommentField: [1],
          parts: [
            { ...COMMENT.parts[0], color: 'gray' },
            { type: 'mention', userId: BUDI_ID, displayName: null, extra: true },
          ],
        },
        { ...PLACE, editedAt: AT },
      ],
    };
    const richList = { threads: [richThread], nextCursor: null, extraRoot: 'ok' };
    const fetchImpl = answering(okJson(richList), okJson({ ...INBOX_LIST, extra: 1 }));
    const client = clientWith(fetchImpl);
    await expect(
      client.comments.listThreads(IDS.pageId, { workspaceId: IDS.workspaceId }),
    ).resolves.toEqual(richList);
    await expect(client.inbox.list({ workspaceId: IDS.workspaceId })).resolves.toEqual({
      ...INBOX_LIST,
      extra: 1,
    });
  });

  it('allows a new kind of part or inbox entry and types it as unknown until checked', async () => {
    const newPart = { type: 'reaction', emoji: '👍', count: 2 };
    const newEntry = {
      ...ENTRY,
      kind: 'reaction',
      reactionSummary: { count: 2 },
      comment: { ...COMMENT, parts: [newPart] },
    };
    const client = clientWith(answering(okJson({ entries: [newEntry], nextCursor: null })));
    const { entries } = await client.inbox.list({ workspaceId: IDS.workspaceId });
    const [entry] = entries;
    expect(entry).toEqual(newEntry);
    if (entry === undefined) throw new Error('expected an entry');
    if (isKnownInboxEntry(entry)) {
      expectTypeOf(entry.kind).toEqualTypeOf<NotificationKind>();
      throw new Error('a new kind is not a known kind');
    } else {
      const unknownEntry: UnknownInboxEntry = entry;
      expect(unknownEntry.kind).toBe('reaction');
      expectTypeOf(unknownEntry.reactionSummary).toEqualTypeOf<unknown>();
      expect(unknownEntry.reactionSummary).toEqual({ count: 2 });
    }
    const [part] = entry.comment.parts;
    if (part === undefined) throw new Error('expected a part');
    expect(isKnownCommentPart(part)).toBe(false);
    if (!isKnownCommentPart(part)) {
      expect(part.type).toBe('reaction');
      expectTypeOf(part.emoji).toEqualTypeOf<unknown>();
    }
    expect(THREAD_STATES).toEqual(['open', 'resolved', 'all']);
    expect(NOTIFICATION_KINDS).toEqual(['mention', 'reply']);
  });

  it('commentText reads a one-shot iterable of names once for mentions in any order', () => {
    let iterations = 0;
    function* people() {
      yield { userId: BUDI_ID, displayName: 'Budi' };
      yield { userId: USER_ID, displayName: 'Mia' };
    }
    const iterator = people();
    const names: Iterable<{ readonly userId: string; readonly displayName: string }> = {
      [Symbol.iterator]: () => {
        iterations += 1;
        return iterator;
      },
    };
    const parts = [
      { type: 'mention', userId: USER_ID },
      { type: 'text', text: ' and ' },
      { type: 'mention', userId: BUDI_ID },
      { type: 'text', text: ' again ' },
      { type: 'mention', userId: USER_ID },
    ] as const;
    expect(commentText(parts, names)).toBe('@Mia and @Budi again @Mia');
    expect(iterations).toBe(1);
  });

  it('sends anchor omitted when not given, and null when null', async () => {
    const fetchImpl = answering(okJson(THREAD, 201), okJson(THREAD, 201));
    const { createThread } = clientWith(fetchImpl).comments;
    await createThread(IDS.pageId, { parts: INPUT_PARTS }, { workspaceId: IDS.workspaceId });
    await createThread(
      IDS.pageId,
      { parts: INPUT_PARTS, anchor: null },
      { workspaceId: IDS.workspaceId },
    );
    const bodies = fetchImpl.mock.calls.map(([, init]) => JSON.parse(String(init?.body)));
    expect(bodies).toEqual([{ parts: INPUT_PARTS }, { parts: INPUT_PARTS, anchor: null }]);
  });

  it('refuses bad list query options before sending a request', async () => {
    const fetchImpl = answering(okJson(THREAD_LIST));
    const client = clientWith(fetchImpl);
    for (const state of ['closed', '']) {
      await expect(
        errorOf(
          client.comments.listThreads(IDS.pageId, {
            workspaceId: IDS.workspaceId,
            state: state as ThreadState,
          }),
        ),
      ).resolves.toMatchObject({ code: 'invalid_query' });
    }
    for (const options of [{ limit: 0 }, { limit: 101 }, { limit: 1.5 }, { cursor: '' }]) {
      await expect(
        errorOf(
          client.comments.listThreads(IDS.pageId, { workspaceId: IDS.workspaceId, ...options }),
        ),
      ).resolves.toMatchObject({ code: 'invalid_query' });
    }
    for (const options of [{ limit: 0 }, { limit: 101 }, { cursor: '' }]) {
      await expect(
        errorOf(client.inbox.list({ workspaceId: IDS.workspaceId, ...options })),
      ).resolves.toMatchObject({ code: 'invalid_query' });
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('commentText joins text and mentions with names from the caller, displayName or fallback', () => {
    const parts = COMMENT.parts;
    expect(commentText(parts, { [BUDI_ID]: 'Budi Santoso' })).toBe('Please check @Budi Santoso');
    expect(commentText({ parts }, new Map([[BUDI_ID, 'Budi S.']]))).toBe('Please check @Budi S.');
    const people = [{ userId: BUDI_ID, displayName: 'Budi Santoso' }];
    expect(commentText(INPUT_PARTS, people)).toBe('Please check @Budi Santoso');
    expect(commentText(INPUT_PARTS, new Set(people))).toBe('Please check @Budi Santoso');
    expect(commentText(INPUT_PARTS, [{ userId: BUDI_ID, displayName: null }])).toBe(
      'Please check @',
    );
    expect(commentText(INPUT_PARTS, [])).toBe('Please check @');
    expect(commentText(parts)).toBe('Please check @Budi');
    expect(commentText(INPUT_PARTS)).toBe('Please check @');
    expect(commentText(PLACE)).toBe('');
    expect(commentText([...parts, { type: 'reaction', emoji: 'x' }] as CommentPart[])).toBe(
      'Please check @Budi',
    );
  });
});
