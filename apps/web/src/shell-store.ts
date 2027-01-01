import { formatRequestError, isAccessDenied, isValidStubSubject } from './api.js';
import type { WorkspacePageApi } from './api.js';
import type { ContentSaveTarget } from './content-save-outbox.js';
import type { Outcome, PagesScope, ShellContext } from './shell-context.js';
import { createFavoriteCommands } from './shell-favorites.js';
import type { FavoriteCommands } from './shell-favorites.js';
import { createInitialShellState, opensCreatedItem, transition } from './shell-state.js';
import type { ShellEvent, ShellState } from './shell-state.js';
import { createTrashCommands } from './shell-trash.js';
import type { TrashCommands, TrashOptions } from './shell-trash.js';
import type { TitleRenameResult } from './title-drafts.js';
import type { PageAppearance, PageDto } from './types.js';

export type { PagesScope } from './shell-context.js';

export interface ShellStore extends TrashCommands, Omit<FavoriteCommands, 'loadFavorites'> {
  getState(): ShellState;
  subscribe(listener: () => void): () => void;
  send(event: ShellEvent): void;
  loadWorkspaces(): Promise<void>;
  selectWorkspace(workspaceId: string | null): Promise<void>;
  refreshPages(scope: PagesScope): Promise<void>;
  createWorkspace(input: { readonly name: string; readonly slug: string }): Promise<boolean>;
  renameWorkspace(workspaceId: string, name: string): Promise<boolean>;
  /** Resolves with the ID of the new page if it was opened, otherwise with `null`. */
  createPage(input: {
    readonly title: string;
    readonly parentId: string | null;
  }): Promise<string | null>;
  /** Creates a child page without opening it, and resolves with the new page. */
  createChildPage(input: {
    readonly title: string;
    readonly parentId: string;
  }): Promise<PageDto | null>;
  /** Resolves with `false` if the change was refused or could not be sent. */
  renamePage(pageId: string, title: string, base?: string): Promise<TitleRenameResult>;
  movePage(pageId: string, parentId: string | null): Promise<void>;
  /** Sets or removes the icon or cover. */
  updateAppearance(pageId: string, appearance: PageAppearance): Promise<Outcome<PageDto>>;
  /** Closes a page that this user may no longer read, and reloads the page list. */
  endPageAccess(target: ContentSaveTarget): Promise<void>;
  changeSubject(nextSubject: string): Promise<void>;
}

export interface ShellStoreOptions extends TrashOptions {
  readonly createApi: (subject: string) => WorkspacePageApi;
  readonly subject?: string;
}

export function createShellStore(options: ShellStoreOptions): ShellStore {
  let state = createInitialShellState(options.subject ?? 'alice');
  let activeApi = options.createApi(state.subject);
  let seq = 0;
  let subjectEpoch = 0;
  const listeners = new Set<() => void>();
  const pageMutationTails = new Map<string, Promise<unknown>>();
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
    if (workspaceId === null) return;
    const { subject } = getState();
    await Promise.all([
      fetchPages(workspaceId, requestId),
      favorites.loadFavorites({ workspaceId, subject }),
    ]);
  };

  const refreshPages = async ({ workspaceId, subject }: PagesScope): Promise<void> => {
    const requestId = nextSeq();
    send({ type: 'pages/refresh-started', workspaceId, subject, requestId });
    await Promise.all([
      fetchPages(workspaceId, requestId),
      favorites.loadFavorites({ workspaceId, subject }),
    ]);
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

  /** Events of a request that an earlier user started must not reach the state of the next one. */
  const currentSender = (): ((event: ShellEvent) => void) => {
    const epoch = subjectEpoch;
    return (event) => {
      if (epoch === subjectEpoch) send(event);
    };
  };

  /**
   * One page change at a time per workspace. The state only takes the answer of the newest change, so
   * a title saved just before another action would otherwise stay old on screen.
   */
  const enqueue = <T>(workspaceId: string, execute: () => Promise<T>): Promise<T> => {
    const previous = pageMutationTails.get(workspaceId);
    const queued = previous === undefined ? execute() : previous.then(execute, execute);
    pageMutationTails.set(workspaceId, queued);
    return queued.finally(() => {
      if (pageMutationTails.get(workspaceId) === queued) pageMutationTails.delete(workspaceId);
    });
  };

  const runPageMutation = (
    kind: 'create' | 'rename' | 'move',
    operation: (api: WorkspacePageApi, workspaceId: string) => Promise<PageDto>,
    opens?: boolean,
  ): Promise<PageDto | null> => {
    const workspaceId = getState().selectedWorkspaceId;
    if (workspaceId === null) return Promise.resolve(null);
    const api = activeApi;
    const sendIfCurrent = currentSender();

    return enqueue(workspaceId, async () => {
      const mutationId = nextSeq();
      sendIfCurrent({ type: 'mutation/started', mutationId, workspaceId });
      try {
        const page = await operation(api, workspaceId);
        sendIfCurrent({
          type: 'mutation/succeeded',
          mutationId,
          workspaceId,
          kind,
          page,
          ...(opens === false ? { opens: false } : {}),
        });
        return page;
      } catch (error) {
        sendIfCurrent({
          type: 'mutation/failed',
          mutationId,
          workspaceId,
          message: formatRequestError(error),
        });
        return null;
      }
    });
  };

  const renamePage = async (
    pageId: string,
    title: string,
    base?: string,
  ): Promise<TitleRenameResult> => {
    let storedTitle: string | undefined;
    const page = await runPageMutation('rename', async (api, workspaceId) => {
      if (base !== undefined) {
        const stored = (await api.listPages(workspaceId)).find((item) => item.id === pageId);
        if (stored === undefined) throw new Error('The page is not in the page list.');
        if (stored.title !== base && stored.title !== title) {
          // Nothing is sent, and the page list takes the stored title.
          storedTitle = stored.title;
          return stored;
        }
      }
      return api.renamePage(pageId, title);
    });
    return storedTitle === undefined ? page !== null : { storedTitle };
  };

  const context: ShellContext = {
    getState,
    send,
    api: () => activeApi,
    currentSender,
    enqueue,
    nextSeq,
  };
  const favorites = createFavoriteCommands(context);
  const trash = createTrashCommands(context, options, refreshPages);

  const updateAppearance = (
    pageId: string,
    appearance: PageAppearance,
  ): Promise<Outcome<PageDto>> => {
    const { selectedWorkspaceId: workspaceId, subject } = getState();
    const api = activeApi;
    const sendIfCurrent = currentSender();
    if (workspaceId === null || api.updatePageAppearance === undefined) {
      return Promise.resolve({ ok: false, message: 'This server cannot do that.' });
    }
    const update = api.updatePageAppearance.bind(api);
    return enqueue<Outcome<PageDto>>(workspaceId, async () => {
      try {
        const page = await update(pageId, appearance);
        sendIfCurrent({ type: 'page/updated', workspaceId, subject, page });
        return { ok: true, value: page };
      } catch (error) {
        const message = isAccessDenied(error)
          ? 'You cannot change this page. It needs edit access.'
          : formatRequestError(error);
        return { ok: false, message };
      }
    });
  };

  const renameWorkspace = (workspaceId: string, name: string): Promise<boolean> => {
    const api = activeApi;
    const sendIfCurrent = currentSender();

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
    createPage: async (input) => {
      const page = await runPageMutation('create', (api, workspaceId) =>
        api.createPage(workspaceId, { title: input.title, parentId: input.parentId }),
      );
      return page !== null && getState().selectedId === page.id ? page.id : null;
    },
    createChildPage: (input) =>
      runPageMutation(
        'create',
        (api, workspaceId) =>
          api.createPage(workspaceId, { title: input.title, parentId: input.parentId }),
        false,
      ),
    renamePage,
    movePage: async (pageId, parentId) => {
      await runPageMutation('move', (api) => api.movePage(pageId, parentId));
    },
    updateAppearance,
    ...trash,
    setFavorite: favorites.setFavorite,
    orderFavorites: favorites.orderFavorites,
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
