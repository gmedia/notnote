const LEVEL_RANK_SQL =
  "CASE gg.level WHEN 'manage' THEN 4 WHEN 'edit' THEN 3 WHEN 'comment' THEN 2 WHEN 'read' THEN 1 ELSE 0 END";

/**
 * SQL expression for the merged grant level of one user at one page or database, or NULL when the
 * user and every group of the user have no grant there.
 *
 * An explicit user grant wins, including `none`. Otherwise the highest-ranked group grant wins; a
 * `none` grant of one group does not override a positive grant of another. The arguments are SQL
 * expressions or placeholders (never user input as text), and the query must run in a workspace
 * transaction so the RLS policies on `grants` and `group_members` apply.
 */
function mergedGrantLevelSql(
  column: 'page_id' | 'database_id',
  workspace: string,
  target: string,
  user: string,
): string {
  return `COALESCE((SELECT ug.level FROM grants ug WHERE ug.workspace_id = ${workspace} AND ug.${column} = ${target} AND ug.user_id = ${user}), (SELECT gg.level FROM grants gg JOIN group_members gm ON gm.workspace_id = gg.workspace_id AND gm.group_id = gg.group_id AND gm.user_id = ${user} WHERE gg.workspace_id = ${workspace} AND gg.${column} = ${target} ORDER BY ${LEVEL_RANK_SQL} DESC LIMIT 1))`;
}

/** Merged page grant of `user` at `page` for SQL; see `mergedGrantLevelSql`. */
export function pageGrantLevelSql(workspace: string, page: string, user: string): string {
  return mergedGrantLevelSql('page_id', workspace, page, user);
}

/** Merged database grant of `user` at `database` for SQL; see `mergedGrantLevelSql`. */
export function databaseGrantLevelSql(workspace: string, database: string, user: string): string {
  return mergedGrantLevelSql('database_id', workspace, database, user);
}
