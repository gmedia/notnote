import { NotNoteError } from '@notnote/shared';
import type { PoolClient } from 'pg';
import {
  addOptions,
  buildUsedOptionsSql,
  hasAllOptions,
  optionsInRows,
  optionsInValue,
  parsePropertyConfigBody,
  readPropertyConfig,
  readsOptionsFromRows,
  removedOptions,
} from './database-rows.js';
import type {
  CreatedDatabaseDto,
  DatabasePropertyConfigDto,
  DatabasePropertyDto,
  RowValues,
} from './database-rows.js';

const CONFIGS_SQL =
  'SELECT data_source_id, name, type, config FROM properties WHERE workspace_id = $1 AND data_source_id = ANY($2::uuid[])';
const PROPERTY_CONFIGS_SQL =
  'SELECT data_source_id, name, type, config FROM properties WHERE workspace_id = $1 AND data_source_id = $2 AND name = ANY($3::text[])';
// A row writer runs this after it has locked its rows, and every writer locks columns in this order. A
// change of several columns must therefore lock the data source before it writes them.
const LOCK_PROPERTY_CONFIGS_SQL = PROPERTY_CONFIGS_SQL + ' ORDER BY id ASC FOR NO KEY UPDATE';
const UPDATE_PROPERTY_CONFIG_SQL =
  'UPDATE properties SET config = $4::jsonb, updated_at = now() WHERE workspace_id = $1 AND data_source_id = $2 AND name = $3';
// `?|` finds an option as the whole value and as an item of a list. `$4` has the old names and `$5`
// the new ones in the same order, and all of them are replaced at once, so two names can be swapped.
const ROWS_WITH_OPTIONS_SQL =
  "workspace_id = $1 AND data_source_id = $2 AND jsonb_typeof(values -> $3::text) IN ('string', 'array') AND values -> $3::text ?| $4::text[]";
const IS_OLD_OPTION_SQL = "(jsonb_typeof(item) = 'string' AND item #>> '{}' = ANY($4::text[]))";
const OPTION_ITEMS_SQL =
  'jsonb_array_elements(values -> $3::text) WITH ORDINALITY AS items (item, n)';
const newOptionSql = (old: string): string =>
  `to_jsonb(($5::text[])[array_position($4::text[], ${old})])`;
const OPTION_IN_USE_SQL = `SELECT id FROM rows WHERE ${ROWS_WITH_OPTIONS_SQL} LIMIT 1`;
const RENAME_ROW_OPTIONS_SQL = `UPDATE rows SET values = values || jsonb_build_object($3::text, CASE jsonb_typeof(values -> $3::text) WHEN 'string' THEN ${newOptionSql('values ->> $3::text')} ELSE (SELECT jsonb_agg(CASE WHEN ${IS_OLD_OPTION_SQL} THEN ${newOptionSql("item #>> '{}'")} ELSE item END ORDER BY n) FROM ${OPTION_ITEMS_SQL}) END), updated_at = now() WHERE ${ROWS_WITH_OPTIONS_SQL}`;
const REMOVE_ROW_OPTIONS_SQL = `UPDATE rows SET values = CASE jsonb_typeof(values -> $3::text) WHEN 'string' THEN values - $3::text ELSE values || jsonb_build_object($3::text, (SELECT COALESCE(jsonb_agg(item ORDER BY n), '[]'::jsonb) FROM ${OPTION_ITEMS_SQL} WHERE NOT ${IS_OLD_OPTION_SQL})) END, updated_at = now() WHERE ${ROWS_WITH_OPTIONS_SQL}`;
const RENAME_VIEW_OPTIONS_SQL = `UPDATE views SET config = jsonb_set(config, '{filters}', (SELECT jsonb_agg(CASE WHEN item -> 'prop' = to_jsonb($3::text) AND jsonb_typeof(item -> 'value') = 'string' AND item ->> 'value' = ANY($4::text[]) THEN jsonb_set(item, '{value}', ${newOptionSql("item ->> 'value'")}) ELSE item END ORDER BY n) FROM jsonb_array_elements(config -> 'filters') WITH ORDINALITY AS items (item, n))), updated_at = now() WHERE workspace_id = $1 AND data_source_id = $2 AND EXISTS (SELECT 1 FROM unnest($4::text[]) AS old (name) WHERE config -> 'filters' @> jsonb_build_array(jsonb_build_object('prop', $3::text, 'value', old.name)))`;
// The same settings as for the rows, because the filter for hidden rows is the same.
const ROW_PLANNER_SQL =
  "SELECT set_config('jit', 'off', true), set_config('enable_seqscan', 'off', true)";

type ColumnRow = { [key in 'data_source_id' | 'name' | 'type' | 'config']?: unknown };
type Columns = Pick<CreatedDatabaseDto, 'dataSourceId' | 'properties'>;

/** Sets the stored config of every column. Without a type that has settings, this costs no query. */
export async function addConfigs<T extends readonly Columns[]>(
  client: PoolClient,
  [ws, userId]: readonly [ws: string, userId: string],
  sources: T,
): Promise<T> {
  const ids = sources
    .filter(({ properties }) =>
      properties.some(
        ({ type }) =>
          type === 'number' ||
          type === 'relation' ||
          type === 'rollup' ||
          type === 'formula' ||
          readsOptionsFromRows(type, {}),
      ),
    )
    .map(({ dataSourceId }) => dataSourceId);
  const stored =
    ids.length === 0 ? [] : (await client.query<ColumnRow>(CONFIGS_SQL, [ws, ids])).rows;
  const configOf = await configReader(client, [ws, userId], stored);
  for (const { dataSourceId, properties } of sources)
    for (const column of properties)
      column.config = configOf({ ...column, data_source_id: dataSourceId });
  return sources;
}

export async function addColumnConfigs(
  client: PoolClient,
  [ws, ds, userId]: readonly [ws: string, ds: string, userId: string],
  properties: DatabasePropertyDto[],
): Promise<DatabasePropertyDto[]> {
  await addConfigs(client, [ws, userId], [{ dataSourceId: ds, properties }]);
  return properties;
}

/**
 * Reads the options of those columns whose options were never stored from the values of the rows that
 * the caller may see. Every use of them goes through here, so no answer depends on a hidden name.
 */
async function configReader(
  client: PoolClient,
  [ws, readerId]: readonly [ws: string, readerId: string],
  columns: readonly ColumnRow[],
): Promise<(column: ColumnRow) => DatabasePropertyConfigDto> {
  const keyOf = (column: ColumnRow): string =>
    `${String(column.data_source_id).toLowerCase()}:${String(column.name)}`;
  const stored = new Map(columns.map((column) => [keyOf(column), column.config]));
  const unstored = columns.filter(({ type, config }) => readsOptionsFromRows(type, config));
  const used = new Map(unstored.map((column) => [keyOf(column), [] as string[]]));
  if (unstored.length > 0) {
    const dataSourceIds = unstored.map((column) => String(column.data_source_id));
    const names = unstored.map((column) => String(column.name));
    const { sql, params } = buildUsedOptionsSql(ws, { dataSourceIds, names }, readerId);
    await client.query(ROW_PLANNER_SQL);
    for (const row of (await client.query<ColumnRow & { used: unknown }>(sql, [...params])).rows)
      used.get(keyOf(row))?.push(...optionsInValue(row.used));
  }
  return (column) => {
    const key = keyOf(column);
    return readPropertyConfig(String(column.type), stored.get(key), used.get(key));
  };
}

export async function writeConfig(
  client: PoolClient,
  [ws, ds, name]: readonly [ws: string, ds: string, name: string],
  config: DatabasePropertyConfigDto = {},
): Promise<void> {
  if (Object.keys(config).length > 0)
    await client.query(UPDATE_PROPERTY_CONFIG_SQL, [ws, ds, name, JSON.stringify(config)]);
}

/**
 * Stores the options that new row values add, after the locks and checks of the rows and before their
 * values are written, because the options in use before come first. Writers that add options to one
 * column wait for each other here. A config change cannot run meanwhile; it needs the data source alone.
 */
export async function storeNewOptions(
  client: PoolClient,
  [ws, ds, userId]: readonly [ws: string, ds: string, userId: string],
  types: ReadonlyMap<string, string>,
  rows: readonly RowValues[],
): Promise<void> {
  const wanted = optionsInRows(types, rows);
  if (wanted.size === 0) return;
  const incomplete = async (sql: string): Promise<ColumnRow[]> => {
    const columns = await client.query<ColumnRow>(sql, [ws, ds, [...wanted.keys()]]);
    return columns.rows.filter(
      ({ name, config }) => !hasAllOptions(config, wanted.get(String(name)) ?? []),
    );
  };
  if ((await incomplete(PROPERTY_CONFIGS_SQL)).length === 0) return;
  const columns = await incomplete(LOCK_PROPERTY_CONFIGS_SQL);
  const configOf = await configReader(client, [ws, userId], columns);
  for (const column of columns) {
    const name = String(column.name);
    const next = addOptions(configOf(column), wanted.get(name) ?? []);
    await writeConfig(client, [ws, ds, name], next);
  }
}

/** Changes a column under the locks of a rename, together with its row and view values. */
export async function changePropertyConfig(
  client: PoolClient,
  [ws, ds]: readonly [ws: string, ds: string],
  { name, type, position, config: current = {} }: DatabasePropertyDto,
  body: unknown,
): Promise<DatabasePropertyDto> {
  const { config, renames, removeFromRows } = parsePropertyConfigBody(type, body);
  // The current options are what the caller can see. A name that only hidden rows use is treated like
  // one that nobody uses: it cannot be renamed, and those rows keep it.
  const removed = removedOptions(current, config, renames);
  const target = [ws, ds, name] as const;
  if (removed.length > 0) {
    const sql = removeFromRows ? REMOVE_ROW_OPTIONS_SQL : OPTION_IN_USE_SQL;
    const found = await client.query(sql, [...target, removed]);
    if (!removeFromRows && found.rows.length > 0)
      throw new NotNoteError('option_in_use', 'Rows still use an option that would be removed');
  }
  if (renames.size > 0) {
    const params = [...target, [...renames.keys()], [...renames.values()]];
    await client.query(RENAME_ROW_OPTIONS_SQL, params);
    await client.query(RENAME_VIEW_OPTIONS_SQL, params);
  }
  await writeConfig(client, target, config);
  return { name, type, position, config };
}
