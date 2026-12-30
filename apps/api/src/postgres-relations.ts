import type { PoolClient } from 'pg';
import {
  hasRelationColumns,
  readRelationConfig,
  requireLinkTargets,
  visibleTargetSql,
} from './database-rows.js';
import type { DatabaseRowDto, RelationConfigDto, RowLinks } from './database-rows.js';

/**
 * Every link of the rows in `$3`, in stored order. The title is `null` for a linked row that the
 * reader `$4` may not see. One statement serves all rows and columns of an answer. `OFFSET 0` makes
 * Postgres look up each linked row by its key. The planner could otherwise read all rows and pages of
 * the workspace first, which takes far longer while the tables have no statistics.
 */
export const ROW_LINKS_SQL = `SELECT l.id, p.name, l.source_row_id, l.target_row_id, l.position, t.title FROM relations l JOIN properties p ON p.workspace_id = $1 AND p.id = l.property_id AND p.data_source_id = $2 AND p.type = 'relation' LEFT JOIN LATERAL (SELECT pg.title FROM rows r JOIN pages pg ON pg.workspace_id = $1 AND pg.id = r.page_id WHERE r.workspace_id = $1 AND r.id = l.target_row_id${visibleTargetSql('$4')} OFFSET 0) t ON true WHERE l.workspace_id = $1 AND l.source_row_id = ANY($3::uuid[]) ORDER BY l.source_row_id ASC, l.position ASC, l.id ASC`;
export const RELATION_COLUMNS_SQL =
  "SELECT id, name, config FROM properties WHERE workspace_id = $1 AND data_source_id = $2 AND type = 'relation'";
export const VISIBLE_TARGETS_SQL = `SELECT r.id, r.data_source_id FROM rows r WHERE r.workspace_id = $1 AND r.id = ANY($2::uuid[])${visibleTargetSql('$3')}`;
// Every request locks all of its rows here, in one order for the whole workspace. So two requests that
// link two rows to each other wait for each other, and never in a circle.
const lockSql = (strength: 'UPDATE' | 'KEY SHARE'): string =>
  `SELECT id FROM rows WHERE workspace_id = $1 AND id = ANY($2::uuid[]) ORDER BY id ASC FOR ${strength}`;
/** For rows that change, together with the rows that they link to. */
export const LOCK_LINKED_ROWS_SQL = lockSql('UPDATE');
/** For the targets of new rows. It only prevents their deletion, so other rows can link to them too. */
export const SHARE_LINKED_ROWS_SQL = lockSql('KEY SHARE');
export const DELETE_LINKS_SQL =
  'DELETE FROM relations WHERE workspace_id = $1 AND id = ANY($2::uuid[])';
export const INSERT_LINKS_SQL =
  'INSERT INTO relations (workspace_id, property_id, source_row_id, target_row_id, position) SELECT $1::uuid, e.property_id, e.source_row_id, e.target_row_id, e.position FROM unnest($2::uuid[], $3::uuid[], $4::uuid[], $5::int[]) AS e (property_id, source_row_id, target_row_id, position)';
/** The links of the row `r` as `CopiedLink[]`, for the statement that reads the row to copy. */
export const COPIED_LINKS_SQL =
  ", (SELECT COALESCE(json_agg(json_build_object('propertyId', l.property_id, 'targetId', l.target_row_id, 'position', l.position)), '[]'::json) FROM relations l WHERE l.workspace_id = $1 AND l.source_row_id = r.id) AS links";

type Reader = readonly [ws: string, ds: string, userId: string];
type LinkRow = {
  id: string;
  name: string;
  source_row_id: string;
  target_row_id: string;
  position: number;
  title: string | null;
};
export type CopiedLink = {
  readonly propertyId: string;
  readonly targetId: string;
  readonly position: number;
};
/** Links that were checked: `removed` has IDs of links, `added` the new ones. */
export type LinkChange = {
  readonly removed: readonly string[];
  readonly added: readonly CopiedLink[];
};

async function readLinks(
  client: PoolClient,
  [ws, ds, userId]: Reader,
  rowIds: readonly string[],
): Promise<ReadonlyMap<string, readonly LinkRow[]>> {
  const { rows } = await client.query<LinkRow>(ROW_LINKS_SQL, [ws, ds, rowIds, userId]);
  const bySource = new Map<string, LinkRow[]>();
  for (const link of rows) {
    const source = link.source_row_id.toLowerCase();
    const links = bySource.get(source);
    if (links === undefined) bySource.set(source, [link]);
    else links.push(link);
  }
  return bySource;
}

/** Adds the value of every relation column. Without such a column or a row, this costs no query. */
export async function withLinks(
  client: PoolClient,
  reader: Reader,
  types: ReadonlyMap<string, string>,
  rows: readonly DatabaseRowDto[],
): Promise<DatabaseRowDto[]> {
  if (rows.length === 0 || !hasRelationColumns(types)) return [...rows];
  const names = [...types].flatMap(([name, type]) => (type === 'relation' ? [name] : []));
  const rowIds = rows.map((row) => row.id);
  const links = await readLinks(client, reader, rowIds);
  return rows.map((row) => {
    const own = links.get(row.id) ?? [];
    const values = names.map((name) => {
      const column = own.filter((link) => link.name === name);
      const items = column.flatMap(({ target_row_id: rowId, title }) =>
        title === null ? [] : [{ rowId: rowId.toLowerCase(), title }],
      );
      return [name, { items, hiddenCount: column.length - items.length }] as const;
    });
    return { ...row, values: { ...row.values, ...Object.fromEntries(values) } };
  });
}

/**
 * Reads what the checks of new links need, once for all rows of a request, and returns the check for
 * one row. It must run after the locks. `rowIds` are the rows that exist already, and `targetIds`
 * everything that the request wants to link.
 */
export async function linkChecker(
  client: PoolClient,
  reader: Reader,
  rowIds: readonly string[],
  targetIds: readonly string[],
): Promise<(links: RowLinks | undefined, rowId?: string) => LinkChange> {
  const [ws, ds, userId] = reader;
  const found = await client.query<{ id: string; name: string; config: unknown }>(
    RELATION_COLUMNS_SQL,
    [ws, ds],
  );
  const columns = new Map<string, { id: string; config: RelationConfigDto | undefined }>(
    found.rows.map(({ id, name, config }) => [name, { id, config: readRelationConfig(config) }]),
  );
  const visible = new Map<string, string>();
  if (targetIds.length > 0) {
    const targets = await client.query<{ id: string; data_source_id: string }>(
      VISIBLE_TARGETS_SQL,
      [ws, targetIds, userId],
    );
    for (const row of targets.rows)
      visible.set(row.id.toLowerCase(), row.data_source_id.toLowerCase());
  }
  const current = rowIds.length === 0 ? undefined : await readLinks(client, reader, rowIds);
  return (links = new Map(), rowId = '') => {
    const removed: string[] = [];
    const added: CopiedLink[] = [];
    for (const [name, targets] of links) {
      const column = columns.get(name);
      if (column === undefined) throw new Error('Expected a relation column');
      const stored = (current?.get(rowId) ?? []).filter((link) => link.name === name);
      const hidden = stored.filter((link) => link.title === null);
      requireLinkTargets(name, column.config, targets, hidden.length, (id) => visible.get(id));
      removed.push(...stored.filter((link) => link.title !== null).map((link) => link.id));
      // Hidden links keep their positions, and the new list takes the free ones.
      const taken = new Set(hidden.map((link) => link.position));
      let position = 0;
      for (const targetId of targets) {
        while (taken.has(position)) position += 1;
        added.push({ propertyId: column.id, targetId, position });
        position += 1;
      }
    }
    return { removed, added };
  };
}

export async function storeLinks(
  client: PoolClient,
  ws: string,
  changes: readonly (LinkChange & { readonly rowId: string })[],
): Promise<void> {
  const removed = changes.flatMap((change) => change.removed);
  if (removed.length > 0) await client.query(DELETE_LINKS_SQL, [ws, removed]);
  const added = changes.flatMap(({ rowId, added }) => added.map((link) => ({ ...link, rowId })));
  if (added.length === 0) return;
  await client.query(INSERT_LINKS_SQL, [
    ws,
    added.map((link) => link.propertyId),
    added.map((link) => link.rowId),
    added.map((link) => link.targetId),
    added.map((link) => link.position),
  ]);
}

/** Locks the rows and returns those that still exist. */
export async function lockLinkedRows(
  client: PoolClient,
  ws: string,
  rowIds: readonly string[],
  sql: typeof LOCK_LINKED_ROWS_SQL | typeof SHARE_LINKED_ROWS_SQL,
): Promise<ReadonlySet<string>> {
  if (rowIds.length === 0) return new Set();
  const { rows } = await client.query<{ id: string }>(sql, [ws, rowIds]);
  return new Set(rows.map((row) => row.id.toLowerCase()));
}
