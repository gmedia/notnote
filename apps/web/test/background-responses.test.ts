import { describe, expect, it } from 'vitest';
import { createShellStore } from '../src/shell-store.js';
import type { ShellStore } from '../src/shell-store.js';
import type { WorkspacePageApi } from '../src/api.js';
import type { PageDto, WorkspaceDto } from '../src/types.js';

const A = { workspaceId: 'A', subject: 'alice' };

function ws(id: string): WorkspaceDto {
  return { id, name: id, slug: id, createdAt: '2026-01-01T00:00:00.000Z' };
}

function pg(id: string, parentId: string | null = null): PageDto {
  return { id, title: id, parentId, kind: 'page' };
}

function deferred<T>() {
  let resolve: (value: T) => void = () => {};
  let reject: (error: Error) => void = () => {};
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const BASE_PAGES = [pg('p1'), pg('p1-child', 'p1'), pg('p2')];

async function openStore(overrides: Partial<WorkspacePageApi> = {}): Promise<ShellStore> {
  const api: WorkspacePageApi = {
    listWorkspaces: () => Promise.resolve([ws('A'), ws('B')]),
    createWorkspace: () => Promise.resolve(ws('new-ws')),
    listPages: (workspaceId) => Promise.resolve(workspaceId === 'A' ? BASE_PAGES : [pg('other')]),
    createPage: (_workspaceId, input) => Promise.resolve(pg('created', input.parentId)),
    renamePage: (pageId, title) => Promise.resolve({ ...pg(pageId), title }),
    movePage: (pageId, parentId) => Promise.resolve(pg(pageId, parentId)),
    deletePage: () => Promise.resolve(),
    ...overrides,
  };
  const store = createShellStore({ createApi: () => api });
  await store.loadWorkspaces();
  store.send({ type: 'node/toggled', pageId: 'p1' });
  store.send({ type: 'node/selected', pageId: 'p1' });
  return store;
}

const pageIds = (store: ShellStore) => store.getState().pages.map((page) => page.id);

const INTERRUPTIONS: ReadonlyArray<readonly [string, (store: ShellStore) => void, string]> = [
  ['typing in the page', (s) => s.send({ type: 'page/edited', pageId: 'p1' }), 'p1'],
  ['typing a title', (s) => s.send({ type: 'rename/draft-changed', title: 'draft' }), 'p1'],
  ['selecting a page', (s) => s.send({ type: 'node/selected', pageId: 'p2' }), 'p2'],
  [
    'selecting a page by keyboard',
    (s) => {
      s.send({ type: 'node/focused', pageId: 'p2' });
      s.send({ type: 'tree/key', key: 'Enter' });
    },
    'p2',
  ],
  [
    'selecting another page and coming back',
    (s) => {
      s.send({ type: 'node/selected', pageId: 'p2' });
      s.send({ type: 'node/selected', pageId: 'p1' });
    },
    'p1',
  ],
];

const NON_INTERRUPTIONS: ReadonlyArray<readonly [string, (store: ShellStore) => void]> = [
  ['nothing', () => {}],
  ['an edit of a page that is not open', (s) => s.send({ type: 'page/edited', pageId: 'p2' })],
  ['selecting the same page again', (s) => s.send({ type: 'node/selected', pageId: 'p1' })],
];

describe('finished import', () => {
  it('shows new pages and keeps selection, expansion, focus and drafts', async () => {
    const lists = [BASE_PAGES, [...BASE_PAGES, pg('imported')]];
    const store = await openStore({ listPages: () => Promise.resolve(lists.shift() ?? []) });
    store.send({ type: 'create/title-changed', title: 'next page' });
    store.send({ type: 'rename/draft-changed', title: 'new title' });
    const before = store.getState();
    const seen: string[] = [];
    store.subscribe(() => {
      const { pagesStatus, selectedId } = store.getState();
      seen.push(`${pagesStatus}:${selectedId ?? ''}`);
    });
    await store.refreshPages(A);
    expect(new Set(seen)).toEqual(new Set(['ready:p1']));
    const after = store.getState();
    expect(after).toEqual({
      ...before,
      pages: [...BASE_PAGES, pg('imported')],
      pagesRequestId: after.pagesRequestId,
    });
    expect(after.expandedIds).toEqual(['p1']);
  });

  it('changes nothing after the workspace or the user changed', async () => {
    const listed: string[] = [];
    const store = await openStore({
      listPages: (workspaceId) => {
        listed.push(workspaceId);
        return Promise.resolve([pg(`${workspaceId}-page`)]);
      },
    });
    await store.selectWorkspace('B');
    const inB = store.getState();
    await store.refreshPages(A);
    expect(store.getState()).toBe(inB);

    await store.changeSubject('bob');
    expect(store.getState().selectedWorkspaceId).toBe('A');
    const asBob = store.getState();
    await store.refreshPages(A);
    expect(store.getState()).toBe(asBob);
    expect(listed).toEqual(['A', 'B', 'A']);
  });

  it('drops the refreshed list when the workspace changes while it loads', async () => {
    const late = deferred<readonly PageDto[]>();
    let calls = 0;
    const store = await openStore({
      listPages: (workspaceId) => {
        if (workspaceId === 'B') return Promise.resolve([pg('other')]);
        calls += 1;
        return calls === 1 ? Promise.resolve(BASE_PAGES) : late.promise;
      },
    });
    const refreshing = store.refreshPages(A);
    await store.selectWorkspace('B');
    const inB = store.getState();
    late.resolve([pg('imported')]);
    await refreshing;
    expect(store.getState()).toBe(inB);
    expect(calls).toBe(2);
  });

  it('asks again when a page changed while the list was loading', async () => {
    const stale = deferred<readonly PageDto[]>();
    const answers = [
      Promise.resolve(BASE_PAGES),
      stale.promise,
      Promise.resolve([...BASE_PAGES, pg('imported'), pg('created')]),
    ];
    const store = await openStore({ listPages: () => answers.shift() ?? Promise.resolve([]) });
    const refreshing = store.refreshPages(A);
    await store.createPage({ title: 'created', parentId: null });
    stale.resolve([...BASE_PAGES, pg('imported')]);
    await refreshing;
    expect(pageIds(store)).toEqual(['p1', 'p1-child', 'p2', 'imported', 'created']);
    expect(store.getState().selectedId).toBe('created');
  });

  it('reports a failed refresh, keeps the open page and recovers on retry', async () => {
    let offline = false;
    const store = await openStore({
      listPages: () =>
        offline ? Promise.reject(new Error('offline')) : Promise.resolve(BASE_PAGES),
    });
    offline = true;
    await store.refreshPages(A);
    expect(store.getState()).toMatchObject({
      pagesStatus: 'error',
      pagesError: 'Request failed',
      selectedId: 'p1',
    });
    offline = false;
    await store.refreshPages(A);
    expect(store.getState()).toMatchObject({
      pagesStatus: 'ready',
      pagesError: null,
      selectedId: 'p1',
      expandedIds: ['p1'],
    });
  });
});

describe('created page', () => {
  it.each(NON_INTERRUPTIONS)('is selected after %s', async (_name, act) => {
    const gate = deferred<PageDto>();
    const store = await openStore({ createPage: () => gate.promise });
    const creating = store.createPage({ title: 'created', parentId: null });
    act(store);
    gate.resolve(pg('created'));
    await creating;
    expect(store.getState()).toMatchObject({
      selectedId: 'created',
      focusedId: 'created',
      renameDraft: 'created',
    });
  });

  it.each(INTERRUPTIONS)('only appears in the tree after %s', async (_name, act, openId) => {
    const gate = deferred<PageDto>();
    const store = await openStore({ createPage: () => gate.promise });
    const creating = store.createPage({ title: 'created', parentId: 'p2' });
    act(store);
    const before = store.getState();
    gate.resolve(pg('created', 'p2'));
    await creating;
    const after = store.getState();
    expect(pageIds(store)).toContain('created');
    expect(after.expandedIds).toEqual(['p1', 'p2']);
    expect(after.selectedId).toBe(openId);
    expect(after.focusedId).toBe(before.focusedId);
    expect(after.renameDraft).toBe(before.renameDraft);
    expect(after.mutationStatus).toBe('idle');
  });

  it('is selected again for the next request, and typing before a request does not count', async () => {
    const store = await openStore();
    const first = store.createPage({ title: 'created', parentId: null });
    store.send({ type: 'page/edited', pageId: 'p1' });
    await first;
    expect(store.getState().selectedId).toBe('p1');
    store.send({ type: 'page/edited', pageId: 'p1' });
    await store.createPage({ title: 'created', parentId: null });
    expect(store.getState().selectedId).toBe('created');
  });

  it('notifies once for many edits during a request and never without one', async () => {
    const gate = deferred<PageDto>();
    const store = await openStore({ createPage: () => gate.promise });
    let notified = 0;
    store.subscribe(() => {
      notified += 1;
    });
    const type = () => store.send({ type: 'page/edited', pageId: 'p1' });
    type();
    expect(notified).toBe(0);
    const creating = store.createPage({ title: 'created', parentId: null });
    notified = 0;
    type();
    type();
    expect(notified).toBe(1);
    gate.resolve(pg('created'));
    await creating;
  });
});

describe('created workspace', () => {
  it.each(NON_INTERRUPTIONS)('is opened after %s', async (_name, act) => {
    const gate = deferred<WorkspaceDto>();
    const store = await openStore({ createWorkspace: () => gate.promise });
    const creating = store.createWorkspace({ name: 'new-ws', slug: 'new-ws' });
    act(store);
    gate.resolve(ws('new-ws'));
    expect(await creating).toBe(true);
    expect(store.getState()).toMatchObject({ selectedWorkspaceId: 'new-ws', selectedId: null });
    expect(pageIds(store)).toEqual(['other']);
  });

  it.each(INTERRUPTIONS)('only appears in the list after %s', async (_name, act, openId) => {
    const gate = deferred<WorkspaceDto>();
    const store = await openStore({ createWorkspace: () => gate.promise });
    const creating = store.createWorkspace({ name: 'new-ws', slug: 'new-ws' });
    act(store);
    const pages = store.getState().pages;
    gate.resolve(ws('new-ws'));
    expect(await creating).toBe(true);
    const after = store.getState();
    expect(after.workspaces.map((item) => item.id)).toEqual(['A', 'B', 'new-ws']);
    expect(after).toMatchObject({
      selectedWorkspaceId: 'A',
      selectedId: openId,
      expandedIds: ['p1'],
      mutationStatus: 'idle',
    });
    expect(after.pages).toBe(pages);
  });

  it('does not replace a workspace that was chosen in the meantime', async () => {
    const gate = deferred<WorkspaceDto>();
    const store = await openStore({ createWorkspace: () => gate.promise });
    const creating = store.createWorkspace({ name: 'new-ws', slug: 'new-ws' });
    await store.selectWorkspace('B');
    gate.resolve(ws('new-ws'));
    await creating;
    expect(store.getState().selectedWorkspaceId).toBe('B');
    expect(store.getState().workspaces.map((item) => item.id)).toContain('new-ws');
  });

  it('is opened when only the first automatic workspace selection happened meanwhile', async () => {
    const list = deferred<readonly WorkspaceDto[]>();
    const gate = deferred<WorkspaceDto>();
    const store = createShellStore({
      createApi: () => ({
        listWorkspaces: () => list.promise,
        createWorkspace: () => gate.promise,
        listPages: () => Promise.resolve([]),
        createPage: () => Promise.reject(new Error('Not used')),
        renamePage: () => Promise.reject(new Error('Not used')),
        movePage: () => Promise.reject(new Error('Not used')),
      }),
    });
    const loading = store.loadWorkspaces();
    const creating = store.createWorkspace({ name: 'new-ws', slug: 'new-ws' });
    list.resolve([ws('A')]);
    await loading;
    expect(store.getState().selectedWorkspaceId).toBe('A');
    gate.resolve(ws('new-ws'));
    await creating;
    expect(store.getState().selectedWorkspaceId).toBe('new-ws');
  });
});
