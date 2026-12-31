import { describe, expect, it, vi } from 'vitest';
import { ApiClientError } from '../src/api.js';
import { createCommentClient } from '../src/comments/client.js';
import { findDeniedMembers } from '../src/comments/denied-members.js';
import type { GrantLevel } from '../src/grant-client.js';
import type { CommentClient } from '../src/comments/client.js';
import { Inbox } from '../src/comments/inbox.js';
import { PageComments, PANEL_POLL_MS } from '../src/comments/page-comments.js';
import type { CommentThread, InboxEntry } from '../src/comments/types.js';
import type { PageVisibility } from '../src/page-access.js';
import type { Schedule } from '../src/schedule.js';

const thread = (id: string, texts: readonly string[] = [id]): CommentThread => ({
  id,
  anchor: null,
  createdAt: '2026-05-20T10:00:00.000Z',
  resolvedAt: null,
  resolvedBy: null,
  commentCount: texts.length,
  comments: texts.map((value, index) => ({
    id: `${id}-${index}`,
    author: { userId: 'u', displayName: 'Mia' },
    parts: [{ type: 'text', text: value }],
    createdAt: '2026-05-20T10:00:00.000Z',
    editedAt: null,
    deleted: false,
  })),
});

function deferred<T>() {
  let resolve: (value: T) => void = () => {};
  let reject: (error: unknown) => void = () => {};
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function manualClock() {
  const waiting = new Map<() => void, number>();
  const schedule: Schedule = (run, delayMs) => {
    waiting.set(run, delayMs);
    return () => void waiting.delete(run);
  };
  const tick = (): number[] => {
    const due = [...waiting];
    waiting.clear();
    for (const [run] of due) run();
    return due.map(([, delay]) => delay);
  };
  return { schedule, tick, waiting };
}

function tab(visible = true) {
  let isVisible = visible;
  const listeners = new Set<() => void>();
  const visibility: PageVisibility = {
    isVisible: () => isVisible,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
  const show = (next: boolean): void => {
    isVisible = next;
    for (const listener of listeners) listener();
  };
  return { visibility, show };
}

const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));
const gone = (): ApiClientError => new ApiClientError('Page not found', 404, 'page_not_found');

function fakeClient(parts: Partial<CommentClient> = {}): CommentClient {
  return {
    listThreads: vi.fn(async () => [thread('a')]),
    mayComment: vi.fn(async () => true),
    createThread: vi.fn(async () => {}),
    reply: vi.fn(async () => {}),
    editComment: vi.fn(async () => {}),
    deleteComment: vi.fn(async () => {}),
    setResolved: vi.fn(async () => {}),
    listMembers: vi.fn(async () => []),
    listInbox: vi.fn(async () => ({ entries: [], nextCursor: null })),
    countUnread: vi.fn(async () => 0),
    markRead: vi.fn(async () => {}),
    markAllRead: vi.fn(async () => {}),
    ...parts,
  };
}

function comments(client: CommentClient, visible = true) {
  const clock = manualClock();
  const page = tab(visible);
  const controller = new PageComments({
    client,
    pageId: 'p',
    schedule: clock.schedule,
    visibility: page.visibility,
  });
  return { controller, clock, page };
}

describe('the comments of a page', () => {
  it('drops an answer that arrives after the page was closed', async () => {
    const answer = deferred<readonly CommentThread[]>();
    const { controller } = comments(fakeClient({ listThreads: () => answer.promise }));
    const changed = vi.fn();
    controller.subscribe(changed);
    controller.start();
    controller.stop();
    answer.resolve([thread('late')]);
    await settle();
    expect(controller.getState().threads).toBeNull();
    expect(changed).not.toHaveBeenCalled();
  });

  it('asks again only while the tab is visible, more often with the panel open', async () => {
    const client = fakeClient();
    const { controller, clock, page } = comments(client, false);
    controller.start();
    await settle();
    expect(client.listThreads).toHaveBeenCalledTimes(1);
    expect(clock.waiting.size).toBe(0);
    page.show(true);
    await settle();
    expect(client.listThreads).toHaveBeenCalledTimes(2);
    controller.setPanelOpen(true);
    await settle();
    expect(clock.tick()).toEqual([PANEL_POLL_MS]);
    await settle();
    expect(client.listThreads).toHaveBeenCalledTimes(4);
    page.show(false);
    expect(clock.waiting.size).toBe(0);
  });

  it('does not let an older read replace what a change has read', async () => {
    const slow = deferred<readonly CommentThread[]>();
    const answers = [slow.promise, Promise.resolve([thread('a'), thread('b')])];
    const client = fakeClient({ listThreads: () => answers.shift() ?? Promise.resolve([]) });
    const { controller } = comments(client);
    controller.start();
    await controller.setResolved('a', true);
    slow.resolve([thread('a')]);
    await settle();
    expect(controller.getState().threads?.map(({ id }) => id)).toEqual(['a', 'b']);
  });

  it('takes the way to write away when a change is refused', async () => {
    let may = true;
    const client = fakeClient({
      mayComment: async () => may,
      reply: async () => {
        may = false;
        throw new ApiClientError('Forbidden', 403, 'forbidden');
      },
    });
    const { controller } = comments(client);
    controller.start();
    await settle();
    expect(controller.getState().access).toBe('write');
    const result = await controller.send({
      scope: { subject: 's', workspaceId: 'w', pageId: 'p' },
      target: { kind: 'reply', threadId: 'a' },
      value: { text: 'hello', mentions: [] },
      anchor: null,
      isSending: true,
      error: null,
    });
    expect(result).toEqual({
      ok: false,
      message: 'Not sent. You can no longer comment on this page.',
    });
    expect(controller.getState().access).toBe('read');
  });

  it('removes every comment from the screen when the page is closed to the user', async () => {
    let isGone = false;
    const client = fakeClient({
      listThreads: async () => {
        if (isGone) throw gone();
        return [thread('secret')];
      },
    });
    const { controller, clock } = comments(client);
    controller.start();
    await settle();
    isGone = true;
    clock.tick();
    await settle();
    expect(controller.getState().threads).toBeNull();
  });
});

describe('the members offered for a mention', () => {
  const people = ['a', 'b', 'c'].map((userId) => ({ userId, displayName: userId.toUpperCase() }));
  const refusal = (userId: string) =>
    new ApiClientError(`Member ${userId} cannot be mentioned here`, 400, 'mention_not_allowed');

  it('leaves out whom the nearest grant denies, and asks no parent without the right to', async () => {
    const grants: Record<string, readonly { userId: string; level: GrantLevel }[]> = {
      page: [{ userId: 'a', level: 'none' }],
      parent: [
        { userId: 'a', level: 'edit' },
        { userId: 'b', level: 'read' },
      ],
      root: [
        { userId: 'b', level: 'none' },
        { userId: 'c', level: 'none' },
      ],
    };
    const list = vi.fn(async (id: string) =>
      (grants[id] ?? []).map((grant) => ({ ...grant, pageId: id })),
    );
    expect([...(await findDeniedMembers(['page', 'parent', 'root'], list))]).toEqual(['a', 'c']);

    const refused = vi.fn(async () => Promise.reject(new ApiClientError('No', 403, 'forbidden')));
    expect([...(await findDeniedMembers(['page', 'parent', 'root'], refused))]).toEqual([]);
    expect(refused).toHaveBeenCalledTimes(1);
  });

  it('ends the wait for a list that cannot be loaded, and asks again at the next mention', async () => {
    const answers = [Promise.reject(new Error('Down')), Promise.resolve(people)];
    const { controller } = comments(fakeClient({ listMembers: () => answers.shift()! }));
    controller.start();
    await controller.loadMembers();
    expect(controller.getState().members).toEqual([]);
    await controller.loadMembers();
    expect(controller.getState().members).toHaveLength(3);
  });

  it('does not offer a member again whom the API has refused', async () => {
    const refusedId = '11111111-1111-4111-8111-111111111111';
    const client = fakeClient({
      listMembers: async () => [...people, { userId: refusedId, displayName: 'Rita' }],
      createThread: async () => Promise.reject(refusal(refusedId)),
    });
    const { controller } = comments(client);
    controller.start();
    await controller.loadMembers();
    const result = await controller.send({
      scope: { subject: 's', workspaceId: 'w', pageId: 'p' },
      target: { kind: 'new' },
      value: { text: '@Rita', mentions: [{ userId: refusedId, start: 0, end: 5 }] },
      anchor: null,
      isSending: true,
      error: null,
    });
    expect(result).toMatchObject({ ok: false, message: expect.stringContaining('Rita') });
    await controller.loadMembers();
    expect(controller.getState().members?.map(({ userId }) => userId)).toEqual(['a', 'b', 'c']);
  });
});

const entry = (id: string): InboxEntry => ({
  id,
  kind: 'mention',
  createdAt: '2026-05-20T10:00:00.000Z',
  readAt: null,
  page: { id: 'p', title: 'T', icon: null },
  threadId: 't',
  comment: thread('t').comments[0] as InboxEntry['comment'],
});

describe('the inbox', () => {
  it('does not turn an entry unread again with a count that was asked before', async () => {
    const old = deferred<number>();
    const counts: Promise<number>[] = [Promise.resolve(2), old.promise];
    let unread = 2;
    const client = fakeClient({
      countUnread: () => counts.shift() ?? Promise.resolve(unread),
      listInbox: async () => ({ entries: [entry('one'), entry('two')], nextCursor: null }),
      markRead: async () => {
        unread = 1;
      },
    });
    const clock = manualClock();
    const inbox = new Inbox({ client, schedule: clock.schedule, visibility: tab().visibility });
    inbox.setOpen(true);
    inbox.start();
    await settle();
    clock.tick();
    const marked = inbox.markRead('one');
    const seen: number[] = [];
    inbox.subscribe(() => seen.push(inbox.getState().unread));
    old.resolve(2);
    await marked;
    await settle();
    expect(seen).not.toContain(2);
    expect(inbox.getState().unread).toBe(1);
  });

  function openInbox(parts: Partial<CommentClient>) {
    const clock = manualClock();
    const client = fakeClient({
      countUnread: async () => 1,
      listInbox: async () => ({ entries: [entry('one')], nextCursor: null }),
      ...parts,
    });
    const inbox = new Inbox({ client, schedule: clock.schedule, visibility: tab().visibility });
    inbox.start();
    inbox.setOpen(true);
    return { inbox, clock };
  }

  it('keeps an entry read while the API has not answered yet', async () => {
    const answer = deferred<void>();
    const { inbox, clock } = openInbox({ markRead: () => answer.promise });
    await settle();
    void inbox.markRead('one');
    clock.tick();
    await settle();
    expect(inbox.getState()).toMatchObject({
      unread: 0,
      entries: [{ readAt: expect.any(String) }],
    });
  });

  it('still says that marking failed after the entries were read again', async () => {
    const { inbox } = openInbox({
      markRead: () => Promise.reject(new ApiClientError('Broken', 500, 'internal')),
    });
    await settle();
    await inbox.markRead('one');
    await settle();
    expect(inbox.getState()).toMatchObject({ unread: 1, entries: [{ readAt: null }] });
    expect(inbox.getState().changeError).toContain('Could not mark as read');
  });

  it('forgets its entries when it closes, so that none of a closed page shows up later', async () => {
    const { inbox } = openInbox({});
    await settle();
    expect(inbox.getState().entries).toHaveLength(1);
    inbox.setOpen(false);
    expect(inbox.getState().entries).toBeNull();
    inbox.setOpen(true);
    expect(inbox.getState().entries).toBeNull();
  });

  it('never applies an answer that was asked before it closed', async () => {
    type Listed = Awaited<ReturnType<CommentClient['listInbox']>>;
    const late = deferred<Listed>();
    const listInbox = vi
      .fn<CommentClient['listInbox']>()
      .mockImplementationOnce(() => late.promise)
      .mockImplementation(() => new Promise<Listed>(() => {}));
    const { inbox } = openInbox({ listInbox });
    await settle();
    inbox.setOpen(false);
    inbox.setOpen(true);
    late.resolve({ entries: [entry('secret')], nextCursor: 'more' });
    await settle();
    await settle();
    expect(listInbox).toHaveBeenCalledTimes(2);
    expect(inbox.getState()).toMatchObject({ entries: null, nextCursor: null });
  });

  it('never applies an answer that was asked before access ended', async () => {
    type Listed = Awaited<ReturnType<CommentClient['listInbox']>>;
    const late = deferred<Listed>();
    const listInbox = vi
      .fn<CommentClient['listInbox']>()
      .mockImplementationOnce(() => late.promise)
      .mockImplementationOnce(() => new Promise<Listed>(() => {}));
    const { inbox } = openInbox({ listInbox });
    await settle();
    inbox.refresh();
    late.resolve({ entries: [entry('secret')], nextCursor: 'more' });
    await settle();
    await settle();
    expect(listInbox).toHaveBeenCalledTimes(2);
    expect(inbox.getState()).toMatchObject({ entries: null, nextCursor: null });
  });

  it('drops what it has shown as soon as access ends, also when reading again fails', async () => {
    let isDown = false;
    const answer = <T>(value: T): Promise<T> =>
      isDown
        ? Promise.reject(new ApiClientError('Broken', 500, 'internal'))
        : Promise.resolve(value);
    const { inbox } = openInbox({
      countUnread: () => answer(1),
      listInbox: () => answer({ entries: [entry('secret')], nextCursor: 'more' }),
    });
    await settle();
    expect(inbox.getState().entries).toHaveLength(1);
    isDown = true;
    inbox.refresh();
    const cleared = { unread: 0, entries: null, nextCursor: null };
    expect(inbox.getState()).toMatchObject({ ...cleared, error: null });
    await settle();
    expect(inbox.getState()).toMatchObject(cleared);
  });

  it('reads again after a mark that was still on its way when access ended', async () => {
    const answer = deferred<void>();
    let unread = 2;
    let listed = [entry('one'), entry('two')];
    const { inbox } = openInbox({
      countUnread: async () => unread,
      listInbox: async () => ({ entries: listed, nextCursor: null }),
      markRead: () => answer.promise,
    });
    await settle();
    const marked = inbox.markRead('one');
    listed = [entry('two')];
    inbox.refresh();
    await settle();
    expect(inbox.getState()).toMatchObject({ unread: 0, entries: null });
    // Nothing is listed, so there is nothing to mark.
    await inbox.markRead('two');
    unread = 1;
    answer.resolve();
    await marked;
    await settle();
    expect(inbox.getState()).toMatchObject({ unread: 1, entries: [{ id: 'two' }] });
    expect(inbox.getState().entries).toHaveLength(1);
  });
});

describe('the comment client', () => {
  const clientWith = (...answers: Array<[number, unknown]>) => {
    const urls: string[] = [];
    const fetchImpl: typeof fetch = async (input) => {
      urls.push(String(input));
      const [status, body] = answers.shift() ?? [500, {}];
      return new Response(status === 204 ? null : JSON.stringify(body), { status });
    };
    return {
      client: createCommentClient({ workspaceId: 'w', subject: 'alice', fetchImpl }),
      urls,
    };
  };
  const refusal = (code: string) => ({ error: { code, message: code } });

  it('reads the level from the refusal of a change that changes nothing', async () => {
    const { client, urls } = clientWith(
      [404, refusal('thread_not_found')],
      [403, refusal('forbidden')],
      [404, refusal('page_not_found')],
    );
    expect(await client.mayComment('p')).toBe(true);
    expect(await client.mayComment('p')).toBe(false);
    await expect(client.mayComment('p')).rejects.toMatchObject({ code: 'page_not_found' });
    expect(urls[0]).toMatch(/\/threads\/[0-9a-f-]{36}\/reopen$/);
  });

  it('joins a thread that goes on in the next answer', async () => {
    const [first, second] = thread('a', ['one', 'two']).comments;
    const { client, urls } = clientWith(
      [200, { threads: [{ ...thread('a'), comments: [first] }], nextCursor: '1.1' }],
      [200, { threads: [{ ...thread('a'), comments: [second] }], nextCursor: null }],
    );
    const threads = await client.listThreads('p');
    expect(threads).toHaveLength(1);
    expect(threads[0]?.comments.map(({ id }) => id)).toEqual(['a-0', 'a-1']);
    expect(urls[1]).toContain('cursor=1.1');
  });

  it('gives up a request that gets no answer, so that polling and sending go on', async () => {
    const fetchImpl: typeof fetch = () => new Promise(() => {});
    const client = createCommentClient({
      workspaceId: 'w',
      subject: 'alice',
      fetchImpl,
      timeoutMs: 5,
    });
    await expect(client.reply('p', 't', [])).rejects.toMatchObject({ code: 'network_error' });
  });

  it('refuses an answer that is not a list of threads', async () => {
    const { client } = clientWith([200, { threads: [{ id: 1 }], nextCursor: null }]);
    await expect(client.listThreads('p')).rejects.toThrow('cannot be read');
  });
});
