import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  ApiClientError,
  App,
  createInitialShellState,
  createShellStore,
  flattenVisiblePages,
  focusTreeItem,
  PageTree,
  transition,
} from '../src/index';
import type { PageDto, ShellState, WorkspaceDto, WorkspacePageApi } from '../src/index';

function ws(id: string, name: string, createdAt = '2026-01-01T00:00:00.000Z'): WorkspaceDto {
  return { id, name, slug: id, createdAt };
}

function pg(id: string, title: string, parentId: string | null = null): PageDto {
  return { id, title, parentId, kind: 'page' };
}

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
} {
  let resolve: (value: T) => void = () => {};
  let reject: (reason?: unknown) => void = () => {};
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function stubApi(overrides: Partial<WorkspacePageApi> = {}): WorkspacePageApi {
  return {
    listWorkspaces: () => Promise.resolve([]),
    createWorkspace: (input) => Promise.resolve(ws('created-ws', input.name)),
    listPages: () => Promise.resolve([]),
    createPage: (_workspaceId, input) =>
      Promise.resolve(pg('created-page', input.title, input.parentId)),
    renamePage: (pageId, title) => Promise.resolve(pg(pageId, title)),
    movePage: (pageId, parentId) => Promise.resolve(pg(pageId, 'Moved', parentId)),
    ...overrides,
  };
}

function renderApp(store: ReturnType<typeof createShellStore>): string {
  return renderToStaticMarkup(h(App, { store }));
}

function treeitemTags(html: string): string[] {
  return (html.match(/<div[^>]*>/g) ?? []).filter((tag) => tag.includes('role="treeitem"'));
}

function renderedPageIds(html: string): string[] {
  return treeitemTags(html).map((tag) => {
    const match = /data-page-id="([^"]+)"/.exec(tag);
    return match?.[1] ?? '';
  });
}

function countOccurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

describe('shell reducer transition', () => {
  it('ignores stale page responses for wrong requestId or workspaceId by reference', () => {
    const state: ShellState = {
      ...createInitialShellState('alice'),
      selectedWorkspaceId: 'A',
      pagesStatus: 'loading',
      pagesRequestId: 3,
    };
    const staleRequest = transition(state, {
      type: 'pages/load-succeeded',
      workspaceId: 'A',
      requestId: 1,
      pages: [pg('stale', 'Stale')],
    });
    expect(staleRequest).toBe(state);
    const staleWorkspace = transition(state, {
      type: 'pages/load-succeeded',
      workspaceId: 'B',
      requestId: 3,
      pages: [pg('other', 'Other')],
    });
    expect(staleWorkspace).toBe(state);
  });

  it('updates expansion, focus and keyboard selection through tree/key events', () => {
    const base: ShellState = {
      ...createInitialShellState('alice'),
      selectedWorkspaceId: 'A',
      pagesStatus: 'ready',
      pages: [pg('p1', 'Parent'), pg('p2', 'Child', 'p1')],
    };
    const expanded = transition(base, { type: 'tree/key', key: 'ArrowRight' });
    expect(expanded.expandedIds).toEqual(['p1']);
    expect(expanded.focusedId).toBe('p1');

    const child = transition(expanded, { type: 'tree/key', key: 'ArrowRight' });
    expect(child.focusedId).toBe('p2');

    const selected = transition(child, { type: 'tree/key', key: 'Enter' });
    expect(selected.selectedId).toBe('p2');
    expect(selected.expandedIds).toEqual(['p1']);

    const unchanged = transition(selected, { type: 'tree/key', key: 'Tab' });
    expect(unchanged).toBe(selected);
  });

  it('tracks pending mutations across workspace selection and settles without cross-workspace writes', () => {
    const base: ShellState = {
      ...createInitialShellState('alice'),
      selectedWorkspaceId: 'A',
      pagesStatus: 'ready',
      pages: [pg('p1', 'Initial')],
    };
    const started = transition(base, {
      type: 'mutation/started',
      mutationId: 7,
      workspaceId: 'A',
    });
    const switchedToB = transition(started, {
      type: 'workspace/selected',
      workspaceId: 'B',
      requestId: 8,
    });
    expect(switchedToB.mutationStatus).toBe('pending');
    expect(switchedToB.activeMutationId).toBe(7);

    const loadedB = transition(switchedToB, {
      type: 'pages/load-succeeded',
      workspaceId: 'B',
      requestId: 8,
      pages: [pg('b1', 'B page')],
    });
    const lateA = transition(loadedB, {
      type: 'mutation/succeeded',
      mutationId: 7,
      workspaceId: 'A',
      kind: 'rename',
      page: pg('p1', 'Late A rename'),
    });
    expect(lateA.pages.map((p) => p.id)).toEqual(['b1']);
    expect(lateA.mutationStatus).toBe('idle');
    expect(lateA.activeMutationId).toBeNull();
  });
});

describe('page tree DOM focus targeting', () => {
  it('focuses only the treeitem matching the target page id through the container', () => {
    const focused: string[] = [];
    const makeItem = (pageId: string) => ({
      dataset: { pageId },
      focus: () => {
        focused.push(pageId);
      },
    });
    const items = [makeItem('p1'), makeItem('p2'), makeItem('p3')];
    const container = {
      querySelectorAll: (selector: string) => {
        expect(selector).toBe('[role="treeitem"]');
        return items;
      },
    };

    expect(focusTreeItem(container, 'p2')).toBe(true);
    expect(focused).toEqual(['p2']);

    expect(focusTreeItem(container, 'missing')).toBe(false);
    expect(focused).toEqual(['p2']);
  });
});

describe('shell store mutations and markup', () => {
  it('calls create/rename/move once with exact args, upserts DTOs, and renders failure banner', async () => {
    const calls = {
      create: [] as Array<{
        workspaceId: string;
        input: { title: string; parentId: string | null };
      }>,
      rename: [] as Array<{ pageId: string; title: string }>,
      move: [] as Array<{ pageId: string; parentId: string | null }>,
    };
    let renameFails = false;
    const api = stubApi({
      listWorkspaces: () => Promise.resolve([ws('A', 'Workspace A')]),
      listPages: () => Promise.resolve([pg('p1', 'Original title')]),
      createPage: (workspaceId, input) => {
        calls.create.push({ workspaceId, input });
        return Promise.resolve(pg('p2', input.title, input.parentId));
      },
      renamePage: (pageId, title) => {
        calls.rename.push({ pageId, title });
        if (renameFails) {
          return Promise.reject(new ApiClientError('Invalid title', 400, 'invalid_body'));
        }
        return Promise.resolve(pg(pageId, title));
      },
      movePage: (pageId, parentId) => {
        calls.move.push({ pageId, parentId });
        return Promise.resolve(pg(pageId, 'Renamed once', parentId));
      },
    });
    const store = createShellStore({ subject: 'alice', createApi: () => api });
    await store.loadWorkspaces();
    expect(store.getState().selectedWorkspaceId).toBe('A');
    expect(store.getState().pagesStatus).toBe('ready');

    await store.createPage({ title: 'Child', parentId: 'p1' });
    expect(calls.create).toEqual([{ workspaceId: 'A', input: { title: 'Child', parentId: 'p1' } }]);
    expect(store.getState().pages.map((p) => p.id)).toEqual(['p1', 'p2']);
    expect(store.getState().expandedIds).toContain('p1');

    store.send({ type: 'node/selected', pageId: 'p1' });
    await store.renamePage('p1', 'Renamed once');
    expect(calls.rename).toEqual([{ pageId: 'p1', title: 'Renamed once' }]);
    expect(store.getState().pages.find((p) => p.id === 'p1')?.title).toBe('Renamed once');

    await store.movePage('p2', null);
    expect(calls.move).toEqual([{ pageId: 'p2', parentId: null }]);
    expect(store.getState().pages.find((p) => p.id === 'p2')?.parentId).toBeNull();

    const beforeFailedRename = store.getState().pages;
    renameFails = true;
    await store.renamePage('p1', 'Bad');
    expect(store.getState().pages).toBe(beforeFailedRename);
    expect(store.getState().mutationError).toBe('Invalid title');
    const html = renderApp(store);
    expect(html).toContain('data-state="mutation-error"');
    expect(html).toContain('Invalid title');
    expect(html).toContain('role="tree"');
    expect(html).toContain('Renamed once');
  });

  it('renders distinct loading, empty, and error states with expected roles and copy', async () => {
    const pendingWorkspaces = deferred<readonly WorkspaceDto[]>();
    const loadingStore = createShellStore({
      createApi: () => stubApi({ listWorkspaces: () => pendingWorkspaces.promise }),
    });
    const loadingPromise = loadingStore.loadWorkspaces();
    const loadingHtml = renderApp(loadingStore);
    expect(loadingHtml).toContain('data-state="workspaces-loading"');
    expect(loadingHtml).toContain('role="status"');
    expect(loadingHtml).not.toContain('data-state="workspaces-empty"');
    expect(loadingHtml).not.toContain('id="workspace-switcher"');
    pendingWorkspaces.resolve([]);
    await loadingPromise;

    const errorStore = createShellStore({
      createApi: () =>
        stubApi({
          listWorkspaces: () =>
            Promise.reject(new ApiClientError('Workspaces unavailable', 503, 'down')),
        }),
    });
    await errorStore.loadWorkspaces();
    const wsErrorHtml = renderApp(errorStore);
    expect(wsErrorHtml).toContain('data-state="workspaces-error"');
    expect(wsErrorHtml).toContain('role="alert"');
    expect(wsErrorHtml).not.toContain('data-state="workspaces-empty"');

    const emptyStore = createShellStore({
      createApi: () => stubApi({ listWorkspaces: () => Promise.resolve([]) }),
    });
    await emptyStore.loadWorkspaces();
    const wsEmptyHtml = renderApp(emptyStore);
    expect(wsEmptyHtml).toContain('data-state="workspaces-empty"');
    expect(wsEmptyHtml).toContain('No workspaces yet');
    expect(wsEmptyHtml).toContain('id="new-workspace-name"');
    expect(wsEmptyHtml).not.toContain('data-state="workspaces-loading"');
    expect(wsEmptyHtml).not.toContain('data-state="workspaces-error"');

    const pagesDeferred = deferred<readonly PageDto[]>();
    let currentListPages: () => Promise<readonly PageDto[]> = () =>
      Promise.resolve([pg('b1', 'B secret page')]);
    const pagesStore = createShellStore({
      createApi: () =>
        stubApi({
          listWorkspaces: () =>
            Promise.resolve([ws('ws-b', 'Workspace B'), ws('ws-a', 'Workspace A')]),
          listPages: (workspaceId) => {
            if (workspaceId === 'ws-a') return pagesDeferred.promise;
            return currentListPages();
          },
        }),
    });
    await pagesStore.loadWorkspaces();
    expect(renderApp(pagesStore)).toContain('B secret page');

    const switchPromise = pagesStore.selectWorkspace('ws-a');
    const pagesLoadingHtml = renderApp(pagesStore);
    expect(pagesLoadingHtml).toContain('data-state="pages-loading"');
    expect(pagesLoadingHtml).toContain('role="status"');
    expect(pagesLoadingHtml).not.toContain('role="tree"');
    expect(pagesLoadingHtml).not.toContain('data-state="pages-empty"');
    expect(pagesLoadingHtml).not.toContain('B secret page');
    pagesDeferred.resolve([pg('a1', 'A page')]);
    await switchPromise;

    currentListPages = () => Promise.resolve([]);
    const emptyPagesStore = createShellStore({
      createApi: () =>
        stubApi({
          listWorkspaces: () => Promise.resolve([ws('A', 'Workspace A')]),
          listPages: () => Promise.resolve([]),
        }),
    });
    await emptyPagesStore.loadWorkspaces();
    const emptyPagesHtml = renderApp(emptyPagesStore);
    expect(emptyPagesHtml).toContain('data-state="pages-empty"');
    expect(emptyPagesHtml).toContain('No pages in this workspace');
    // The create form is gone; an empty workspace offers the button that makes a page at once.
    expect(emptyPagesHtml).toContain('data-testid="new-page"');
    expect(emptyPagesHtml).not.toContain('role="tree"');

    const failingPagesStore = createShellStore({
      createApi: () =>
        stubApi({
          listWorkspaces: () => Promise.resolve([ws('A', 'Workspace A')]),
          listPages: () =>
            Promise.reject(new ApiClientError('Pages failed to load', 500, 'internal_error')),
        }),
    });
    await failingPagesStore.loadWorkspaces();
    const pagesErrorHtml = renderApp(failingPagesStore);
    expect(pagesErrorHtml).toContain('data-state="pages-error"');
    expect(pagesErrorHtml).toContain('Pages failed to load');
    expect(pagesErrorHtml).toContain('Retry pages');
    expect(pagesErrorHtml).not.toContain('role="tree"');
    expect(pagesErrorHtml).not.toContain('data-state="pages-empty"');
    expect(pagesErrorHtml).not.toContain('data-state="pages-loading"');
  });

  it('renders PageTree ARIA attributes, nested groups, order, and visible-only labels accurately', () => {
    const pages = [pg('p1', 'Alpha Parent'), pg('p2', 'Beta Child', 'p1'), pg('p3', '')];
    const baseProps = {
      pages,
      onKeyEvent: () => {},
      onSelectNode: () => {},
      onToggleNode: () => {},
      onFocusNode: () => {},
    };
    const collapsedHtml = renderToStaticMarkup(
      h(PageTree, { ...baseProps, expandedIds: [], focusedId: null, selectedId: 'p1' }),
    );
    const collapsedTags = treeitemTags(collapsedHtml);
    expect(collapsedTags).toHaveLength(2);
    expect(collapsedTags[0]).toContain('aria-expanded="false"');
    expect(collapsedTags[0]).toContain('aria-selected="true"');
    expect(collapsedTags[0]).toContain('tabindex="0"');
    expect(collapsedTags[1]).not.toContain('aria-expanded');
    expect(collapsedHtml).not.toContain('Beta Child');
    expect(collapsedHtml).toContain('Untitled');

    const expandedProps = {
      ...baseProps,
      expandedIds: ['p1'],
      focusedId: 'p2',
      selectedId: 'p2',
    };
    const expandedHtml = renderToStaticMarkup(h(PageTree, expandedProps));
    const visible = flattenVisiblePages(pages, ['p1']);
    const tags = treeitemTags(expandedHtml);
    expect(tags).toHaveLength(visible.length);
    expect(renderedPageIds(expandedHtml)).toEqual(visible.map((n) => n.id));
    expect(tags[0]).toContain('aria-expanded="true"');
    expect(tags[1]).toContain('aria-selected="true"');
    expect(tags[1]).toContain('tabindex="0"');
    expect(tags[0]).toContain('tabindex="-1"');
    expect(expandedHtml).toContain('role="group"');
    expect(countOccurrences(expandedHtml, 'Alpha Parent')).toBe(1);
    expect(countOccurrences(expandedHtml, 'Beta Child')).toBe(1);
    expect(countOccurrences(expandedHtml, 'Untitled')).toBe(1);
  });
});

describe('workspace isolation and race safety', () => {
  it('clears workspace B data immediately when switching to A and refetches only selected ids', async () => {
    const deferredA = deferred<readonly PageDto[]>();
    const listedIds: string[] = [];
    const store = createShellStore({
      createApi: () =>
        stubApi({
          listWorkspaces: () => Promise.resolve([ws('B', 'Workspace B'), ws('A', 'Workspace A')]),
          listPages: (workspaceId) => {
            listedIds.push(workspaceId);
            if (workspaceId === 'B') {
              return Promise.resolve([pg('b-secret', 'Workspace B exclusive secret')]);
            }
            return deferredA.promise;
          },
        }),
    });
    await store.loadWorkspaces();
    expect(listedIds).toEqual(['B']);
    expect(renderApp(store)).toContain('Workspace B exclusive secret');

    const switchA = store.selectWorkspace('A');
    const during = renderApp(store);
    expect(during).not.toContain('Workspace B exclusive secret');
    expect(during).toContain('data-state="pages-loading"');

    deferredA.resolve([pg('a-only', 'Workspace A page')]);
    await switchA;
    const after = renderApp(store);
    expect(after).toContain('Workspace A page');
    expect(after).not.toContain('Workspace B exclusive secret');
    expect(listedIds).toEqual(['B', 'A']);
  });

  it('ignores out-of-order late listPages responses including A to B to A races', async () => {
    const pendingByCall: Array<{
      wsId: string;
      d: ReturnType<typeof deferred<readonly PageDto[]>>;
    }> = [];
    const store = createShellStore({
      createApi: () =>
        stubApi({
          listWorkspaces: () => Promise.resolve([]),
          listPages: (wsId) => {
            const d = deferred<readonly PageDto[]>();
            pendingByCall.push({ wsId, d });
            return d.promise;
          },
        }),
    });

    const pB = store.selectWorkspace('B');
    const pA = store.selectWorkspace('A');
    pendingByCall[1]?.d.resolve([pg('only-a', 'Only A wins')]);
    await pA;
    pendingByCall[0]?.d.resolve([pg('late-b', 'Late B loses')]);
    await pB;
    expect(store.getState().pages.map((p) => p.id)).toEqual(['only-a']);
    expect(renderApp(store)).not.toContain('Late B loses');

    const firstA = store.selectWorkspace('A');
    const secondA = store.selectWorkspace('A');
    const callsForA = pendingByCall.filter((entry) => entry.wsId === 'A');
    const secondCall = callsForA[callsForA.length - 1];
    const firstCall = callsForA[callsForA.length - 2];
    secondCall?.d.resolve([pg('second-a', 'Second A response')]);
    await secondA;
    firstCall?.d.resolve([pg('first-a', 'First A stale response')]);
    await firstA;
    expect(store.getState().pages.map((p) => p.id)).toEqual(['second-a']);
    expect(renderApp(store)).not.toContain('First A stale response');
  });

  it('drops stale mutation results after switching workspace and ignores stale user responses', async () => {
    const pendingCreate = deferred<PageDto>();
    const store = createShellStore({
      createApi: () =>
        stubApi({
          listWorkspaces: () => Promise.resolve([ws('A', 'Workspace A'), ws('B', 'Workspace B')]),
          listPages: (workspaceId) =>
            Promise.resolve([pg(`${workspaceId}-page`, `${workspaceId} existing`)]),
          createPage: () => pendingCreate.promise,
        }),
    });
    await store.loadWorkspaces();
    await store.selectWorkspace('B');
    const creating = store.createPage({ title: 'B created late', parentId: null });
    expect(store.getState().mutationStatus).toBe('pending');
    await store.selectWorkspace('A');
    pendingCreate.resolve(pg('late-b-create', 'B created late'));
    await creating;
    expect(store.getState().pages.map((p) => p.id)).toEqual(['A-page']);
    expect(renderApp(store)).not.toContain('B created late');
  });

  it('serializes same-page renames across A-B-A switch so database and UI end on second rename', async () => {
    let serverTitle = 'Original';
    const commitOrder: string[] = [];
    const sentTitles: string[] = [];
    const pendingRenames: Array<{ title: string; d: ReturnType<typeof deferred<PageDto>> }> = [];
    const api = stubApi({
      listWorkspaces: () => Promise.resolve([ws('A', 'Workspace A'), ws('B', 'Workspace B')]),
      listPages: (workspaceId) =>
        Promise.resolve(
          workspaceId === 'A' ? [pg('p1', serverTitle)] : [pg('b1', 'B exclusive page')],
        ),
      renamePage: (_pageId, title) => {
        sentTitles.push(title);
        const d = deferred<PageDto>();
        pendingRenames.push({ title, d });
        return d.promise;
      },
    });
    const store = createShellStore({ subject: 'alice', createApi: () => api });
    await store.loadWorkspaces();
    store.send({ type: 'node/selected', pageId: 'p1' });

    const first = store.renamePage('p1', 'First rename');
    expect(sentTitles).toEqual(['First rename']);
    expect(store.getState().mutationStatus).toBe('pending');

    await store.selectWorkspace('B');
    expect(renderApp(store)).not.toContain('Original');
    await store.selectWorkspace('A');

    const second = store.renamePage('p1', 'Second rename');
    await Promise.resolve();
    expect(sentTitles).toEqual(['First rename']);
    expect(store.getState().mutationStatus).toBe('pending');

    const firstEntry = pendingRenames[0];
    serverTitle = firstEntry?.title ?? '';
    commitOrder.push(serverTitle);
    firstEntry?.d.resolve(pg('p1', serverTitle));
    await first;
    await Promise.resolve();
    await Promise.resolve();
    expect(sentTitles).toEqual(['First rename', 'Second rename']);

    const secondEntry = pendingRenames[1];
    serverTitle = secondEntry?.title ?? '';
    commitOrder.push(serverTitle);
    secondEntry?.d.resolve(pg('p1', serverTitle));
    await second;

    expect(commitOrder).toEqual(['First rename', 'Second rename']);
    expect(serverTitle).toBe('Second rename');
    expect(store.getState().selectedWorkspaceId).toBe('A');
    expect(store.getState().pages.find((p) => p.id === 'p1')?.title).toBe('Second rename');
    expect(store.getState().mutationStatus).toBe('idle');
    expect(store.getState().activeMutationId).toBeNull();
    expect(renderApp(store)).toContain('Second rename');
    expect(renderApp(store)).not.toContain('B exclusive page');
  });

  it('changeSubject swaps API client via factory, resets state, and reloads with new subject', async () => {
    const factorySubjects: string[] = [];
    const seenSubjects: string[] = [];
    const store = createShellStore({
      createApi: (subject) => {
        factorySubjects.push(subject);
        return stubApi({
          listWorkspaces: () => {
            seenSubjects.push(subject);
            return Promise.resolve([
              subject === 'alice' ? ws('alice-ws', 'Alice only') : ws('bob-ws', 'Bob workspace'),
            ]);
          },
        });
      },
    });
    expect(store.getState().subject).toBe('alice');
    await store.loadWorkspaces();
    expect(renderApp(store)).toContain('Alice only');

    await store.changeSubject('bob');
    expect(factorySubjects).toEqual(['alice', 'bob']);
    expect(store.getState().subject).toBe('bob');
    expect(seenSubjects).toEqual(['alice', 'bob']);
    expect(store.getState().workspaces.map((w) => w.id)).toEqual(['bob-ws']);
    expect(renderApp(store)).not.toContain('Alice only');

    await store.changeSubject('bad subject with spaces');
    expect(store.getState().subject).toBe('bob');
  });

  it('supports workspace creation through the store and renders created workspace option', async () => {
    const createdInputs: Array<{ name: string; slug: string }> = [];
    const store = createShellStore({
      createApi: () =>
        stubApi({
          createWorkspace: (input) => {
            createdInputs.push(input);
            return Promise.resolve(ws('ws-new', input.name));
          },
        }),
    });
    await store.loadWorkspaces();
    const ok = await store.createWorkspace({ name: 'Fresh space', slug: 'fresh-space' });
    expect(ok).toBe(true);
    expect(createdInputs).toEqual([{ name: 'Fresh space', slug: 'fresh-space' }]);
    expect(store.getState().selectedWorkspaceId).toBe('ws-new');
    expect(renderApp(store)).toContain('Fresh space');
  });
});
