import { withWorkspaceTransaction } from '@notnote/db-engine';
import { NotNoteError } from '@notnote/shared';
import type { Pool, PoolClient } from 'pg';
import {
  buildListRowsSql,
  isPlainObject,
  validateCreateDatabaseInput,
  validateListRowsQuery,
  validateRowValues,
  type CreateDatabaseInput,
  type CreatedDatabaseDto,
  type DatabasePropertyDto,
  type DatabaseRowDto,
  type DatabaseRowsStore,
  type ListRowsQuery,
  type ListRowsResult,
} from './database-rows.js';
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

export interface PostgresDatabaseRowsStoreOptions {
  readonly pool: Pool;
}

type IdRow = {
  id: unknown;
};

type PropertyTypeRow = {
  name: unknown;
  type: unknown;
};

type DatabaseRowRecord = {
  id: unknown;
  page_id: unknown;
  values: unknown;
};

function requireUuid(value: unknown, code: string, label: string): string {
  if (!isUuid(value)) {
    throw new NotNoteError(code, `${label} must be a valid UUID`);
  }
  return value.toLowerCase();
}

function requireReturnedId(row: IdRow | undefined): string {
  if (row === undefined) {
    throw new Error('Insert statement returned no row');
  }
  return String(row.id).toLowerCase();
}

function toRowDto(row: DatabaseRowRecord): DatabaseRowDto {
  if (!isPlainObject(row.values)) {
    throw new Error('Database row values column is not a JSON object');
  }
  return {
    id: String(row.id).toLowerCase(),
    pageId: String(row.page_id).toLowerCase(),
    values: structuredClone(row.values),
  };
}

async function requireMembership(
  client: PoolClient,
  workspaceId: string,
  userId: string,
): Promise<void> {
  const result = await client.query(MEMBERSHIP_SQL, [workspaceId, userId]);
  if (result.rows.length === 0) {
    throw new NotNoteError('workspace_not_found', 'Workspace not found');
  }
}

async function requireDataSource(
  client: PoolClient,
  workspaceId: string,
  dataSourceId: string,
): Promise<void> {
  const result = await client.query(DATA_SOURCE_ID_SQL, [workspaceId, dataSourceId]);
  if (result.rows.length === 0) {
    throw new NotNoteError('data_source_not_found', 'Data source not found');
  }
}

async function loadPropertyTypes(
  client: PoolClient,
  workspaceId: string,
  dataSourceId: string,
): Promise<Map<string, string>> {
  const result = await client.query<PropertyTypeRow>(DATA_SOURCE_PROPERTIES_SQL, [
    workspaceId,
    dataSourceId,
  ]);
  const map = new Map<string, string>();
  for (const row of result.rows) {
    map.set(String(row.name), String(row.type));
  }
  return map;
}

export function createPostgresDatabaseRowsStore(
  options: PostgresDatabaseRowsStoreOptions,
): DatabaseRowsStore {
  const pool = options.pool;

  return {
    async createDatabase(
      userId: string,
      workspaceId: string,
      input: CreateDatabaseInput,
    ): Promise<CreatedDatabaseDto> {
      const wsId = requireUuid(workspaceId, 'invalid_workspace_id', 'Workspace ID');
      const validated = validateCreateDatabaseInput(input);
      return withWorkspaceTransaction(pool, wsId, async (client): Promise<CreatedDatabaseDto> => {
        await requireMembership(client, wsId, userId);
        const dbResult = await client.query<IdRow>(INSERT_DATABASE_SQL, [wsId, validated.title]);
        const databaseId = requireReturnedId(dbResult.rows[0]);
        const dsResult = await client.query<IdRow>(INSERT_DATA_SOURCE_SQL, [
          wsId,
          databaseId,
          validated.title,
        ]);
        const dataSourceId = requireReturnedId(dsResult.rows[0]);

        const properties: DatabasePropertyDto[] = [];
        for (const [position, prop] of validated.properties.entries()) {
          await client.query(INSERT_PROPERTY_SQL, [
            wsId,
            dataSourceId,
            prop.name,
            prop.type,
            position,
          ]);
          properties.push({ name: prop.name, type: prop.type, position });
        }

        return {
          id: databaseId,
          dataSourceId,
          title: validated.title,
          properties,
        };
      });
    },

    async addRow(
      userId: string,
      workspaceId: string,
      dataSourceId: string,
      values: Record<string, unknown>,
    ): Promise<DatabaseRowDto> {
      const wsId = requireUuid(workspaceId, 'invalid_workspace_id', 'Workspace ID');
      const dsId = requireUuid(dataSourceId, 'invalid_data_source_id', 'Data source ID');
      if (!isPlainObject(values)) {
        throw new NotNoteError('invalid_body', 'values must be a plain object');
      }
      return withWorkspaceTransaction(pool, wsId, async (client): Promise<DatabaseRowDto> => {
        await requireMembership(client, wsId, userId);
        await requireDataSource(client, wsId, dsId);
        const propertyTypes = await loadPropertyTypes(client, wsId, dsId);
        const validated = validateRowValues(values, propertyTypes);

        const pageResult = await client.query<IdRow>(INSERT_ROW_PAGE_SQL, [
          wsId,
          validated.pageTitle,
        ]);
        const pageId = requireReturnedId(pageResult.rows[0]);
        const rowResult = await client.query<DatabaseRowRecord>(INSERT_DATABASE_ROW_SQL, [
          wsId,
          dsId,
          pageId,
          JSON.stringify(values),
        ]);
        const row = rowResult.rows[0];
        if (row === undefined) {
          throw new Error('Row insert returned no row');
        }
        return toRowDto(row);
      });
    },

    async listRows(
      userId: string,
      workspaceId: string,
      dataSourceId: string,
      query: ListRowsQuery,
    ): Promise<ListRowsResult> {
      const wsId = requireUuid(workspaceId, 'invalid_workspace_id', 'Workspace ID');
      const dsId = requireUuid(dataSourceId, 'invalid_data_source_id', 'Data source ID');
      return withWorkspaceTransaction(pool, wsId, async (client): Promise<ListRowsResult> => {
        await requireMembership(client, wsId, userId);
        await requireDataSource(client, wsId, dsId);
        const propertyTypes = await loadPropertyTypes(client, wsId, dsId);
        const validated = validateListRowsQuery(propertyTypes, query);
        const compiled = buildListRowsSql(wsId, dsId, validated);
        const result = await client.query<DatabaseRowRecord>(compiled.sql, [...compiled.params]);
        return { rows: result.rows.map((row) => toRowDto(row)) };
      });
    },
  };
}
