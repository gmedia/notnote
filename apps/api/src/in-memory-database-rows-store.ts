import { randomUUID } from 'node:crypto';
import { NotNoteError } from '@notnote/shared';
import {
  MAX_ROWS_LIMIT,
  isPlainObject,
  validateCreateDatabaseInput,
  validateListRowsQuery,
  validateRowValues,
  type CreateDatabaseInput,
  type CreatedDatabaseDto,
  type DatabasePropertyDto,
  type DatabasePropertyType,
  type DatabaseRowDto,
  type DatabaseRowsStore,
  type InMemoryDatabaseRowsSnapshot,
  type InMemoryDatabaseRowsStore,
  type InMemoryDatabaseRowsStoreOptions,
  type ListRowsQuery,
  type ListRowsResult,
  type RowSortOrder,
  type ValidatedListRowsFilter,
} from './database-rows.js';
import { isUuid } from './repository.js';

interface StoredDatabase {
  readonly id: string;
  readonly workspaceId: string;
  readonly title: string;
}

interface StoredDataSource {
  readonly id: string;
  readonly workspaceId: string;
  readonly databaseId: string;
  readonly title: string;
}

interface StoredProperty {
  readonly workspaceId: string;
  readonly dataSourceId: string;
  readonly name: string;
  readonly type: DatabasePropertyType;
  readonly position: number;
}

interface StoredPage {
  readonly id: string;
  readonly workspaceId: string;
  readonly title: string;
  readonly parentId: null;
  readonly kind: 'database_row';
}

interface StoredRow {
  readonly id: string;
  readonly workspaceId: string;
  readonly dataSourceId: string;
  readonly pageId: string;
  readonly values: Record<string, unknown>;
}

function requireUuid(value: unknown, code: string, label: string): string {
  if (!isUuid(value)) {
    throw new NotNoteError(code, `${label} must be a valid UUID`);
  }
  return value.toLowerCase();
}

function compareStrings(a: string, b: string): number {
  if (a < b) {
    return -1;
  }
  if (a > b) {
    return 1;
  }
  return 0;
}

function matchesFilter(values: Record<string, unknown>, filter: ValidatedListRowsFilter): boolean {
  if (!Object.hasOwn(values, filter.prop)) {
    return false;
  }
  const v: unknown = values[filter.prop];
  switch (filter.kind) {
    case 'text_eq':
      return typeof v === 'string' && v === filter.value;
    case 'text_contains':
      return typeof v === 'string' && v.toLowerCase().includes(filter.value.toLowerCase());
    case 'number_eq':
      return typeof v === 'number' && Number.isFinite(v) && v === filter.value;
    case 'number_gt':
      return typeof v === 'number' && Number.isFinite(v) && v > filter.value;
    case 'number_lt':
      return typeof v === 'number' && Number.isFinite(v) && v < filter.value;
    case 'boolean_eq':
      return typeof v === 'boolean' && (v ? 'true' : 'false') === filter.value;
  }
}

function sortFieldValue(values: Record<string, unknown>, prop: string): string | null {
  if (!Object.hasOwn(values, prop)) {
    return null;
  }
  const v: unknown = values[prop];
  return typeof v === 'string' ? v : null;
}

function compareRows(
  a: StoredRow,
  b: StoredRow,
  sort: { readonly prop: string; readonly order: RowSortOrder } | undefined,
): number {
  if (sort === undefined) {
    return compareStrings(a.id, b.id);
  }
  const aValue = sortFieldValue(a.values, sort.prop);
  const bValue = sortFieldValue(b.values, sort.prop);
  if (aValue === null && bValue === null) {
    return compareStrings(a.id, b.id);
  }
  if (aValue === null) {
    return sort.order === 'desc' ? -1 : 1;
  }
  if (bValue === null) {
    return sort.order === 'desc' ? 1 : -1;
  }
  const cmp = compareStrings(aValue, bValue);
  if (cmp !== 0) {
    return sort.order === 'desc' ? -cmp : cmp;
  }
  return compareStrings(a.id, b.id);
}

export function createInMemoryDatabaseRowsStore(
  options: InMemoryDatabaseRowsStoreOptions = {},
): InMemoryDatabaseRowsStore {
  const createId = options.createId ?? randomUUID;
  const customMembership = options.checkMembership;
  const seedsProvided = options.workspaces !== undefined;
  const membersByWorkspace = new Map<string, Set<string>>();
  for (const seed of options.workspaces ?? []) {
    membersByWorkspace.set(seed.id.toLowerCase(), new Set(seed.memberIds));
  }

  const databasesByWs = new Map<string, Map<string, StoredDatabase>>();
  const dataSourcesByWs = new Map<string, Map<string, StoredDataSource>>();
  const propertiesByWs = new Map<string, Map<string, StoredProperty[]>>();
  const pagesByWs = new Map<string, Map<string, StoredPage>>();
  const rowsByWs = new Map<string, Map<string, StoredRow>>();

  async function requireMembership(userId: string, workspaceId: string): Promise<void> {
    if (customMembership !== undefined) {
      await customMembership(userId, workspaceId);
      return;
    }
    if (seedsProvided) {
      const members = membersByWorkspace.get(workspaceId);
      if (members === undefined || !members.has(userId)) {
        throw new NotNoteError('workspace_not_found', 'Workspace not found');
      }
    }
  }

  function nextGeneratedUuid(): string {
    const raw = createId();
    if (!isUuid(raw)) {
      throw new Error('Injected createId did not return a UUID');
    }
    return raw.toLowerCase();
  }

  function dataSourcesIn(wsId: string): Map<string, StoredDataSource> {
    let map = dataSourcesByWs.get(wsId);
    if (map === undefined) {
      map = new Map<string, StoredDataSource>();
      dataSourcesByWs.set(wsId, map);
    }
    return map;
  }

  function databasesIn(wsId: string): Map<string, StoredDatabase> {
    let map = databasesByWs.get(wsId);
    if (map === undefined) {
      map = new Map<string, StoredDatabase>();
      databasesByWs.set(wsId, map);
    }
    return map;
  }

  function propertiesIn(wsId: string): Map<string, StoredProperty[]> {
    let map = propertiesByWs.get(wsId);
    if (map === undefined) {
      map = new Map<string, StoredProperty[]>();
      propertiesByWs.set(wsId, map);
    }
    return map;
  }

  function pagesIn(wsId: string): Map<string, StoredPage> {
    let map = pagesByWs.get(wsId);
    if (map === undefined) {
      map = new Map<string, StoredPage>();
      pagesByWs.set(wsId, map);
    }
    return map;
  }

  function rowsIn(wsId: string): Map<string, StoredRow> {
    let map = rowsByWs.get(wsId);
    if (map === undefined) {
      map = new Map<string, StoredRow>();
      rowsByWs.set(wsId, map);
    }
    return map;
  }

  function requireDataSource(wsId: string, dsId: string): void {
    if (dataSourcesByWs.get(wsId)?.get(dsId) === undefined) {
      throw new NotNoteError('data_source_not_found', 'Data source not found');
    }
  }

  function propertyTypesMap(wsId: string, dsId: string): Map<string, string> {
    const props = propertiesByWs.get(wsId)?.get(dsId) ?? [];
    const map = new Map<string, string>();
    for (const prop of props) {
      map.set(prop.name, prop.type);
    }
    return map;
  }

  return {
    async createDatabase(
      userId: string,
      workspaceId: string,
      input: CreateDatabaseInput,
    ): Promise<CreatedDatabaseDto> {
      const wsId = requireUuid(workspaceId, 'invalid_workspace_id', 'Workspace ID');
      const validated = validateCreateDatabaseInput(input);
      await requireMembership(userId, wsId);

      const databaseId = nextGeneratedUuid();
      const dataSourceId = nextGeneratedUuid();
      const dbsInWs = databasesByWs.get(wsId);
      const dsInWs = dataSourcesByWs.get(wsId);
      if (
        databaseId === dataSourceId ||
        (dbsInWs !== undefined && dbsInWs.has(databaseId)) ||
        (dsInWs !== undefined && dsInWs.has(dataSourceId))
      ) {
        throw new Error('Generated database or data source ID collides with existing state');
      }

      const database: StoredDatabase = {
        id: databaseId,
        workspaceId: wsId,
        title: validated.title,
      };
      const dataSource: StoredDataSource = {
        id: dataSourceId,
        workspaceId: wsId,
        databaseId,
        title: validated.title,
      };
      const propertyDtos: DatabasePropertyDto[] = [];
      const storedProperties: StoredProperty[] = [];
      for (const [position, prop] of validated.properties.entries()) {
        propertyDtos.push({ name: prop.name, type: prop.type, position });
        storedProperties.push({
          workspaceId: wsId,
          dataSourceId,
          name: prop.name,
          type: prop.type,
          position,
        });
      }

      databasesIn(wsId).set(databaseId, database);
      dataSourcesIn(wsId).set(dataSourceId, dataSource);
      propertiesIn(wsId).set(dataSourceId, storedProperties);

      return {
        id: databaseId,
        dataSourceId,
        title: validated.title,
        properties: propertyDtos,
      };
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
      await requireMembership(userId, wsId);
      requireDataSource(wsId, dsId);

      const validated = validateRowValues(values, propertyTypesMap(wsId, dsId));
      const pageId = nextGeneratedUuid();
      const rowId = nextGeneratedUuid();
      const pagesInWs = pagesByWs.get(wsId);
      const rowsInWs = rowsByWs.get(wsId);
      if (
        pageId === rowId ||
        (pagesInWs !== undefined && pagesInWs.has(pageId)) ||
        (rowsInWs !== undefined && rowsInWs.has(rowId))
      ) {
        throw new Error('Generated page or row ID collides with existing state');
      }

      const page: StoredPage = {
        id: pageId,
        workspaceId: wsId,
        title: validated.pageTitle,
        parentId: null,
        kind: 'database_row',
      };
      const storedRow: StoredRow = {
        id: rowId,
        workspaceId: wsId,
        dataSourceId: dsId,
        pageId,
        values: structuredClone(validated.values),
      };
      pagesIn(wsId).set(pageId, page);
      rowsIn(wsId).set(rowId, storedRow);

      return {
        id: rowId,
        pageId,
        values: structuredClone(validated.values),
      };
    },

    async listRows(
      userId: string,
      workspaceId: string,
      dataSourceId: string,
      query: ListRowsQuery,
    ): Promise<ListRowsResult> {
      const wsId = requireUuid(workspaceId, 'invalid_workspace_id', 'Workspace ID');
      const dsId = requireUuid(dataSourceId, 'invalid_data_source_id', 'Data source ID');
      await requireMembership(userId, wsId);
      requireDataSource(wsId, dsId);

      const validated = validateListRowsQuery(propertyTypesMap(wsId, dsId), query);
      const filter = validated.filter;
      const allRows = [...(rowsByWs.get(wsId)?.values() ?? [])].filter(
        (row) => row.dataSourceId === dsId,
      );
      const matched =
        filter === undefined ? allRows : allRows.filter((row) => matchesFilter(row.values, filter));
      const sorted = [...matched].sort((a, b) => compareRows(a, b, validated.sort));
      const limited = sorted.slice(0, MAX_ROWS_LIMIT);
      return {
        rows: limited.map((row) => ({
          id: row.id,
          pageId: row.pageId,
          values: structuredClone(row.values),
        })),
      };
    },

    snapshot(): InMemoryDatabaseRowsSnapshot {
      const databases: StoredDatabase[] = [];
      for (const map of databasesByWs.values()) {
        for (const db of map.values()) {
          databases.push({ ...db });
        }
      }
      databases.sort(
        (a, b) => compareStrings(a.workspaceId, b.workspaceId) || compareStrings(a.id, b.id),
      );

      const dataSources: StoredDataSource[] = [];
      for (const map of dataSourcesByWs.values()) {
        for (const ds of map.values()) {
          dataSources.push({ ...ds });
        }
      }
      dataSources.sort(
        (a, b) => compareStrings(a.workspaceId, b.workspaceId) || compareStrings(a.id, b.id),
      );

      const properties: StoredProperty[] = [];
      for (const byDs of propertiesByWs.values()) {
        for (const list of byDs.values()) {
          for (const prop of list) {
            properties.push({ ...prop });
          }
        }
      }
      properties.sort(
        (a, b) =>
          compareStrings(a.workspaceId, b.workspaceId) ||
          compareStrings(a.dataSourceId, b.dataSourceId) ||
          a.position - b.position,
      );

      const pages: StoredPage[] = [];
      for (const map of pagesByWs.values()) {
        for (const page of map.values()) {
          pages.push({ ...page });
        }
      }
      pages.sort(
        (a, b) => compareStrings(a.workspaceId, b.workspaceId) || compareStrings(a.id, b.id),
      );

      const rows: StoredRow[] = [];
      for (const map of rowsByWs.values()) {
        for (const row of map.values()) {
          rows.push({ ...row, values: structuredClone(row.values) });
        }
      }
      rows.sort(
        (a, b) => compareStrings(a.workspaceId, b.workspaceId) || compareStrings(a.id, b.id),
      );

      return { databases, dataSources, properties, pages, rows };
    },
  };
}
