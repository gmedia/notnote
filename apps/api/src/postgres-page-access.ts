import { databaseGrantLevelSql, livePageSql, pageGrantLevelSql } from '@notnote/db-engine';
import { atLeast, chainLevelsWithDatabases, type AccessLevel } from '@notnote/permissions';
import { NotNoteError } from '@notnote/shared';
import type { PoolClient } from 'pg';
import { effectivePageAccess, isAccessLevel, visiblePageIds } from './page-grants.js';
import type { PageDto, PageKind } from './repository.js';

/*
 * The page reads that the stores share. All of them keep the trash out with `livePageSql`, except
 * `PAGE_TREE_SQL`, which keeps the closure of the tree right, and the chain of a trash entry.
 */

export const MEMBERSHIP_SQL = 'SELECT 1 FROM memberships WHERE workspace_id = $1 AND user_id = $2';
export const LOCK_WORKSPACE_SQL = 'SELECT id FROM workspaces WHERE id = $1 FOR UPDATE';
export const PAGE_COLUMNS_SQL = 'id, title, parent_id, kind, icon, cover';
export const ALL_PAGES_SQL = `SELECT ${PAGE_COLUMNS_SQL} FROM pages WHERE workspace_id = $1 AND ${livePageSql('pages')} ORDER BY created_at ASC, id ASC`;
export const PAGE_ID_SQL = `SELECT id FROM pages WHERE workspace_id = $1 AND id = $2 AND ${livePageSql('pages')}`;
/** Every page with its parent, also in the trash: only for the closure of a subtree, never to show. */
export const PAGE_TREE_SQL = 'SELECT id, parent_id FROM pages WHERE workspace_id = $1';
/** A page that was put in the trash itself, not a page that is hidden inside one. */
export const trashEntrySql = (alias: string): string => `${alias}.trash_root_id = ${alias}.id`;
const chainSql = (page: string, user: string, start: string, level: string): string =>
  `WITH RECURSIVE page_chain AS (SELECT id, parent_id, trash_root_id, 0 AS depth FROM pages WHERE workspace_id = $1 AND id = ${page}${start} UNION ALL SELECT p.id, p.parent_id, p.trash_root_id, pc.depth + 1 FROM pages p INNER JOIN page_chain pc ON p.id = pc.parent_id WHERE p.workspace_id = $1) SELECT pc.id AS page_id, pc.depth, ${level} AS level, ${databaseGrantLevelSql('$1', 'ds.database_id', user)} AS database_level FROM page_chain pc LEFT JOIN rows r ON r.workspace_id = $1 AND r.page_id = pc.id LEFT JOIN data_sources ds ON ds.workspace_id = $1 AND ds.id = r.data_source_id ORDER BY pc.depth ASC`;
/**
 * The page and its ancestors with the grants of one user. A page in the trash has the level `none`,
 * whatever grants it has, so every check that knows denied pages also refuses it.
 * `database_level` is the caller's grant on the database of a row page; see chainLevelsWithDatabases.
 */
export const chainGrantsSql = (page: string, user: string): string =>
  chainSql(
    page,
    user,
    '',
    `CASE WHEN ${livePageSql('pc')} THEN ${pageGrantLevelSql('$1', 'pc.id', user)} ELSE 'none' END`,
  );
/** The same with the real grants, for a trash entry only. Any other page gives no rows. */
export const trashEntryChainSql = (page: string, user: string): string =>
  chainSql(page, user, ` AND ${trashEntrySql('pages')}`, pageGrantLevelSql('$1', 'pc.id', user));
export const CHAIN_GRANTS_CTE_SQL = chainGrantsSql('$2', '$3');
const LEVEL_RANK_SQL =
  "CASE g.level WHEN 'manage' THEN 4 WHEN 'edit' THEN 3 WHEN 'comment' THEN 2 WHEN 'read' THEN 1 ELSE 0 END";
const SUBJECT_GRANTS_FILTER_SQL =
  'g.workspace_id = $1 AND (g.user_id = $2 OR g.group_id IN (SELECT gm.group_id FROM group_members gm WHERE gm.workspace_id = $1 AND gm.user_id = $2))';
const MERGED_LEVEL_SQL = `COALESCE(max(g.level) FILTER (WHERE g.user_id = $2), (array_agg(g.level ORDER BY ${LEVEL_RANK_SQL} DESC) FILTER (WHERE g.group_id IS NOT NULL))[1])`;
export const WORKSPACE_USER_GRANTS_SQL = `WITH page_levels AS (SELECT g.page_id, ${MERGED_LEVEL_SQL} AS level FROM grants g WHERE ${SUBJECT_GRANTS_FILTER_SQL} AND g.page_id IS NOT NULL GROUP BY g.page_id), database_levels AS (SELECT g.database_id, ${MERGED_LEVEL_SQL} AS level FROM grants g WHERE ${SUBJECT_GRANTS_FILTER_SQL} AND g.database_id IS NOT NULL GROUP BY g.database_id) SELECT page_id, level FROM page_levels UNION ALL SELECT r.page_id, dl.level FROM database_levels dl JOIN data_sources ds ON ds.workspace_id = $1 AND ds.database_id = dl.database_id JOIN rows r ON r.workspace_id = $1 AND r.data_source_id = ds.id WHERE NOT EXISTS (SELECT 1 FROM page_levels pl WHERE pl.page_id = r.page_id)`;
// Pages and grants must come from one statement and so from one snapshot. Deleting a page also deletes
// its grants, so two statements could read the page and then no longer find the grant that hides it.
export const PAGES_WITH_LEVELS_SQL = `WITH levels AS (${WORKSPACE_USER_GRANTS_SQL}) SELECT p.id, p.title, p.parent_id, p.kind, p.icon, p.cover, l.level FROM pages p LEFT JOIN levels l ON l.page_id = p.id WHERE p.workspace_id = $1 AND ${livePageSql('p')} ORDER BY p.created_at ASC, p.id ASC`;
export const SEARCH_ALL_PAGES_SQL = `SELECT id, title, parent_id, kind, icon, cover, search_text FROM pages WHERE workspace_id = $1 AND ${livePageSql('pages')} ORDER BY created_at ASC, id ASC`;
export const SEARCH_PAGES_WITH_LEVELS_SQL = `WITH levels AS (${WORKSPACE_USER_GRANTS_SQL}) SELECT p.id, p.title, p.parent_id, p.kind, p.icon, p.cover, p.search_text, l.level FROM pages p LEFT JOIN levels l ON l.page_id = p.id WHERE p.workspace_id = $1 AND ${livePageSql('p')} ORDER BY p.created_at ASC, p.id ASC`;

export type PageRow = {
  id: string;
  title: string;
  parent_id: string | null;
  kind: string;
  icon: string | null;
  cover: string | null;
};

export type SearchPageRow = PageRow & { search_text: string };

export type ChainGrantRow = {
  page_id: string;
  depth: number | string;
  level: string | null;
  database_level?: string | null;
};
type LeveledPageRow = PageRow & { level: string | null };
type LeveledSearchPageRow = SearchPageRow & { level: string | null };

export function parseGrantLevel(value: string): AccessLevel {
  if (!isAccessLevel(value)) throw new Error('Unexpected grant level in database row');
  return value;
}
/** The grants of one page as `chainLevelsWithDatabases` takes them. */
export function toGrantLevels(
  row: Pick<ChainGrantRow, 'level' | 'database_level'>,
): Parameters<typeof chainLevelsWithDatabases>[0][number] {
  const { level, database_level: database } = row;
  return {
    ...(level === null ? {} : { own: parseGrantLevel(level) }),
    ...(database === null || database === undefined ? {} : { database: parseGrantLevel(database) }),
  };
}
function chainFromCteRows(rows: readonly ChainGrantRow[], userId: string) {
  const sorted = [...rows].sort((a, b) => Number(a.depth) - Number(b.depth));
  const pageIdChain = sorted.map((row) => String(row.page_id).toLowerCase());
  const levels = chainLevelsWithDatabases(sorted.map(toGrantLevels), 'manage');
  const byPage = new Map<string, Map<string, AccessLevel>>();
  for (const [index, pageId] of pageIdChain.entries()) {
    const level = levels[index];
    if (level !== undefined) byPage.set(pageId, new Map([[userId, level]]));
  }
  return { pageIdChain, grantsByPageId: byPage, databaseLevel: sorted[0]?.database_level };
}
export function pageLevelOf(rows: readonly ChainGrantRow[], userId: string): AccessLevel {
  const { grantsByPageId, pageIdChain } = chainFromCteRows(rows, userId);
  return effectivePageAccess(grantsByPageId, pageIdChain, userId);
}
export async function chainGrantsInTx(client: PoolClient, ws: string, pid: string, uid: string) {
  const r = await client.query<ChainGrantRow>(CHAIN_GRANTS_CTE_SQL, [ws, pid, uid]);
  return chainFromCteRows(r.rows, uid);
}
export async function requirePageLevel(
  client: PoolClient,
  [ws, pid, uid]: readonly [ws: string, pid: string, uid: string],
  min: AccessLevel,
) {
  const l = await chainGrantsInTx(client, ws, pid, uid);
  if (!atLeast(effectivePageAccess(l.grantsByPageId, l.pageIdChain, uid), min))
    throw new NotNoteError('forbidden', 'Forbidden');
  return l;
}

export function toPageDto(row: PageRow): PageDto {
  let kind: PageKind;
  if (row.kind === 'page' || row.kind === 'database_row') {
    kind = row.kind;
  } else {
    throw new Error('Unexpected page kind in database row');
  }
  return {
    id: String(row.id).toLowerCase(),
    title: row.title,
    parentId: row.parent_id === null ? null : String(row.parent_id).toLowerCase(),
    kind,
    icon: row.icon,
    cover: row.cover,
  };
}

export function parentMapOf(
  rows: readonly Pick<PageRow, 'id' | 'parent_id'>[],
): Map<string, string | null> {
  const map = new Map<string, string | null>();
  for (const row of rows) {
    map.set(
      String(row.id).toLowerCase(),
      row.parent_id === null ? null : row.parent_id.toLowerCase(),
    );
  }
  return map;
}
export async function loadPageTree(
  client: PoolClient,
  workspaceId: string,
): Promise<Map<string, string | null>> {
  const all = await client.query<Pick<PageRow, 'id' | 'parent_id'>>(PAGE_TREE_SQL, [workspaceId]);
  return parentMapOf(all.rows);
}

export async function hasMembership(
  client: PoolClient,
  workspaceId: string,
  userId: string,
): Promise<boolean> {
  const result = await client.query(MEMBERSHIP_SQL, [workspaceId, userId]);
  return result.rows.length > 0;
}

/**
 * Page grants always apply; only a test may switch them off explicitly. The kind of client must not
 * matter, because an unknown client would then silently run without access checks.
 */
export function shouldEnforcePageGrants(_client: PoolClient, explicit?: boolean): boolean {
  return explicit !== false;
}
function visibleRows<T extends LeveledPageRow>(rows: readonly T[], userId: string): readonly T[] {
  const grants = new Map<string, Map<string, AccessLevel>>();
  for (const { id, level } of rows)
    if (level !== null) grants.set(id.toLowerCase(), new Map([[userId, parseGrantLevel(level)]]));
  if (grants.size === 0) return rows;
  const visible = visiblePageIds(grants, parentMapOf(rows), userId);
  return rows.filter((r) => visible.has(r.id.toLowerCase()));
}
/** The pages a member may see in lists, in list order. */
export async function loadVisiblePages(
  client: PoolClient,
  [ws, uid]: readonly [ws: string, uid: string],
  enforcePageGrants?: boolean,
): Promise<readonly PageRow[]> {
  if (!shouldEnforcePageGrants(client, enforcePageGrants))
    return (await client.query<PageRow>(ALL_PAGES_SQL, [ws])).rows;
  const pages = await client.query<LeveledPageRow>(PAGES_WITH_LEVELS_SQL, [ws, uid]);
  return visibleRows(pages.rows, uid);
}
/** The pages a member may see in lists, with their stored search text. */
export async function loadVisibleSearchPages(
  client: PoolClient,
  [ws, uid]: readonly [ws: string, uid: string],
  enforcePageGrants?: boolean,
): Promise<readonly SearchPageRow[]> {
  if (!shouldEnforcePageGrants(client, enforcePageGrants))
    return (await client.query<SearchPageRow>(SEARCH_ALL_PAGES_SQL, [ws])).rows;
  const pages = await client.query<LeveledSearchPageRow>(SEARCH_PAGES_WITH_LEVELS_SQL, [ws, uid]);
  return visibleRows(pages.rows, uid);
}
