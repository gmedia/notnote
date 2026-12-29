import { formatRequestError, isValidStubSubject } from './api.js';
import type { WorkspacePageApi } from './api.js';
import type { ContentSaveTarget } from './content-save-outbox.js';
import { createInitialShellState, opensCreatedItem, transition } from './shell-state.js';
import type { ShellEvent, ShellState } from './shell-state.js';
import type { PageDto } from './types.js';

export interface PagesScope {
  readonly workspaceId: string;
  readonly subject: string;
}

export interface ShellStore {
  getState(): ShellState;
  subscribe(listener: () => void): () => void;
  send(event: ShellEvent): void;
  loadWorkspaces(): Promise<void>;
  selectWorkspace(workspaceId: string | null): Promise<void>;
  refreshPages(scope: PagesScope): Promise<void>;
  createWorkspace(input: { readonly name: string; readonly slug: string }): Promise<boolean>;
  renameWorkspace(workspaceId: string, name: string): Promise<boolean>;
  createPage(input: { readonly title: string; readonly parentId: string | null }): Promise<void>;
  renamePage(pageId: string, title: string): Promise<void>;
  movePage(pageId: string, parentId: string | null): Promise<void>;
  deletePage(pageId: string): Promise<void>;
  /** Closes a page that this user may no longer read, and reloads the page list. */
  endPageAccess(target: ContentSaveTarget): Promise<void>;
  changeSubject(nextSubject: string): Promise<void>;
}

export interface ShellStoreOptions {
  readonly createApi: (subject: string) => WorkspacePageApi;
  readonly subject?: string;
  readonly onPageDeleted?: (target: ContentSaveTarget) => void;
}

export function createShellStore(options: ShellStoreOptions): ShellStore {
  let state = createInitialShellState(options.subject ?? 'alice');
  let activeApi = options.createApi(state.subject);
  let seq = 0;
  let subjectEpoch = 0;
  const listeners = new Set<() => void>();
  const pageMutationTails = new Map<string, Promise<void>>();
  const workspaceRenameTails = new Map<string, Promise<boolean>>();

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

  const fetchPages = async (workspaceId: string, requestId: number): Promise<void> => {
    const api = activeApi;
    try {
      while (getState().pagesRequestId === requestId) {
        const known = getState().pages;
        const pages = await api.listPages(workspaceId);
        if (getState().pages === known) {
          send({ type: 'pages/load-succeeded', workspaceId, requestId, pages });
          return;
        }
      }
    } catch (error) {
      send({
        type: 'pages/load-failed',
        workspaceId,
        requestId,
        message: formatRequestError(error),
      });
    }
  };

  const loadPagesFor = async (workspaceId: string | null): Promise<void> => {
    const requestId = nextSeq();
    send({ type: 'workspace/selected', workspaceId, requestId });
    if (workspaceId !== null) await fetchPages(workspaceId, requestId);
  };

  const refreshPages = async ({ workspaceId, subject }: PagesScope): Promise<void> => {
    const requestId = nextSeq();
    send({ type: 'pages/refresh-started', workspaceId, subject, requestId });
    await fetchPages(workspaceId, requestId);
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

  const runPageMutation = (
    kind: 'create' | 'rename' | 'move',
    pageId: string | null,
    operation: (api: WorkspacePageApi, workspaceId: string) => Promise<PageDto>,
  ): Promise<void> => {
    const workspaceId = getState().selectedWorkspaceId;
    if (workspaceId === null) return Promise.resolve();
    const api = activeApi;

    const execute = async (): Promise<void> => {
      const mutationId = nextSeq();
      send({ type: 'mutation/started', mutationId, workspaceId });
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

    if (pageId === null) return execute();

    const previous = pageMutationTails.get(pageId);
    const queued = previous === undefined ? execute() : previous.then(execute, execute);
    pageMutationTails.set(pageId, queued);
    return queued.finally(() => {
      if (pageMutationTails.get(pageId) === queued) {
        pageMutationTails.delete(pageId);
      }
    });
  };

  const deletePage = (pageId: string): Promise<void> => {
    const { selectedWorkspaceId: workspaceId, subject } = getState();
    if (workspaceId === null) return Promise.resolve();
    const api = activeApi;

    const execute = async (): Promise<void> => {
      const mutationId = nextSeq();
      send({ type: 'mutation/started', mutationId, workspaceId });
      try {
        if (api.deletePage === undefined) throw new Error('Delete is not supported');
        await api.deletePage(pageId);
        options.onPageDeleted?.({ workspaceId, pageId, subject });
        send({ type: 'page/deleted', mutationId, workspaceId, pageId });
      } catch (error) {
        send({
          type: 'mutation/failed',
          mutationId,
          workspaceId,
          message: formatRequestError(error),
        });
      }
    };

    const previous = pageMutationTails.get(pageId);
    const queued = previous === undefined ? execute() : previous.then(execute, execute);
    pageMutationTails.set(pageId, queued);
    return queued.finally(() => {
      if (pageMutationTails.get(pageId) === queued) {
        pageMutationTails.delete(pageId);
      }
    });
  };

  const renameWorkspace = (workspaceId: string, name: string): Promise<boolean> => {
    const api = activeApi;
    const epoch = subjectEpoch;
    const sendIfCurrent = (event: ShellEvent): void => {
      if (epoch === subjectEpoch) send(event);
    };

    const execute = async (): Promise<boolean> => {
      const mutationId = nextSeq();
      sendIfCurrent({ type: 'mutation/started', mutationId, workspaceId });
      try {
        if (api.renameWorkspace === undefined) {
          throw new Error('Workspace rename is not supported');
        }
        const workspace = await api.renameWorkspace(workspaceId, name);
        sendIfCurrent({ type: 'workspace-rename/succeeded', mutationId, workspace });
        return true;
      } catch (error) {
        sendIfCurrent({
          type: 'mutation/failed',
          mutationId,
          workspaceId,
          message: formatRequestError(error),
        });
        return false;
      }
    };

    const previous = workspaceRenameTails.get(workspaceId);
    const queued = previous === undefined ? execute() : previous.then(execute, execute);
    workspaceRenameTails.set(workspaceId, queued);
    return queued.finally(() => {
      if (workspaceRenameTails.get(workspaceId) === queued) {
        workspaceRenameTails.delete(workspaceId);
      }
    });
  };

  return {
    getState,
    subscribe,
    send,
    loadWorkspaces,
    selectWorkspace: (workspaceId) => loadPagesFor(workspaceId),
    refreshPages,
    createWorkspace: async (input) => {
      const mutationId = nextSeq();
      send({ type: 'mutation/started', mutationId, workspaceId: null });
      const api = activeApi;
      try {
        const workspace = await api.createWorkspace(input);
        const opens = opensCreatedItem(getState(), mutationId);
        send({ type: 'workspace-create/succeeded', mutationId, workspace });
        if (!getState().workspaces.some((w) => w.id === workspace.id)) return false;
        if (opens) await loadPagesFor(workspace.id);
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
    renameWorkspace,
    createPage: (input) =>
      runPageMutation('create', null, (api, workspaceId) =>
        api.createPage(workspaceId, { title: input.title, parentId: input.parentId }),
      ),
    renamePage: (pageId, title) =>
      runPageMutation('rename', pageId, (api) => api.renamePage(pageId, title)),
    movePage: (pageId, parentId) =>
      runPageMutation('move', pageId, (api) => api.movePage(pageId, parentId)),
    deletePage,
    endPageAccess: async ({ workspaceId, pageId, subject }) => {
      send({ type: 'page/access-ended', workspaceId, pageId, subject });
      await refreshPages({ workspaceId, subject });
    },
    changeSubject: async (nextSubject) => {
      if (!isValidStubSubject(nextSubject)) return;
      activeApi = options.createApi(nextSubject);
      subjectEpoch += 1;
      send({ type: 'subject/changed', subject: nextSubject, requestId: nextSeq() });
      await loadWorkspaces();
    },
  };
}
