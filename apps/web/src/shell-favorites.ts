import { formatRequestError } from './api.js';
import type { WorkspacePageApi } from './api.js';
import type { PagesScope, ShellContext } from './shell-context.js';
import type { ShellEvent } from './shell-state.js';

export interface FavoriteCommands {
  loadFavorites(scope: PagesScope): Promise<void>;
  setFavorite(pageId: string, favorite: boolean): Promise<void>;
  /** `pageIds` are the favorites on screen in their new order. */
  orderFavorites(pageIds: readonly string[]): Promise<void>;
}

export function createFavoriteCommands(context: ShellContext): FavoriteCommands {
  /** Changes shown on screen that the server has not answered yet, for each queue. */
  const unanswered = new Map<string, number>();
  /** Queues with a refused change, whose screen may differ from the server. */
  const refused = new Set<string>();

  /** Favorites wait for each other only, never for a slow page change of this or another user. */
  const queueOf = ({ workspaceId, subject }: PagesScope): string =>
    `favorites ${subject} ${workspaceId}`;

  const read = async (
    api: WorkspacePageApi,
    scope: PagesScope,
    send: (event: ShellEvent) => void,
  ): Promise<void> => {
    if (api.listFavorites === undefined) return;
    const key = queueOf(scope);
    try {
      const favorites = await api.listFavorites(scope.workspaceId);
      // A change that still waits is newer than this answer, so it does not replace the screen.
      if (unanswered.has(key)) return;
      refused.delete(key);
      send({ type: 'favorites/loaded', ...scope, pageIds: favorites.map((page) => page.id) });
    } catch (error) {
      send({ type: 'favorites/failed', ...scope, message: formatRequestError(error) });
    }
  };

  /**
   * Shows the change at once and sends it in turn. After a refusal the list is read again, once no
   * change waits any more.
   */
  const change = (
    next: (favoriteIds: readonly string[]) => readonly string[],
    failure: string,
    request: (api: WorkspacePageApi, workspaceId: string) => Promise<unknown>,
  ): Promise<void> => {
    const { selectedWorkspaceId: workspaceId, subject, favoriteIds } = context.getState();
    if (workspaceId === null) return Promise.resolve();
    const scope = { workspaceId, subject };
    const api = context.api();
    const send = context.currentSender();
    const key = queueOf(scope);
    unanswered.set(key, (unanswered.get(key) ?? 0) + 1);
    send({ type: 'favorites/loaded', ...scope, pageIds: next(favoriteIds) });
    return context.enqueue(key, async () => {
      try {
        await request(api, workspaceId);
      } catch (error) {
        send({
          type: 'action/failed',
          ...scope,
          message: `${failure} ${formatRequestError(error)}`,
        });
        refused.add(key);
      }
      const left = (unanswered.get(key) ?? 1) - 1;
      if (left > 0) unanswered.set(key, left);
      else unanswered.delete(key);
      if (left === 0 && refused.has(key)) await read(api, scope, send);
    });
  };

  return {
    loadFavorites: (scope) => {
      const { selectedWorkspaceId, subject } = context.getState();
      const api = context.api();
      if (api.listFavorites === undefined) return Promise.resolve();
      if (scope.workspaceId !== selectedWorkspaceId || scope.subject !== subject) {
        return Promise.resolve();
      }
      const send = context.currentSender();
      return context.enqueue(queueOf(scope), () => read(api, scope, send));
    },
    setFavorite: (pageId, favorite) =>
      change(
        (ids) => {
          if (!favorite) return ids.filter((id) => id !== pageId);
          return ids.includes(pageId) ? ids : [...ids, pageId];
        },
        favorite
          ? 'The page was not added to favorites.'
          : 'The page was not removed from favorites.',
        async (api, workspaceId) => {
          if (favorite) await api.addFavorite?.(workspaceId, pageId);
          else await api.removeFavorite?.(workspaceId, pageId);
        },
      ),
    orderFavorites: (pageIds) =>
      change(
        (ids) => [...pageIds, ...ids.filter((id) => !pageIds.includes(id))],
        'The new order was not saved.',
        async (api, workspaceId) => api.orderFavorites?.(workspaceId, pageIds),
      ),
  };
}
