import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  ApiClientError,
  createHttpApiClient,
  createInitialShellState,
  createShellStore,
  DeletePageForm,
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
  if (api.deletePage === undefined) throw new Error('expected deletePage');
  return api.deletePage(pageId);
}
const captureError = (run: () => Promise<void>): Promise<unknown> =>
  run().then(
    () => null,
    (error: unknown) => error,
  );
async function loadedStore(api: WorkspacePageApi) {
  const store = createShellStore({ subject: 'alice', createApi: () => api });
  await store.loadWorkspaces();
  store.send({ type: 'node/selected', pageId: 'p1' });
  return store;
}

describe('createHttpApiClient deletePage', () => {
  it('resolves on empty 204 with exact DELETE request and no body/content-type', async () => {
    const calls: unknown[][] = [];
    const fetchImpl: typeof fetch = (input, init) => {
      const h = new Headers(init?.headers);
      const body = init?.body ?? null;
      calls.push([
        String(input),
        init?.method,
        h.get('accept'),
        h.get('authorization'),
        h.get('content-type'),
        body,
      ]);
      return Promise.resolve(new Response(null, { status: 204 }));
    };
    const client = createHttpApiClient({ subject: 'alice', fetchImpl });
    await expect(callDelete(client, 'page one/2')).resolves.toBeUndefined();
    expect(calls).toEqual([
      ['/v1/pages/page%20one%2F2', 'DELETE', 'application/json', 'Bearer stub:alice', null, null],
    ]);
  });

  it('throws ApiClientError status 409 for flat and nested conflict envelopes', async () => {
    function json409(body: unknown): typeof fetch {
      return () => Promise.resolve(new Response(JSON.stringify(body), { status: 409 }));
    }
    const flatBody = { error: 'Page has child pages', code: 'page_has_children' };
    const flatClient = createHttpApiClient({ subject: 'alice', fetchImpl: json409(flatBody) });
    const flat = await captureError(() => callDelete(flatClient, 'p1'));
    expect(flat).toBeInstanceOf(ApiClientError);
    const flatError = flat as ApiClientError;
    expect(flatError.status).toBe(409);
    expect(flatError.message.length).toBeGreaterThan(0);
    const nestedBody = { error: { code: 'page_has_children', message: 'Page has child pages' } };
    const nestedClient = createHttpApiClient({ subject: 'alice', fetchImpl: json409(nestedBody) });
    const nested = await captureError(() => callDelete(nestedClient, 'p1'));
    expect(nested).toBeInstanceOf(ApiClientError);
    const e = nested as ApiClientError;
    expect([e.status, e.code]).toEqual([409, 'page_has_children']);
    expect(e.message).toBe('Page has child pages');
  });

  it('maps rejected fetch to ApiClientError status 0 network_error', async () => {
    const fetchImpl: typeof fetch = () => Promise.reject(new TypeError('ECONNREFUSED'));
    const client = createHttpApiClient({ subject: 'alice', fetchImpl });
    const failure = await captureError(() => callDelete(client, 'p1'));
    expect(failure).toBeInstanceOf(ApiClientError);
    const error = failure as ApiClientError;
    expect([error.status, error.code]).toEqual([0, 'network_error']);
    expect(error.message).toBe('Could not reach the API');
  });
});

describe('shell deletePage', () => {
  it('deletes the selected page and clears selection fields', async () => {
    const deleted: string[] = [];
    const deletePage = (pageId: string): Promise<void> => {
      deleted.push(pageId);
      return Promise.resolve();
    };
    const store = await loadedStore(stubApi({ deletePage }));
    await store.deletePage('p1');
    const s = store.getState();
    expect(deleted).toEqual(['p1']);
    expect(s.pages.map((p) => p.id)).toEqual(['p2']);
    expect(s.selectedId).toBeNull();
    expect(s.focusedId).toBeNull();
    expect(s.renameDraft).toBe('');
    expect(s.mutationStatus).toBe('idle');
  });

  it('deletes a non-selected page and keeps current selection and draft', async () => {
    const store = await loadedStore(stubApi({ deletePage: () => Promise.resolve() }));
    await store.deletePage('p2');
    const s = store.getState();
    expect(s.pages.map((p) => p.id)).toEqual(['p1']);
    expect(s.selectedId).toBe('p1');
    expect(s.focusedId).toBe('p1');
    expect(s.renameDraft).toBe('One');
    expect(s.mutationStatus).toBe('idle');
  });

  it('surfaces 409 rejection in mutationError and keeps pages intact', async () => {
    const conflict = new ApiClientError('Page has child pages', 409, 'page_has_children');
    const store = await loadedStore(stubApi({ deletePage: () => Promise.reject(conflict) }));
    const beforePages = store.getState().pages;
    await store.deletePage('p1');
    const s = store.getState();
    expect(s.mutationStatus).toBe('idle');
    expect(s.mutationError).toBe('Page has child pages');
    expect(s.pages).toBe(beforePages);
    expect(s.selectedId).toBe('p1');
  });

  it('handles missing deletePage support without rejecting', async () => {
    const api = stubApi();
    expect(api.deletePage).toBeUndefined();
    const store = await loadedStore(api);
    await expect(store.deletePage('p1')).resolves.toBeUndefined();
    const s = store.getState();
    expect(s.mutationStatus).toBe('idle');
    expect(s.mutationError).not.toBeNull();
    expect(s.pages.map((p) => p.id)).toEqual(['p1', 'p2']);
    expect(s.selectedId).toBe('p1');
  });

  it('guards page/deleted by mutation id and workspace', () => {
    const base: ShellState = {
      ...createInitialShellState('alice'),
      selectedWorkspaceId: 'A',
      selectedId: 'p1',
      pages: [pg('p1', 'One')],
      mutationStatus: 'pending',
      activeMutationId: 7,
    };
    const event = { type: 'page/deleted' as const, pageId: 'p1' };
    expect(transition(base, { ...event, mutationId: 8, workspaceId: 'A' })).toBe(base);
    const other = transition(base, { ...event, mutationId: 7, workspaceId: 'B' });
    expect(other.mutationStatus).toBe('idle');
    expect(other.selectedId).toBe('p1');
    expect(other.pages).toBe(base.pages);
  });

  it('renders DeletePageForm markup with enabled and disabled submit buttons', () => {
    const markup = (disabled: boolean): string =>
      renderToStaticMarkup(h(DeletePageForm, { disabled, onDelete: () => {} }));
    expect(markup(false)).toBe(
      '<form aria-label="Delete page"><button type="submit">Delete page</button></form>',
    );
    expect(markup(true)).toContain('type="submit" disabled=""');
  });
});
