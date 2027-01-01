import { formatRequestError } from './api.js';
import type { ContentSaveTarget } from './content-save-outbox.js';
import { databaseChanges } from './database-changes.js';
import type { Outcome, PagesScope, ShellContext } from './shell-context.js';
import { titleDraftKey, titleDrafts } from './title-drafts.js';
import { trashErrorMessage } from './trash-messages.js';
import { collectDescendantIds } from './tree-model.js';
import type { PageDto, TrashedPageDto } from './types.js';

export interface RestoreOptions {
  /** Refuse, with `movesToRoot`, a restore that would bring the page back at the top level. */
  readonly onlyInPlace?: boolean;
}

export type RestoreOutcome =
  | { readonly ok: true; readonly value: PageDto }
  | { readonly ok: false; readonly message: string; readonly movesToRoot?: boolean };

export interface TrashCommands {
  /** Moves the page and everything inside it. A refusal is shown by the shell. */
  trashPage(pageId: string): Promise<boolean>;
  restorePage(pageId: string, options?: RestoreOptions): Promise<RestoreOutcome>;
  deletePagePermanently(pageId: string): Promise<Outcome<null>>;
  listTrash(): Promise<Outcome<readonly TrashedPageDto[]>>;
}

export interface TrashOptions {
  /** Runs before a page and the pages inside it go to the trash, to store unsent text. */
  readonly beforePageTrashed?: (targets: readonly ContentSaveTarget[]) => Promise<void>;
  /** Runs once a page is gone for good, so that nothing of it is sent any more. */
  readonly onPageDeleted?: (target: ContentSaveTarget) => void;
}

const UNSUPPORTED = 'This server cannot do that.';

export function createTrashCommands(
  context: ShellContext,
  options: TrashOptions,
  refreshPages: (scope: PagesScope) => Promise<void>,
): TrashCommands {
  const scopeNow = (): PagesScope | null => {
    const { selectedWorkspaceId: workspaceId, subject } = context.getState();
    return workspaceId === null ? null : { workspaceId, subject };
  };

  return {
    trashPage: (pageId) => {
      const scope = scopeNow();
      if (scope === null) return Promise.resolve(false);
      const { workspaceId, subject } = scope;
      const api = context.api();
      const send = context.currentSender();
      return context.enqueue(workspaceId, async () => {
        const mutationId = context.nextSeq();
        send({ type: 'mutation/started', mutationId, workspaceId });
        const inside = [pageId, ...collectDescendantIds(context.getState().pages, pageId)];
        try {
          if (api.trashPage === undefined) throw new Error(UNSUPPORTED);
          await options.beforePageTrashed?.(
            inside.map((id) => ({ workspaceId, subject, pageId: id })),
          );
          await api.trashPage(pageId);
          send({ type: 'page/trashed', mutationId, workspaceId, pageId });
          return true;
        } catch (error) {
          const message = trashErrorMessage('trash', error);
          send({ type: 'mutation/failed', mutationId, workspaceId, message });
          return false;
        }
      });
    },
    restorePage: async (pageId, { onlyInPlace = false } = {}) => {
      const scope = scopeNow();
      const api = context.api();
      if (scope === null || api.restorePage === undefined) {
        return { ok: false, message: UNSUPPORTED };
      }
      const restore = api.restorePage.bind(api);
      const list = api.listTrash?.bind(api);
      // One step, so that no other change can come between the check and the restore.
      const outcome = await context.enqueue<RestoreOutcome>(scope.workspaceId, async () => {
        try {
          if (onlyInPlace) {
            // Without the list it is unknown whether the page would come back somewhere else.
            if (list === undefined) throw new Error(UNSUPPORTED);
            const entries = await list(scope.workspaceId);
            if (entries.some((entry) => entry.id === pageId && entry.restoresToRoot)) {
              const message = 'The page was not restored. It would move to the top level.';
              return { ok: false, message, movesToRoot: true };
            }
          }
          return { ok: true, value: await restore(pageId) };
        } catch (error) {
          return { ok: false, message: trashErrorMessage('restore', error) };
        }
      });
      if (outcome.ok) {
        await refreshPages(scope);
        // While the page was in the trash, the databases inside it were listed at the top level.
        databaseChanges.requestListRefresh(scope);
      }
      return outcome;
    },
    deletePagePermanently: async (pageId) => {
      const scope = scopeNow();
      const api = context.api();
      if (scope === null || api.deletePagePermanently === undefined) {
        return { ok: false, message: UNSUPPORTED };
      }
      const remove = api.deletePagePermanently.bind(api);
      return context.enqueue<Outcome<null>>(scope.workspaceId, async () => {
        try {
          await remove(pageId);
        } catch (error) {
          return { ok: false, message: trashErrorMessage('delete', error) };
        }
        // Only this page: what was inside it when it was trashed may have been moved out since.
        options.onPageDeleted?.({ ...scope, pageId });
        titleDrafts.discard(titleDraftKey({ ...scope, pageId }));
        return { ok: true, value: null };
      });
    },
    listTrash: () => {
      const scope = scopeNow();
      const api = context.api();
      if (scope === null || api.listTrash === undefined) {
        return Promise.resolve({ ok: false, message: UNSUPPORTED });
      }
      const list = api.listTrash.bind(api);
      return context.enqueue<Outcome<readonly TrashedPageDto[]>>(scope.workspaceId, async () => {
        try {
          return { ok: true, value: await list(scope.workspaceId) };
        } catch (error) {
          return { ok: false, message: formatRequestError(error) };
        }
      });
    },
  };
}
