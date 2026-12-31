import { describe, expect, it, vi } from 'vitest';
import { ApiClientError, createHttpApiClient } from '../src/api';
import type { WorkspacePageApi } from '../src/api';
import { createInitialShellState, transition } from '../src/shell-state';
import { createShellStore } from '../src/shell-store';
import type { PageDto, TrashedPageDto, WorkspaceDto } from '../src/types';

const ws = (id: string): WorkspaceDto => ({ id, name: id, slug: id, createdAt: '2026-01-01' });
const pg = (id: string, parentId: string | null = null): PageDto => ({
  id,
  title: id,
  parentId,
  kind: 'page',
});

function deferred<T>() {
  let resolve: (value: T) => void = () => {};
  const promise = new Promise<T>((done) => (resolve = done));
  return { promise, resolve };
}

function stubApi(overrides: Partial<WorkspacePageApi> = {}): WorkspacePageApi {
  return {
    listWorkspaces: () => Promise.resolve([ws('A'), ws('B')]),
    createWorkspace: () => Promise.resolve(ws('new')),
    listPages: (id) => Promise.resolve(id === 'A' ? [pg('p1'), pg('p2'), pg('p3', 'p1')] : []),
    createPage: () => Promise.resolve(pg('new')),
    renamePage: (id, title) => Promise.resolve({ ...pg(id), title }),
    movePage: (id, parentId) => Promise.resolve(pg(id, parentId)),
    listFavorites: (id) => Promise.resolve(id === 'A' ? [pg('p2')] : []),
    addFavorite: () => Promise.resolve(),
    removeFavorite: () => Promise.resolve(),
    orderFavorites: (_id, ids) => Promise.resolve(ids.map((id) => pg(id))),
    ...overrides,
  };
}

async function openStore(api: WorkspacePageApi) {
  const store = createShellStore({ createApi: () => api });
  await store.loadWorkspaces();
  return store;
}

describe('favorites', () => {
  it('loads with the workspace and shows a change before the server answers', async () => {
    const gate = deferred<void>();
    const addFavorite = vi.fn(() => gate.promise);
    const store = await openStore(stubApi({ addFavorite }));
    expect(store.getState().favoriteIds).toEqual(['p2']);
    const adding = store.setFavorite('p1', true);
    expect(store.getState().favoriteIds).toEqual(['p2', 'p1']);
    gate.resolve();
    await adding;
    expect(addFavorite.mock.calls).toEqual([['A', 'p1']]);
    expect(store.getState().favoriteIds).toEqual(['p2', 'p1']);
  });

  it('reads the list again and says why when the server refuses', async () => {
    const refused = new ApiClientError('Page not found', 404, 'page_not_found');
    const store = await openStore(stubApi({ addFavorite: () => Promise.reject(refused) }));
    await store.setFavorite('p1', true);
    expect(store.getState().favoriteIds).toEqual(['p2']);
    expect(store.getState().mutationError).toBe(
      'The page was not added to favorites. Page not found',
    );
  });

  it('keeps the newest order when an older read answers late', async () => {
    const slow = deferred<readonly PageDto[]>();
    let reads = 0;
    const listFavorites = vi.fn(() => {
      reads += 1;
      return reads === 1 ? Promise.resolve([pg('p1'), pg('p2')]) : slow.promise;
    });
    const orderFavorites = vi.fn((_id: string, ids: readonly string[]) =>
      Promise.resolve(ids.map((id) => pg(id))),
    );
    const store = await openStore(stubApi({ listFavorites, orderFavorites }));
    const refreshing = store.refreshPages({ workspaceId: 'A', subject: 'alice' });
    await vi.waitFor(() => expect(listFavorites).toHaveBeenCalledTimes(2));
    const ordering = store.orderFavorites(['p2', 'p1']);
    slow.resolve([pg('p1'), pg('p2')]);
    await Promise.all([refreshing, ordering]);
    expect(orderFavorites.mock.calls).toEqual([['A', ['p2', 'p1']]]);
    expect(store.getState().favoriteIds).toEqual(['p2', 'p1']);
  });

  it('reads the list after a refusal only when no change waits, so the screen matches', async () => {
    let stored: readonly string[] = [];
    let adds = 0;
    const second = deferred<void>();
    const addFavorite = vi.fn(async (_workspaceId: string, pageId: string) => {
      adds += 1;
      if (adds === 1) throw new ApiClientError('Page not found', 404, 'page_not_found');
      await second.promise;
      stored = [...stored, pageId];
    });
    const listFavorites = vi.fn(async () => stored.map((id) => pg(id)));
    const store = await openStore(stubApi({ addFavorite, listFavorites }));
    const refused = store.setFavorite('p1', true);
    const accepted = store.setFavorite('p3', true);
    await refused;
    expect(store.getState().favoriteIds).toEqual(['p1', 'p3']);
    second.resolve();
    await accepted;
    expect(store.getState().favoriteIds).toEqual(['p3']);
    expect(listFavorites).toHaveBeenCalledTimes(2);
  });

  it('drops answers that arrive for another workspace or user', async () => {
    const state = {
      ...createInitialShellState('alice'),
      selectedWorkspaceId: 'A',
      favoriteIds: ['p1'],
    };
    for (const [workspaceId, subject] of [
      ['B', 'alice'],
      ['A', 'bob'],
    ] as const) {
      const scope = { workspaceId, subject };
      expect(transition(state, { type: 'favorites/loaded', ...scope, pageIds: ['x'] })).toBe(state);
      expect(transition(state, { type: 'action/failed', ...scope, message: 'x' })).toBe(state);
      expect(transition(state, { type: 'page/updated', ...scope, page: pg('p1') })).toBe(state);
    }
  });
});

describe('trash', () => {
  it('takes the pages inside along and stores unsent text of all of them first', async () => {
    const order: string[] = [];
    const store = createShellStore({
      createApi: () => stubApi({ trashPage: async () => void order.push('trash') }),
      beforePageTrashed: async (targets) => {
        order.push(`flush ${targets.map((target) => target.pageId).join()}`);
      },
    });
    await store.loadWorkspaces();
    store.send({ type: 'node/selected', pageId: 'p3' });
    await expect(store.trashPage('p1')).resolves.toBe(true);
    expect(order).toEqual(['flush p1,p3', 'trash']);
    expect(store.getState().pages.map((page) => page.id)).toEqual(['p2']);
    expect(store.getState().selectedId).toBeNull();
    expect(store.getState().accessEndedNotice).toBe(false);
  });

  it('forgets the unsent text only of the page deleted for good, not of what was in it', async () => {
    const onPageDeleted = vi.fn();
    const store = createShellStore({
      createApi: () =>
        stubApi({
          trashPage: () => Promise.resolve(),
          deletePagePermanently: () => Promise.resolve(),
        }),
      onPageDeleted,
    });
    await store.loadWorkspaces();
    await store.trashPage('p1');
    await store.deletePagePermanently('p1');
    // `p3` was inside `p1` when this tab trashed it, but may have been moved out since.
    expect(onPageDeleted.mock.calls.map(([target]) => target.pageId)).toEqual(['p1']);
  });

  it('checks the list and restores as one step, before any later change', async () => {
    const calls: string[] = [];
    const listed = deferred<readonly TrashedPageDto[]>();
    const store = await openStore(
      stubApi({
        listTrash: () => {
          calls.push('list');
          return listed.promise;
        },
        restorePage: async (id) => {
          calls.push('restore');
          return pg(id);
        },
        trashPage: async () => void calls.push('trash'),
      }),
    );
    const restoring = store.restorePage('p9', { onlyInPlace: true });
    const trashing = store.trashPage('p1');
    listed.resolve([]);
    await Promise.all([restoring, trashing]);
    expect(calls).toEqual(['list', 'restore', 'trash']);
  });

  it('does not restore a page that would move to the top level, if asked so', async () => {
    const restorePage = vi.fn((id: string) => Promise.resolve(pg(id)));
    const entry: TrashedPageDto = {
      ...pg('p9', 'gone'),
      trashedAt: '2026-01-01T00:00:00.000Z',
      trashedBy: null,
      restoresToRoot: true,
    };
    const store = await openStore(
      stubApi({ restorePage, listTrash: () => Promise.resolve([entry]) }),
    );
    await expect(store.restorePage('p9', { onlyInPlace: true })).resolves.toMatchObject({
      ok: false,
      movesToRoot: true,
    });
    expect(restorePage).not.toHaveBeenCalled();
  });

  it('reloads pages and favorites after a restore', async () => {
    const listPages = vi.fn(() => Promise.resolve([pg('p1')]));
    const listFavorites = vi.fn(() => Promise.resolve([pg('p1')]));
    const store = await openStore(
      stubApi({ listPages, listFavorites, restorePage: (id) => Promise.resolve(pg(id)) }),
    );
    await expect(store.restorePage('p1')).resolves.toEqual({ ok: true, value: pg('p1') });
    expect(listPages).toHaveBeenCalledTimes(2);
    expect(listFavorites).toHaveBeenCalledTimes(2);
  });

  it('returns why a restore failed without reloading', async () => {
    const listPages = vi.fn(() => Promise.resolve([]));
    const refused = new ApiClientError('Forbidden', 403, 'forbidden');
    const store = await openStore(
      stubApi({ listPages, restorePage: () => Promise.reject(refused) }),
    );
    await expect(store.restorePage('p1')).resolves.toEqual({
      ok: false,
      message: 'The page was not restored. You need full access to this page to restore it.',
    });
    expect(listPages).toHaveBeenCalledTimes(1);
  });
});

describe('a title sent again', () => {
  const stored = (title: string) => () => Promise.resolve([{ ...pg('p1'), title }]);

  it('is not sent over a newer stored title, which the page list takes', async () => {
    const renamePage = vi.fn((id: string, title: string) => Promise.resolve({ ...pg(id), title }));
    const store = await openStore(stubApi({ renamePage, listPages: stored('Theirs') }));
    await expect(store.renamePage('p1', 'Mine', 'Old')).resolves.toEqual({
      storedTitle: 'Theirs',
    });
    expect(renamePage).not.toHaveBeenCalled();
    expect(store.getState().pages[0]?.title).toBe('Theirs');
  });

  it.each(['Old', 'Mine'])('is sent while %s is stored', async (title) => {
    const renamePage = vi.fn((id: string, next: string) =>
      Promise.resolve({ ...pg(id), title: next }),
    );
    const store = await openStore(stubApi({ renamePage, listPages: stored(title) }));
    await expect(store.renamePage('p1', 'Mine', 'Old')).resolves.toBe(true);
    expect(renamePage.mock.calls).toEqual([['p1', 'Mine']]);
  });
});

describe('page appearance', () => {
  it('shows the new icon and keeps the selection', async () => {
    const store = await openStore(
      stubApi({ updatePageAppearance: (id) => Promise.resolve({ ...pg(id), icon: '🚀' }) }),
    );
    store.send({ type: 'node/selected', pageId: 'p2' });
    await store.updateAppearance('p2', { icon: '🚀' });
    expect(store.getState().pages.find((page) => page.id === 'p2')?.icon).toBe('🚀');
    expect(store.getState().selectedId).toBe('p2');
  });

  it('does not apply an answer for a user who has signed out', async () => {
    const gate = deferred<PageDto>();
    const store = await openStore(stubApi({ updatePageAppearance: () => gate.promise }));
    const updating = store.updateAppearance('p2', { icon: '🚀' });
    await store.changeSubject('bob');
    gate.resolve({ ...pg('p2'), icon: '🚀' });
    await updating;
    expect(store.getState().pages.some((page) => page.icon)).toBe(false);
  });
});

describe('createHttpApiClient favorites, trash and appearance', () => {
  it('uses the routes of the API', async () => {
    const calls: string[] = [];
    const fetchImpl: typeof fetch = (input, init) => {
      const url = String(input);
      calls.push(
        `${init?.method} ${url} ${typeof init?.body === 'string' ? init.body : ''}`.trim(),
      );
      if (init?.method === 'DELETE' || url.endsWith('/favorites/p'))
        return Promise.resolve(new Response(null, { status: 204 }));
      return Promise.resolve(new Response(JSON.stringify({ pages: [], favorites: [] })));
    };
    const api = createHttpApiClient({ subject: 'alice', fetchImpl });
    await api.listTrash?.('w');
    await api.restorePage?.('p');
    await api.listFavorites?.('w');
    await api.addFavorite?.('w', 'p');
    await api.removeFavorite?.('w', 'p');
    await api.orderFavorites?.('w', ['b', 'a']);
    await api.updatePageAppearance?.('p', { icon: null });
    expect(calls).toEqual([
      'GET /v1/workspaces/w/trash',
      'POST /v1/pages/p/restore',
      'GET /v1/workspaces/w/favorites',
      'PUT /v1/workspaces/w/favorites/p',
      'DELETE /v1/workspaces/w/favorites/p',
      'PUT /v1/workspaces/w/favorites-order {"pageIds":["b","a"]}',
      'PATCH /v1/pages/p {"icon":null}',
    ]);
  });
});
