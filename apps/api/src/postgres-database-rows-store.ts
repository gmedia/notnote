import { withWorkspaceTransaction } from '@notnote/db-engine';
import { NotNoteError } from '@notnote/shared';
import type { Pool, PoolClient } from 'pg';
import { buildListRowsSql, isPlainObject, validateCreateDatabaseInput } from './database-rows.js';
import { validateListRowsQuery, validateRowValues } from './database-rows.js';
import type { DatabaseRowDto, DatabaseRowsStore, RowValues } from './database-rows.js';
import { isUuid } from './repository.js';
import { MEMBERSHIP_SQL } from './postgres-store.js';

export const DATA_SOURCE_ID_SQL = 'SELECT id FROM data_sources WHERE workspace_id = $1 AND id = $2';
export const DATA_SOURCE_PROPERTIES_SQL =
  'SELECT name, type FROM properties WHERE workspace_id = $1 AND data_source_id = $2';
export const INSERT_DATABASE_SQL =
  'INSERT INTO databases (workspace_id, title) VALUES ($1, $2) RETURNING id';
export const INSERT_DATA_SOURCE_SQL =
  'INSERT INTO data_sources (workspace_id, database_id, title) VALUES ($1, $2, $3) RETURNING id';
export const INSERT_PROPERTY_SQL =
  "INSERT INTO properties (workspace_id, data_source_id, name, type, position, config) VALUES ($1, $2, $3, $4, $5, '{}'::jsonb)";
export const INSERT_ROW_PAGE_SQL =
  "INSERT INTO pages (workspace_id, title, kind) VALUES ($1, $2, 'database_row') RETURNING id";
export const INSERT_DATABASE_ROW_SQL =
  'INSERT INTO rows (workspace_id, data_source_id, page_id, values) VALUES ($1, $2, $3, $4::jsonb) RETURNING id, page_id, values';

export type PostgresDatabaseRowsStoreOptions = { readonly pool: Pool };
type DbRow = { id?: unknown; page_id?: unknown; values?: unknown; name?: unknown; type?: unknown };

function requireUuid(value: unknown, code: string, label: string): string {
  if (!isUuid(value)) throw new NotNoteError(code, `${label} must be a valid UUID`);
  return value.toLowerCase();
}

function oneId(rows: readonly DbRow[]): string {
  const row = rows[0];
  if (row === undefined) throw new Error('Expected RETURNING id row');
  return String(row.id).toLowerCase();
}

function toRowDto(row: DbRow | undefined): DatabaseRowDto {
  if (row === undefined || !isPlainObject(row.values)) throw new Error('Bad row JSONB');
  const id = String(row.id).toLowerCase();
  const pageId = String(row.page_id).toLowerCase();
  return { id, pageId, values: structuredClone(row.values) };
}

export function createPostgresDatabaseRowsStore(
  options: PostgresDatabaseRowsStoreOptions,
): DatabaseRowsStore {
  const pool = options.pool;

  async function member(client: PoolClient, wsId: string, userId: string): Promise<void> {
    const res = await client.query(MEMBERSHIP_SQL, [wsId, userId]);
    if (res.rows.length === 0) throw new NotNoteError('workspace_not_found', 'Workspace not found');
  }

  async function dsProps(c: PoolClient, ws: string, ds: string): Promise<Map<string, string>> {
    const found = await c.query(DATA_SOURCE_ID_SQL, [ws, ds]);
    if (found.rows.length === 0) throw new NotNoteError('data_source_not_found', 'Not found');
    const props = await c.query<DbRow>(DATA_SOURCE_PROPERTIES_SQL, [ws, ds]);
    return new Map(props.rows.map((r) => [String(r.name), String(r.type)]));
  }
  return {
    async createDatabase(userId, wsId, body) {
      const ws = requireUuid(wsId, 'invalid_workspace_id', 'Workspace ID');
      const input = validateCreateDatabaseInput(body);
      return withWorkspaceTransaction(pool, ws, async (client) => {
        await member(client, ws, userId);
        const dbRes = await client.query<DbRow>(INSERT_DATABASE_SQL, [ws, input.title]);
        const databaseId = oneId(dbRes.rows);
        const dsRes = await client.query<DbRow>(INSERT_DATA_SOURCE_SQL, [
          ws,
          databaseId,
          input.title,
        ]);
        const dataSourceId = oneId(dsRes.rows);
        for (const [position, p] of input.properties.entries()) {
          await client.query(INSERT_PROPERTY_SQL, [ws, dataSourceId, p.name, p.type, position]);
        }
        const properties = input.properties.map((p, position) => ({ ...p, position }));
        return { id: databaseId, dataSourceId, title: input.title, properties };
      });
    },

    async addRow(userId, wsId, dsId, values: RowValues) {
      const ws = requireUuid(wsId, 'invalid_workspace_id', 'Workspace ID');
      const ds = requireUuid(dsId, 'invalid_data_source_id', 'Data source ID');
      if (!isPlainObject(values)) throw new NotNoteError('invalid_body', 'values must be object');
      return withWorkspaceTransaction(pool, ws, async (client) => {
        await member(client, ws, userId);
        const valid = validateRowValues(values, await dsProps(client, ws, ds));
        const pgRes = await client.query<DbRow>(INSERT_ROW_PAGE_SQL, [ws, valid.pageTitle]);
        const pageId = oneId(pgRes.rows);
        const json = JSON.stringify(valid.values);
        const ins = await client.query<DbRow>(INSERT_DATABASE_ROW_SQL, [ws, ds, pageId, json]);
        return toRowDto(ins.rows[0]);
      });
    },

    async listRows(userId, wsId, dsId, query) {
      const ws = requireUuid(wsId, 'invalid_workspace_id', 'Workspace ID');
      const ds = requireUuid(dsId, 'invalid_data_source_id', 'Data source ID');
      return withWorkspaceTransaction(pool, ws, async (client) => {
        await member(client, ws, userId);
        const types = await dsProps(client, ws, ds);
        const compiled = buildListRowsSql(ws, ds, validateListRowsQuery(types, query));
        const res = await client.query<DbRow>(compiled.sql, [...compiled.params]);
        return { rows: res.rows.map((row) => toRowDto(row)) };
      });
    },
  };
}
