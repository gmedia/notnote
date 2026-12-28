import { randomUUID } from 'node:crypto';
import { NotNoteError } from '@notnote/shared';
import { isPlainObject, validateCreateDatabaseInput } from './database-rows.js';
import { validateListRowsQuery, validateRowValues } from './database-rows.js';
import type {
  CreatedDatabaseDto,
  DatabasePropertyDto,
  DatabaseRowDto,
  DatabaseRowsStore,
} from './database-rows.js';
import type {
  ListRowsQuery,
  ListRowsSort,
  RowValues,
  ValidatedListRowsFilter,
} from './database-rows.js';
import { isUuid } from './repository.js';

export type DatabaseRowsMembershipChecker = (userId: string, wsId: string) => Promise<void> | void;
export type InMemoryDatabaseRowsStoreOptions = {
  checkMembership?: DatabaseRowsMembershipChecker;
  workspaces?: readonly { id: string; memberIds: readonly string[] }[];
  createId?: () => string;
};

type Rec = { id: string; workspaceId: string };
type DbRec = Rec & { title: string };
type DsRec = Rec & { databaseId: string; title: string };
type PropRec = DatabasePropertyDto & { workspaceId: string; dataSourceId: string };
type PageRec = Rec & { title: string; parentId: null; kind: 'database_row' };
type RowRec = Rec & { dataSourceId: string; pageId: string; values: RowValues };

export type InMemoryDatabaseRowsSnapshot = {
  databases: DbRec[];
  dataSources: DsRec[];
  properties: PropRec[];
  pages: PageRec[];
  rows: RowRec[];
};
export type InMemoryDatabaseRowsStore = DatabaseRowsStore & {
  snapshot(): InMemoryDatabaseRowsSnapshot;
};

function requireUuid(value: unknown, code: string, label: string): string {
  if (!isUuid(value)) throw new NotNoteError(code, `${label} must be a valid UUID`);
  return value.toLowerCase();
}

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const toRowDto = (r: RowRec): DatabaseRowDto => ({
  id: r.id,
  pageId: r.pageId,
  values: structuredClone(r.values),
});

function matchesFilter(values: RowValues, filter: ValidatedListRowsFilter): boolean {
  if (!Object.hasOwn(values, filter.prop)) return false;
  const v: unknown = values[filter.prop];
  if (filter.kind === 'text_eq') return typeof v === 'string' && v === filter.value;
  if (filter.kind === 'text_contains') {
    return typeof v === 'string' && v.toLowerCase().includes(String(filter.value).toLowerCase());
  }
  if (filter.kind === 'boolean_eq')
    return typeof v === 'boolean' && (v ? 'true' : 'false') === filter.value;
  if (typeof v !== 'number' || !Number.isFinite(v)) return false;
  const num = Number(filter.value);
  if (filter.kind === 'number_eq') return v === num;
  if (filter.kind === 'number_gt') return v > num;
  return v < num;
}
function sortText(values: RowValues, prop: string): string | null {
  const v: unknown = Object.hasOwn(values, prop) ? values[prop] : undefined;
  return typeof v === 'string' ? v : null;
}

function compareRows(a: RowRec, b: RowRec, sort: ListRowsSort | undefined): number {
  if (sort === undefined) return cmp(a.id, b.id);
  const av = sortText(a.values, sort.prop);
  const bv = sortText(b.values, sort.prop);
  if (av === null && bv === null) return cmp(a.id, b.id);
  if (av === null) return sort.order === 'desc' ? -1 : 1;
  if (bv === null) return sort.order === 'desc' ? 1 : -1;
  const c = cmp(av, bv);
  return c !== 0 ? (sort.order === 'desc' ? -c : c) : cmp(a.id, b.id);
}

export function createInMemoryDatabaseRowsStore(
  options: InMemoryDatabaseRowsStoreOptions = {},
): InMemoryDatabaseRowsStore {
  const createId = options.createId ?? randomUUID;
  const membersByWs = new Map<string, Set<string>>();
  for (const seed of options.workspaces ?? []) {
    membersByWs.set(seed.id.toLowerCase(), new Set(seed.memberIds));
  }
  const databases = new Map<string, DbRec>();
  const dataSources = new Map<string, DsRec>();
  const propsByDs = new Map<string, PropRec[]>();
  const pages = new Map<string, PageRec>();
  const rows = new Map<string, RowRec>();
  const key = (wsId: string, id: string): string => `${wsId}:${id}`;

  async function requireMembership(userId: string, wsId: string): Promise<void> {
    if (options.checkMembership !== undefined) {
      await options.checkMembership(userId, wsId);
      return;
    }
    if (options.workspaces !== undefined && !membersByWs.get(wsId)?.has(userId)) {
      throw new NotNoteError('workspace_not_found', 'Workspace not found');
    }
  }

  function nextId(taken: (id: string) => boolean): string {
    const id = requireUuid(createId(), 'invalid_body', 'Generated ID');
    if (taken(id)) throw new Error('Generated ID collides with existing state');
    return id;
  }

  function requireDs(wsId: string, dsId: string): void {
    if (!dataSources.has(key(wsId, dsId))) {
      throw new NotNoteError('data_source_not_found', 'Data source not found');
    }
  }

  function typeMap(wsId: string, dsId: string): Map<string, string> {
    return new Map((propsByDs.get(key(wsId, dsId)) ?? []).map((p) => [p.name, p.type]));
  }

  return {
    async createDatabase(userId, wsId, body) {
      const ws = requireUuid(wsId, 'invalid_workspace_id', 'Workspace ID');
      const input = validateCreateDatabaseInput(body);
      await requireMembership(userId, ws);
      const id = nextId((x) => databases.has(key(ws, x)));
      const dsId = nextId((x) => x === id || dataSources.has(key(ws, x)));
      const properties = input.properties.map((p, position) => ({ ...p, position }));
      databases.set(key(ws, id), { id, workspaceId: ws, title: input.title });
      const dsRec: DsRec = { id: dsId, workspaceId: ws, databaseId: id, title: input.title };
      dataSources.set(key(ws, dsId), dsRec);
      propsByDs.set(
        key(ws, dsId),
        properties.map((p) => ({ ...p, workspaceId: ws, dataSourceId: dsId })),
      );
      return { id, dataSourceId: dsId, title: input.title, properties };
    },

    async addRow(userId, wsId, dsId, values) {
      const ws = requireUuid(wsId, 'invalid_workspace_id', 'Workspace ID');
      const ds = requireUuid(dsId, 'invalid_data_source_id', 'Data source ID');
      if (!isPlainObject(values))
        throw new NotNoteError('invalid_body', 'values must be a plain object');
      await requireMembership(userId, ws);
      requireDs(ws, ds);
      const valid = validateRowValues(values, typeMap(ws, ds));
      const pageId = nextId((x) => pages.has(key(ws, x)));
      const id = nextId((x) => x === pageId || rows.has(key(ws, x)));
      const page: PageRec = {
        id: pageId,
        workspaceId: ws,
        title: valid.pageTitle,
        parentId: null,
        kind: 'database_row',
      };
      pages.set(key(ws, pageId), page);
      const row: RowRec = {
        id,
        workspaceId: ws,
        dataSourceId: ds,
        pageId,
        values: structuredClone(valid.values),
      };
      rows.set(key(ws, id), row);
      return toRowDto(row);
    },

    async listRows(userId, wsId, dsId, query: ListRowsQuery) {
      const ws = requireUuid(wsId, 'invalid_workspace_id', 'Workspace ID');
      const ds = requireUuid(dsId, 'invalid_data_source_id', 'Data source ID');
      await requireMembership(userId, ws);
      requireDs(ws, ds);
      const { filter, sort } = validateListRowsQuery(typeMap(ws, ds), query);
      const matched = [...rows.values()].filter(
        (r) =>
          r.workspaceId === ws &&
          r.dataSourceId === ds &&
          (!filter || matchesFilter(r.values, filter)),
      );
      matched.sort((a, b) => compareRows(a, b, sort));
      return { rows: matched.slice(0, 200).map(toRowDto) };
    },

    async listDatabases(userId, wsId) {
      const ws = requireUuid(wsId, 'invalid_workspace_id', 'Workspace ID');
      await requireMembership(userId, ws);
      const dsByDb = new Map<string, string>();
      for (const ds of dataSources.values()) {
        if (ds.workspaceId !== ws || dsByDb.has(ds.databaseId)) continue;
        dsByDb.set(ds.databaseId, ds.id);
      }
      const out: CreatedDatabaseDto[] = [];
      for (const d of databases.values()) {
        if (d.workspaceId !== ws) continue;
        const dataSourceId = dsByDb.get(d.id);
        if (dataSourceId === undefined) continue;
        const properties = (propsByDs.get(key(ws, dataSourceId)) ?? [])
          .slice()
          .sort((a, b) => a.position - b.position)
          .map((p) => ({ name: p.name, type: p.type, position: p.position }));
        out.push({ id: d.id, dataSourceId, title: d.title, properties });
      }
      return out;
    },

    snapshot() {
      return {
        databases: [...databases.values()].map((d) => ({ ...d })),
        dataSources: [...dataSources.values()].map((d) => ({ ...d })),
        properties: [...propsByDs.values()].flatMap((list) => list.map((p) => ({ ...p }))),
        pages: [...pages.values()].map((p) => ({ ...p })),
        rows: [...rows.values()].map((r) => ({ ...r, values: structuredClone(r.values) })),
      };
    },
  };
}
