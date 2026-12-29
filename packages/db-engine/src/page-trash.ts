/**
 * The only definition of "not in the trash" for SQL. Every query that shows, checks or changes a page
 * must use it. A page inside a trashed one carries the mark too, so its ancestors need no lookup.
 * `alias` is the name of `pages` in the query, never user input.
 */
export function livePageSql(alias: string): string {
  return `${alias}.trash_root_id IS NULL`;
}
