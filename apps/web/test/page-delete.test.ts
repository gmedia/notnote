import { describe, expect, it, vi } from 'vitest';
import {
  ApiClientError,
  createHttpApiClient,
  createInitialShellState,
  createShellStore,
  transition,
} from '../src/index';
import type { PageDto, ShellState, WorkspaceDto, WorkspacePageApi } from '../src/index';

function ws(id: string, name: string): WorkspaceDto {
  return { id, name, slug: id, createdAt: '2026-01-01T00:00:00.000Z' };
}
function pg(id: string, title: string, parentId: string | null = null): PageDto {
  return { id, title, parentId, kind: 'page' };
}
function stubApi(overrides: Partial<WorkspacePageApi> = {}): WorkspacePageApi {
  return {
    listWorkspaces: () => Promise.resolve([ws('A', 'Alpha')]),
    createWorkspace: (input) => Promise.resolve(ws('new-ws', input.name)),
    listPages: () => Promise.resolve([pg('p1', 'One'), pg('p2', 'Two')]),
    createPage: (_wsId, input) => Promise.resolve(pg('new', input.title, input.parentId)),
    renamePage: (pageId, title) => Promise.resolve(pg(pageId, title)),
    movePage: (pageId, parentId) => Promise.resolve(pg(pageId, 'Moved', parentId)),
    ...overrides,
  };
}
function callDelete(api: WorkspacePageApi, pageId: string): Promise<void> {
  if (api.deletePagePermanently === undefined) throw new Error('expected deletePagePermanently');
  return api.deletePagePermanently(pageId);
}
function asApiError(err: unknown): ApiClientError {
  if (!(err instanceof ApiClientError)) throw new Error('expected ApiClientError');
  return err;
}
const settleError = (p: Promise<void>): Promise<unknown> => p.catch((e: unknown) => e);
async function loadedStore(api: WorkspacePageApi) {
  const store = createShellStore({ subject: 'alice', createApi: () => api });
  await store.loadWorkspaces();
  store.send({ type: 'node/selected', pageId: 'p1' });
  return store;
}

describe('createHttpApiClient trash and permanent deletion', () => {
  it('moves to the trash with a POST without body or content type', async () => {
    const calls: Array<[string, RequestInit | undefined]> = [];
    const fetchImpl: typeof fetch = (input, init) => {
      calls.push([String(input), init]);
      return Promise.resolve(new Response(null, { status: 204 }));
    };
    const client = createHttpApiClient({ subject: 'alice', fetchImpl });
    await client.trashPage?.('page one/2');
    const init = calls[0]?.[1];
    const headers = new Headers(init?.headers);
    expect(calls.map(([url]) => url)).toEqual(['/v1/pages/page%20one%2F2/trash']);
    expect(init?.method).toBe('POST');
    expect([headers.get('content-type'), init?.body ?? null]).toEqual([null, null]);
    expect(headers.get('authorization')).toBe('Bearer stub:alice');
  });

  it('resolves on empty 204 with exact DELETE request and no body/content-type', async () => {
    const calls: Array<[string, RequestInit | undefined]> = [];
    const fetchImpl: typeof fetch = (input, init) => {
      calls.push([String(input), init]);
      return Promise.resolve(new Response(null, { status: 204 }));
    };
    const client = createHttpApiClient({ subject: 'alice', fetchImpl });
    await expect(callDelete(client, 'page one/2')).resolves.toBeUndefined();
    const init = calls[0]?.[1];
    const h = new Headers(init?.headers);
    expect(calls.map(([url]) => url)).toEqual(['/v1/pages/page%20one%2F2?permanent=true']);
    expect(init?.method).toBe('DELETE');
    const authHeaders = [h.get('accept'), h.get('authorization')];
    expect(authHeaders).toEqual(['application/json', 'Bearer stub:alice']);
    expect([h.get('content-type'), init?.body ?? null]).toEqual([null, null]);
  });

  it('throws ApiClientError status 409 for flat and nested conflict envelopes', async () => {
    const json409 = (body: unknown): typeof fetch => {
      return () => Promise.resolve(new Response(JSON.stringify(body), { status: 409 }));
    };
    const flatBody = { error: 'Page has child pages', code: 'page_has_children' };
    const flatClient = createHttpApiClient({ subject: 'alice', fetchImpl: json409(flatBody) });
    const e1 = asApiError(await settleError(callDelete(flatClient, 'p1')));
    expect([e1.status, e1.message.length > 0]).toEqual([409, true]);
    const nestedBody = { error: { code: 'page_has_children', message: 'Page has child pages' } };
    const nestedClient = createHttpApiClient({ subject: 'alice', fetchImpl: json409(nestedBody) });
    const e2 = asApiError(await settleError(callDelete(nestedClient, 'p1')));
    expect([e2.status, e2.code]).toEqual([409, 'page_has_children']);
    expect(e2.message).toBe('Page has child pages');
  });

  it('maps rejected fetch to ApiClientError status 0 network_error', async () => {
    const fetchImpl: typeof fetch = () => Promise.reject(new TypeError('ECONNREFUSED'));
    const client = createHttpApiClient({ subject: 'alice', fetchImpl });
    const e = asApiError(await settleError(callDelete(client, 'p1')));
    expect([e.status, e.code, e.message]).toEqual([0, 'network_error', 'Could not reach the API']);
  });
});

describe('shell trashPage', () => {
  it('moves the selected page to the trash and clears selection fields', async () => {
    const trashPage = vi.fn(async () => {});
    const store = await loadedStore(stubApi({ trashPage }));
    await store.trashPage('p1');
    const s = store.getState();
    expect(trashPage.mock.calls).toEqual([['p1']]);
    expect([s.mutationStatus, s.pages.map((p) => p.id)]).toEqual(['idle', ['p2']]);
    expect([s.selectedId, s.focusedId, s.renameDraft]).toEqual([null, null, '']);
  });
  it('keeps current selection and draft when another page goes to the trash', async () => {
    const store = await loadedStore(stubApi({ trashPage: () => Promise.resolve() }));
    await store.trashPage('p2');
    const s = store.getState();
    expect([s.mutationStatus, s.pages.map((p) => p.id)]).toEqual(['idle', ['p1']]);
    expect([s.selectedId, s.focusedId, s.renameDraft]).toEqual(['p1', 'p1', 'One']);
  });
  it('surfaces 409 rejection in mutationError and keeps pages intact', async () => {
    const conflict = new ApiClientError('Row page', 409, 'row_page_not_trashable');
    const store = await loadedStore(stubApi({ trashPage: () => Promise.reject(conflict) }));
    const beforePages = store.getState().pages;
    await store.trashPage('p1');
    const s = store.getState();
    expect([s.mutationStatus, s.mutationError]).toEqual([
      'idle',
      'The page was not moved to the trash. This is the page of a database row. Delete the row in its database instead.',
    ]);
    expect(s.pages).toBe(beforePages);
    expect(s.selectedId).toBe('p1');
  });
  it('handles missing trashPage support without rejecting', async () => {
    const api = stubApi();
    expect(api.trashPage).toBeUndefined();
    const store = await loadedStore(api);
    await expect(store.trashPage('p1')).resolves.toBe(false);
    const s = store.getState();
    expect([s.mutationStatus, s.mutationError === null]).toEqual(['idle', false]);
    expect([s.pages.map((p) => p.id), s.selectedId]).toEqual([['p1', 'p2'], 'p1']);
  });
  it('uses the call-time API client for a trash queued behind rename across a user switch', async () => {
    let releaseGate: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    const deleteA = vi.fn(async () => {});
    const deleteB = vi.fn(async () => {});
    const apiA = stubApi({
      renamePage: () => gate.then(() => pg('p1', 'Renamed')),
      trashPage: deleteA,
    });
    const apiB = stubApi({
      listWorkspaces: () => Promise.resolve([ws('B', 'Beta')]),
      listPages: () => Promise.resolve([pg('p1', 'Bob One'), pg('p2', 'Bob Two')]),
      trashPage: deleteB,
    });
    const createApi = (subject: string): WorkspacePageApi => (subject === 'bob' ? apiB : apiA);
    const store = createShellStore({ subject: 'alice', createApi });
    await store.loadWorkspaces();
    store.send({ type: 'node/selected', pageId: 'p1' });
    const renaming = store.renamePage('p1', 'Renamed');
    const deleting = store.trashPage('p1');
    expect(deleteA).not.toHaveBeenCalled();
    await store.changeSubject('bob');
    expect([store.getState().subject, store.getState().selectedWorkspaceId]).toEqual(['bob', 'B']);
    releaseGate();
    await Promise.all([renaming, deleting]);
    const s = store.getState();
    expect([deleteA.mock.calls, deleteB.mock.calls]).toEqual([[['p1']], []]);
    expect([s.subject, s.selectedWorkspaceId, s.mutationStatus]).toEqual(['bob', 'B', 'idle']);
    expect(s.pages.map((p) => p.title)).toEqual(['Bob One', 'Bob Two']);
  });
  it('guards page/trashed by mutation id and workspace', () => {
    const base: ShellState = {
      ...createInitialShellState('alice'),
      selectedWorkspaceId: 'A',
      selectedId: 'p1',
      pages: [pg('p1', 'One')],
      mutationStatus: 'pending',
      activeMutationId: 7,
    };
    const event = { type: 'page/trashed' as const, pageId: 'p1' };
    expect(transition(base, { ...event, mutationId: 8, workspaceId: 'A' })).toBe(base);
    const other = transition(base, { ...event, mutationId: 7, workspaceId: 'B' });
    expect([other.mutationStatus, other.selectedId]).toEqual(['idle', 'p1']);
    expect(other.pages).toBe(base.pages);
  });
});
