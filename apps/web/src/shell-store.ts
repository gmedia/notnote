import { formatRequestError, isValidStubSubject } from './api.js';
import type { WorkspacePageApi } from './api.js';
import { createInitialShellState, transition } from './shell-state.js';
import type { ShellEvent, ShellState } from './shell-state.js';
import type { PageDto } from './types.js';

export interface ShellStore {
  getState(): ShellState;
  subscribe(listener: () => void): () => void;
  send(event: ShellEvent): void;
  loadWorkspaces(): Promise<void>;
  selectWorkspace(workspaceId: string | null): Promise<void>;
  createWorkspace(input: { readonly name: string; readonly slug: string }): Promise<boolean>;
  createPage(input: { readonly title: string; readonly parentId: string | null }): Promise<void>;
  renamePage(pageId: string, title: string): Promise<void>;
  movePage(pageId: string, parentId: string | null): Promise<void>;
  changeSubject(nextSubject: string): Promise<void>;
}

export interface ShellStoreOptions {
  readonly createApi: (subject: string) => WorkspacePageApi;
  readonly subject?: string;
}

export function createShellStore(options: ShellStoreOptions): ShellStore {
  let state = createInitialShellState(options.subject ?? 'alice');
  let activeApi = options.createApi(state.subject);
  let seq = 0;
  const listeners = new Set<() => void>();

  const nextSeq = (): number => {
    seq += 1;
    return seq;
  };

  const getState = (): ShellState => state;

  const subscribe = (listener: () => void): (() => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };

  const send = (event: ShellEvent): void => {
    const next = transition(state, event);
    if (next === state) return;
    state = next;
    for (const listener of Array.from(listeners)) listener();
  };

  const loadPagesFor = async (workspaceId: string | null): Promise<void> => {
    const requestId = nextSeq();
    send({ type: 'workspace/selected', workspaceId, requestId });
    if (workspaceId === null) return;
    const api = activeApi;
    try {
      const pages = await api.listPages(workspaceId);
      send({ type: 'pages/load-succeeded', workspaceId, requestId, pages });
    } catch (error) {
      send({
        type: 'pages/load-failed',
        workspaceId,
        requestId,
        message: formatRequestError(error),
      });
    }
  };

  const loadWorkspaces = async (): Promise<void> => {
    const requestId = nextSeq();
    const api = activeApi;
    send({ type: 'workspaces/loading', requestId });
    try {
      const workspaces = await api.listWorkspaces();
      send({ type: 'workspaces/load-succeeded', requestId, workspaces });
      const current = getState();
      if (current.workspacesRequestId === requestId && current.workspacesStatus === 'ready') {
        const targetId =
          current.selectedWorkspaceId !== null &&
          workspaces.some((w) => w.id === current.selectedWorkspaceId)
            ? current.selectedWorkspaceId
            : (workspaces[0]?.id ?? null);
        await loadPagesFor(targetId);
      }
    } catch (error) {
      send({
        type: 'workspaces/load-failed',
        requestId,
        message: formatRequestError(error),
      });
    }
  };

  const runPageMutation = async (
    kind: 'create' | 'rename' | 'move',
    operation: (api: WorkspacePageApi, workspaceId: string) => Promise<PageDto>,
  ): Promise<void> => {
    const workspaceId = getState().selectedWorkspaceId;
    if (workspaceId === null) return;
    const mutationId = nextSeq();
    send({ type: 'mutation/started', mutationId, workspaceId });
    const api = activeApi;
    try {
      const page = await operation(api, workspaceId);
      send({ type: 'mutation/succeeded', mutationId, workspaceId, kind, page });
    } catch (error) {
      send({
        type: 'mutation/failed',
        mutationId,
        workspaceId,
        message: formatRequestError(error),
      });
    }
  };

  return {
    getState,
    subscribe,
    send,
    loadWorkspaces,
    selectWorkspace: (workspaceId) => loadPagesFor(workspaceId),
    createWorkspace: async (input) => {
      const mutationId = nextSeq();
      send({ type: 'mutation/started', mutationId, workspaceId: null });
      const api = activeApi;
      try {
        const workspace = await api.createWorkspace(input);
        send({ type: 'workspace-create/succeeded', mutationId, workspace });
        if (!getState().workspaces.some((w) => w.id === workspace.id)) return false;
        await loadPagesFor(workspace.id);
        return true;
      } catch (error) {
        send({
          type: 'mutation/failed',
          mutationId,
          workspaceId: null,
          message: formatRequestError(error),
        });
        return false;
      }
    },
    createPage: (input) =>
      runPageMutation('create', (api, workspaceId) =>
        api.createPage(workspaceId, { title: input.title, parentId: input.parentId }),
      ),
    renamePage: (pageId, title) =>
      runPageMutation('rename', (api) => api.renamePage(pageId, title)),
    movePage: (pageId, parentId) =>
      runPageMutation('move', (api) => api.movePage(pageId, parentId)),
    changeSubject: async (nextSubject) => {
      if (!isValidStubSubject(nextSubject)) return;
      activeApi = options.createApi(nextSubject);
      send({ type: 'subject/changed', subject: nextSubject, requestId: nextSeq() });
      await loadWorkspaces();
    },
  };
}
