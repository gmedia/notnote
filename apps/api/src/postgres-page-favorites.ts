import { withWorkspaceTransaction } from '@notnote/db-engine';
import { NotNoteError } from '@notnote/shared';
import type { Pool, PoolClient } from 'pg';
import { parseFavoriteOrderBody, reorderFavorites } from './page-features.js';
import { hasMembership, loadVisiblePages, toPageDto } from './postgres-page-access.js';
import { isUuid, type PageDto, type WorkspacePageStore } from './repository.js';

export const LIST_FAVORITES_SQL =
  'SELECT page_id FROM page_favorites WHERE workspace_id = $1 AND user_id = $2 ORDER BY position ASC, page_id ASC';
export const ADD_FAVORITE_SQL =
  'INSERT INTO page_favorites (workspace_id, user_id, page_id, position) SELECT $1::uuid, $2::uuid, $3::uuid, COALESCE(max(position) + 1, 0) FROM page_favorites WHERE workspace_id = $1::uuid AND user_id = $2::uuid ON CONFLICT (workspace_id, user_id, page_id) DO NOTHING';
export const REMOVE_FAVORITE_SQL =
  'DELETE FROM page_favorites WHERE workspace_id = $1 AND user_id = $2 AND page_id = $3';
export const ORDER_FAVORITES_SQL =
  'UPDATE page_favorites f SET position = (o.n - 1)::int FROM unnest($3::uuid[]) WITH ORDINALITY AS o (page_id, n) WHERE f.workspace_id = $1 AND f.user_id = $2 AND f.page_id = o.page_id';
/**
 * The workspace comes first, as in every other lock order here. Its share lock keeps the tree and the
 * grants as they are, and new favorites would take it anyway. The own membership row then makes the
 * changes of one user run one at a time without stopping anybody else.
 */
export const SHARE_WORKSPACE_FOR_FAVORITES_SQL =
  'SELECT id FROM workspaces WHERE id = $1 FOR KEY SHARE';
export const LOCK_MEMBER_SQL =
  'SELECT 1 FROM memberships WHERE workspace_id = $1 AND user_id = $2 FOR NO KEY UPDATE';

type FavoriteStore = Required<
  Pick<WorkspacePageStore, 'listFavorites' | 'addFavorite' | 'removeFavorite' | 'reorderFavorites'>
>;

export function createPostgresPageFavorites(
  pool: Pool,
  enforcePageGrants: boolean | undefined,
): FavoriteStore {
  async function inWorkspace<T>(
    userId: string,
    workspaceId: string,
    run: (client: PoolClient, ws: string, uid: string) => Promise<T>,
  ): Promise<T> {
    if (!isUuid(workspaceId))
      throw new NotNoteError('invalid_workspace_id', 'Workspace ID must be a valid UUID');
    const [ws, uid] = [workspaceId.toLowerCase(), userId.toLowerCase()];
    return withWorkspaceTransaction(pool, ws, async (client) => {
      if (!(await hasMembership(client, ws, uid)))
        throw new NotNoteError('workspace_not_found', 'Workspace not found');
      return run(client, ws, uid);
    });
  }
  async function lockFavorites(client: PoolClient, ws: string, uid: string): Promise<void> {
    await client.query(SHARE_WORKSPACE_FOR_FAVORITES_SQL, [ws]);
    await client.query(LOCK_MEMBER_SQL, [ws, uid]);
  }
  /** All favorites in order, also hidden ones, and the pages the member may see. */
  async function load(client: PoolClient, ws: string, uid: string) {
    const stored = await client.query<{ page_id: string }>(LIST_FAVORITES_SQL, [ws, uid]);
    const rows = await loadVisiblePages(client, [ws, uid], enforcePageGrants);
    return {
      stored: stored.rows.map((row) => row.page_id.toLowerCase()),
      visible: new Map(rows.map((row) => [row.id.toLowerCase(), toPageDto(row)])),
    };
  }
  const shown = (order: readonly string[], visible: ReadonlyMap<string, PageDto>): PageDto[] =>
    order.flatMap((id) => visible.get(id) ?? []);

  return {
    async listFavorites(userId, workspaceId) {
      return inWorkspace(userId, workspaceId, async (client, ws, uid) => {
        const { stored, visible } = await load(client, ws, uid);
        return shown(stored, visible);
      });
    },
    async addFavorite(userId, workspaceId, pageId) {
      if (!isUuid(pageId))
        throw new NotNoteError('invalid_page_id', 'Page ID must be a valid UUID');
      const pid = pageId.toLowerCase();
      await inWorkspace(userId, workspaceId, async (client, ws, uid) => {
        await lockFavorites(client, ws, uid);
        const rows = await loadVisiblePages(client, [ws, uid], enforcePageGrants);
        if (!rows.some((row) => row.id.toLowerCase() === pid))
          throw new NotNoteError('page_not_found', 'Page not found');
        await client.query(ADD_FAVORITE_SQL, [ws, uid, pid]);
      });
    },
    async removeFavorite(userId, workspaceId, pageId) {
      if (!isUuid(pageId))
        throw new NotNoteError('invalid_page_id', 'Page ID must be a valid UUID');
      await inWorkspace(userId, workspaceId, async (client, ws, uid) => {
        // Says nothing about the page: a hidden, an unknown and a removed one all give the same.
        await client.query(REMOVE_FAVORITE_SQL, [ws, uid, pageId.toLowerCase()]);
      });
    },
    async reorderFavorites(userId, workspaceId, body) {
      const wanted = parseFavoriteOrderBody(body);
      return inWorkspace(userId, workspaceId, async (client, ws, uid) => {
        await lockFavorites(client, ws, uid);
        const { stored, visible } = await load(client, ws, uid);
        const order = reorderFavorites(stored, new Set(visible.keys()), wanted);
        await client.query(ORDER_FAVORITES_SQL, [ws, uid, order]);
        return shown(order, visible);
      });
    },
  };
}
