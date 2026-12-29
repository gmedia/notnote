import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { ApiClientError, isAccessDenied } from '../src/api.js';
import type { WorkspacePageApi } from '../src/api.js';
import { ContentSaveOutbox, recoverFailedContentSave } from '../src/content-save-outbox.js';
import type { PendingContentSaveInput } from '../src/content-save-outbox.js';
import { ACCESS_CHECK_INTERVAL_MS, PageAccess } from '../src/page-access.js';
import { createPageUpdatesClient } from '../src/page-content-sync.js';
import type { ReplayPage } from '../src/page-content-sync.js';
import { createShellStore } from '../src/shell-store.js';
import type { PageDto } from '../src/types.js';

const NO_UPDATES: ReplayPage = { updates: [], nextAfterSeq: '0' };
const API_CODES = new Map([
  [403, 'forbidden'],
  [404, 'page_not_found'],
]);
const denied = (status = 404) =>
  new ApiClientError('denied', status, API_CODES.get(status) ?? null);

describe('PageAccess', () => {
  let replay =
    vi.fn<(after: string, limit?: number, signal?: AbortSignal) => Promise<ReplayPage>>();
  let visible = true;
  let onVisibility: () => void = () => {};
  let events: string[] = [];
  let access: PageAccess;

  beforeEach(() => {
    vi.useFakeTimers();
    replay = vi.fn(() => Promise.resolve(NO_UPDATES));
    visible = true;
    events = [];
    access = new PageAccess({
      client: { replay },
      onEditDenied: () => events.push('edit'),
      onReadDenied: () => events.push('read'),
      visibility: {
        isVisible: () => visible,
        subscribe: (listener) => {
          onVisibility = listener;
          return () => {
            onVisibility = () => {};
          };
        },
      },
    });
    access.start();
  });

  afterEach(() => {
    access.stop();
    expect(vi.getTimerCount()).toBe(0);
    vi.useRealTimers();
  });

  test.each([403, 404])('reports a %i once and stops asking', async (status) => {
    await vi.advanceTimersByTimeAsync(ACCESS_CHECK_INTERVAL_MS);
    expect([replay.mock.calls.length, events]).toEqual([1, []]);
    replay.mockRejectedValue(denied(status));
    await vi.advanceTimersByTimeAsync(ACCESS_CHECK_INTERVAL_MS);
    expect([events, access.level]).toEqual([['read'], 'none']);
    await vi.advanceTimersByTimeAsync(60_000);
    expect([replay.mock.calls.length, events]).toEqual([2, ['read']]);
  });

  test('asks for the permission only, not for content', async () => {
    await vi.advanceTimersByTimeAsync(ACCESS_CHECK_INTERVAL_MS);
    expect(replay.mock.calls[0]?.slice(0, 2)).toEqual(['9223372036854775807', 1]);
  });

  test('stays below 10 seconds even when one check gets no answer', async () => {
    replay.mockImplementationOnce(() => new Promise(() => {}));
    replay.mockRejectedValue(denied());
    await vi.advanceTimersByTimeAsync(9_000);
    expect(events).toEqual(['read']);
    expect(replay.mock.calls[0]?.[2]?.aborted).toBe(true);
  });

  test('a lost network, a failing server or a missing login do not close the page', async () => {
    for (const status of [0, 500, 503, 429, 401]) replay.mockRejectedValueOnce(denied(status));
    replay.mockRejectedValueOnce(new TypeError('network'));
    await vi.advanceTimersByTimeAsync(60_000);
    expect([events, access.level]).toEqual([[], 'edit']);
    expect(replay.mock.calls.length).toBeGreaterThan(6);
  });

  test.each([403, 404])(
    'a %i without a code of the API does not close the page',
    async (status) => {
      replay.mockRejectedValue(new ApiClientError('proxy', status, null));
      await vi.advanceTimersByTimeAsync(60_000);
      expect([events, access.level]).toEqual([[], 'edit']);
    },
  );

  test('a server that stays down is not asked more often', async () => {
    replay.mockRejectedValue(denied(503));
    await vi.advanceTimersByTimeAsync(ACCESS_CHECK_INTERVAL_MS * 10 + 1_000);
    expect(replay).toHaveBeenCalledTimes(11);
  });

  test('does not ask while the tab is hidden, and asks at once when it is shown', async () => {
    visible = false;
    onVisibility();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(replay).not.toHaveBeenCalled();
    replay.mockRejectedValue(denied());
    visible = true;
    onVisibility();
    await vi.advanceTimersByTimeAsync(0);
    expect(events).toEqual(['read']);
  });

  test('a refused edit makes the page read-only at once and then checks reading', async () => {
    access.editDenied();
    expect([events, access.level, replay.mock.calls.length]).toEqual([['edit'], 'read', 1]);
    access.editDenied();
    await vi.advanceTimersByTimeAsync(60_000);
    expect([events, access.level]).toEqual([['edit'], 'read']);
    replay.mockRejectedValue(denied());
    await vi.advanceTimersByTimeAsync(ACCESS_CHECK_INTERVAL_MS);
    expect(events).toEqual(['edit', 'read']);
  });

  test('asks again when the running check may be older than the refusal', async () => {
    let finish: (page: ReplayPage) => void = () => {};
    replay.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
    await vi.advanceTimersByTimeAsync(ACCESS_CHECK_INTERVAL_MS);
    replay.mockRejectedValue(denied());
    access.editDenied();
    finish(NO_UPDATES);
    await vi.advanceTimersByTimeAsync(0);
    expect(events).toEqual(['edit', 'read']);
  });

  test('reports nothing after stop()', async () => {
    replay.mockRejectedValue(denied());
    const checking = access.checkNow();
    access.stop();
    await checking;
    access.editDenied();
    expect(events).toEqual([]);
  });
});

describe('isAccessDenied', () => {
  const answer = (status: number, body: string) =>
    createPageUpdatesClient({
      workspaceId: 'ws',
      pageId: 'p1',
      subject: 'bob',
      fetchImpl: () => Promise.resolve(new Response(body, { status })),
    })
      .replay('0')
      .catch((error: unknown) => error);

  test.each([
    [403, '{"error":"forbidden"}'],
    [404, '{"error":{"code":"page_not_found","message":"Page not found"}}'],
    [404, '{"error":{"code":"workspace_not_found","message":"Workspace not found"}}'],
  ])('is true for the %i of the API with body %s', async (status, body) => {
    expect(isAccessDenied(await answer(status, body))).toBe(true);
  });

  test.each([
    [404, ''],
    [404, '<html>404 Not Found</html>'],
    [404, '{"error":"Not Found"}'],
    [403, '{"error":{"code":403,"message":"Blocked"}}'],
    [403, '{"error":{"code":"rbac_denied","message":"Blocked"}}'],
    [404, '{"error":{"code":"user_not_found","message":"User not found"}}'],
    [503, '{"error":"forbidden"}'],
  ])('is false for a %i with body %s', async (status, body) => {
    expect(isAccessDenied(await answer(status, body))).toBe(false);
  });
});

describe('unsaved text of a user who lost access', () => {
  const SAVED = { seq: '1', createdAt: 'now' };

  function setUp(append: PendingContentSaveInput['client']['append']) {
    const outbox = new ContentSaveOutbox({ retryDelaysMs: [1, 1], onFailure: () => {} });
    const client = { replay: () => Promise.resolve(NO_UPDATES), append };
    const input = { workspaceId: 'ws', pageId: 'p1', subject: 'bob', encoded: 'text', client };
    return { outbox, input };
  }

  test('is reported and kept, but sent only when the user asks', async () => {
    const append = vi.fn(() => Promise.resolve(SAVED));
    const { outbox, input } = setUp(append);
    const events: string[] = [];
    outbox.subscribeEvents(({ type }) => events.push(type));
    outbox.hold(input);
    await outbox.retryAllowed();
    expect(append).not.toHaveBeenCalled();
    expect(events).toEqual(['queued', 'failed']);
    expect([outbox.getPendingCount(), outbox.isFailed(input)]).toEqual([1, true]);
    expect(outbox.getFailed()[0]?.message).toContain('may not have been saved');
    await outbox.retryAll();
    expect([append.mock.calls.length, outbox.getPendingCount()]).toEqual([1, 0]);
  });

  test('a refused save is not repeated, and other failures still are', async () => {
    const append = vi.fn(() => Promise.reject(denied(403)));
    const { outbox, input } = setUp(append);
    await outbox.enqueue(input);
    await outbox.retryAllowed();
    expect([append.mock.calls.length, outbox.getPendingCount()]).toEqual([1, 1]);

    const offline = vi.fn(() => Promise.reject(denied(503)));
    const other = setUp(offline);
    await other.outbox.enqueue(other.input);
    expect(offline).toHaveBeenCalledTimes(3);
    await other.outbox.retryAllowed();
    expect(offline).toHaveBeenCalledTimes(6);
  });

  test('a save that the server refused is held instead of queued', async () => {
    const append = vi.fn(() => Promise.resolve(SAVED));
    const { outbox, input } = setUp(append);
    const save = () => Promise.reject(denied(403));
    const result = await recoverFailedContentSave({ save, outbox, pending: input });
    expect([result.state, append.mock.calls.length, outbox.getPendingCount()]).toEqual([
      'error',
      0,
      1,
    ]);
  });
});

describe('endPageAccess', () => {
  const page = (id: string, parentId: string | null = null): PageDto => ({
    id,
    title: id,
    parentId,
    kind: 'page',
  });
  const PAGES = [page('p1'), page('p1-child', 'p1'), page('p2')];
  const target = { workspaceId: 'A', pageId: 'p1', subject: 'alice' };

  async function openStore(
    listPages: WorkspacePageApi['listPages'],
    renamePage: WorkspacePageApi['renamePage'] = () => Promise.reject(new Error('Not used')),
  ) {
    const unused = () => Promise.reject(new Error('Not used'));
    const store = createShellStore({
      createApi: () => ({
        listWorkspaces: () =>
          Promise.resolve([{ id: 'A', name: 'A', slug: 'a', createdAt: '2026-01-01T00:00:00Z' }]),
        listPages,
        createWorkspace: unused,
        createPage: unused,
        renamePage,
        movePage: unused,
      }),
    });
    await store.loadWorkspaces();
    store.send({ type: 'node/toggled', pageId: 'p1' });
    store.send({ type: 'node/selected', pageId: 'p1' });
    store.send({ type: 'create/parent-changed', parentId: 'p1-child' });
    return store;
  }

  test('removes every trace of the page before the list is loaded again', async () => {
    const answers = [Promise.resolve(PAGES), new Promise<readonly PageDto[]>(() => {})];
    const store = await openStore(() => answers.shift() ?? Promise.resolve([]));
    void store.endPageAccess(target);
    expect(store.getState()).toMatchObject({
      pages: [page('p2')],
      selectedId: null,
      focusedId: null,
      expandedIds: [],
      renameDraft: '',
      createParentId: null,
      accessEndings: 1,
      accessEndedNotice: true,
    });
  });

  test('loads the list again, and the next selection removes the notice', async () => {
    const answers = [PAGES, [page('p1-child'), page('p2')]];
    const store = await openStore(() => Promise.resolve(answers.shift() ?? []));
    await store.endPageAccess(target);
    expect(store.getState().pages.map(({ id }) => id)).toEqual(['p1-child', 'p2']);
    store.send({ type: 'node/selected', pageId: 'p2' });
    expect(store.getState()).toMatchObject({ accessEndedNotice: false, accessEndings: 1 });
  });

  test('a late answer to a rename does not bring the title back', async () => {
    const answers = [PAGES];
    let answer: (renamed: PageDto) => void = () => {};
    const store = await openStore(
      () => Promise.resolve(answers.shift() ?? [page('p2')]),
      () => new Promise((resolve) => (answer = resolve)),
    );
    const renaming = store.renamePage('p1', 'secret title');
    await store.endPageAccess(target);
    answer({ ...page('p1'), title: 'secret title' });
    await renaming;
    expect(store.getState()).toMatchObject({ pages: [page('p2')], mutationStatus: 'idle' });
  });

  test.each(['fails', 'is still loading'])(
    'a late answer to a rename does not bring the title back when the list %s',
    async (outcome) => {
      const renamed = { ...page('p1'), title: 'secret title' };
      const offline = () => Promise.reject(new Error('offline'));
      const lists = [() => Promise.resolve(PAGES), offline];
      let answer: (page: PageDto) => void = () => {};
      let finishList: (pages: readonly PageDto[]) => void = () => {};
      const store = await openStore(
        () => lists.shift()?.() ?? new Promise((resolve) => (finishList = resolve)),
        () => new Promise((resolve) => (answer = resolve)),
      );
      const renaming = store.renamePage('p1', 'secret title');
      await store.endPageAccess(target);
      expect(store.getState().pagesStatus).toBe('error');
      if (outcome === 'is still loading') void store.refreshPages(target);
      const { pagesStatus } = store.getState();
      answer(renamed);
      await renaming;
      expect(store.getState()).toMatchObject({
        pages: [page('p2')],
        pagesStatus,
        mutationStatus: 'idle',
      });
      finishList([page('p2')]);
    },
  );

  test('a list that is older than a rename is loaded again', async () => {
    let answer: (page: PageDto) => void = () => {};
    let finishList: (pages: readonly PageDto[]) => void = () => {};
    const renamed = { ...page('p1'), title: 'new title' };
    const lists = [
      () => Promise.resolve(PAGES),
      () => new Promise<readonly PageDto[]>((resolve) => (finishList = resolve)),
    ];
    const store = await openStore(
      () => lists.shift()?.() ?? Promise.resolve([renamed]),
      () => new Promise((resolve) => (answer = resolve)),
    );
    const renaming = store.renamePage('p1', 'new title');
    const loading = store.selectWorkspace('A');
    answer(renamed);
    await renaming;
    finishList(PAGES);
    await loading;
    expect(store.getState().pages).toEqual([renamed]);
  });

  test('ignores a page of another workspace or user', async () => {
    const store = await openStore(() => Promise.resolve(PAGES));
    const before = store.getState();
    await store.endPageAccess({ ...target, workspaceId: 'B' });
    await store.endPageAccess({ ...target, subject: 'bob' });
    expect(store.getState()).toBe(before);
  });
});
