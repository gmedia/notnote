import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import {
  ApiClientError,
  createHttpApiClient,
  createShellStore,
  RenameWorkspaceForm,
  WorkspaceSwitcher,
} from '../src/index';
import type { PageDto, WorkspaceDto, WorkspacePageApi } from '../src/index';

function ws(id: string, name: string): WorkspaceDto {
  return { id, name, slug: `slug-${id}`, createdAt: '2026-01-01T00:00:00.000Z' };
}
function pg(id: string, title: string, parentId: string | null = null): PageDto {
  return { id, title, parentId, kind: 'page' };
}
function deferred<T>() {
  let resolve: (value: T) => void = () => {};
  let reject: (error: unknown) => void = () => {};
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}
function stubApi(overrides: Partial<WorkspacePageApi> = {}): WorkspacePageApi {
  return {
    listWorkspaces: () => Promise.resolve([ws('A', 'Alpha'), ws('B', 'Beta')]),
    createWorkspace: (input) => Promise.resolve(ws('new-ws', input.name)),
    listPages: (workspaceId) =>
      Promise.resolve([
        pg(`${workspaceId}1`, 'Root'),
        pg(`${workspaceId}2`, 'Child', `${workspaceId}1`),
      ]),
    createPage: (_workspaceId, input) => Promise.resolve(pg('new', input.title, input.parentId)),
    renamePage: (pageId, title) => Promise.resolve(pg(pageId, title)),
    movePage: (pageId, parentId) => Promise.resolve(pg(pageId, 'Moved', parentId)),
    ...overrides,
  };
}
async function loadedStore(api: WorkspacePageApi) {
  const store = createShellStore({ subject: 'alice', createApi: () => api });
  await store.loadWorkspaces();
  store.send({ type: 'node/toggled', pageId: 'A1' });
  store.send({ type: 'node/selected', pageId: 'A2' });
  return store;
}
function callRename(api: WorkspacePageApi, workspaceId: string, name: string) {
  if (api.renameWorkspace === undefined) throw new Error('expected renameWorkspace');
  return api.renameWorkspace(workspaceId, name);
}

describe('createHttpApiClient renameWorkspace', () => {
  it('sends PATCH with the encoded path, auth headers and exact body', async () => {
    const calls: Array<[string, RequestInit | undefined]> = [];
    const fetchImpl: typeof fetch = (input, init) => {
      calls.push([String(input), init]);
      return Promise.resolve(new Response(JSON.stringify(ws('A', 'New')), { status: 200 }));
    };
    const client = createHttpApiClient({ subject: 'alice', fetchImpl });
    await expect(callRename(client, 'ws one/2', ' New ')).resolves.toEqual(ws('A', 'New'));
    expect(calls).toHaveLength(1);
    const [url, init] = calls[0] ?? [];
    const headers = new Headers(init?.headers);
    expect([url, init?.method]).toEqual(['/v1/workspaces/ws%20one%2F2', 'PATCH']);
    expect([
      headers.get('accept'),
      headers.get('authorization'),
      headers.get('content-type'),
    ]).toEqual(['application/json', 'Bearer stub:alice', 'application/json']);
    expect(init?.body).toBe('{"name":" New "}');
  });

  it('maps API and network failures to ApiClientError', async () => {
    const body = { error: { code: 'workspace_not_found', message: 'Workspace not found' } };
    const missing = createHttpApiClient({
      subject: 'alice',
      fetchImpl: () => Promise.resolve(new Response(JSON.stringify(body), { status: 404 })),
    });
    await expect(callRename(missing, 'A', 'New')).rejects.toEqual(
      new ApiClientError('Workspace not found', 404, 'workspace_not_found'),
    );
    const offline = createHttpApiClient({
      subject: 'alice',
      fetchImpl: () => Promise.reject(new TypeError('ECONNREFUSED')),
    });
    await expect(callRename(offline, 'A', 'New')).rejects.toEqual(
      new ApiClientError('Could not reach the API', 0, 'network_error'),
    );
  });
});

describe('shell renameWorkspace', () => {
  it('replaces only the matching workspace and keeps selection, pages and expansion', async () => {
    const listPages = vi.fn(stubApi().listPages);
    const renameWorkspace = vi.fn((id: string, name: string) => Promise.resolve(ws(id, name)));
    const store = await loadedStore(stubApi({ listPages, renameWorkspace }));
    const before = store.getState();
    await expect(store.renameWorkspace('A', 'Zeta')).resolves.toBe(true);
    const after = store.getState();
    expect(renameWorkspace.mock.calls).toEqual([['A', 'Zeta']]);
    expect(after).toEqual({ ...before, workspaces: [ws('A', 'Zeta'), ws('B', 'Beta')] });
    expect(after.pages).toBe(before.pages);
    expect([after.selectedWorkspaceId, after.selectedId, after.expandedIds]).toEqual([
      'A',
      'A2',
      ['A1'],
    ]);
    expect(listPages).toHaveBeenCalledTimes(1);
  });

  it('keeps the old name and reports the message on failure', async () => {
    const failure = new ApiClientError('Name is too long', 400, 'invalid_body');
    const store = await loadedStore(stubApi({ renameWorkspace: () => Promise.reject(failure) }));
    const before = store.getState();
    await expect(store.renameWorkspace('A', 'Zeta')).resolves.toBe(false);
    expect(store.getState()).toEqual({ ...before, mutationError: 'Name is too long' });
  });

  it('reports a client without rename support as a failed mutation', async () => {
    const store = await loadedStore(stubApi());
    await expect(store.renameWorkspace('A', 'Zeta')).resolves.toBe(false);
    const state = store.getState();
    expect([state.mutationStatus, state.mutationError]).toEqual(['idle', 'Request failed']);
    expect(state.workspaces[0]?.name).toBe('Alpha');
  });

  it.each(['success', 'failure'])('ignores a late %s after a subject switch', async (outcome) => {
    const pending = deferred<WorkspaceDto>();
    const apiAlice = stubApi({ renameWorkspace: () => pending.promise });
    const createApi = (subject: string) => (subject === 'alice' ? apiAlice : stubApi());
    const store = createShellStore({ subject: 'alice', createApi });
    await store.loadWorkspaces();
    const renaming = store.renameWorkspace('A', 'Zeta');
    await store.changeSubject('bob');
    const before = store.getState();
    expect(before.workspaces.map((item) => item.name)).toEqual(['Alpha', 'Beta']);
    if (outcome === 'success') pending.resolve(ws('A', 'Zeta'));
    else pending.reject(new ApiClientError('Nope', 400, 'invalid_body'));
    await renaming;
    expect(store.getState()).toBe(before);
  });

  it('updates only the renamed entry when the response arrives after a workspace switch', async () => {
    const pending = deferred<WorkspaceDto>();
    const store = await loadedStore(stubApi({ renameWorkspace: () => pending.promise }));
    const renaming = store.renameWorkspace('A', 'Zeta');
    await store.selectWorkspace('B');
    store.send({ type: 'node/selected', pageId: 'B1' });
    const before = store.getState();
    pending.resolve(ws('A', 'Zeta'));
    await renaming;
    expect(store.getState()).toEqual({
      ...before,
      workspaces: [ws('A', 'Zeta'), ws('B', 'Beta')],
      mutationStatus: 'idle',
      activeMutationId: null,
    });
    expect(store.getState().selectedWorkspaceId).toBe('B');
  });

  it('applies a rename that a newer mutation overtook without settling that mutation', async () => {
    const pendingRename = deferred<WorkspaceDto>();
    const pendingPage = deferred<PageDto>();
    const store = await loadedStore(
      stubApi({
        renameWorkspace: () => pendingRename.promise,
        renamePage: () => pendingPage.promise,
      }),
    );
    const renaming = store.renameWorkspace('A', 'Zeta');
    const pageRename = store.renamePage('A1', 'Root 2');
    pendingRename.resolve(ws('A', 'Zeta'));
    await renaming;
    expect(store.getState().workspaces[0]?.name).toBe('Zeta');
    expect(store.getState().mutationStatus).toBe('pending');
    pendingPage.resolve(pg('A1', 'Root 2'));
    await pageRename;
    expect(store.getState().mutationStatus).toBe('idle');
  });

  it('sends renames of one workspace in submission order', async () => {
    const first = deferred<WorkspaceDto>();
    const sent: string[] = [];
    const store = await loadedStore(
      stubApi({
        renameWorkspace: (id, name) => {
          sent.push(name);
          return name === 'First' ? first.promise : Promise.resolve(ws(id, name));
        },
      }),
    );
    const renames = [store.renameWorkspace('A', 'First'), store.renameWorkspace('A', 'Second')];
    expect(sent).toEqual(['First']);
    first.resolve(ws('A', 'First'));
    await Promise.all(renames);
    expect(sent).toEqual(['First', 'Second']);
    expect(store.getState().workspaces[0]?.name).toBe('Second');
  });
});

describe('RenameWorkspaceForm', () => {
  it('renders the labelled form with the current name', () => {
    const html = renderToStaticMarkup(
      h(RenameWorkspaceForm, {
        currentName: 'Alpha',
        disabled: true,
        onRename: () => Promise.resolve(true),
      }),
    );
    expect(html).toContain('<form aria-label="Rename workspace">');
    expect(html).toContain('<input aria-label="Workspace name" type="text" value="Alpha"/>');
    expect(html).toContain('<button type="submit" disabled="">Rename workspace</button>');
  });

  it('is shown only while a workspace is selected', async () => {
    const store = await loadedStore(stubApi());
    const markup = () =>
      renderToStaticMarkup(h(WorkspaceSwitcher, { state: store.getState(), store }));
    expect(markup()).toContain('aria-label="Rename workspace"');
    await store.selectWorkspace(null);
    expect(markup()).not.toContain('aria-label="Rename workspace"');
  });
});
