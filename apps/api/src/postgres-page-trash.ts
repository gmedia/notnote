import { livePageSql, withWorkspaceTransaction } from '@notnote/db-engine';
import { atLeast, chainLevelsWithDatabases, type AccessLevel } from '@notnote/permissions';
import { NotNoteError } from '@notnote/shared';
import type { Pool, PoolClient } from 'pg';
import { databaseAccessLevel, requireDatabaseLevel } from './database-access.js';
import {
  emptyTrashSequence,
  type TrashEmptyStepOutcome,
  type TrashSnapshot,
} from './empty-trash.js';
import { notInTrash, rowPageNotTrashable } from './page-features.js';
import { effectivePageAccess, isParentHidden, requireManagerKept } from './page-grants.js';
import {
  ALL_PAGES_SQL,
  LOCK_WORKSPACE_SQL,
  PAGE_COLUMNS_SQL,
  PAGE_ID_SQL,
  chainGrantsInTx,
  hasMembership,
  loadPageTree,
  loadVisiblePages,
  pageLevelOf,
  parentMapOf,
  toGrantLevels,
  toPageDto,
  trashEntryChainSql,
  trashEntrySql,
  type ChainGrantRow,
  type PageRow,
} from './postgres-page-access.js';
import { isUuid, type TrashedPageDto, type WorkspacePageStore } from './repository.js';
import { collectSubtreeIds } from './tree.js';

export const TRASH_PAGES_SQL = `UPDATE pages SET trash_root_id = $2::uuid, trashed_at = CASE WHEN id = $2::uuid THEN now() END, trashed_by = CASE WHEN id = $2::uuid THEN $4::uuid END WHERE workspace_id = $1 AND id = ANY($3::uuid[]) AND ${livePageSql('pages')}`;
export const RESTORE_PAGES_SQL =
  'UPDATE pages SET trash_root_id = NULL, trashed_at = NULL, trashed_by = NULL WHERE workspace_id = $1 AND trash_root_id = $2';
export const MOVE_TO_ROOT_SQL =
  'UPDATE pages SET parent_id = NULL, updated_at = now() WHERE workspace_id = $1 AND id = $2';
/** Cuts a whole subtree off its ancestors in one statement; the rows inside the subtree stay right. */
export const DETACH_SUBTREE_SQL =
  'DELETE FROM page_ancestors WHERE workspace_id = $1 AND page_id = ANY($2::uuid[]) AND ancestor_id <> ALL($2::uuid[])';
export const PAGE_BY_ID_SQL = `SELECT ${PAGE_COLUMNS_SQL} FROM pages WHERE workspace_id = $1 AND id = $2 AND ${livePageSql('pages')}`;
export const TRASH_ENTRY_CHAIN_SQL = trashEntryChainSql('$2', '$3');
// One statement, so an entry and the access to it come from the same snapshot.
export const LIST_TRASH_SQL = `SELECT t.id, t.title, t.icon, t.parent_id, t.trashed_at, t.trashed_by, u.display_name, (SELECT COALESCE(json_agg(chain), '[]'::json) FROM (${trashEntryChainSql('t.id', '$2')}) chain) AS page_chain, EXISTS (SELECT 1 FROM pages p WHERE p.workspace_id = $1 AND p.id = t.parent_id AND NOT (${livePageSql('p')})) AS restores_to_root FROM pages t LEFT JOIN users u ON u.id = t.trashed_by WHERE t.workspace_id = $1 AND ${trashEntrySql('t')} ORDER BY t.trashed_at DESC, t.id ASC`;
export const SUBTREE_GRANTS_SQL =
  'SELECT p.id AS page_id, g.level, dg.level AS database_level FROM unnest($3::uuid[]) AS p (id) LEFT JOIN grants g ON g.workspace_id = $1 AND g.page_id = p.id AND g.user_id = $2 LEFT JOIN rows r ON r.workspace_id = $1 AND r.page_id = p.id LEFT JOIN data_sources ds ON ds.workspace_id = $1 AND ds.id = r.data_source_id LEFT JOIN grants dg ON dg.workspace_id = $1 AND dg.database_id = ds.database_id AND dg.user_id = $2';
// Edits of a row lock the row before its page. Deleting a page locks them the other way round.
export const LOCK_SUBTREE_ROWS_SQL =
  'SELECT id FROM rows WHERE workspace_id = $1 AND page_id = ANY($2::uuid[]) ORDER BY id FOR UPDATE';
/** One statement, because `pages_parent_fk` refuses a parent that is deleted before its children. */
export const DELETE_SUBTREE_SQL =
  'DELETE FROM pages WHERE workspace_id = $1 AND id = ANY($2::uuid[])';
/** Same subtree deletion, with a second guarantee that only pages in the trash can go; counts entries. */
export const EMPTY_TRASH_DELETE_SUBTREE_SQL =
  'DELETE FROM pages WHERE workspace_id = $1 AND id = ANY($2::uuid[]) AND trash_root_id IS NOT NULL RETURNING (id = trash_root_id) AS entry';

type TrashStore = Required<
  Pick<
    WorkspacePageStore,
    'trashPage' | 'restorePage' | 'deleteTrashedPage' | 'listTrash' | 'emptyTrash'
  >
>;
type Target = readonly [ws: string, pid: string, uid: string];
type TrashRow = Pick<PageRow, 'id' | 'title' | 'icon' | 'parent_id'> & {
  trashed_at: Date | string;
  trashed_by: string | null;
  display_name: string | null;
  page_chain: readonly ChainGrantRow[];
  restores_to_root: boolean;
};
type SubtreeGrantRow = Pick<ChainGrantRow, 'page_id' | 'level' | 'database_level'>;

const notFound = (): NotNoteError => new NotNoteError('page_not_found', 'Page not found');

export function createPostgresPageTrash(
  pool: Pool,
  findWorkspaces: (pageId: string) => Promise<readonly string[]>,
): TrashStore {
  /** Runs `change` under the workspace lock, in the workspace that has the page. */
  async function changePage<T>(
    userId: string,
    pageId: string,
    change: (client: PoolClient, target: Target) => Promise<T>,
  ): Promise<T> {
    if (!isUuid(pageId)) throw new NotNoteError('invalid_page_id', 'Page ID must be a valid UUID');
    const [pid, uid] = [pageId.toLowerCase(), userId.toLowerCase()];
    for (const ws of await findWorkspaces(pid)) {
      const outcome = await withWorkspaceTransaction(pool, ws, async (client) => {
        if (!(await hasMembership(client, ws, uid))) return undefined;
        await client.query(LOCK_WORKSPACE_SQL, [ws]);
        return { value: await change(client, [ws, pid, uid]) };
      });
      if (outcome !== undefined) return outcome.value;
    }
    throw notFound();
  }

  /** For a page outside the trash. A denied page and one in the trash look like a missing one. */
  async function requireLiveManage(client: PoolClient, target: Target): Promise<void> {
    const access = await chainGrantsInTx(client, ...target);
    const level = effectivePageAccess(access.grantsByPageId, access.pageIdChain, target[2]);
    if (access.pageIdChain.length === 0 || level === 'none') throw notFound();
    if (!atLeast(level, 'manage')) throw new NotNoteError('forbidden', 'Forbidden');
  }

  /**
   * For a page that was put in the trash itself. Without `manage` it looks like a missing page. A page
   * hidden inside a trashed one is missing too, but a manager learns when a page is not in the trash.
   */
  async function requireEntryManage(client: PoolClient, target: Target): Promise<void> {
    const chain = await client.query<ChainGrantRow>(TRASH_ENTRY_CHAIN_SQL, [...target]);
    if (chain.rows.length === 0) {
      await requireLiveManage(client, target);
      throw notInTrash();
    }
    if (!atLeast(pageLevelOf(chain.rows, target[2]), 'manage')) throw notFound();
  }

  /**
   * The caller's grants on the pages. A page takes its row along, so this needs `edit` on the database
   * of every row page among them, whatever level the caller has on the pages.
   */
  async function requireRowDatabasesEdit(
    client: PoolClient,
    [ws, , uid]: Target,
    ids: readonly string[],
  ): Promise<readonly SubtreeGrantRow[]> {
    const { rows } = await client.query<SubtreeGrantRow>(SUBTREE_GRANTS_SQL, [ws, uid, ids]);
    for (const row of rows) requireDatabaseLevel(databaseAccessLevel(row.database_level), 'edit');
    return rows;
  }

  /**
   * Deleting for good cannot be undone, so it needs on every page what deleting that page alone needs:
   * `manage`, and `edit` on the database of a row page. `ids` has parents before their children.
   */
  async function requireSubtreeManage(
    client: PoolClient,
    target: Target,
    ids: readonly string[],
    tree: ReadonlyMap<string, string | null>,
  ): Promise<void> {
    const pid = target[1];
    const found = await requireRowDatabasesEdit(client, target, ids);
    const grants = new Map(found.map((row) => [row.page_id.toLowerCase(), row]));
    const levels = new Map<string, AccessLevel>([[pid, 'manage']]);
    for (const id of ids.slice(1)) {
      const row = grants.get(id);
      const inherited = levels.get(tree.get(id) ?? pid);
      if (row === undefined || inherited === undefined) throw new Error('Unexpected subtree order');
      const level = chainLevelsWithDatabases([toGrantLevels(row)], inherited)[0] ?? inherited;
      if (!atLeast(level, 'manage')) throw new NotNoteError('forbidden', 'Forbidden');
      levels.set(id, level);
    }
  }

  return {
    async trashPage(userId, pageId) {
      await changePage(userId, pageId, async (client, target) => {
        const [ws, pid, uid] = target;
        await requireLiveManage(client, target);
        // Pages below that are in the trash already keep their own entry, and are not in this list.
        const { rows } = await client.query<PageRow>(ALL_PAGES_SQL, [ws]);
        if (rows.find((row) => row.id.toLowerCase() === pid)?.kind === 'database_row')
          throw rowPageNotTrashable();
        const ids = collectSubtreeIds(parentMapOf(rows), pid);
        await requireRowDatabasesEdit(client, target, ids);
        await client.query(TRASH_PAGES_SQL, [ws, pid, ids, uid]);
      });
    },

    async restorePage(userId, pageId) {
      return changePage(userId, pageId, async (client, target) => {
        const [ws, pid, uid] = target;
        await requireEntryManage(client, target);
        const tree = await loadPageTree(client, ws);
        const parentId = tree.get(pid) ?? null;
        await client.query(RESTORE_PAGES_SQL, [ws, pid]);
        if (parentId !== null) {
          const parent = await client.query(PAGE_ID_SQL, [ws, parentId]);
          if (parent.rows.length === 0) {
            await client.query(MOVE_TO_ROOT_SQL, [ws, pid]);
            await client.query(DETACH_SUBTREE_SQL, [ws, collectSubtreeIds(tree, pid)]);
          }
        }
        const { grantsByPageId, pageIdChain } = await chainGrantsInTx(client, ...target);
        requireManagerKept(effectivePageAccess(grantsByPageId, pageIdChain, uid));
        const restored = await client.query<PageRow>(PAGE_BY_ID_SQL, [ws, pid]);
        const row = restored.rows[0];
        if (row === undefined) throw new Error('Restored page returned no row');
        const dto = toPageDto(row);
        return isParentHidden(grantsByPageId, pageIdChain, uid) ? { ...dto, parentId: null } : dto;
      });
    },

    async deleteTrashedPage(userId, pageId) {
      await changePage(userId, pageId, async (client, target) => {
        const [ws, pid] = target;
        await requireEntryManage(client, target);
        const tree = await loadPageTree(client, ws);
        const ids = collectSubtreeIds(tree, pid);
        await requireSubtreeManage(client, target, ids, tree);
        await client.query(LOCK_SUBTREE_ROWS_SQL, [ws, ids]);
        await client.query(DELETE_SUBTREE_SQL, [ws, ids]);
      });
    },

    async emptyTrash(userId, workspaceId) {
      if (!isUuid(workspaceId))
        throw new NotNoteError('invalid_workspace_id', 'Workspace ID must be a valid UUID');
      const [ws, uid] = [workspaceId.toLowerCase(), userId.toLowerCase()];
      // The lock keeps the tree the same between the two statements, so entries and parents agree.
      const readTrash = (): Promise<TrashSnapshot> =>
        withWorkspaceTransaction(pool, ws, async (client) => {
          if (!(await hasMembership(client, ws, uid)))
            throw new NotNoteError('workspace_not_found', 'Workspace not found');
          await client.query(LOCK_WORKSPACE_SQL, [ws]);
          const { rows } = await client.query<TrashRow>(LIST_TRASH_SQL, [ws, uid]);
          return {
            entryIds: rows.map((row) => row.id.toLowerCase()),
            deletableIds: rows
              .filter((row) => atLeast(pageLevelOf(row.page_chain, uid), 'manage'))
              .map((row) => row.id.toLowerCase()),
            parentsById: await loadPageTree(client, ws),
          };
        });
      // Each top commits on its own.
      return emptyTrashSequence(readTrash, async (pid): Promise<TrashEmptyStepOutcome> =>
        withWorkspaceTransaction(pool, ws, async (client) => {
          if (!(await hasMembership(client, ws, uid)))
            throw new NotNoteError('workspace_not_found', 'Workspace not found');
          // Same lock order as deleteTrashedPage, moves and grants: workspace, rows, pages.
          await client.query(LOCK_WORKSPACE_SQL, [ws]);
          const chain = await client.query<ChainGrantRow>(TRASH_ENTRY_CHAIN_SQL, [ws, pid, uid]);
          if (chain.rows.length === 0) return { status: 'gone', deletedEntries: 0 };
          if (!atLeast(pageLevelOf(chain.rows, uid), 'manage'))
            return { status: 'skipped', deletedEntries: 0 };
          const tree = await loadPageTree(client, ws);
          const ids = collectSubtreeIds(tree, pid);
          try {
            await requireSubtreeManage(client, [ws, pid, uid], ids, tree);
          } catch (error) {
            if (error instanceof NotNoteError && error.code === 'forbidden')
              return { status: 'skipped', deletedEntries: 0 };
            throw error;
          }
          await client.query(LOCK_SUBTREE_ROWS_SQL, [ws, ids]);
          const removed = await client.query<{ entry: boolean }>(EMPTY_TRASH_DELETE_SUBTREE_SQL, [
            ws,
            ids,
          ]);
          const deletedEntries = removed.rows.filter((row) => row.entry).length;
          return { status: 'deleted', deletedEntries };
        }),
      );
    },

    async listTrash(userId, workspaceId) {
      if (!isUuid(workspaceId))
        throw new NotNoteError('invalid_workspace_id', 'Workspace ID must be a valid UUID');
      const [ws, uid] = [workspaceId.toLowerCase(), userId.toLowerCase()];
      return withWorkspaceTransaction(pool, ws, async (client) => {
        if (!(await hasMembership(client, ws, uid)))
          throw new NotNoteError('workspace_not_found', 'Workspace not found');
        const entries = await client.query<TrashRow>(LIST_TRASH_SQL, [ws, uid]);
        const visible = new Set(
          (await loadVisiblePages(client, [ws, uid])).map((row) => row.id.toLowerCase()),
        );
        return entries.rows
          .filter((row) => atLeast(pageLevelOf(row.page_chain, uid), 'manage'))
          .map((row): TrashedPageDto => {
            const parentId = row.parent_id?.toLowerCase() ?? null;
            const restoresToRoot = row.restores_to_root;
            // The visible pages come from a later statement, in which the parent may be back.
            const named = parentId !== null && !restoresToRoot && visible.has(parentId);
            return {
              id: row.id.toLowerCase(),
              title: row.title,
              icon: row.icon,
              trashedAt: new Date(row.trashed_at).toISOString(),
              trashedBy:
                row.trashed_by === null
                  ? null
                  : { userId: row.trashed_by.toLowerCase(), displayName: row.display_name },
              parentId: named ? parentId : null,
              restoresToRoot,
            };
          });
      });
    },
  };
}
