import {
  collectDescendantIds,
  reduceTreeKey,
  toggleExpanded,
  upsertPage,
  withExpanded,
} from './tree-model.js';
import type { PlacedDatabase } from './tree-model.js';
import type { PageDto, WorkspaceDto } from './types.js';

export interface ShellState {
  readonly subject: string;
  readonly workspacesStatus: 'loading' | 'ready' | 'error';
  readonly workspaces: readonly WorkspaceDto[];
  readonly workspacesError: string | null;
  readonly selectedWorkspaceId: string | null;
  readonly pagesStatus: 'idle' | 'loading' | 'ready' | 'error';
  readonly pages: readonly PageDto[];
  readonly pagesError: string | null;
  readonly expandedIds: readonly string[];
  /** A page, or the data source ID of a database that is shown inside a page. */
  readonly focusedId: string | null;
  readonly selectedId: string | null;
  readonly createDraftTitle: string;
  readonly createParentId: string | null;
  readonly renameDraft: string;
  readonly mutationStatus: 'idle' | 'pending';
  readonly mutationError: string | null;
  readonly workspacesRequestId: number;
  readonly pagesRequestId: number;
  readonly activeMutationId: number | null;
  readonly keepOpenPage: boolean;
  /** Counts pages closed because access ended. Views that may show such a page restart with it. */
  readonly accessEndings: number;
  readonly accessEndedNotice: boolean;
  /** Order of the favorites. The rows themselves come from `pages`, so they never go stale alone. */
  readonly favoriteIds: readonly string[];
  readonly favoritesError: string | null;
}

export function createInitialShellState(subject: string): ShellState {
  return {
    subject,
    workspacesStatus: 'loading',
    workspaces: [],
    workspacesError: null,
    selectedWorkspaceId: null,
    pagesStatus: 'idle',
    pages: [],
    pagesError: null,
    expandedIds: [],
    focusedId: null,
    selectedId: null,
    createDraftTitle: '',
    createParentId: null,
    renameDraft: '',
    mutationStatus: 'idle',
    mutationError: null,
    workspacesRequestId: 0,
    pagesRequestId: 0,
    activeMutationId: null,
    keepOpenPage: false,
    accessEndings: 0,
    accessEndedNotice: false,
    favoriteIds: [],
    favoritesError: null,
  };
}

export type ShellEvent =
  | { readonly type: 'workspaces/loading'; readonly requestId: number }
  | {
      readonly type: 'workspaces/load-succeeded';
      readonly requestId: number;
      readonly workspaces: readonly WorkspaceDto[];
    }
  | {
      readonly type: 'workspaces/load-failed';
      readonly requestId: number;
      readonly message: string;
    }
  | {
      readonly type: 'workspace/selected';
      readonly workspaceId: string | null;
      readonly requestId: number;
    }
  | {
      readonly type: 'pages/refresh-started';
      readonly workspaceId: string;
      readonly subject: string;
      readonly requestId: number;
    }
  | {
      readonly type: 'pages/load-succeeded';
      readonly workspaceId: string;
      readonly requestId: number;
      readonly pages: readonly PageDto[];
    }
  | {
      readonly type: 'pages/load-failed';
      readonly workspaceId: string;
      readonly requestId: number;
      readonly message: string;
    }
  | { readonly type: 'node/toggled'; readonly pageId: string }
  | { readonly type: 'node/focused'; readonly pageId: string }
  | { readonly type: 'node/selected'; readonly pageId: string }
  | { readonly type: 'database/focused'; readonly dataSourceId: string }
  | {
      readonly type: 'tree/key';
      readonly key: string;
      /** The databases in the tree, which this state does not keep. */
      readonly databases?: readonly PlacedDatabase[];
    }
  | { readonly type: 'create/title-changed'; readonly title: string }
  | { readonly type: 'create/parent-changed'; readonly parentId: string | null }
  | { readonly type: 'rename/draft-changed'; readonly title: string }
  | { readonly type: 'page/edited'; readonly pageId: string }
  | { readonly type: 'subject/changed'; readonly subject: string; readonly requestId: number }
  | {
      readonly type: 'mutation/started';
      readonly mutationId: number;
      readonly workspaceId: string | null;
    }
  | {
      readonly type: 'mutation/succeeded';
      readonly mutationId: number;
      readonly workspaceId: string;
      readonly kind: 'create' | 'rename' | 'move';
      readonly page: PageDto;
      /** `false` keeps the open page open, for a page created from a mention. */
      readonly opens?: boolean;
    }
  | {
      readonly type: 'page/trashed';
      readonly mutationId: number;
      readonly workspaceId: string;
      readonly pageId: string;
    }
  | {
      readonly type: 'page/updated';
      readonly workspaceId: string;
      readonly subject: string;
      readonly page: PageDto;
    }
  | {
      readonly type: 'favorites/loaded';
      readonly workspaceId: string;
      readonly subject: string;
      readonly pageIds: readonly string[];
    }
  | {
      readonly type: 'favorites/failed';
      readonly workspaceId: string;
      readonly subject: string;
      readonly message: string;
    }
  | {
      readonly type: 'action/failed';
      readonly workspaceId: string;
      readonly subject: string;
      readonly message: string;
    }
  | {
      readonly type: 'page/access-ended';
      readonly workspaceId: string;
      readonly subject: string;
      readonly pageId: string;
    }
  | {
      readonly type: 'mutation/failed';
      readonly mutationId: number;
      readonly workspaceId: string | null;
      readonly message: string;
    }
  | {
      readonly type: 'workspace-create/succeeded';
      readonly mutationId: number;
      readonly workspace: WorkspaceDto;
    }
  | {
      readonly type: 'workspace-rename/succeeded';
      readonly mutationId: number;
      readonly workspace: WorkspaceDto;
    };

function resetTreeSelection(): Partial<ShellState> {
  return {
    expandedIds: [],
    focusedId: null,
    selectedId: null,
    createDraftTitle: '',
    createParentId: null,
    renameDraft: '',
    mutationError: null,
    accessEndedNotice: false,
    favoriteIds: [],
    favoritesError: null,
  };
}

function withUserChoice(state: ShellState): ShellState {
  return state.mutationStatus === 'pending' && !state.keepOpenPage
    ? { ...state, keepOpenPage: true }
    : state;
}

export function opensCreatedItem(state: ShellState, mutationId: number): boolean {
  return state.activeMutationId === mutationId && !state.keepOpenPage;
}

function upsertWorkspace(
  workspaces: readonly WorkspaceDto[],
  workspace: WorkspaceDto,
): readonly WorkspaceDto[] {
  const next = workspaces.some((item) => item.id === workspace.id)
    ? workspaces.map((item) => (item.id === workspace.id ? workspace : item))
    : [...workspaces, workspace];
  return next
    .slice()
    .sort((a, b) =>
      a.createdAt < b.createdAt
        ? -1
        : a.createdAt > b.createdAt
          ? 1
          : a.id < b.id
            ? -1
            : a.id > b.id
              ? 1
              : 0,
    );
}

/** An answer for another workspace or user changes nothing. */
function isCurrent(
  state: ShellState,
  event: { readonly workspaceId: string; readonly subject: string },
): boolean {
  return event.workspaceId === state.selectedWorkspaceId && event.subject === state.subject;
}

export function transition(state: ShellState, event: ShellEvent): ShellState {
  switch (event.type) {
    case 'workspaces/loading':
      return {
        ...state,
        ...resetTreeSelection(),
        workspacesStatus: 'loading',
        workspaces: [],
        workspacesError: null,
        selectedWorkspaceId: null,
        pages: [],
        pagesStatus: 'idle',
        pagesError: null,
        workspacesRequestId: event.requestId,
      };
    case 'workspaces/load-succeeded':
      if (event.requestId !== state.workspacesRequestId) return state;
      return {
        ...state,
        workspaces: event.workspaces,
        workspacesStatus: 'ready',
        workspacesError: null,
      };
    case 'workspaces/load-failed':
      if (event.requestId !== state.workspacesRequestId) return state;
      return {
        ...state,
        workspacesStatus: 'error',
        workspacesError: event.message,
        workspaces: [],
        selectedWorkspaceId: null,
        pages: [],
        pagesStatus: 'idle',
      };
    case 'workspace/selected':
      return {
        ...(state.selectedWorkspaceId === null ? state : withUserChoice(state)),
        ...resetTreeSelection(),
        selectedWorkspaceId: event.workspaceId,
        pages: [],
        pagesStatus: event.workspaceId === null ? 'idle' : 'loading',
        pagesError: null,
        pagesRequestId: event.requestId,
      };
    case 'pages/refresh-started':
      if (event.workspaceId !== state.selectedWorkspaceId || event.subject !== state.subject) {
        return state;
      }
      return {
        ...state,
        pagesStatus: state.pagesStatus === 'ready' ? 'ready' : 'loading',
        pagesError: null,
        pagesRequestId: event.requestId,
      };
    case 'pages/load-succeeded':
      if (
        event.workspaceId !== state.selectedWorkspaceId ||
        event.requestId !== state.pagesRequestId
      ) {
        return state;
      }
      return {
        ...state,
        pages: event.pages,
        pagesStatus: 'ready',
        pagesError: null,
        createParentId:
          state.createParentId !== null &&
          event.pages.some((page) => page.id === state.createParentId)
            ? state.createParentId
            : null,
      };
    case 'pages/load-failed':
      if (
        event.workspaceId !== state.selectedWorkspaceId ||
        event.requestId !== state.pagesRequestId
      ) {
        return state;
      }
      return { ...state, pagesStatus: 'error', pagesError: event.message };
    case 'node/toggled':
      if (!state.pages.some((page) => page.id === event.pageId)) return state;
      return {
        ...state,
        expandedIds: toggleExpanded(state.expandedIds, event.pageId),
        focusedId: event.pageId,
      };
    case 'node/focused':
      if (
        state.focusedId === event.pageId ||
        !state.pages.some((page) => page.id === event.pageId)
      ) {
        return state;
      }
      return { ...state, focusedId: event.pageId };
    case 'database/focused':
      return state.focusedId === event.dataSourceId
        ? state
        : { ...state, focusedId: event.dataSourceId };
    case 'node/selected': {
      const page = state.pages.find((item) => item.id === event.pageId);
      if (!page) return state;
      return {
        ...(page.id === state.selectedId ? state : withUserChoice(state)),
        selectedId: page.id,
        focusedId: page.id,
        renameDraft: page.title,
        mutationError: null,
        accessEndedNotice: false,
      };
    }
    case 'tree/key': {
      const result = reduceTreeKey(
        state.pages,
        state.expandedIds,
        state.focusedId,
        state.selectedId,
        event.key,
        event.databases,
      );
      if (!result.handled) return state;
      if (
        result.expandedIds === state.expandedIds &&
        result.focusedId === state.focusedId &&
        result.selectedId === state.selectedId
      ) {
        return state;
      }
      const selectedPage =
        result.selectedId !== state.selectedId
          ? state.pages.find((page) => page.id === result.selectedId)
          : undefined;
      return {
        ...(result.selectedId === state.selectedId ? state : withUserChoice(state)),
        expandedIds: result.expandedIds,
        focusedId: result.focusedId,
        selectedId: result.selectedId,
        ...(selectedPage !== undefined
          ? { renameDraft: selectedPage.title, accessEndedNotice: false }
          : {}),
      };
    }
    case 'create/title-changed':
      return { ...state, createDraftTitle: event.title };
    case 'create/parent-changed':
      return { ...state, createParentId: event.parentId };
    case 'rename/draft-changed':
      return { ...withUserChoice(state), renameDraft: event.title };
    case 'page/edited':
      return event.pageId === state.selectedId ? withUserChoice(state) : state;
    case 'subject/changed':
      return {
        ...createInitialShellState(event.subject),
        workspacesStatus: 'loading',
        workspacesRequestId: event.requestId,
        pagesRequestId: event.requestId,
      };
    case 'mutation/started':
      return {
        ...state,
        mutationStatus: 'pending',
        activeMutationId: event.mutationId,
        mutationError: null,
        keepOpenPage: false,
      };
    case 'mutation/succeeded': {
      if (event.mutationId !== state.activeMutationId) return state;
      const settled: ShellState = {
        ...state,
        mutationStatus: 'idle',
        activeMutationId: null,
        mutationError: null,
      };
      if (event.workspaceId !== state.selectedWorkspaceId) return settled;
      const isListed = state.pages.some((page) => page.id === event.page.id);
      // The page may have been closed because access ended, so its title must not come back, not even
      // after the list failed to load. The new array makes a list that is still loading, and that may
      // be older than this change, load again.
      if (event.kind !== 'create' && !isListed) return { ...settled, pages: [...state.pages] };
      const next: ShellState = {
        ...settled,
        pages: upsertPage(state.pages, event.page),
        pagesStatus: 'ready',
        pagesError: null,
      };
      if (event.kind === 'create') {
        const created: ShellState = {
          ...next,
          ...(event.opens === false ? {} : { createDraftTitle: '' }),
          expandedIds:
            event.page.parentId !== null
              ? withExpanded(next.expandedIds, event.page.parentId)
              : next.expandedIds,
        };
        if (event.opens === false || !opensCreatedItem(state, event.mutationId)) return created;
        return {
          ...created,
          selectedId: event.page.id,
          focusedId: event.page.id,
          renameDraft: event.page.title,
          accessEndedNotice: false,
        };
      }
      if (event.kind === 'rename') {
        return {
          ...next,
          renameDraft: next.selectedId === event.page.id ? event.page.title : next.renameDraft,
        };
      }
      return {
        ...next,
        expandedIds:
          event.page.parentId !== null
            ? withExpanded(next.expandedIds, event.page.parentId)
            : next.expandedIds,
      };
    }
    case 'page/trashed': {
      if (event.mutationId !== state.activeMutationId) return state;
      const settled: ShellState = {
        ...state,
        mutationStatus: 'idle',
        activeMutationId: null,
        mutationError: null,
      };
      if (event.workspaceId !== state.selectedWorkspaceId) return settled;
      // Everything inside goes to the trash with the page.
      const gone = new Set([event.pageId, ...collectDescendantIds(state.pages, event.pageId)]);
      const keep = (id: string | null): string | null => (id !== null && gone.has(id) ? null : id);
      const wasSelected = state.selectedId !== null && gone.has(state.selectedId);
      // The database panel may still show a row that went along, so it starts again then.
      const hidesRows = state.pages.some(
        (page) => gone.has(page.id) && page.kind === 'database_row',
      );
      return {
        ...settled,
        pages: state.pages.filter((page) => !gone.has(page.id)),
        expandedIds: state.expandedIds.filter((id) => !gone.has(id)),
        selectedId: keep(state.selectedId),
        focusedId: keep(state.focusedId),
        createParentId: keep(state.createParentId),
        renameDraft: wasSelected ? '' : state.renameDraft,
        accessEndings: state.accessEndings + (hidesRows ? 1 : 0),
        // An access check can see the trash before this event arrives.
        accessEndedNotice: false,
      };
    }
    case 'page/updated':
      if (!isCurrent(state, event) || !state.pages.some((page) => page.id === event.page.id)) {
        return state;
      }
      return { ...state, pages: upsertPage(state.pages, event.page) };
    case 'favorites/loaded':
      if (!isCurrent(state, event)) return state;
      return { ...state, favoriteIds: event.pageIds, favoritesError: null };
    case 'favorites/failed':
      return isCurrent(state, event) ? { ...state, favoritesError: event.message } : state;
    case 'action/failed':
      return isCurrent(state, event) ? { ...state, mutationError: event.message } : state;
    case 'page/access-ended': {
      if (event.workspaceId !== state.selectedWorkspaceId || event.subject !== state.subject) {
        return state;
      }
      // Child pages usually lose access too. The reloaded list brings back those that did not.
      const gone = new Set([event.pageId, ...collectDescendantIds(state.pages, event.pageId)]);
      const keep = (id: string | null): string | null => (id !== null && gone.has(id) ? null : id);
      const wasSelected = state.selectedId !== null && gone.has(state.selectedId);
      return {
        ...state,
        pages: state.pages.filter((page) => !gone.has(page.id)),
        expandedIds: state.expandedIds.filter((id) => !gone.has(id)),
        selectedId: keep(state.selectedId),
        focusedId: keep(state.focusedId),
        createParentId: keep(state.createParentId),
        renameDraft: wasSelected ? '' : state.renameDraft,
        accessEndings: state.accessEndings + 1,
        accessEndedNotice: true,
      };
    }
    case 'mutation/failed': {
      if (event.mutationId !== state.activeMutationId) return state;
      const showError =
        event.workspaceId === null || event.workspaceId === state.selectedWorkspaceId;
      return {
        ...state,
        mutationStatus: 'idle',
        activeMutationId: null,
        mutationError: showError ? event.message : null,
      };
    }
    case 'workspace-create/succeeded':
      if (event.mutationId !== state.activeMutationId) return state;
      return {
        ...state,
        workspaces: upsertWorkspace(state.workspaces, event.workspace),
        mutationStatus: 'idle',
        activeMutationId: null,
        mutationError: null,
      };
    case 'workspace-rename/succeeded': {
      const renamed = state.workspaces.some((item) => item.id === event.workspace.id)
        ? {
            ...state,
            workspaces: state.workspaces.map((item) =>
              item.id === event.workspace.id ? event.workspace : item,
            ),
          }
        : state;
      if (event.mutationId !== state.activeMutationId) return renamed;
      return {
        ...renamed,
        mutationStatus: 'idle',
        activeMutationId: null,
        mutationError: null,
      };
    }
  }
}
