import type { PoolClient } from 'pg';
import {
  hasRollupColumns,
  isoTimeSql,
  readRelationConfig,
  readRollupConfig,
  visibleTargetSql,
} from './database-rows.js';
import type { DatabaseRowDto } from './database-rows.js';
import { withFormulas } from './postgres-formulas.js';
import { withLinks } from './postgres-relations.js';
import { computeRollup } from './rollups.js';
import type { RollupLink } from './rollups.js';

/**
 * Every rollup column with its config, the type of its target column, and the values of the rows that
 * the rows in `$3` link to and that the reader `$4` may see, in stored order. One statement serves all
 * rows and columns of an answer. The columns are joined by the text of the stored config, so a config
 * that is not valid any more finds nothing and never fails a cast. `OFFSET 0` is there for the same
 * reason as in `ROW_LINKS_SQL`.
 */
export const ROLLUPS_SQL = `SELECT p.name, p.config, rel.config AS relation_config, target.type AS property_type, (SELECT json_agg(json_build_object('rowId', l.source_row_id, 'value', v.value, 'digits', CASE jsonb_typeof(v.value) WHEN 'number' THEN v.value #>> '{}' END) ORDER BY l.position ASC, l.id ASC) FROM relations l CROSS JOIN LATERAL (SELECT CASE target.type WHEN 'created_time' THEN to_jsonb(${isoTimeSql('r', 'created_time')}) WHEN 'last_edited_time' THEN to_jsonb(${isoTimeSql('r', 'last_edited_time')}) ELSE r.values -> target.name END AS value FROM rows r WHERE r.workspace_id = $1 AND r.id = l.target_row_id${visibleTargetSql('$4')} OFFSET 0) v WHERE l.workspace_id = $1 AND l.property_id = rel.id AND l.source_row_id = ANY($3::uuid[])) AS links FROM properties p LEFT JOIN properties rel ON rel.workspace_id = $1 AND rel.data_source_id = $2 AND rel.type = 'relation' AND rel.name = p.config ->> 'relation' LEFT JOIN properties target ON target.workspace_id = $1 AND target.data_source_id::text = lower(rel.config ->> 'dataSourceId') AND target.name = p.config ->> 'property' WHERE p.workspace_id = $1 AND p.data_source_id = $2 AND p.type = 'rollup'`;

// The rollups `p` that use the column `$3` of the data source `$2`, as their relation `rel` or as the
// column in its target. They can be in every data source of the workspace.
const IS_ROLLUP_RELATION_SQL = '(rel.data_source_id = $2::uuid AND rel.name = $3::text)';
const ROLLUPS_OF_PROPERTY_SQL = `p.workspace_id = $1 AND p.type = 'rollup' AND rel.workspace_id = $1 AND rel.data_source_id = p.data_source_id AND rel.type = 'relation' AND rel.name = p.config ->> 'relation' AND (${IS_ROLLUP_RELATION_SQL} OR (lower(rel.config ->> 'dataSourceId') = ($2::uuid)::text AND p.config ->> 'property' = $3::text))`;
export const ROLLUP_USING_PROPERTY_SQL = `SELECT p.id FROM properties p JOIN properties rel ON ${ROLLUPS_OF_PROPERTY_SQL} LIMIT 1`;
/** Must run before the column itself gets its new name `$4`, because it finds rollups by the old one. */
export const RENAME_ROLLUP_PROPERTY_SQL = `UPDATE properties p SET config = jsonb_set(p.config, CASE WHEN ${IS_ROLLUP_RELATION_SQL} THEN ARRAY['relation'] ELSE ARRAY['property'] END, to_jsonb($4::text)), updated_at = now() FROM properties rel WHERE ${ROLLUPS_OF_PROPERTY_SQL}`;

type RollupRow = {
  name: string;
  config: unknown;
  relation_config: unknown;
  property_type: string | null;
  links: readonly (RollupLink & { readonly rowId: string })[] | null;
};

/** Adds the value of every rollup column. Without such a column or a row, this costs no query. */
async function withRollups(
  client: PoolClient,
  [ws, ds, userId]: readonly [ws: string, ds: string, userId: string],
  types: ReadonlyMap<string, string>,
  rows: readonly DatabaseRowDto[],
): Promise<DatabaseRowDto[]> {
  if (rows.length === 0 || !hasRollupColumns(types)) return [...rows];
  const rowIds = rows.map((row) => row.id);
  const found = await client.query<RollupRow>(ROLLUPS_SQL, [ws, ds, rowIds, userId]);
  const columns = new Map(
    found.rows.map(({ name, config, relation_config: relation, property_type: type, links }) => {
      const rollup = readRollupConfig(config);
      const bySource = new Map<string, RollupLink[]>();
      for (const link of links ?? []) {
        const own = bySource.get(link.rowId);
        if (own === undefined) bySource.set(link.rowId, [link]);
        else own.push(link);
      }
      const target = readRelationConfig(relation) === undefined ? undefined : (type ?? undefined);
      const valueOf = (rowId: string) => computeRollup(rollup, target, bySource.get(rowId) ?? []);
      return [name, valueOf] as const;
    }),
  );
  const names = [...types].flatMap(([name, type]) => (type === 'rollup' ? [name] : []));
  return rows.map((row) => {
    const values = names.map((name) => [name, columns.get(name)?.(row.id) ?? null] as const);
    return { ...row, values: { ...row.values, ...Object.fromEntries(values) } };
  });
}

/** Adds links, rollups, and formulas. It must run after all rows of a request are written. */
export async function withComputedValues(
  client: PoolClient,
  reader: readonly [ws: string, ds: string, userId: string],
  types: ReadonlyMap<string, string>,
  rows: readonly DatabaseRowDto[],
): Promise<DatabaseRowDto[]> {
  const linked = await withLinks(client, reader, types, rows);
  const rolledUp = await withRollups(client, reader, types, linked);
  return withFormulas(client, [reader[0], reader[1]], types, rolledUp);
}
