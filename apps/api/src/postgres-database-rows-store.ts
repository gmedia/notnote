import { databaseGrantLevelSql, livePageSql, withWorkspaceTransaction } from '@notnote/db-engine';
import type { AccessLevel } from '@notnote/permissions';
import { NotNoteError } from '@notnote/shared';
import type { Pool, PoolClient } from 'pg';
import { databaseAccessLevel, requireDatabaseLevel } from './database-access.js';
import {
  CSV_IMPORT_MAX_ROWS,
  parseCsvCells,
  planCsvImport,
  toCsvImportResult,
} from './csv-import.js';
import {
  MAX_DUPLICATE_DATABASE_ROWS,
  assertDuplicateDatabaseRowLimit,
  buildDuplicateDatabaseInput,
} from './database-duplicate.js';
import { FORMULA_IN_USE_MESSAGE, requireFormulas } from './formulas.js';
import { isUsedByFormula, renameInFormulas } from './postgres-formulas.js';
import {
  addColumnConfigs,
  addConfigs,
  changePropertyConfig,
  storeNewOptions,
  writeConfig,
} from './postgres-property-config.js';
import {
  COPIED_LINKS_SQL,
  INSERT_LINKS_SQL,
  LOCK_LINKED_ROWS_SQL,
  RELATION_COLUMNS_SQL,
  SHARE_LINKED_ROWS_SQL,
  linkChecker,
  lockLinkedRows,
  storeLinks,
} from './postgres-relations.js';
import type { CopiedLink, LinkChange } from './postgres-relations.js';
import {
  RENAME_ROLLUP_PROPERTY_SQL,
  ROLLUP_USING_PROPERTY_SQL,
  withComputedValues,
} from './postgres-rollups.js';
import {
  DATABASE_PROPERTY_TYPES,
  atBulkItem,
  attachRawViewConfigJson,
  buildListRowsSql,
  buildRowCountSql,
  buildViewRowsSql,
  copyRowValues,
  firstTitleProperty,
  hasFormulaColumns,
  hasRelationColumns,
  hasTimeColumns,
  isDatabaseGrantLevel,
  isPlainObject,
  mergeRowPatch,
  parseBulkRowIds,
  parseBulkRowPatches,
  parsePropertyConfigBody,
  parsePropertyOrderBody,
  parseRowPatchBody,
  readRelationConfig,
  readRollupConfig,
  readStoredViewConfig,
  readViewConfig,
  requireNoCopyOptions,
  rowIdsToLink,
  rowTimesSql,
  toListRowsResult,
  visibleTargetSql,
  withLayoutJson,
  withRowTimes,
} from './database-rows.js';
import {
  parseViewBody,
  parseViewOrderBody,
  validateAddPropertyInput,
  validateBulkRowItems,
  validateCreateDatabaseInput,
  validateExportRowsQuery,
  validateListRowsQuery,
  validateRenameDatabaseTitle,
  validateRenamePropertyName,
  validateRowCountFilters,
  validateRowValues,
  validateRowsQuery,
  validateStoredViewRowsQuery,
  validateViewConfigForTypes,
} from './database-rows.js';
import type {
  CreateDatabasePropertyInput,
  CsvImportOptions,
  CreatedDatabaseDto,
  DatabaseGrantDto,
  DatabaseGroupGrantDto,
  DatabasePropertyDto,
  DatabasePropertyType,
  DatabaseRowDto,
  DatabaseRowsStore,
  DatabaseViewDto,
  DuplicateDatabaseOptions,
  DuplicateDatabaseResult,
  DuplicateDatabaseRowCopy,
  DuplicateRowsCreated,
  ListRowsPage,
  ListRowsResult,
  RowChange,
  RowValues,
  ValidatedRowValues,
  ValidatedViewRowsQuery,
} from './database-rows.js';
import { canWriteUnderParent, requireManagerKept } from './page-grants.js';
import { loadVisiblePages } from './postgres-page-access.js';
import { copyDuplicateRowValues, normalizeDuplicateRowIds } from './row-duplicate.js';
import { isUuid } from './repository.js';
import { ROLLUP_IN_USE_MESSAGE, requireRollupType, rollupTarget } from './rollups.js';
import {
  CHAIN_GRANTS_CTE_SQL,
  CHILD_PAGE_SQL,
  DELETE_PAGE_SQL,
  GROUP_EXISTS_SQL,
  GROUP_MEMBER_SQL,
  LOCK_WORKSPACE_SQL,
  MEMBERSHIP_SQL,
  chainGrantsInTx,
  chainGrantsSql,
  isPgCode,
  pageLevelOf,
} from './postgres-store.js';
import type { ChainGrantRow } from './postgres-store.js';

// The caller's grant is read together with the resource, so no route can find one without the other.
// It also turns JIT and sequential scans off until the end of the transaction. The planner expects far
// too many hidden pages in the row queries that follow: compiling them would take longer than running
// them, and if most pages share one parent, it would read all pages again for every hidden page.
export const DATA_SOURCE_ID_SQL = `SELECT id, ${databaseGrantLevelSql('$1', 'data_sources.database_id', '$3')} AS access_level, set_config('jit', 'off', true) AS jit, set_config('enable_seqscan', 'off', true) AS seqscan FROM data_sources WHERE workspace_id = $1 AND id = $2`;
export const DATA_SOURCE_PROPERTIES_SQL =
  'SELECT name, type FROM properties WHERE workspace_id = $1 AND data_source_id = $2';
export const EXPORT_DATABASE_TITLE_SQL =
  'SELECT d.title FROM data_sources ds JOIN databases d ON d.workspace_id = ds.workspace_id AND d.id = ds.database_id WHERE ds.workspace_id = $1 AND ds.id = $2';
export const INSERT_DATABASE_SQL =
  'INSERT INTO databases (workspace_id, title, parent_page_id) VALUES ($1, $2, $3) RETURNING id';
export const INSERT_DATA_SOURCE_SQL =
  'INSERT INTO data_sources (workspace_id, database_id, title) VALUES ($1, $2, $3) RETURNING id';
export const INSERT_PROPERTY_SQL =
  "INSERT INTO properties (workspace_id, data_source_id, name, type, position, config) VALUES ($1, $2, $3, $4, $5, '{}'::jsonb)";
export const INSERT_ROW_PAGE_SQL =
  "INSERT INTO pages (workspace_id, title, kind) VALUES ($1, $2, 'database_row') RETURNING id";
export const INSERT_DATABASE_ROW_SQL =
  'INSERT INTO rows (workspace_id, data_source_id, page_id, values) VALUES ($1, $2, $3, $4::jsonb) RETURNING id, page_id, values';
// One statement, so the row and the access to its page come from the same snapshot.
const selectRowSql = (more: string): string =>
  `SELECT r.id, r.page_id, r.values${more}, (SELECT COALESCE(json_agg(chain), '[]'::json) FROM (${chainGrantsSql('r.page_id', '$4')}) chain) AS page_chain FROM rows r WHERE r.workspace_id = $1 AND r.data_source_id = $2 AND r.id = $3`;
export const SELECT_ROW_SQL = selectRowSql('');
export const SELECT_ROW_WITH_TIMES_SQL = selectRowSql(', ' + rowTimesSql('r'));
export const SELECT_ROW_WITH_LINKS_SQL = selectRowSql(COPIED_LINKS_SQL);
const duplicateRowsSelectSql = (withLinks: boolean): string =>
  `SELECT r.id, r.page_id, r.values, r.values::text AS values_text${withLinks ? COPIED_LINKS_SQL : ''}, (SELECT COALESCE(json_agg(chain), '[]'::json) FROM (${chainGrantsSql('r.page_id', '$4')}) chain) AS page_chain FROM rows r WHERE r.workspace_id = $1 AND r.data_source_id = $2 AND r.id = ANY($3::uuid[]) ORDER BY r.id ASC`;
export const SELECT_ROWS_FOR_DUPLICATE_SQL = duplicateRowsSelectSql(false);
export const SELECT_ROWS_FOR_DUPLICATE_WITH_LINKS_SQL = duplicateRowsSelectSql(true);
export const DUPLICATE_ROW_VALUES_SQL =
  'SELECT t.id, jsonb_set(t.raw::jsonb, ARRAY[$1::text], to_jsonb(t.title), false)::text AS raw FROM unnest($2::uuid[], $3::text[], $4::text[]) AS t (id, raw, title)';
export const SELECT_ROW_FOR_UPDATE_SQL =
  'SELECT id, page_id, values FROM rows WHERE workspace_id = $1 AND data_source_id = $2 AND id = $3 FOR UPDATE';
export const SELECT_ROW_PAGE_FOR_UPDATE_SQL =
  'SELECT id, page_id FROM rows WHERE workspace_id = $1 AND data_source_id = $2 AND id = $3 FOR UPDATE';
// Every bulk change locks its rows in this order, so two of them never wait for each other in a circle.
export const LOCK_ROWS_SQL =
  'SELECT id, page_id, values FROM rows WHERE workspace_id = $1 AND data_source_id = $2 AND id = ANY($3::uuid[]) ORDER BY id ASC FOR UPDATE';
export const PAGE_CHAINS_SQL = `SELECT t.page_id, (SELECT COALESCE(json_agg(chain), '[]'::json) FROM (${chainGrantsSql('t.page_id', '$3')}) chain) AS page_chain FROM unnest($2::uuid[]) AS t (page_id)`;
// `$2` has the order of the request. A child page that is deleted before its parent does not count.
export const PAGES_WITH_CHILDREN_SQL =
  'SELECT DISTINCT parent_id FROM pages WHERE workspace_id = $1 AND parent_id = ANY($2::uuid[]) AND COALESCE(array_position($2::uuid[], id) > array_position($2::uuid[], parent_id), true)';
export const UPDATE_ROW_VALUES_SQL =
  'UPDATE rows SET values = $4::jsonb, updated_at = now() WHERE workspace_id = $1 AND data_source_id = $2 AND id = $3 RETURNING id, page_id, values';
export const SYNC_ROW_PAGE_TITLE_SQL =
  "UPDATE pages SET title = $3, updated_at = now() WHERE workspace_id = $1 AND id = $2 AND kind = 'database_row'";
export const LIST_DATABASES_SQL = `SELECT id, title, parent_page_id, ${databaseGrantLevelSql('$1', 'databases.id', '$2')} AS access_level FROM databases WHERE workspace_id = $1 ORDER BY created_at ASC, id ASC`;
export const LIST_DATA_SOURCES_SQL =
  'SELECT id, database_id FROM data_sources WHERE workspace_id = $1 ORDER BY created_at ASC, id ASC';
export const LIST_PROPERTIES_SQL =
  'SELECT data_source_id, name, type, position FROM properties WHERE workspace_id = $1 ORDER BY position ASC';
export const LIST_DATA_SOURCE_PROPERTIES_SQL =
  'SELECT name, type, position FROM properties WHERE workspace_id = $1 AND data_source_id = $2 ORDER BY position ASC, id ASC';
export const SELECT_DATABASE_SQL = `SELECT id, title, parent_page_id, ${databaseGrantLevelSql('$1', 'databases.id', '$3')} AS access_level FROM databases WHERE workspace_id = $1 AND id = $2`;
export const SELECT_DATABASE_FOR_UPDATE_SQL = `SELECT id, ${databaseGrantLevelSql('$1', 'databases.id', '$3')} AS access_level FROM databases WHERE workspace_id = $1 AND id = $2 FOR UPDATE`;
export const SELECT_DATABASE_PARENT_SQL = `SELECT kind FROM pages WHERE workspace_id = $1 AND id = $2 AND ${livePageSql('pages')}`;
export const SELECT_DATABASE_DUPLICATE_SOURCE_SQL = `SELECT id, title, parent_page_id, ${databaseGrantLevelSql('$1', 'databases.id', '$3')} AS access_level FROM databases WHERE workspace_id = $1 AND id = $2 FOR UPDATE`;
export const COUNT_DATA_SOURCE_ROWS_SQL =
  'SELECT count(*)::int AS count FROM rows WHERE workspace_id = $1 AND data_source_id = $2';
export const DATA_SOURCE_PROPERTY_IDS_SQL =
  'SELECT id, name FROM properties WHERE workspace_id = $1 AND data_source_id = $2';
export const DUPLICATE_LINKS_SQL = `SELECT l.property_id, l.source_row_id, l.target_row_id, l.position FROM relations l JOIN rows r ON r.workspace_id = $1 AND r.id = l.target_row_id WHERE l.workspace_id = $1 AND l.property_id = ANY($2::uuid[]) AND l.source_row_id = ANY($3::uuid[])${visibleTargetSql('$4')} ORDER BY l.source_row_id ASC, l.position ASC, l.id ASC`;
export const UPDATE_DATABASE_TITLE_SQL =
  'UPDATE databases SET title = $3, updated_at = now() WHERE workspace_id = $1 AND id = $2';
export const DATABASE_DATA_SOURCES_SQL =
  'SELECT id, database_id FROM data_sources WHERE workspace_id = $1 AND database_id = $2 ORDER BY created_at ASC, id ASC';
export const DATABASE_PROPERTIES_SQL =
  'SELECT data_source_id, name, type, position FROM properties WHERE workspace_id = $1 AND data_source_id = $2 ORDER BY position ASC';
// The columns come from the same snapshot as the view, so a rename at the same time cannot make a
// valid layout look invalid. The layout has its own text, because the answer replaces it.
const VIEW_FIELDS_SQL =
  "id, data_source_id, name, config, (config - 'layout')::text AS config_text, (config -> 'layout')::text AS layout_text, (SELECT jsonb_object_agg(p.name, p.type) FROM properties p WHERE p.workspace_id = views.workspace_id AND p.data_source_id = views.data_source_id) AS column_types, position";
export const LIST_VIEWS_SQL = `SELECT ${VIEW_FIELDS_SQL} FROM views WHERE workspace_id = $1 AND data_source_id = $2 ORDER BY position ASC, id ASC`;
export const LIST_VIEW_IDS_SQL =
  'SELECT id FROM views WHERE workspace_id = $1 AND data_source_id = $2';
export const UPDATE_VIEW_POSITION_SQL =
  'UPDATE views SET position = $3, updated_at = now() WHERE workspace_id = $1 AND data_source_id = $2 AND id = $4';
export const SELECT_VIEW_SQL = `SELECT ${VIEW_FIELDS_SQL} FROM views WHERE workspace_id = $1 AND data_source_id = $2 AND id = $3`;
export const VIEW_NAME_CONFLICT_SQL =
  'SELECT id FROM views WHERE workspace_id = $1 AND data_source_id = $2 AND name = $3';
export const UPDATE_VIEW_NAME_CONFLICT_SQL =
  'SELECT id FROM views WHERE workspace_id = $1 AND data_source_id = $2 AND name = $3 AND id <> $4';
export const NEXT_VIEW_POSITION_SQL =
  'SELECT COALESCE((SELECT max(position) + 1 FROM views WHERE workspace_id = $1 AND data_source_id = $2), 0)::int AS position';
export const INSERT_VIEW_SQL = `INSERT INTO views (workspace_id, data_source_id, name, config, position) VALUES ($1, $2, $3, $4::jsonb, $5) RETURNING ${VIEW_FIELDS_SQL}`;
// A config without a layout keeps the stored one, so clients that do not know layouts never remove it.
export const UPDATE_VIEW_SQL = `UPDATE views SET name = $4, config = CASE WHEN config ? 'layout' THEN jsonb_build_object('layout', config -> 'layout') ELSE '{}'::jsonb END || $5::jsonb WHERE workspace_id = $1 AND data_source_id = $2 AND id = $3 RETURNING ${VIEW_FIELDS_SQL}`;
export const UPDATE_VIEW_NAME_SQL = `UPDATE views SET name = $4 WHERE workspace_id = $1 AND data_source_id = $2 AND id = $3 RETURNING ${VIEW_FIELDS_SQL}`;
export const DELETE_VIEW_SQL =
  'DELETE FROM views WHERE workspace_id = $1 AND data_source_id = $2 AND id = $3 RETURNING id';
export const NEXT_PROPERTY_POSITION_SQL =
  'SELECT COALESCE((SELECT max(position) + 1 FROM properties WHERE workspace_id = $1 AND data_source_id = $2), 0)::int AS position';
export const INSERT_PROPERTY_COLUMN_SQL =
  'INSERT INTO properties (workspace_id, data_source_id, name, type, position) VALUES ($1, $2, $3, $4, $5) RETURNING name, type, position';
export const UPDATE_PROPERTY_POSITION_SQL =
  'UPDATE properties SET position = $3, updated_at = now() WHERE workspace_id = $1 AND data_source_id = $2 AND name = $4';
export const RENAME_PROPERTY_SQL =
  'UPDATE properties SET name = $4, updated_at = now() WHERE workspace_id = $1 AND data_source_id = $2 AND name = $3';
// Rows and views are rewritten in SQL, so stored JSON numbers never pass through JavaScript.
export const RENAME_ROW_VALUES_KEY_SQL =
  'UPDATE rows SET values = (values - $3::text) || jsonb_build_object($4::text, values -> $3::text), updated_at = now() WHERE workspace_id = $1 AND data_source_id = $2 AND values ? $3::text';
export const RENAME_VIEW_CONFIG_PROP_SQL =
  "UPDATE views SET config = config || CASE WHEN jsonb_typeof(config -> 'filters') = 'array' THEN jsonb_build_object('filters', (SELECT COALESCE(jsonb_agg(CASE WHEN item -> 'prop' = to_jsonb($3::text) THEN jsonb_set(item, '{prop}', to_jsonb($4::text)) ELSE item END ORDER BY n), '[]'::jsonb) FROM jsonb_array_elements(config -> 'filters') WITH ORDINALITY AS items (item, n))) ELSE '{}'::jsonb END || CASE WHEN jsonb_typeof(config -> 'sorts') = 'array' THEN jsonb_build_object('sorts', (SELECT COALESCE(jsonb_agg(CASE WHEN item -> 'prop' = to_jsonb($3::text) THEN jsonb_set(item, '{prop}', to_jsonb($4::text)) ELSE item END ORDER BY n), '[]'::jsonb) FROM jsonb_array_elements(config -> 'sorts') WITH ORDINALITY AS items (item, n))) ELSE '{}'::jsonb END, updated_at = now() WHERE workspace_id = $1 AND data_source_id = $2 AND (config -> 'filters' @> jsonb_build_array(jsonb_build_object('prop', $3::text)) OR config -> 'sorts' @> jsonb_build_array(jsonb_build_object('prop', $3::text)))";
const LAYOUT_SQL = "(config -> 'layout')";
const HIDDEN_SQL = `(${LAYOUT_SQL} -> 'hidden')`;
const WIDTHS_SQL = `(${LAYOUT_SQL} -> 'widths')`;
const VIEW_WITH_LAYOUT_SQL = `workspace_id = $1 AND data_source_id = $2 AND jsonb_typeof(${LAYOUT_SQL}) = 'object'`;
const layoutPartSql = (condition: string, key: string, value: string): string =>
  `CASE WHEN ${condition} THEN jsonb_build_object('${key}', ${value}) ELSE '{}'::jsonb END`;
export const RENAME_VIEW_LAYOUT_PROP_SQL = `UPDATE views SET config = jsonb_set(config, '{layout}', ${LAYOUT_SQL} || ${layoutPartSql(`${LAYOUT_SQL} -> 'groupBy' = to_jsonb($3::text)`, 'groupBy', '$4::text')} || ${layoutPartSql(`jsonb_typeof(${HIDDEN_SQL}) = 'array'`, 'hidden', `(SELECT COALESCE(jsonb_agg(CASE WHEN item = to_jsonb($3::text) THEN to_jsonb($4::text) ELSE item END ORDER BY n), '[]'::jsonb) FROM jsonb_array_elements(${HIDDEN_SQL}) WITH ORDINALITY AS items (item, n))`)} || ${layoutPartSql(`jsonb_typeof(${WIDTHS_SQL}) = 'object' AND ${WIDTHS_SQL} ? $3::text`, 'widths', `(${WIDTHS_SQL} - $3::text) || jsonb_build_object($4::text, ${WIDTHS_SQL} -> $3::text)`)}), updated_at = now() WHERE ${VIEW_WITH_LAYOUT_SQL} AND (${LAYOUT_SQL} -> 'groupBy' = to_jsonb($3::text) OR ${HIDDEN_SQL} ? $3::text OR ${WIDTHS_SQL} ? $3::text)`;
export const REMOVE_VIEW_LAYOUT_PROP_SQL = `UPDATE views SET config = jsonb_set(config, '{layout}', ${LAYOUT_SQL} || ${layoutPartSql(`jsonb_typeof(${HIDDEN_SQL}) = 'array'`, 'hidden', `${HIDDEN_SQL} - $3::text`)} || ${layoutPartSql(`jsonb_typeof(${WIDTHS_SQL}) = 'object'`, 'widths', `${WIDTHS_SQL} - $3::text`)}), updated_at = now() WHERE ${VIEW_WITH_LAYOUT_SQL} AND (${HIDDEN_SQL} ? $3::text OR ${WIDTHS_SQL} ? $3::text)`;
export const VIEW_USING_PROPERTY_SQL =
  "SELECT id FROM views WHERE workspace_id = $1 AND data_source_id = $2 AND (config -> 'filters' @> jsonb_build_array(jsonb_build_object('prop', $3::text)) OR config -> 'sorts' @> jsonb_build_array(jsonb_build_object('prop', $3::text)) OR config -> 'layout' @> jsonb_build_object('type', 'board', 'groupBy', $3::text)) LIMIT 1";
export const DELETE_PROPERTY_SQL =
  'DELETE FROM properties WHERE workspace_id = $1 AND data_source_id = $2 AND name = $3';
export const DELETE_ROW_VALUES_KEY_SQL =
  'UPDATE rows SET values = values - $3::text, updated_at = now() WHERE workspace_id = $1 AND data_source_id = $2 AND values ? $3::text';
export const CLOSE_PROPERTY_POSITIONS_SQL =
  'UPDATE properties SET position = ordered.n, updated_at = now() FROM (SELECT id, (row_number() OVER (ORDER BY position ASC, id ASC) - 1)::int AS n FROM properties WHERE workspace_id = $1 AND data_source_id = $2) AS ordered WHERE properties.workspace_id = $1 AND properties.data_source_id = $2 AND properties.id = ordered.id AND properties.position <> ordered.n';
// Locks are always taken in the order workspace, data source, rows. A rename or deletion of a column
// locks the workspace `FOR NO KEY UPDATE`, which excludes other column and view changes but not the
// `FOR KEY SHARE` that the foreign keys of every new row take. Only its `FOR UPDATE` on the data
// source makes row writers of that data source wait. Their own `FOR KEY SHARE` locks do not block
// each other.
export const RENAME_LOCK_WORKSPACE_SQL =
  'SELECT id FROM workspaces WHERE id = $1 FOR NO KEY UPDATE';
export const SHARE_WORKSPACE_SQL = 'SELECT id FROM workspaces WHERE id = $1 FOR KEY SHARE';
// For changed links. They lock rows of other data sources, whose column changes write rows in any order,
// so unlike new rows they must exclude every column change in the workspace.
export const SHARE_WORKSPACE_FOR_LINKS_SQL = 'SELECT id FROM workspaces WHERE id = $1 FOR SHARE';
export const SHARE_DATA_SOURCE_SQL =
  'SELECT id FROM data_sources WHERE workspace_id = $1 AND id = $2 FOR KEY SHARE';
export const LOCK_DATA_SOURCE_SQL =
  'SELECT id FROM data_sources WHERE workspace_id = $1 AND id = $2 FOR UPDATE';
export const SELECT_DATABASE_ID_SQL = `SELECT id, ${databaseGrantLevelSql('$1', 'databases.id', '$3')} AS access_level FROM databases WHERE workspace_id = $1 AND id = $2`;
export const DATABASE_TARGET_MEMBERSHIP_SQL =
  'SELECT 1 FROM memberships WHERE workspace_id = $1 AND user_id = $2';
export const UPSERT_DATABASE_GRANT_SQL =
  'INSERT INTO grants (workspace_id, database_id, user_id, level) VALUES ($1, $2, $3, $4) ON CONFLICT (workspace_id, database_id, user_id) WHERE database_id IS NOT NULL AND user_id IS NOT NULL DO UPDATE SET level = EXCLUDED.level, updated_at = now() RETURNING database_id, user_id, level';
export const LIST_DATABASE_GRANTS_SQL =
  'SELECT database_id, user_id, level FROM grants WHERE workspace_id = $1 AND database_id = $2 AND user_id IS NOT NULL ORDER BY user_id ASC';
export const DELETE_DATABASE_GRANT_SQL =
  'DELETE FROM grants WHERE workspace_id = $1 AND database_id = $2 AND user_id = $3';
export const UPSERT_DATABASE_GROUP_GRANT_SQL =
  'INSERT INTO grants (workspace_id, database_id, group_id, level) VALUES ($1, $2, $3, $4) ON CONFLICT (workspace_id, database_id, group_id) WHERE database_id IS NOT NULL AND group_id IS NOT NULL DO UPDATE SET level = EXCLUDED.level, updated_at = now() RETURNING database_id, group_id, level';
export const LIST_DATABASE_GROUP_GRANTS_SQL =
  'SELECT database_id, group_id, level FROM grants WHERE workspace_id = $1 AND database_id = $2 AND group_id IS NOT NULL ORDER BY group_id ASC';
export const DELETE_DATABASE_GROUP_GRANT_SQL =
  'DELETE FROM grants WHERE workspace_id = $1 AND database_id = $2 AND group_id = $3';

export type PostgresDatabaseRowsStoreOptions = {
  readonly pool: Pool;
  /** What day it is for relative dates in filters. Every request for rows or a count reads it once. */
  readonly now?: () => Date;
};
type DbRow = {
  id?: unknown;
  page_id?: unknown;
  values?: unknown;
  name?: unknown;
  type?: unknown;
  kind?: unknown;
  parent_page_id?: unknown;
  database_id?: unknown;
  group_id?: unknown;
  data_source_id?: unknown;
  title?: unknown;
  position?: unknown;
  config?: unknown;
  config_text?: unknown;
  layout_text?: unknown;
  column_types?: unknown;
  user_id?: unknown;
  level?: unknown;
  access_level?: unknown;
  created_time?: unknown;
  last_edited_time?: unknown;
  property_id?: unknown;
  source_row_id?: unknown;
  target_row_id?: unknown;
  count?: unknown;
  values_text?: unknown;
  raw?: unknown;
};
type RowWithChain = DbRow & {
  page_chain: readonly ChainGrantRow[];
  links?: readonly CopiedLink[];
};
type LockedRow = {
  readonly pageId: string;
  readonly values: unknown;
  readonly chain: readonly ChainGrantRow[];
};

function requireUuid(value: unknown, code: string, label: string): string {
  if (!isUuid(value)) throw new NotNoteError(code, `${label} must be a valid UUID`);
  return value.toLowerCase();
}

function oneId(rows: readonly DbRow[]): string {
  const row = rows[0];
  if (row === undefined) throw new Error('Expected RETURNING id row');
  return String(row.id).toLowerCase();
}

/** Lets a statement that ends with `RETURNING` also return the times, if a column needs them. */
function returningTimes(sql: string, types: ReadonlyMap<string, string>): string {
  return hasTimeColumns(types) ? `${sql}, ${rowTimesSql('rows')}` : sql;
}

function toRowDto(row: DbRow | undefined, types: ReadonlyMap<string, string>): DatabaseRowDto {
  if (row === undefined || !isPlainObject(row.values)) throw new Error('Bad row JSONB');
  const id = String(row.id).toLowerCase();
  const pageId = String(row.page_id).toLowerCase();
  const values = structuredClone(row.values);
  if (!hasTimeColumns(types)) return { id, pageId, values };
  const { created_time, last_edited_time } = row;
  if (typeof created_time !== 'string' || typeof last_edited_time !== 'string')
    throw new Error('Expected the times of a row');
  return { id, pageId, values: withRowTimes(values, types, { created_time, last_edited_time }) };
}

/** The database of a row, read again after the locks. A closed one must look like a missing one. */
function requireDatabaseEdit(granted: unknown): void {
  const level = databaseAccessLevel(granted);
  if (level === 'none') throw new NotNoteError('data_source_not_found', 'Not found');
  requireDatabaseLevel(level, 'edit');
}

function requirePageEdit(chain: readonly ChainGrantRow[], userId: string): void {
  const level = pageLevelOf(chain, userId);
  // A hidden row must look exactly like a missing one.
  if (level === 'none') throw new NotNoteError('row_not_found', 'Row not found');
  requireDatabaseLevel(level, 'edit');
}

function requireLockedRow(row: LockedRow | undefined, userId: string): LockedRow {
  if (row === undefined) throw new NotNoteError('row_not_found', 'Row not found');
  requirePageEdit(row.chain, userId);
  return row;
}

function requireNoChildPages(hasChildren: boolean): void {
  if (hasChildren) throw new NotNoteError('page_has_children', 'Page has child pages');
}

function parseDatabaseGrantLevel(value: unknown): AccessLevel {
  if (!isDatabaseGrantLevel(value)) throw new Error('Unexpected grant level in database row');
  return value;
}

function toDatabaseGrantDto(row: DbRow | undefined): DatabaseGrantDto {
  if (row === undefined || typeof row.database_id !== 'string' || typeof row.user_id !== 'string') {
    throw new Error('Unexpected database grant row');
  }
  return {
    databaseId: row.database_id.toLowerCase(),
    userId: row.user_id.toLowerCase(),
    level: parseDatabaseGrantLevel(row.level),
  };
}

function toDatabaseGroupGrantDto(row: DbRow | undefined): DatabaseGroupGrantDto {
  if (
    row === undefined ||
    typeof row.database_id !== 'string' ||
    typeof row.group_id !== 'string'
  ) {
    throw new Error('Unexpected database group grant row');
  }
  return {
    databaseId: row.database_id.toLowerCase(),
    groupId: row.group_id.toLowerCase(),
    level: parseDatabaseGrantLevel(row.level),
  };
}

function toViewDto(row: DbRow | undefined): DatabaseViewDto {
  if (row === undefined || !isPlainObject(row.config)) throw new Error('Bad view row');
  const position = Number(row.position);
  if (!Number.isInteger(position) || position < 0) throw new Error('Bad view position');
  const columns = isPlainObject(row.column_types) ? Object.entries(row.column_types) : [];
  const types = new Map(columns.map(([name, type]) => [name, String(type)]));
  const config = readViewConfig(types, row.config);
  const dto: DatabaseViewDto = {
    id: String(row.id).toLowerCase(),
    dataSourceId: String(row.data_source_id).toLowerCase(),
    name: String(row.name),
    config,
    position,
  };
  if (typeof row.config_text !== 'string') return dto;
  return attachRawViewConfigJson(
    dto,
    withLayoutJson(row.config_text, JSON.stringify(config.layout)),
  );
}

// Allowlist is all DATABASE_PROPERTY_TYPES, not only the four filterable row-value types.
const PROPERTY_TYPE_SET: ReadonlySet<string> = new Set<string>(DATABASE_PROPERTY_TYPES);

function isDatabasePropertyType(value: unknown): value is DatabasePropertyType {
  return typeof value === 'string' && PROPERTY_TYPE_SET.has(value);
}

const typesOf = (columns: readonly DbRow[]): Map<string, string> =>
  new Map(columns.map(({ name, type }) => [String(name), String(type)]));

function toPropertyDtos(rows: readonly DbRow[]): DatabasePropertyDto[] {
  const out: DatabasePropertyDto[] = [];
  for (const { name, type, position } of rows) {
    if (typeof name !== 'string' || !isDatabasePropertyType(type)) continue;
    if (typeof position !== 'number' || !Number.isInteger(position)) continue;
    out.push({ name, type, position });
  }
  return out;
}

function parentPageIdOf(row: DbRow): string | null {
  return isUuid(row.parent_page_id) ? row.parent_page_id.toLowerCase() : null;
}

const NO_PARENT_PAGES: ReadonlySet<string> = new Set();

function toCreatedDatabaseDtos(
  dbs: readonly DbRow[],
  dss: readonly DbRow[],
  props: readonly DbRow[],
  visibleParents: ReadonlySet<string> = NO_PARENT_PAGES,
): CreatedDatabaseDto[] {
  const dsByDb = new Map<string, string>();
  for (const r of dss) {
    const databaseId = String(r.database_id).toLowerCase();
    if (!dsByDb.has(databaseId)) dsByDb.set(databaseId, String(r.id).toLowerCase());
  }
  const propsByDs = new Map<string, DatabasePropertyDto[]>();
  for (const r of props) {
    const type = r.type;
    if (!isDatabasePropertyType(type)) continue;
    const dsId = String(r.data_source_id).toLowerCase();
    const dto: DatabasePropertyDto = {
      name: String(r.name),
      type,
      position: Number(r.position),
    };
    const list = propsByDs.get(dsId);
    if (list === undefined) propsByDs.set(dsId, [dto]);
    else list.push(dto);
  }
  const out: CreatedDatabaseDto[] = [];
  for (const r of dbs) {
    const id = String(r.id).toLowerCase();
    const dataSourceId = dsByDb.get(id);
    if (dataSourceId === undefined) continue;
    const properties = (propsByDs.get(dataSourceId) ?? [])
      .slice()
      .sort((a, b) => a.position - b.position)
      .map((p) => ({ name: p.name, type: p.type, position: p.position }));
    const parentPageId = parentPageIdOf(r);
    const parentId =
      parentPageId !== null && visibleParents.has(parentPageId) ? parentPageId : undefined;
    out.push({
      id,
      dataSourceId,
      title: String(r.title),
      properties,
      ...(parentId === undefined ? {} : { parentId }),
    });
  }
  return out;
}

export function createPostgresDatabaseRowsStore(
  options: PostgresDatabaseRowsStoreOptions,
): DatabaseRowsStore {
  const pool = options.pool;
  const clock = options.now ?? (() => new Date());

  async function member(client: PoolClient, wsId: string, userId: string): Promise<void> {
    const res = await client.query(MEMBERSHIP_SQL, [wsId, userId]);
    if (res.rows.length === 0) throw new NotNoteError('workspace_not_found', 'Workspace not found');
  }

  async function readableParentIds(
    client: PoolClient,
    ws: string,
    userId: string,
    candidates: readonly string[],
  ): Promise<ReadonlySet<string>> {
    if (candidates.length === 0) return NO_PARENT_PAGES;
    const wanted = new Set(candidates);
    const pages = await loadVisiblePages(client, [ws, userId]);
    const out = new Set<string>();
    for (const page of pages) {
      const id = String(page.id).toLowerCase();
      if (page.kind === 'page' && wanted.has(id)) out.add(id);
    }
    return out;
  }

  async function requireParentPageEdit(
    client: PoolClient,
    [ws, parentId, userId]: readonly [ws: string, parentId: string, userId: string],
  ): Promise<void> {
    const page = (await client.query<DbRow>(SELECT_DATABASE_PARENT_SQL, [ws, parentId])).rows[0];
    if (page === undefined || page.kind !== 'page')
      throw new NotNoteError('invalid_parent', 'Parent page does not belong to this workspace');
    const chain = await chainGrantsInTx(client, ws, parentId, userId);
    if (!canWriteUnderParent(chain.grantsByPageId, chain.pageIdChain, userId))
      throw new NotNoteError('forbidden', 'Forbidden');
  }

  /** A concurrent permanent delete of the parent page can make the composite FK reject the insert. */
  async function insertDatabase(
    client: PoolClient,
    [ws, title, parentId]: readonly [ws: string, title: string, parentId: string | null],
  ): Promise<string> {
    try {
      const res = await client.query<DbRow>(INSERT_DATABASE_SQL, [ws, title, parentId]);
      return oneId(res.rows);
    } catch (error) {
      if (isPgCode(error, '23503'))
        throw new NotNoteError('invalid_parent', 'Parent page does not belong to this workspace');
      throw error;
    }
  }

  /** Runs one database lookup; a missing and a denied database are the same to the caller. */
  async function findDatabase(
    client: PoolClient,
    sql: string,
    [ws, db, userId]: readonly [ws: string, db: string, userId: string],
    required: AccessLevel,
  ): Promise<DbRow> {
    const row = (await client.query<DbRow>(sql, [ws, db, userId])).rows[0];
    const level = databaseAccessLevel(row?.access_level);
    if (row === undefined || level === 'none')
      throw new NotNoteError('database_not_found', 'Database not found');
    requireDatabaseLevel(level, required);
    return row;
  }

  async function dsProps(
    c: PoolClient,
    [ws, ds, userId]: readonly [ws: string, ds: string, userId: string],
    required: AccessLevel,
  ): Promise<Map<string, string>> {
    const found = (await c.query<DbRow>(DATA_SOURCE_ID_SQL, [ws, ds, userId])).rows[0];
    const level = databaseAccessLevel(found?.access_level);
    if (found === undefined || level === 'none')
      throw new NotNoteError('data_source_not_found', 'Not found');
    requireDatabaseLevel(level, required);
    const props = await c.query<DbRow>(DATA_SOURCE_PROPERTIES_SQL, [ws, ds]);
    return typesOf(props.rows);
  }

  /** Reads the config of a saved view and checks it against the current columns. */
  async function storedQuery(
    client: PoolClient,
    [ws, ds, viewId]: readonly [ws: string, ds: string, viewId: string],
    types: ReadonlyMap<string, string>,
    page?: ListRowsPage,
  ): Promise<ValidatedViewRowsQuery> {
    const view = (await client.query<DbRow>(SELECT_VIEW_SQL, [ws, ds, viewId])).rows[0];
    if (view === undefined) throw new NotNoteError('view_not_found', 'View not found');
    return validateStoredViewRowsQuery(types, view.config, page, clock());
  }

  /** Reads the rows of a view config without those whose page the caller may not see. */
  async function readRows(
    client: PoolClient,
    [ws, ds, userId]: readonly [ws: string, ds: string, userId: string],
    types: ReadonlyMap<string, string>,
    query: ValidatedViewRowsQuery,
  ): Promise<ListRowsResult> {
    const compiled = buildViewRowsSql(ws, ds, query, userId);
    const res = await client.query<DbRow>(compiled.sql, [...compiled.params]);
    return answerRows(client, [ws, ds, userId], types, res.rows, query.page);
  }

  /** Cuts the page first, so that no links are read for the row that only tells that more exist. */
  async function answerRows(
    client: PoolClient,
    reader: readonly [ws: string, ds: string, userId: string],
    types: ReadonlyMap<string, string>,
    found: readonly DbRow[],
    page: ListRowsPage | undefined,
  ): Promise<ListRowsResult> {
    const result = toListRowsResult(
      found.map((row) => toRowDto(row, types)),
      page,
    );
    return { ...result, rows: await withComputedValues(client, reader, types, result.rows) };
  }

  /**
   * Checks the caller's level on a row that is about to change. It must run after the row or the
   * workspace is locked, so that it sees a revocation that was committed during the wait. The database
   * is checked again for the same reason: a grant on the row page would otherwise hide its revocation.
   */
  async function requireRowEdit(
    client: PoolClient,
    [ws, pageId, userId]: readonly [ws: string, pageId: string, userId: string],
  ): Promise<void> {
    const chain = await client.query<ChainGrantRow>(CHAIN_GRANTS_CTE_SQL, [ws, pageId, userId]);
    requireDatabaseEdit(chain.rows[0]?.database_level);
    requirePageEdit(chain.rows, userId);
  }

  /**
   * Locks the rows of a bulk change and then reads the access to their pages, like `requireRowEdit`.
   * It must run after every other lock. Missing rows are left out, and the caller still has to check
   * each row with `requireLockedRow`.
   */
  async function lockRows(
    client: PoolClient,
    [ws, ds, userId]: readonly [ws: string, ds: string, userId: string],
    rowIds: readonly string[],
  ): Promise<ReadonlyMap<string, LockedRow>> {
    const locked = await client.query<DbRow>(LOCK_ROWS_SQL, [ws, ds, rowIds]);
    const pageIds = locked.rows.map((row) => String(row.page_id).toLowerCase());
    const read = await client.query<RowWithChain>(PAGE_CHAINS_SQL, [ws, pageIds, userId]);
    const chains = new Map<string, readonly ChainGrantRow[]>();
    for (const { page_id: pageId, page_chain: chain } of read.rows) {
      // All rows belong to one database, so this is not the error of a single row.
      requireDatabaseEdit(chain[0]?.database_level);
      chains.set(String(pageId).toLowerCase(), chain);
    }
    const found = new Map<string, LockedRow>();
    for (const [index, { id, values }] of locked.rows.entries()) {
      const pageId = pageIds[index];
      const chain = pageId === undefined ? undefined : chains.get(pageId);
      if (pageId === undefined || chain === undefined) throw new Error('Expected a row page');
      found.set(String(id).toLowerCase(), { pageId, values, chain });
    }
    return found;
  }

  /** Reads one row without a lock. A row whose page the caller may not see counts as missing. */
  async function visibleRow(
    client: PoolClient,
    [ws, ds, rowId, userId]: readonly [ws: string, ds: string, rowId: string, userId: string],
    sql: string = SELECT_ROW_SQL,
  ): Promise<RowWithChain> {
    const found = await client.query<RowWithChain>(sql, [ws, ds, rowId, userId]);
    const row = found.rows[0];
    if (row === undefined || pageLevelOf(row.page_chain, userId) === 'none')
      throw new NotNoteError('row_not_found', 'Row not found');
    return row;
  }

  /** The relation columns of a request may lead only to data sources that the caller may read. */
  async function requireRelationTargets(
    client: PoolClient,
    [ws, userId]: readonly [ws: string, userId: string],
    properties: readonly CreateDatabasePropertyInput[],
  ): Promise<void> {
    for (const { type, config } of properties) {
      const target = type === 'relation' ? readRelationConfig(config) : undefined;
      if (target !== undefined) await dsProps(client, [ws, target.dataSourceId, userId], 'read');
    }
  }

  /**
   * Checks new rollups. `columns` are those of their data source, or that it will have. It must run
   * under a workspace lock that excludes column changes, because the config stores names of columns.
   */
  async function requireRollups(
    client: PoolClient,
    [ws, userId]: readonly [ws: string, userId: string],
    properties: readonly Omit<CreateDatabasePropertyInput, 'name'>[],
    columns: readonly { readonly name: string; readonly config?: unknown }[],
  ): Promise<void> {
    for (const { type, config } of properties) {
      const rollup = type === 'rollup' ? readRollupConfig(config) : undefined;
      if (rollup === undefined) continue;
      const target = rollupTarget(rollup, columns);
      const types = await dsProps(client, [ws, target, userId], 'read');
      requireRollupType(rollup, types.get(rollup.property));
    }
  }

  async function requireRollup(
    client: PoolClient,
    [ws, ds, userId]: readonly [ws: string, ds: string, userId: string],
    property: Omit<CreateDatabasePropertyInput, 'name'>,
  ): Promise<void> {
    if (property.type !== 'rollup') return;
    const relations = await client.query<{ name: string; config: unknown }>(RELATION_COLUMNS_SQL, [
      ws,
      ds,
    ]);
    await requireRollups(client, [ws, userId], [property], relations.rows);
  }

  /** Writes new rows with their pages and links, after `shareColumns`. Checks everything first. */
  async function insertRows(
    client: PoolClient,
    [ws, ds, userId]: readonly [ws: string, ds: string, userId: string],
    types: ReadonlyMap<string, string>,
    items: readonly ValidatedRowValues[],
  ): Promise<DatabaseRowDto[]> {
    const changes: LinkChange[] = [];
    if (items.some(({ links }) => links !== undefined)) {
      const all = items.flatMap(({ links }) => [...(links?.values() ?? [])].flat());
      const targets = [...new Set(all)];
      await lockLinkedRows(client, ws, targets, SHARE_LINKED_ROWS_SQL);
      const check = await linkChecker(client, [ws, ds, userId], [], targets);
      for (const { links } of items) changes.push(check(links));
    }
    const newValues = items.map((item) => item.values);
    await storeNewOptions(client, [ws, ds, userId], types, newValues);
    const created: DatabaseRowDto[] = [];
    for (const item of items) created.push(await insertRow(client, [ws, ds], types, item));
    const linked = created.map(({ id }, i) => ({
      removed: [],
      added: [],
      ...changes[i],
      rowId: id,
    }));
    await storeLinks(client, ws, linked);
    return withComputedValues(client, [ws, ds, userId], types, created);
  }

  /** Writes a new row together with its page. `shareColumns` and the checks must run before it. */
  async function insertRow(
    client: PoolClient,
    [ws, ds]: readonly [ws: string, ds: string],
    types: ReadonlyMap<string, string>,
    { values, pageTitle }: ValidatedRowValues,
    rawValues?: string,
  ): Promise<DatabaseRowDto> {
    const page = await client.query<DbRow>(INSERT_ROW_PAGE_SQL, [ws, pageTitle]);
    const params = [ws, ds, oneId(page.rows), rawValues ?? JSON.stringify(values)];
    const sql = returningTimes(INSERT_DATABASE_ROW_SQL, types);
    return toRowDto((await client.query<DbRow>(sql, params)).rows[0], types);
  }

  async function storeRowChange(
    client: PoolClient,
    [ws, ds, rowId]: readonly [ws: string, ds: string, rowId: string],
    types: ReadonlyMap<string, string>,
    { values, pageTitle }: RowChange,
  ): Promise<DatabaseRowDto> {
    const params = [ws, ds, rowId, JSON.stringify(values)];
    const sql = returningTimes(UPDATE_ROW_VALUES_SQL, types);
    const updated = toRowDto((await client.query<DbRow>(sql, params)).rows[0], types);
    if (pageTitle !== undefined)
      await client.query(SYNC_ROW_PAGE_TITLE_SQL, [ws, updated.pageId, pageTitle]);
    return updated;
  }

  /**
   * Keeps the columns as they are until the transaction ends, so it must run before `dsProps`. The
   * foreign keys of a new row lock the workspace anyway, and a rename or deletion of a column does not
   * block that lock. Taking it only after the data source can still deadlock with one of them, when
   * another column change is queued for the workspace between the two. New links have such a foreign
   * key too, so a change of rows locks the workspace if its `body` may have some.
   */
  async function shareColumns(
    client: PoolClient,
    [ws, ds]: readonly [ws: string, ds: string],
    write: 'insert' | { readonly body: unknown },
  ): Promise<void> {
    if (write === 'insert') await client.query(SHARE_WORKSPACE_SQL, [ws]);
    else if (rowIdsToLink(write.body).length > 0)
      await client.query(SHARE_WORKSPACE_FOR_LINKS_SQL, [ws]);
    await client.query(SHARE_DATA_SOURCE_SQL, [ws, ds]);
  }

  /** Checks access, takes the locks of a column change, and only then reads the columns. */
  async function lockProperty(
    client: PoolClient,
    [ws, ds, userId]: readonly [ws: string, ds: string, userId: string],
    propertyName: string,
  ): Promise<{ current: DatabasePropertyDto; columns: readonly DbRow[] }> {
    await member(client, ws, userId);
    await dsProps(client, [ws, ds, userId], 'edit');
    await client.query(RENAME_LOCK_WORKSPACE_SQL, [ws]);
    await client.query(LOCK_DATA_SOURCE_SQL, [ws, ds]);
    const columns = (await client.query<DbRow>(LIST_DATA_SOURCE_PROPERTIES_SQL, [ws, ds])).rows;
    const current = toPropertyDtos(columns).find((p) => p.name === propertyName);
    if (current === undefined) throw new NotNoteError('property_not_found', 'Property not found');
    return { current, columns };
  }

  /** Column types read again under the workspace lock, which a rename or deletion holds too. */
  async function lockedTypes(
    client: PoolClient,
    ws: string,
    ds: string,
  ): Promise<Map<string, string>> {
    const props = await client.query<DbRow>(DATA_SOURCE_PROPERTIES_SQL, [ws, ds]);
    return typesOf(props.rows);
  }

  async function databaseDto(
    client: PoolClient,
    ws: string,
    dbId: string,
    dbRow: DbRow,
    visibleParents: ReadonlySet<string>,
  ): Promise<CreatedDatabaseDto> {
    const dsRes = await client.query<DbRow>(DATABASE_DATA_SOURCES_SQL, [ws, dbId]);
    const firstDs = dsRes.rows[0];
    const firstDsId = firstDs === undefined ? '' : String(firstDs.id).toLowerCase();
    const propRes =
      firstDsId === ''
        ? { rows: [] as DbRow[] }
        : await client.query<DbRow>(DATABASE_PROPERTIES_SQL, [ws, firstDsId]);
    const dto = toCreatedDatabaseDtos([dbRow], dsRes.rows, propRes.rows, visibleParents)[0];
    if (dto === undefined) throw new NotNoteError('database_not_found', 'Database not found');
    return dto;
  }

  return {
    async createDatabase(userId, wsId, body) {
      const ws = requireUuid(wsId, 'invalid_workspace_id', 'Workspace ID');
      const input = validateCreateDatabaseInput(body);
      return withWorkspaceTransaction(pool, ws, async (client) => {
        await member(client, ws, userId);
        const parentId = input.parentId ?? null;
        if (parentId !== null) await requireParentPageEdit(client, [ws, parentId, userId]);
        if (input.properties.some(({ type }) => type === 'rollup'))
          await client.query(RENAME_LOCK_WORKSPACE_SQL, [ws]);
        await requireRelationTargets(client, [ws, userId], input.properties);
        await requireRollups(client, [ws, userId], input.properties, input.properties);
        requireFormulas(input.properties, typesOf(input.properties));
        const databaseId = await insertDatabase(client, [ws, input.title, parentId]);
        const dsRes = await client.query<DbRow>(INSERT_DATA_SOURCE_SQL, [
          ws,
          databaseId,
          input.title,
        ]);
        const dataSourceId = oneId(dsRes.rows);
        for (const [position, p] of input.properties.entries()) {
          await client.query(INSERT_PROPERTY_SQL, [ws, dataSourceId, p.name, p.type, position]);
          await writeConfig(client, [ws, dataSourceId, p.name], p.config);
        }
        const properties = input.properties.map(({ name, type }, position) => {
          return { name, type, position };
        });
        const database = {
          id: databaseId,
          dataSourceId,
          title: input.title,
          properties,
          ...(parentId === null ? {} : { parentId }),
        };
        await addConfigs(client, [ws, userId], [database]);
        return database;
      });
    },

    async addRow(userId, wsId, dsId, values: RowValues) {
      const ws = requireUuid(wsId, 'invalid_workspace_id', 'Workspace ID');
      const ds = requireUuid(dsId, 'invalid_data_source_id', 'Data source ID');
      if (!isPlainObject(values)) throw new NotNoteError('invalid_body', 'values must be object');
      return withWorkspaceTransaction(pool, ws, async (client) => {
        await member(client, ws, userId);
        await shareColumns(client, [ws, ds], 'insert');
        const types = await dsProps(client, [ws, ds, userId], 'edit');
        const valid = validateRowValues(values, types);
        const [created] = await insertRows(client, [ws, ds, userId], types, [valid]);
        if (created === undefined) throw new Error('Expected a new row');
        return created;
      });
    },

    async duplicateRow(userId, wsId, dsId, rowId, body?: unknown) {
      const ws = requireUuid(wsId, 'invalid_workspace_id', 'Workspace ID');
      const ds = requireUuid(dsId, 'invalid_data_source_id', 'Data source ID');
      const rid = requireUuid(rowId, 'invalid_body', 'Row ID');
      return withWorkspaceTransaction(pool, ws, async (client) => {
        await member(client, ws, userId);
        await shareColumns(client, [ws, ds], 'insert');
        const types = await dsProps(client, [ws, ds, userId], 'edit');
        const sql = hasRelationColumns(types) ? SELECT_ROW_WITH_LINKS_SQL : SELECT_ROW_SQL;
        const { values, links = [] } = await visibleRow(client, [ws, ds, rid, userId], sql);
        requireNoCopyOptions(body);
        const copy = copyRowValues(values, types);
        // A target that was deleted since then has taken its links along.
        const targets = links.map((link) => link.targetId);
        const left = await lockLinkedRows(client, ws, targets, SHARE_LINKED_ROWS_SQL);
        await storeNewOptions(client, [ws, ds, userId], types, [copy.values]);
        const created = await insertRow(client, [ws, ds], types, copy);
        const added = links.filter((link) => left.has(link.targetId));
        await storeLinks(client, ws, [{ rowId: created.id, removed: [], added }]);
        const [answer] = await withComputedValues(client, [ws, ds, userId], types, [created]);
        return answer ?? created;
      });
    },

    async preflightDuplicateRows(userId, wsId, dsId, rowIds) {
      const ws = requireUuid(wsId, 'invalid_workspace_id', 'Workspace ID');
      const ds = requireUuid(dsId, 'invalid_data_source_id', 'Data source ID');
      return withWorkspaceTransaction(pool, ws, async (client) => {
        await member(client, ws, userId);
        await shareColumns(client, [ws, ds], 'insert');
        await dsProps(client, [ws, ds, userId], 'edit');
        const ids = normalizeDuplicateRowIds(rowIds);
        if (ids.length === 0) return { copyable: 0, skipped: 0 };
        const found = await client.query<RowWithChain>(SELECT_ROWS_FOR_DUPLICATE_SQL, [
          ws,
          ds,
          ids,
          userId,
        ]);
        let copyable = 0;
        for (const row of found.rows) {
          if (!Array.isArray(row.page_chain) || row.page_chain.length === 0) continue;
          if (pageLevelOf(row.page_chain, userId) === 'none') continue;
          copyable += 1;
        }
        return { copyable, skipped: ids.length - copyable };
      });
    },

    async duplicateRows(userId, wsId, dsId, rowIds) {
      const ws = requireUuid(wsId, 'invalid_workspace_id', 'Workspace ID');
      const ds = requireUuid(dsId, 'invalid_data_source_id', 'Data source ID');
      return withWorkspaceTransaction(pool, ws, async (client) => {
        await member(client, ws, userId);
        await shareColumns(client, [ws, ds], 'insert');
        const types = await dsProps(client, [ws, ds, userId], 'edit');
        const ids = normalizeDuplicateRowIds(rowIds);
        if (ids.length === 0) return { created: [], skipped: 0 };
        const sql = hasRelationColumns(types)
          ? SELECT_ROWS_FOR_DUPLICATE_WITH_LINKS_SQL
          : SELECT_ROWS_FOR_DUPLICATE_SQL;
        const found = await client.query<RowWithChain>(sql, [ws, ds, ids, userId]);
        const byId = new Map<string, RowWithChain>();
        for (const row of found.rows) byId.set(String(row.id).toLowerCase(), row);
        const staged: {
          readonly sourceRowId: string;
          readonly sourcePageId: string;
          readonly copy: ValidatedRowValues;
          readonly links: readonly CopiedLink[];
          rawValues: string;
        }[] = [];
        let skipped = 0;
        for (const rid of ids) {
          const row = byId.get(rid);
          if (
            row === undefined ||
            !Array.isArray(row.page_chain) ||
            row.page_chain.length === 0 ||
            pageLevelOf(row.page_chain, userId) === 'none'
          ) {
            skipped += 1;
            continue;
          }
          if (typeof row.values_text !== 'string') throw new Error('Expected raw row values');
          staged.push({
            sourceRowId: rid,
            sourcePageId: String(row.page_id).toLowerCase(),
            copy: copyDuplicateRowValues(row.values, types),
            links: row.links ?? [],
            rawValues: row.values_text,
          });
        }
        if (staged.length === 0) return { created: [], skipped };
        const titleProp = firstTitleProperty(types);
        const titled = staged.filter((item) => item.copy.pageTitle !== '');
        if (titleProp !== undefined && titled.length > 0) {
          const transformed = await client.query<DbRow>(DUPLICATE_ROW_VALUES_SQL, [
            titleProp,
            titled.map((item) => item.sourceRowId),
            titled.map((item) => item.rawValues),
            titled.map((item) => item.copy.pageTitle),
          ]);
          const rawById = new Map<string, string>();
          for (const row of transformed.rows) {
            if (typeof row.id !== 'string' || typeof row.raw !== 'string') {
              throw new Error('Bad duplicate row values');
            }
            rawById.set(row.id.toLowerCase(), row.raw);
          }
          for (const item of titled) {
            const raw = rawById.get(item.sourceRowId);
            if (raw !== undefined) item.rawValues = raw;
          }
        }
        const targets = [
          ...new Set(staged.flatMap((item) => item.links.map((link) => link.targetId))),
        ];
        const left = await lockLinkedRows(client, ws, targets, SHARE_LINKED_ROWS_SQL);
        await storeNewOptions(
          client,
          [ws, ds, userId],
          types,
          staged.map((item) => item.copy.values),
        );
        const created: DuplicateRowsCreated[] = [];
        const changes: (LinkChange & { readonly rowId: string })[] = [];
        for (const item of staged) {
          const row = await insertRow(client, [ws, ds], types, item.copy, item.rawValues);
          created.push({ rowId: row.id, pageId: row.pageId, sourcePageId: item.sourcePageId });
          const added = item.links
            .filter((link) => left.has(link.targetId.toLowerCase()))
            .map((link) => ({
              propertyId: link.propertyId,
              targetId: link.targetId.toLowerCase(),
              position: link.position,
            }));
          if (added.length > 0) changes.push({ rowId: row.id, removed: [], added });
        }
        if (changes.length > 0) await storeLinks(client, ws, changes);
        return { created, skipped };
      });
    },

    async bulkAddRows(userId, wsId, dsId, body: unknown) {
      const ws = requireUuid(wsId, 'invalid_workspace_id', 'Workspace ID');
      const ds = requireUuid(dsId, 'invalid_data_source_id', 'Data source ID');
      return withWorkspaceTransaction(pool, ws, async (client) => {
        await member(client, ws, userId);
        await shareColumns(client, [ws, ds], 'insert');
        const types = await dsProps(client, [ws, ds, userId], 'edit');
        return insertRows(client, [ws, ds, userId], types, validateBulkRowItems(body, types));
      });
    },

    async updateRow(userId, wsId, dsId, rowId, body: unknown) {
      const ws = requireUuid(wsId, 'invalid_workspace_id', 'Workspace ID');
      const ds = requireUuid(dsId, 'invalid_data_source_id', 'Data source ID');
      const rid = requireUuid(rowId, 'invalid_body', 'Row ID');
      return withWorkspaceTransaction(pool, ws, async (client) => {
        await member(client, ws, userId);
        await shareColumns(client, [ws, ds], { body });
        const types = await dsProps(client, [ws, ds, userId], 'edit');
        const targets = rowIdsToLink(body, types);
        if (targets.length > 0)
          await lockLinkedRows(client, ws, [rid, ...targets], LOCK_LINKED_ROWS_SQL);
        const locked = await client.query<DbRow>(SELECT_ROW_FOR_UPDATE_SQL, [ws, ds, rid]);
        const currentRow = locked.rows[0];
        if (currentRow === undefined) throw new NotNoteError('row_not_found', 'Row not found');
        await requireRowEdit(client, [ws, String(currentRow.page_id).toLowerCase(), userId]);
        const patch = parseRowPatchBody(body);
        const change = mergeRowPatch(currentRow.values, patch, types);
        if (change.links !== undefined) {
          const check = await linkChecker(client, [ws, ds, userId], [rid], targets);
          await storeLinks(client, ws, [{ ...check(change.links, rid), rowId: rid }]);
        }
        await storeNewOptions(client, [ws, ds, userId], types, [patch]);
        const updated = await storeRowChange(client, [ws, ds, rid], types, change);
        const [answer] = await withComputedValues(client, [ws, ds, userId], types, [updated]);
        return answer ?? updated;
      });
    },

    async bulkUpdateRows(userId, wsId, dsId, body: unknown) {
      const ws = requireUuid(wsId, 'invalid_workspace_id', 'Workspace ID');
      const ds = requireUuid(dsId, 'invalid_data_source_id', 'Data source ID');
      return withWorkspaceTransaction(pool, ws, async (client) => {
        await member(client, ws, userId);
        await shareColumns(client, [ws, ds], { body });
        const types = await dsProps(client, [ws, ds, userId], 'edit');
        const items = parseBulkRowPatches(body);
        const rowIds = items.map((item) => item.rowId);
        const targets = rowIdsToLink(body, types);
        if (targets.length > 0)
          await lockLinkedRows(client, ws, [...rowIds, ...targets], LOCK_LINKED_ROWS_SQL);
        const locked = await lockRows(client, [ws, ds, userId], rowIds);
        const linking = items.some(({ patch }) =>
          Object.keys(patch).some((name) => types.get(name) === 'relation'),
        );
        const check = linking
          ? await linkChecker(client, [ws, ds, userId], rowIds, targets)
          : undefined;
        const changes = items.map(({ rowId, patch }, index) =>
          atBulkItem(index, () => {
            const row = requireLockedRow(locked.get(rowId), userId);
            const change = mergeRowPatch(row.values, patch, types);
            return { rowId, change, links: check?.(change.links, rowId) };
          }),
        );
        const patches = items.map((item) => item.patch);
        await storeNewOptions(client, [ws, ds, userId], types, patches);
        const updated: DatabaseRowDto[] = [];
        for (const { rowId, change } of changes)
          updated.push(await storeRowChange(client, [ws, ds, rowId], types, change));
        const linked = changes.flatMap(({ rowId, links }) =>
          links === undefined ? [] : [{ ...links, rowId }],
        );
        await storeLinks(client, ws, linked);
        return withComputedValues(client, [ws, ds, userId], types, updated);
      });
    },

    async deleteRow(userId, wsId, dsId, rowId) {
      const ws = requireUuid(wsId, 'invalid_workspace_id', 'Workspace ID');
      const ds = requireUuid(dsId, 'invalid_data_source_id', 'Data source ID');
      const rid = requireUuid(rowId, 'invalid_body', 'Row ID');
      return withWorkspaceTransaction(pool, ws, async (client) => {
        await member(client, ws, userId);
        await dsProps(client, [ws, ds, userId], 'edit');
        await client.query(LOCK_WORKSPACE_SQL, [ws]);
        const locked = await client.query<DbRow>(SELECT_ROW_PAGE_FOR_UPDATE_SQL, [ws, ds, rid]);
        const currentRow = locked.rows[0];
        if (currentRow === undefined) throw new NotNoteError('row_not_found', 'Row not found');
        const pageId = String(currentRow.page_id).toLowerCase();
        await requireRowEdit(client, [ws, pageId, userId]);
        const children = await client.query(CHILD_PAGE_SQL, [ws, pageId]);
        requireNoChildPages(children.rows.length > 0);
        await client.query(DELETE_PAGE_SQL, [ws, pageId]);
      });
    },

    async bulkDeleteRows(userId, wsId, dsId, body: unknown) {
      const ws = requireUuid(wsId, 'invalid_workspace_id', 'Workspace ID');
      const ds = requireUuid(dsId, 'invalid_data_source_id', 'Data source ID');
      await withWorkspaceTransaction(pool, ws, async (client) => {
        await member(client, ws, userId);
        await dsProps(client, [ws, ds, userId], 'edit');
        const rowIds = parseBulkRowIds(body);
        await client.query(LOCK_WORKSPACE_SQL, [ws]);
        const locked = await lockRows(client, [ws, ds, userId], rowIds);
        const inOrder = rowIds.flatMap((rowId) => locked.get(rowId)?.pageId ?? []);
        const parents = await client.query<{ parent_id: unknown }>(PAGES_WITH_CHILDREN_SQL, [
          ws,
          inOrder,
        ]);
        const withChildren = new Set(
          parents.rows.map((row) => String(row.parent_id).toLowerCase()),
        );
        const pageIds = rowIds.map((rowId, index) =>
          atBulkItem(index, () => {
            const { pageId } = requireLockedRow(locked.get(rowId), userId);
            requireNoChildPages(withChildren.has(pageId));
            return pageId;
          }),
        );
        for (const pageId of pageIds) await client.query(DELETE_PAGE_SQL, [ws, pageId]);
      });
    },

    async getRow(userId, wsId, dsId, rowId) {
      const ws = requireUuid(wsId, 'invalid_workspace_id', 'Workspace ID');
      const ds = requireUuid(dsId, 'invalid_data_source_id', 'Data source ID');
      const rid = requireUuid(rowId, 'invalid_body', 'Row ID');
      return withWorkspaceTransaction(pool, ws, async (client) => {
        await member(client, ws, userId);
        const types = await dsProps(client, [ws, ds, userId], 'read');
        const sql = hasTimeColumns(types) ? SELECT_ROW_WITH_TIMES_SQL : SELECT_ROW_SQL;
        const row = toRowDto(await visibleRow(client, [ws, ds, rid, userId], sql), types);
        const [answer] = await withComputedValues(client, [ws, ds, userId], types, [row]);
        return answer ?? row;
      });
    },

    async listRows(userId, wsId, dsId, query) {
      const ws = requireUuid(wsId, 'invalid_workspace_id', 'Workspace ID');
      const ds = requireUuid(dsId, 'invalid_data_source_id', 'Data source ID');
      return withWorkspaceTransaction(pool, ws, async (client) => {
        await member(client, ws, userId);
        const types = await dsProps(client, [ws, ds, userId], 'read');
        const validated = validateListRowsQuery(types, query, clock());
        const compiled = buildListRowsSql(ws, ds, validated, userId);
        const res = await client.query<DbRow>(compiled.sql, [...compiled.params]);
        return answerRows(client, [ws, ds, userId], types, res.rows, validated.page);
      });
    },

    async exportRows(userId, wsId, dsId, query) {
      const ws = requireUuid(wsId, 'invalid_workspace_id', 'Workspace ID');
      const ds = requireUuid(dsId, 'invalid_data_source_id', 'Data source ID');
      return withWorkspaceTransaction(pool, ws, async (client) => {
        await member(client, ws, userId);
        const types = await dsProps(client, [ws, ds, userId], 'read');
        const validated = validateExportRowsQuery(types, query, clock());
        const { page } = validated;
        const titleRow = (await client.query<DbRow>(EXPORT_DATABASE_TITLE_SQL, [ws, ds])).rows[0];
        if (titleRow === undefined || typeof titleRow.title !== 'string')
          throw new NotNoteError('data_source_not_found', 'Not found');
        const propRes = await client.query<DbRow>(LIST_DATA_SOURCE_PROPERTIES_SQL, [ws, ds]);
        const properties = toPropertyDtos(propRes.rows);
        // One row statement from the list query builder, binding limit + 1 to decide `truncated`.
        const compiled = buildListRowsSql(ws, ds, validated, userId);
        const res = await client.query<DbRow>(compiled.sql, [...compiled.params]);
        const found = res.rows.slice(0, page.limit).map((row) => toRowDto(row, types));
        const rows = await withComputedValues(client, [ws, ds, userId], types, found);
        return {
          title: titleRow.title,
          properties,
          rows,
          truncated: res.rows.length > page.limit,
        };
      });
    },

    async importCsvRows(userId, wsId, dsId, csv: string, options: CsvImportOptions) {
      const ws = requireUuid(wsId, 'invalid_workspace_id', 'Workspace ID');
      const ds = requireUuid(dsId, 'invalid_data_source_id', 'Data source ID');
      if (typeof csv !== 'string') throw new NotNoteError('invalid_csv', 'CSV body must be text');
      return withWorkspaceTransaction(pool, ws, async (client) => {
        await member(client, ws, userId);
        await shareColumns(client, [ws, ds], 'insert');
        const types = await dsProps(client, [ws, ds, userId], 'edit');
        const propRows = await client.query<DbRow>(LIST_DATA_SOURCE_PROPERTIES_SQL, [ws, ds]);
        const properties = toPropertyDtos(propRows.rows);
        const records = parseCsvCells(csv, CSV_IMPORT_MAX_ROWS + 1);
        const plan = planCsvImport(properties, records, options);
        const result = toCsvImportResult(plan, options.atomic);
        if (result.created > 0) {
          await insertRows(client, [ws, ds, userId], types, plan.validItems);
        }
        return result;
      });
    },

    async listDatabases(userId, wsId) {
      const ws = requireUuid(wsId, 'invalid_workspace_id', 'Workspace ID');
      return withWorkspaceTransaction(pool, ws, async (client) => {
        await member(client, ws, userId);
        const dbsRes = await client.query<DbRow>(LIST_DATABASES_SQL, [ws, userId]);
        const visible = dbsRes.rows.filter((r) => databaseAccessLevel(r.access_level) !== 'none');
        const parentIds = [
          ...new Set(visible.map(parentPageIdOf).filter((id): id is string => id !== null)),
        ];
        const visibleParents = await readableParentIds(client, ws, userId, parentIds);
        const dsRes = await client.query<DbRow>(LIST_DATA_SOURCES_SQL, [ws]);
        const propRes = await client.query<DbRow>(LIST_PROPERTIES_SQL, [ws]);
        const databases = toCreatedDatabaseDtos(visible, dsRes.rows, propRes.rows, visibleParents);
        return addConfigs(client, [ws, userId], databases);
      });
    },

    async getDatabase(userId, wsId, databaseId) {
      const ws = requireUuid(wsId, 'invalid_workspace_id', 'Workspace ID');
      const dbId = requireUuid(databaseId, 'invalid_body', 'Database ID');
      return withWorkspaceTransaction(pool, ws, async (client) => {
        await member(client, ws, userId);
        const row = await findDatabase(client, SELECT_DATABASE_SQL, [ws, dbId, userId], 'read');
        const parentId = parentPageIdOf(row);
        const visibleParents =
          parentId === null
            ? NO_PARENT_PAGES
            : await readableParentIds(client, ws, userId, [parentId]);
        const database = await databaseDto(client, ws, dbId, row, visibleParents);
        await addConfigs(client, [ws, userId], [database]);
        return database;
      });
    },

    async renameDatabase(userId, wsId, databaseId, body: unknown) {
      const ws = requireUuid(wsId, 'invalid_workspace_id', 'Workspace ID');
      const dbId = requireUuid(databaseId, 'invalid_body', 'Database ID');
      return withWorkspaceTransaction(pool, ws, async (client) => {
        await member(client, ws, userId);
        const target = [ws, dbId, userId] as const;
        await findDatabase(client, SELECT_DATABASE_FOR_UPDATE_SQL, target, 'edit');
        const storedTitle = validateRenameDatabaseTitle(body);
        await client.query(UPDATE_DATABASE_TITLE_SQL, [ws, dbId, storedTitle]);
        const row = await findDatabase(client, SELECT_DATABASE_SQL, target, 'edit');
        const parentId = parentPageIdOf(row);
        const visibleParents =
          parentId === null
            ? NO_PARENT_PAGES
            : await readableParentIds(client, ws, userId, [parentId]);
        const database = await databaseDto(client, ws, dbId, row, visibleParents);
        await addConfigs(client, [ws, userId], [database]);
        return database;
      });
    },

    async duplicateDatabase(userId, wsId, databaseId, options?: DuplicateDatabaseOptions) {
      const ws = requireUuid(wsId, 'invalid_workspace_id', 'Workspace ID');
      const dbId = requireUuid(databaseId, 'invalid_body', 'Database ID');
      return withWorkspaceTransaction(pool, ws, async (client) => {
        await member(client, ws, userId);
        await client.query(LOCK_WORKSPACE_SQL, [ws]);
        const row = await findDatabase(
          client,
          SELECT_DATABASE_DUPLICATE_SOURCE_SQL,
          [ws, dbId, userId],
          'read',
        );
        const source = await databaseDto(client, ws, dbId, row, NO_PARENT_PAGES);
        await addConfigs(client, [ws, userId], [source]);
        const sourceParentId = parentPageIdOf(row);
        const copyParents =
          sourceParentId === null
            ? NO_PARENT_PAGES
            : await readableParentIds(client, ws, userId, [sourceParentId]);
        const copyParentId =
          sourceParentId !== null && copyParents.has(sourceParentId) ? sourceParentId : null;
        const input = buildDuplicateDatabaseInput(source.title, source.properties);
        await requireRelationTargets(client, [ws, userId], input.properties);
        await requireRollups(client, [ws, userId], input.properties, input.properties);
        requireFormulas(input.properties, typesOf(input.properties));
        const includeRows = options?.includeRows !== false;
        const sourceTypes = new Map(source.properties.map((p) => [p.name, p.type]));
        const copied: {
          sourceId: string;
          sourcePageId: string;
          values: RowValues;
          pageTitle: string;
          rawValues: string;
        }[] = [];
        let skipped = 0;
        if (includeRows) {
          const totalRow = (
            await client.query<DbRow>(COUNT_DATA_SOURCE_ROWS_SQL, [ws, source.dataSourceId])
          ).rows[0];
          const total = Number(totalRow?.count);
          if (!Number.isInteger(total) || total < 0) throw new Error('Expected a row count');
          assertDuplicateDatabaseRowLimit(total);
          if (total > 0) {
            const compiled = buildListRowsSql(
              ws,
              source.dataSourceId,
              { page: { limit: MAX_DUPLICATE_DATABASE_ROWS, offset: 0 } },
              userId,
              ', r.values::text AS values_text',
            );
            const found = (await client.query<DbRow>(compiled.sql, [...compiled.params])).rows;
            for (const foundRow of found) {
              const sourceId = String(foundRow.id).toLowerCase();
              const sourcePageId = String(foundRow.page_id).toLowerCase();
              const { values, pageTitle } = validateRowValues(foundRow.values, sourceTypes);
              if (typeof foundRow.values_text !== 'string')
                throw new Error('Expected raw row values');
              copied.push({
                sourceId,
                sourcePageId,
                values,
                pageTitle,
                rawValues: foundRow.values_text,
              });
            }
            skipped = total - copied.length;
          }
        }
        const newDatabaseId = await insertDatabase(client, [ws, input.title, copyParentId]);
        const dsRes = await client.query<DbRow>(INSERT_DATA_SOURCE_SQL, [
          ws,
          newDatabaseId,
          input.title,
        ]);
        const dataSourceId = oneId(dsRes.rows);
        for (const [position, p] of input.properties.entries()) {
          await client.query(INSERT_PROPERTY_SQL, [ws, dataSourceId, p.name, p.type, position]);
          await writeConfig(client, [ws, dataSourceId, p.name], p.config);
        }
        let links: DbRow[] = [];
        let sourceNameById = new Map<string, string>();
        let newIdByName = new Map<string, string>();
        if (copied.length > 0 && source.properties.some((p) => p.type === 'relation')) {
          const sourceProps = (
            await client.query<DbRow>(DATA_SOURCE_PROPERTY_IDS_SQL, [ws, source.dataSourceId])
          ).rows;
          const newProps = (
            await client.query<DbRow>(DATA_SOURCE_PROPERTY_IDS_SQL, [ws, dataSourceId])
          ).rows;
          sourceNameById = new Map(
            sourceProps.map((p) => [String(p.id).toLowerCase(), String(p.name)]),
          );
          newIdByName = new Map(newProps.map((p) => [String(p.name), String(p.id).toLowerCase()]));
          const relationNames = new Set(
            source.properties.filter((p) => p.type === 'relation').map((p) => p.name),
          );
          const relationIds = sourceProps
            .filter((p) => relationNames.has(String(p.name)))
            .map((p) => String(p.id).toLowerCase());
          links = (
            await client.query<DbRow>(DUPLICATE_LINKS_SQL, [
              ws,
              relationIds,
              copied.map((item) => item.sourceId),
              userId,
            ])
          ).rows;
        }
        const newTypes = typesOf(input.properties);
        const rowIdBySource = new Map<string, string>();
        const pageCopies: DuplicateDatabaseRowCopy[] = [];
        for (const item of copied) {
          const created = await insertRow(
            client,
            [ws, dataSourceId],
            newTypes,
            { values: item.values, pageTitle: item.pageTitle },
            item.rawValues,
          );
          rowIdBySource.set(item.sourceId, created.id);
          pageCopies.push({ sourcePageId: item.sourcePageId, pageId: created.pageId });
        }
        if (links.length > 0) {
          const propertyIds: string[] = [];
          const sourceRowIds: string[] = [];
          const targetRowIds: string[] = [];
          const positions: number[] = [];
          for (const link of links) {
            const propertyId = link.property_id;
            const sourceRowId = link.source_row_id;
            const targetRowId = link.target_row_id;
            const position = Number(link.position);
            const sourceName =
              propertyId === undefined
                ? undefined
                : sourceNameById.get(String(propertyId).toLowerCase());
            const newPropertyId =
              sourceName === undefined ? undefined : newIdByName.get(sourceName);
            const newSourceRowId =
              sourceRowId === undefined
                ? undefined
                : rowIdBySource.get(String(sourceRowId).toLowerCase());
            const targetId =
              targetRowId === undefined ? undefined : String(targetRowId).toLowerCase();
            if (
              newPropertyId === undefined ||
              newSourceRowId === undefined ||
              targetId === undefined ||
              !Number.isInteger(position)
            ) {
              throw new Error('Bad relation link copy');
            }
            propertyIds.push(newPropertyId);
            sourceRowIds.push(newSourceRowId);
            targetRowIds.push(targetId);
            positions.push(position);
          }
          await client.query(INSERT_LINKS_SQL, [
            ws,
            propertyIds,
            sourceRowIds,
            targetRowIds,
            positions,
          ]);
        }
        const database = await databaseDto(
          client,
          ws,
          newDatabaseId,
          { id: newDatabaseId, title: input.title, parent_page_id: copyParentId },
          copyParents,
        );
        await addConfigs(client, [ws, userId], [database]);
        const result: DuplicateDatabaseResult = {
          database,
          copiedRows: copied.length,
          skipped,
          pageCopies,
        };
        return result;
      });
    },

    async listViews(userId, wsId, dsId) {
      const ws = requireUuid(wsId, 'invalid_workspace_id', 'Workspace ID');
      const ds = requireUuid(dsId, 'invalid_data_source_id', 'Data source ID');
      return withWorkspaceTransaction(pool, ws, async (client) => {
        await member(client, ws, userId);
        await dsProps(client, [ws, ds, userId], 'read');
        const res = await client.query<DbRow>(LIST_VIEWS_SQL, [ws, ds]);
        return res.rows.map((row) => toViewDto(row));
      });
    },

    async reorderViews(userId, wsId, dsId, body: unknown) {
      const ws = requireUuid(wsId, 'invalid_workspace_id', 'Workspace ID');
      const ds = requireUuid(dsId, 'invalid_data_source_id', 'Data source ID');
      const viewIds = parseViewOrderBody(body);
      return withWorkspaceTransaction(pool, ws, async (client) => {
        await member(client, ws, userId);
        await dsProps(client, [ws, ds, userId], 'edit');
        await client.query(LOCK_WORKSPACE_SQL, [ws]);
        const existing = await client.query<DbRow>(LIST_VIEW_IDS_SQL, [ws, ds]);
        const dbIds = existing.rows.map((row) => String(row.id).toLowerCase());
        const existingIds = new Set(dbIds);
        if (viewIds.length !== dbIds.length || viewIds.some((id) => !existingIds.has(id))) {
          throw new NotNoteError(
            'invalid_body',
            'viewIds must contain exactly all view IDs of this data source',
          );
        }
        for (const [position, viewId] of viewIds.entries()) {
          await client.query(UPDATE_VIEW_POSITION_SQL, [ws, ds, position, viewId]);
        }
        const res = await client.query<DbRow>(LIST_VIEWS_SQL, [ws, ds]);
        return res.rows.map((row) => toViewDto(row));
      });
    },

    async getView(userId, wsId, dsId, viewId) {
      const ws = requireUuid(wsId, 'invalid_workspace_id', 'Workspace ID');
      const ds = requireUuid(dsId, 'invalid_data_source_id', 'Data source ID');
      const vid = requireUuid(viewId, 'invalid_body', 'View ID');
      return withWorkspaceTransaction(pool, ws, async (client) => {
        await member(client, ws, userId);
        await dsProps(client, [ws, ds, userId], 'read');
        const existing = await client.query<DbRow>(SELECT_VIEW_SQL, [ws, ds, vid]);
        if (existing.rows[0] === undefined)
          throw new NotNoteError('view_not_found', 'View not found');
        return toViewDto(existing.rows[0]);
      });
    },

    async listViewRows(userId, wsId, dsId, viewId, page) {
      const ws = requireUuid(wsId, 'invalid_workspace_id', 'Workspace ID');
      const ds = requireUuid(dsId, 'invalid_data_source_id', 'Data source ID');
      const vid = requireUuid(viewId, 'invalid_body', 'View ID');
      return withWorkspaceTransaction(pool, ws, async (client) => {
        await member(client, ws, userId);
        const types = await dsProps(client, [ws, ds, userId], 'read');
        const query = await storedQuery(client, [ws, ds, vid], types, page);
        const result = await readRows(client, [ws, ds, userId], types, query);
        return query.page === undefined ? result.rows : result;
      });
    },

    async queryRows(userId, wsId, dsId, query) {
      const ws = requireUuid(wsId, 'invalid_workspace_id', 'Workspace ID');
      const ds = requireUuid(dsId, 'invalid_data_source_id', 'Data source ID');
      return withWorkspaceTransaction(pool, ws, async (client) => {
        await member(client, ws, userId);
        const types = await dsProps(client, [ws, ds, userId], 'read');
        const validated = validateRowsQuery(types, query, clock());
        return readRows(client, [ws, ds, userId], types, validated);
      });
    },

    async countRows(userId, wsId, dsId, source) {
      const ws = requireUuid(wsId, 'invalid_workspace_id', 'Workspace ID');
      const ds = requireUuid(dsId, 'invalid_data_source_id', 'Data source ID');
      const wanted =
        'viewId' in source
          ? { viewId: requireUuid(source.viewId, 'invalid_body', 'View ID') }
          : source;
      return withWorkspaceTransaction(pool, ws, async (client) => {
        await member(client, ws, userId);
        const types = await dsProps(client, [ws, ds, userId], 'read');
        const filters =
          'viewId' in wanted
            ? (await storedQuery(client, [ws, ds, wanted.viewId], types)).filters
            : validateRowCountFilters(types, wanted.filters, clock());
        const { sql, params } = buildRowCountSql(ws, ds, filters, userId);
        const count = (await client.query<{ count?: unknown }>(sql, [...params])).rows[0]?.count;
        if (typeof count !== 'number') throw new Error('Expected a row count');
        return count;
      });
    },

    async createView(userId, wsId, dsId, body: unknown) {
      const ws = requireUuid(wsId, 'invalid_workspace_id', 'Workspace ID');
      const ds = requireUuid(dsId, 'invalid_data_source_id', 'Data source ID');
      return withWorkspaceTransaction(pool, ws, async (client) => {
        await member(client, ws, userId);
        await dsProps(client, [ws, ds, userId], 'edit');
        const parsed = parseViewBody(body);
        await client.query(LOCK_WORKSPACE_SQL, [ws]);
        const types = await lockedTypes(client, ws, ds);
        const config = validateViewConfigForTypes(types, parsed.hasConfig ? parsed.config : {});
        const dup = await client.query(VIEW_NAME_CONFLICT_SQL, [ws, ds, parsed.name]);
        if (dup.rows.length > 0)
          throw new NotNoteError('view_name_conflict', 'View name already exists in data source');
        const nextPos = await client.query<DbRow>(NEXT_VIEW_POSITION_SQL, [ws, ds]);
        const position = Number(nextPos.rows[0]?.position ?? 0);
        const ins = await client.query<DbRow>(INSERT_VIEW_SQL, [
          ws,
          ds,
          parsed.name,
          JSON.stringify(config),
          position,
        ]);
        return toViewDto(ins.rows[0]);
      });
    },

    async duplicateView(userId, wsId, dsId, viewId, body: unknown) {
      const ws = requireUuid(wsId, 'invalid_workspace_id', 'Workspace ID');
      const ds = requireUuid(dsId, 'invalid_data_source_id', 'Data source ID');
      const vid = requireUuid(viewId, 'invalid_body', 'View ID');
      if (!isPlainObject(body) || Object.keys(body).length !== 1 || !Object.hasOwn(body, 'name')) {
        throw new NotNoteError('invalid_body', 'Body must be an object with only name');
      }
      const parsed = parseViewBody(body);
      return withWorkspaceTransaction(pool, ws, async (client) => {
        await member(client, ws, userId);
        await dsProps(client, [ws, ds, userId], 'edit');
        await client.query(LOCK_WORKSPACE_SQL, [ws]);
        const src = await client.query<DbRow>(SELECT_VIEW_SQL, [ws, ds, vid]);
        const srcRow = src.rows[0];
        if (srcRow === undefined) throw new NotNoteError('view_not_found', 'View not found');
        readStoredViewConfig(srcRow.config);
        const { config_text: configText, layout_text: layoutText } = srcRow;
        if (typeof configText !== 'string') throw new Error('Bad view config text');
        const rawConfigText =
          typeof layoutText === 'string' ? withLayoutJson(configText, layoutText) : configText;
        const dup = await client.query(VIEW_NAME_CONFLICT_SQL, [ws, ds, parsed.name]);
        if (dup.rows.length > 0)
          throw new NotNoteError('view_name_conflict', 'View name already exists in data source');
        const nextPos = await client.query<DbRow>(NEXT_VIEW_POSITION_SQL, [ws, ds]);
        const position = Number(nextPos.rows[0]?.position);
        if (!Number.isInteger(position) || position < 0) throw new Error('Bad view position');
        const ins = await client.query<DbRow>(INSERT_VIEW_SQL, [
          ws,
          ds,
          parsed.name,
          rawConfigText,
          position,
        ]);
        return toViewDto(ins.rows[0]);
      });
    },

    async updateView(userId, wsId, dsId, viewId, body: unknown) {
      const ws = requireUuid(wsId, 'invalid_workspace_id', 'Workspace ID');
      const ds = requireUuid(dsId, 'invalid_data_source_id', 'Data source ID');
      const vid = requireUuid(viewId, 'invalid_body', 'View ID');
      return withWorkspaceTransaction(pool, ws, async (client) => {
        await member(client, ws, userId);
        await dsProps(client, [ws, ds, userId], 'edit');
        await client.query(LOCK_WORKSPACE_SQL, [ws]);
        const existing = await client.query<DbRow>(SELECT_VIEW_SQL, [ws, ds, vid]);
        const current = existing.rows[0];
        if (current === undefined) throw new NotNoteError('view_not_found', 'View not found');
        const parsed = parseViewBody(body);
        if (!parsed.hasConfig) readStoredViewConfig(current.config);
        const config = parsed.hasConfig
          ? validateViewConfigForTypes(await lockedTypes(client, ws, ds), parsed.config)
          : undefined;
        const dup = await client.query(UPDATE_VIEW_NAME_CONFLICT_SQL, [ws, ds, parsed.name, vid]);
        if (dup.rows.length > 0)
          throw new NotNoteError('view_name_conflict', 'View name already exists in data source');
        const upd =
          config === undefined
            ? await client.query<DbRow>(UPDATE_VIEW_NAME_SQL, [ws, ds, vid, parsed.name])
            : await client.query<DbRow>(UPDATE_VIEW_SQL, [
                ws,
                ds,
                vid,
                parsed.name,
                JSON.stringify(config),
              ]);
        if (upd.rows.length === 0) throw new NotNoteError('view_not_found', 'View not found');
        return toViewDto(upd.rows[0]);
      });
    },

    async deleteView(userId, wsId, dsId, viewId) {
      const ws = requireUuid(wsId, 'invalid_workspace_id', 'Workspace ID');
      const ds = requireUuid(dsId, 'invalid_data_source_id', 'Data source ID');
      const vid = requireUuid(viewId, 'invalid_body', 'View ID');
      return withWorkspaceTransaction(pool, ws, async (client) => {
        await member(client, ws, userId);
        await dsProps(client, [ws, ds, userId], 'edit');
        const del = await client.query<DbRow>(DELETE_VIEW_SQL, [ws, ds, vid]);
        if (del.rows.length === 0) throw new NotNoteError('view_not_found', 'View not found');
      });
    },

    async addProperty(userId, wsId, dsId, body: unknown) {
      const ws = requireUuid(wsId, 'invalid_workspace_id', 'Workspace ID');
      const ds = requireUuid(dsId, 'invalid_data_source_id', 'Data source ID');
      return withWorkspaceTransaction(pool, ws, async (client) => {
        await member(client, ws, userId);
        await dsProps(client, [ws, ds, userId], 'edit');
        const input = validateAddPropertyInput(body);
        await client.query(LOCK_WORKSPACE_SQL, [ws]);
        const propsRes = await client.query<DbRow>(DATA_SOURCE_PROPERTIES_SQL, [ws, ds]);
        const lockedTypes = new Map<string, string>();
        for (const row of propsRes.rows) {
          if (typeof row.name === 'string') lockedTypes.set(row.name, String(row.type));
        }
        if (lockedTypes.has(input.name))
          throw new NotNoteError(
            'property_name_conflict',
            'Property name already exists in data source',
          );
        if (input.type === 'title' && Array.from(lockedTypes.values()).includes('title'))
          throw new NotNoteError('invalid_body', 'Data source already has a title property');
        await requireRelationTargets(client, [ws, userId], [input]);
        await requireRollup(client, [ws, ds, userId], input);
        requireFormulas([input], lockedTypes);
        const nextPos = await client.query<DbRow>(NEXT_PROPERTY_POSITION_SQL, [ws, ds]);
        const position = Number(nextPos.rows[0]?.position);
        if (!Number.isInteger(position) || position < 0) throw new Error('Bad property position');
        const ins = await client.query<DbRow>(INSERT_PROPERTY_COLUMN_SQL, [
          ws,
          ds,
          input.name,
          input.type,
          position,
        ]);
        const row = ins.rows[0];
        if (row === undefined || typeof row.name !== 'string' || !isDatabasePropertyType(row.type))
          throw new Error('Bad inserted property row');
        const insertedPosition = Number(row.position);
        if (!Number.isInteger(insertedPosition) || insertedPosition < 0)
          throw new Error('Bad inserted property position');
        await writeConfig(client, [ws, ds, input.name], input.config);
        const added = { name: row.name, type: row.type, position: insertedPosition };
        await addColumnConfigs(client, [ws, ds, userId], [added]);
        return added;
      });
    },

    async reorderProperties(userId, wsId, dsId, body: unknown) {
      const ws = requireUuid(wsId, 'invalid_workspace_id', 'Workspace ID');
      const ds = requireUuid(dsId, 'invalid_data_source_id', 'Data source ID');
      const names = parsePropertyOrderBody(body);
      return withWorkspaceTransaction(pool, ws, async (client) => {
        await member(client, ws, userId);
        await dsProps(client, [ws, ds, userId], 'edit');
        await client.query(LOCK_WORKSPACE_SQL, [ws]);
        await client.query(LOCK_DATA_SOURCE_SQL, [ws, ds]);
        const existing = await client.query<DbRow>(DATA_SOURCE_PROPERTIES_SQL, [ws, ds]);
        const existingNames = new Set(existing.rows.map((row) => String(row.name)));
        if (names.length !== existingNames.size || names.some((name) => !existingNames.has(name))) {
          throw new NotNoteError(
            'invalid_body',
            'names must contain exactly all property names of this data source',
          );
        }
        for (const [position, name] of names.entries()) {
          await client.query(UPDATE_PROPERTY_POSITION_SQL, [ws, ds, position, name]);
        }
        const res = await client.query<DbRow>(LIST_DATA_SOURCE_PROPERTIES_SQL, [ws, ds]);
        return addColumnConfigs(client, [ws, ds, userId], toPropertyDtos(res.rows));
      });
    },

    async renameProperty(userId, wsId, dsId, propertyName, body: unknown) {
      const ws = requireUuid(wsId, 'invalid_workspace_id', 'Workspace ID');
      const ds = requireUuid(dsId, 'invalid_data_source_id', 'Data source ID');
      const name = validateRenamePropertyName(body);
      return withWorkspaceTransaction(pool, ws, async (client) => {
        const { current, columns } = await lockProperty(client, [ws, ds, userId], propertyName);
        await addColumnConfigs(client, [ws, ds, userId], [current]);
        if (name === propertyName) return current;
        if (columns.some((row) => row.name === name))
          throw new NotNoteError(
            'property_name_conflict',
            'Property name already exists in data source',
          );
        const params = [ws, ds, propertyName, name];
        if (hasFormulaColumns(typesOf(columns)))
          await renameInFormulas(client, [ws, ds], propertyName, name);
        await client.query(RENAME_ROLLUP_PROPERTY_SQL, params);
        await client.query(RENAME_PROPERTY_SQL, params);
        await client.query(RENAME_ROW_VALUES_KEY_SQL, params);
        await client.query(RENAME_VIEW_CONFIG_PROP_SQL, params);
        await client.query(RENAME_VIEW_LAYOUT_PROP_SQL, params);
        return { ...current, name };
      });
    },

    async updatePropertyConfig(userId, wsId, dsId, propertyName, body: unknown) {
      const ws = requireUuid(wsId, 'invalid_workspace_id', 'Workspace ID');
      const ds = requireUuid(dsId, 'invalid_data_source_id', 'Data source ID');
      return withWorkspaceTransaction(pool, ws, async (client) => {
        const { current, columns } = await lockProperty(client, [ws, ds, userId], propertyName);
        await addColumnConfigs(client, [ws, ds, userId], [current]);
        if (current.type === 'rollup') {
          const { config } = parsePropertyConfigBody(current.type, body);
          await requireRollup(client, [ws, ds, userId], { type: current.type, config });
        }
        if (current.type === 'formula') {
          const { config } = parsePropertyConfigBody(current.type, body);
          requireFormulas([{ ...current, config }], typesOf(columns));
        }
        return changePropertyConfig(client, [ws, ds], current, body);
      });
    },

    async deleteProperty(userId, wsId, dsId, propertyName) {
      const ws = requireUuid(wsId, 'invalid_workspace_id', 'Workspace ID');
      const ds = requireUuid(dsId, 'invalid_data_source_id', 'Data source ID');
      return withWorkspaceTransaction(pool, ws, async (client) => {
        const { current, columns } = await lockProperty(client, [ws, ds, userId], propertyName);
        if (current.type === 'title')
          throw new NotNoteError('title_property_required', 'The title property cannot be deleted');
        const params = [ws, ds, propertyName];
        const used = await client.query(VIEW_USING_PROPERTY_SQL, params);
        if (used.rows.length > 0)
          throw new NotNoteError(
            'property_in_use',
            'Property is used by a filter, sort, or board of a view of this data source',
          );
        const rollups = await client.query(ROLLUP_USING_PROPERTY_SQL, params);
        if (rollups.rows.length > 0)
          throw new NotNoteError('property_in_use', ROLLUP_IN_USE_MESSAGE);
        const hasFormulas = hasFormulaColumns(typesOf(columns));
        if (hasFormulas && (await isUsedByFormula(client, [ws, ds], propertyName)))
          throw new NotNoteError('property_in_use', FORMULA_IN_USE_MESSAGE);
        await client.query(DELETE_PROPERTY_SQL, params);
        await client.query(DELETE_ROW_VALUES_KEY_SQL, params);
        await client.query(REMOVE_VIEW_LAYOUT_PROP_SQL, params);
        await client.query(CLOSE_PROPERTY_POSITIONS_SQL, [ws, ds]);
      });
    },

    async listDataSourceProperties(userId, wsId, dsId) {
      const ws = requireUuid(wsId, 'invalid_workspace_id', 'Workspace ID');
      const ds = requireUuid(dsId, 'invalid_data_source_id', 'Data source ID');
      return withWorkspaceTransaction(pool, ws, async (client) => {
        await member(client, ws, userId);
        await dsProps(client, [ws, ds, userId], 'read');
        const res = await client.query<DbRow>(LIST_DATA_SOURCE_PROPERTIES_SQL, [ws, ds]);
        return addColumnConfigs(client, [ws, ds, userId], toPropertyDtos(res.rows));
      });
    },

    async putDatabaseGrant(userId, wsId, databaseId, targetUserId, level) {
      const callerId = requireUuid(userId, 'invalid_body', 'userId');
      const ws = requireUuid(wsId, 'invalid_workspace_id', 'Workspace ID');
      const db = requireUuid(databaseId, 'invalid_body', 'Database ID');
      const target = requireUuid(targetUserId, 'invalid_body', 'userId');
      if (!isDatabaseGrantLevel(level))
        throw new NotNoteError('invalid_body', 'level must be none, read, comment, edit, manage');
      return withWorkspaceTransaction(pool, ws, async (client) => {
        await member(client, ws, callerId);
        // Grant changes run one at a time, so a revoked caller cannot write their grant back.
        await client.query(LOCK_WORKSPACE_SQL, [ws]);
        await findDatabase(client, SELECT_DATABASE_ID_SQL, [ws, db, callerId], 'manage');
        const targetMembership = await client.query(DATABASE_TARGET_MEMBERSHIP_SQL, [ws, target]);
        if (targetMembership.rows.length === 0)
          throw new NotNoteError('invalid_body', 'Target user must be a member of this workspace');
        if (target === callerId) requireManagerKept(level);
        const upserted = await client.query<DbRow>(UPSERT_DATABASE_GRANT_SQL, [
          ws,
          db,
          target,
          level,
        ]);
        const row = upserted.rows[0];
        if (row === undefined) throw new Error('Grant upsert returned no row');
        return toDatabaseGrantDto(row);
      });
    },

    async listDatabaseGrants(userId, wsId, databaseId) {
      const callerId = requireUuid(userId, 'invalid_body', 'userId');
      const ws = requireUuid(wsId, 'invalid_workspace_id', 'Workspace ID');
      const db = requireUuid(databaseId, 'invalid_body', 'Database ID');
      return withWorkspaceTransaction(pool, ws, async (client) => {
        await member(client, ws, callerId);
        await findDatabase(client, SELECT_DATABASE_ID_SQL, [ws, db, callerId], 'manage');
        const listed = await client.query<DbRow>(LIST_DATABASE_GRANTS_SQL, [ws, db]);
        return listed.rows.map((row) => toDatabaseGrantDto(row));
      });
    },

    async deleteDatabaseGrant(userId, wsId, databaseId, targetUserId) {
      const callerId = requireUuid(userId, 'invalid_body', 'userId');
      const ws = requireUuid(wsId, 'invalid_workspace_id', 'Workspace ID');
      const db = requireUuid(databaseId, 'invalid_body', 'Database ID');
      const target = requireUuid(targetUserId, 'invalid_body', 'userId');
      await withWorkspaceTransaction(pool, ws, async (client) => {
        await member(client, ws, callerId);
        // Grant changes run one at a time, so a revoked caller cannot write their grant back.
        await client.query(LOCK_WORKSPACE_SQL, [ws]);
        await findDatabase(client, SELECT_DATABASE_ID_SQL, [ws, db, callerId], 'manage');
        await client.query(DELETE_DATABASE_GRANT_SQL, [ws, db, target]);
        if (target !== callerId) return;
        const left = await client.query<DbRow>(SELECT_DATABASE_ID_SQL, [ws, db, callerId]);
        requireManagerKept(databaseAccessLevel(left.rows[0]?.access_level));
      });
    },

    async putDatabaseGroupGrant(userId, wsId, databaseId, groupId, level) {
      const callerId = requireUuid(userId, 'invalid_body', 'userId');
      const ws = requireUuid(wsId, 'invalid_workspace_id', 'Workspace ID');
      const db = requireUuid(databaseId, 'invalid_body', 'Database ID');
      const group = requireUuid(groupId, 'invalid_body', 'Group ID');
      if (!isDatabaseGrantLevel(level))
        throw new NotNoteError('invalid_body', 'level must be none, read, comment, edit, manage');
      return withWorkspaceTransaction(pool, ws, async (client) => {
        await member(client, ws, callerId);
        // Grant changes run one at a time, so a revoked caller cannot write their grant back.
        await client.query(LOCK_WORKSPACE_SQL, [ws]);
        await findDatabase(client, SELECT_DATABASE_ID_SQL, [ws, db, callerId], 'manage');
        const exists = await client.query(GROUP_EXISTS_SQL, [ws, group]);
        if (exists.rows.length === 0) throw new NotNoteError('group_not_found', 'Group not found');
        const callerInGroup = await client.query(GROUP_MEMBER_SQL, [ws, group, callerId]);
        if (callerInGroup.rows.length > 0) requireManagerKept(level);
        const upserted = await client.query<DbRow>(UPSERT_DATABASE_GROUP_GRANT_SQL, [
          ws,
          db,
          group,
          level,
        ]);
        const row = upserted.rows[0];
        if (row === undefined) throw new Error('Grant upsert returned no row');
        return toDatabaseGroupGrantDto(row);
      });
    },

    async listDatabaseGroupGrants(userId, wsId, databaseId) {
      const callerId = requireUuid(userId, 'invalid_body', 'userId');
      const ws = requireUuid(wsId, 'invalid_workspace_id', 'Workspace ID');
      const db = requireUuid(databaseId, 'invalid_body', 'Database ID');
      return withWorkspaceTransaction(pool, ws, async (client) => {
        await member(client, ws, callerId);
        await findDatabase(client, SELECT_DATABASE_ID_SQL, [ws, db, callerId], 'manage');
        const listed = await client.query<DbRow>(LIST_DATABASE_GROUP_GRANTS_SQL, [ws, db]);
        return listed.rows.map((row) => toDatabaseGroupGrantDto(row));
      });
    },

    async deleteDatabaseGroupGrant(userId, wsId, databaseId, groupId) {
      const callerId = requireUuid(userId, 'invalid_body', 'userId');
      const ws = requireUuid(wsId, 'invalid_workspace_id', 'Workspace ID');
      const db = requireUuid(databaseId, 'invalid_body', 'Database ID');
      const group = requireUuid(groupId, 'invalid_body', 'Group ID');
      await withWorkspaceTransaction(pool, ws, async (client) => {
        await member(client, ws, callerId);
        // Grant changes run one at a time, so a revoked caller cannot write their grant back.
        await client.query(LOCK_WORKSPACE_SQL, [ws]);
        await findDatabase(client, SELECT_DATABASE_ID_SQL, [ws, db, callerId], 'manage');
        const exists = await client.query(GROUP_EXISTS_SQL, [ws, group]);
        if (exists.rows.length === 0) throw new NotNoteError('group_not_found', 'Group not found');
        const callerInGroup = await client.query(GROUP_MEMBER_SQL, [ws, group, callerId]);
        await client.query(DELETE_DATABASE_GROUP_GRANT_SQL, [ws, db, group]);
        if (callerInGroup.rows.length === 0) return;
        const left = await client.query<DbRow>(SELECT_DATABASE_ID_SQL, [ws, db, callerId]);
        requireManagerKept(databaseAccessLevel(left.rows[0]?.access_level));
      });
    },
  };
}
