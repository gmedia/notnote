import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { Server } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import {
  MAX_PAGE_THREADS,
  newMentions,
  parseCommentBody,
  parseCreateThreadBody,
  parseInboxQuery,
  parseThreadQuery,
  toThreadList,
  type CommentPartInput,
} from '../src/comments';
import { createInMemoryWorkspacePageStore } from '../src/in-memory-store';
import {
  LOCK_PAGE_THREADS_SQL,
  MENTIONED_LEVELS_SQL,
  SHARE_PAGE_SQL,
} from '../src/postgres-comments';
import { INBOX_PAGES_SQL, LIST_INBOX_SQL, UNREAD_PAGES_SQL } from '../src/postgres-inbox';
import type { WorkspacePageStore } from '../src/repository';
import { createApiServer } from '../src/server';
import { INVALID_ANCHORS, INVALID_PARTS, mention, runCommentCases, text } from './comment-cases';
import type { FeatureCall } from './page-feature-cases';

const servers: Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

async function serve(store: WorkspacePageStore): Promise<FeatureCall> {
  const server = createApiServer({ store });
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('Expected a TCP address');
  return async (user, method, path, body) => {
    const response = await fetch(`http://127.0.0.1:${address.port}${path}`, {
      method,
      headers: { authorization: `Bearer stub:${user}` },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const reply = await response.text();
    return { status: response.status, json: reply === '' ? null : (JSON.parse(reply) as unknown) };
  };
}

describe('comments over HTTP with the in-memory store', () => {
  it('tells the shared story', async () => {
    let time = Date.parse('2026-01-01T00:00:00.000Z');
    const store = createInMemoryWorkspacePageStore({ now: () => new Date((time += 1_000)) });
    await runCommentCases(
      await serve(store),
      { owner: randomUUID(), member: randomUUID(), third: randomUUID(), outsider: randomUUID() },
      (actual, expected, label) => expect(actual, label).toEqual(expected),
    );
  });

  it('pages entries of the same time without a gap', async () => {
    const [ws, page, writer, reader] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    const { comments } = createInMemoryWorkspacePageStore({
      now: () => new Date(0),
      workspaces: [{ id: ws, name: 'W', slug: 'w', memberIds: [writer, reader] }],
      pages: [{ id: page, workspaceId: ws, title: 'Page', kind: 'page' }],
    });
    const parts: CommentPartInput[] = [{ type: 'mention', userId: reader }];
    for (let i = 0; i < 5; i += 1)
      await comments?.createThread(
        { userId: writer, workspaceId: ws, pageId: page },
        { parts, anchor: null },
      );
    const seen: string[] = [];
    let cursor: string | null = '';
    while (cursor !== null) {
      const query = parseInboxQuery(new URLSearchParams(cursor === '' ? {} : { cursor }));
      const target = { userId: reader, workspaceId: ws };
      const part = await comments?.listInbox(target, { ...query, limit: 2 });
      seen.push(...(part?.entries ?? []).map(({ id }) => id));
      cursor = part?.nextCursor ?? null;
    }
    expect(new Set(seen).size).toBe(5);
    expect(seen).toHaveLength(5);
  });

  it('refuses one thread more than a page can have', async () => {
    const [ws, page, user] = [randomUUID(), randomUUID(), randomUUID()];
    const { comments } = createInMemoryWorkspacePageStore({
      workspaces: [{ id: ws, name: 'W', slug: 'w', memberIds: [user] }],
      pages: [{ id: page, workspaceId: ws, title: 'Page', kind: 'page' }],
    });
    const target = { userId: user, workspaceId: ws, pageId: page };
    const add = async () =>
      comments?.createThread(target, { parts: [{ type: 'text', text: 'x' }], anchor: null });
    for (let i = 0; i < MAX_PAGE_THREADS; i += 1) await add();
    await expect(add()).rejects.toMatchObject({ code: 'thread_limit_reached' });
  });

  it('answers 404 for a store without comments', async () => {
    const { comments: _, ...store } = createInMemoryWorkspacePageStore();
    const call = await serve(store);
    const base = `/v1/workspaces/${randomUUID()}`;
    const threads = `${base}/pages/${randomUUID()}/threads`;
    const thread = `${threads}/${randomUUID()}`;
    const body = { parts: [text('x')] };
    for (const [method, path, sent] of [
      ['GET', threads],
      ['POST', threads, body],
      ['POST', `${thread}/resolve`],
      ['POST', `${thread}/reopen`],
      ['POST', `${thread}/comments`, body],
      ['PATCH', `${thread}/comments/${randomUUID()}`, body],
      ['DELETE', `${thread}/comments/${randomUUID()}`],
      ['GET', `${base}/inbox`],
      ['GET', `${base}/inbox/unread-count`],
      ['POST', `${base}/inbox/read`],
      ['POST', `${base}/inbox/${randomUUID()}/read`],
    ] as const)
      expect((await call(randomUUID(), method, path, sent)).status, path).toBe(404);
  });
});

describe('comment rules', () => {
  const id = randomUUID();

  it('accepts the largest comment and nothing beyond it', () => {
    const mentions = Array.from({ length: 50 }, () => mention(id));
    const largest = [text('x'.repeat(5_000)), ...mentions];
    expect(parseCommentBody({ parts: largest })).toEqual(largest);
    expect(() => parseCommentBody({ parts: [...largest, text('x')] })).toThrow('5000 characters');
    expect(() => parseCommentBody({ parts: [...largest, mention(id)] })).toThrow('50 mentions');
    for (const parts of INVALID_PARTS)
      expect(() => parseCommentBody({ parts }), JSON.stringify(parts)?.slice(0, 60)).toThrow();
    for (const body of [null, [], 'x', {}, { parts: [text('x')], html: '' }])
      expect(() => parseCommentBody(body), JSON.stringify(body)).toThrow('only parts');
  });

  it('joins neighboring texts and lowers the case of IDs only', () => {
    const parts = [text('A'), text(' b '), mention(id.toUpperCase()), text('😀\n'), text('<i>')];
    expect(parseCommentBody({ parts })).toEqual([text('A b '), mention(id), text('😀\n<i>')]);
  });

  it('takes an anchor as sent or none', () => {
    const parts = [text('x')];
    const anchor = { id: 'Mark-1_a', quote: ' “quoted” <b> ' };
    expect(parseCreateThreadBody({ parts, anchor })).toEqual({ parts, anchor });
    for (const body of [{ parts }, { parts, anchor: null }])
      expect(parseCreateThreadBody(body)).toEqual({ parts, anchor: null });
    for (const bad of INVALID_ANCHORS)
      expect(() => parseCreateThreadBody({ parts, anchor: bad }), JSON.stringify(bad)).toThrow();
  });

  it('reads back the cursors it gives', () => {
    const person = { userId: id, displayName: null };
    const item = (thread: number, comment: number) => ({
      thread: {
        id: String(thread),
        pageId: id,
        anchor: null,
        createdAt: '',
        resolvedAt: null,
        resolvedBy: null,
        commentCount: 2,
      },
      comment: {
        id: `${thread}.${comment}`,
        author: person,
        parts: [],
        createdAt: '',
        editedAt: null,
        deleted: false,
      },
      cursor: { thread, comment },
    });
    const items = [item(1, 1), item(1, 2), item(7, 1)];
    const cut = toThreadList(items, 2);
    expect(cut.threads.map((thread) => thread.comments.map((each) => each.id))).toEqual([
      ['1.1', '1.2'],
    ]);
    expect(cut.nextCursor).toBe('1.2');
    expect(parseThreadQuery(new URLSearchParams({ cursor: '1.2', limit: '2' }))).toEqual({
      state: 'open',
      limit: 2,
      after: { thread: 1, comment: 2 },
    });
    expect(toThreadList(items, 3).nextCursor).toBeNull();
    expect(toThreadList([], 3)).toEqual({ threads: [], nextCursor: null });
  });

  it('counts only people who were not mentioned before as new', () => {
    const [a, b] = [randomUUID(), randomUUID()];
    const people = (...ids: string[]): CommentPartInput[] =>
      ids.map((userId) => ({ type: 'mention', userId }));
    expect(newMentions(people(a), people(b, a, b))).toEqual([b]);
    expect(newMentions(people(a, b), people(a))).toEqual([]);
  });

  it('keeps the trash out of every query that checks a page', () => {
    for (const sql of [SHARE_PAGE_SQL, LOCK_PAGE_THREADS_SQL, LIST_INBOX_SQL])
      expect(sql).toContain('trash_root_id IS NULL');
    // The access chain gives a page in the trash the level `none`.
    for (const sql of [MENTIONED_LEVELS_SQL, INBOX_PAGES_SQL, UNREAD_PAGES_SQL, LIST_INBOX_SQL])
      expect(sql).toContain("ELSE 'none' END");
  });
});
