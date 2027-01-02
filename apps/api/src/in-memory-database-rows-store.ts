import { randomUUID } from 'node:crypto';
import { atLeast, mergeSubjectGrants, type AccessLevel } from '@notnote/permissions';
import { NotNoteError } from '@notnote/shared';
import { databaseAccessLevel, requireDatabaseLevel } from './database-access.js';
import {
  CSV_IMPORT_MAX_ROWS,
  parseCsvCells,
  planCsvImport,
  toCsvImportResult,
} from './csv-import.js';
import {
  assertDuplicateDatabaseRowLimit,
  buildDuplicateDatabaseInput,
} from './database-duplicate.js';
import { copyDuplicateRowValues, normalizeDuplicateRowIds } from './row-duplicate.js';
import {
  FORMULA_IN_USE_MESSAGE,
  formulaUses,
  renameInFormula,
  requireFormulas,
  withFormulaValues,
} from './formulas.js';
import {
  addOptions,
  hasAllOptions,
  optionsInRows,
  optionsInValue,
  parsePropertyConfigBody,
  readPropertyConfig,
  readsOptionsFromRows,
  removedOptions,
} from './database-rows.js';
import {
  atBulkItem,
  copyRowValues,
  hasFormulaColumns,
  isDatabaseGrantLevel,
  isPlainObject,
  mergeRowPatch,
  parseBulkRowIds,
  parseBulkRowPatches,
  parsePropertyOrderBody,
  parseRowPatchBody,
  parseViewBody,
  parseViewOrderBody,
  readFormulaConfig,
  readRelationConfig,
  readRollupConfig,
  readViewConfig,
  readViewLayout,
  requireLinkTargets,
  requireNoCopyOptions,
  validateAddPropertyInput,
  validateBulkRowItems,
  validateCreateDatabaseInput,
  validateRenameDatabaseTitle,
  validateRenamePropertyName,
  validateViewConfigForTypes,
} from './database-rows.js';
import {
  MAX_LIST_ROWS_LIMIT,
  SORTABLE_DATE_PATTERN,
  matchesValidatedFilter,
  toListRowsResult,
  validateExportRowsQuery,
  validateListRowsQuery,
  validateRowCountFilters,
  validateRowValues,
  validateRowsQuery,
  validateStoredViewRowsQuery,
  withRowTimes,
} from './database-rows.js';
import type {
  CreateDatabasePropertyInput,
  CreatedDatabaseDto,
  CsvImportOptions,
  DatabaseGrantDto,
  DatabaseGroupGrantDto,
  DatabasePropertyDto,
  DatabaseRowDto,
  DatabaseRowsStore,
  DuplicateDatabaseOptions,
  DuplicateDatabaseResult,
  DuplicateDatabaseRowCopy,
  DuplicateRowsCreated,
  DatabaseViewConfigDto,
  DatabaseViewDto,
  DatabaseViewLayoutDto,
} from './database-rows.js';
import type {
  ListRowsPage,
  ListRowsQuery,
  ListRowsResult,
  ListRowsSort,
  RelationValueDto,
  RollupValueDto,
  RowChange,
  RowLinks,
  RowTimes,
  RowValues,
  ValidatedListRowsFilter,
  ValidatedRowValues,
  ValidatedViewRowsQuery,
} from './database-rows.js';
import { assertPageUpdateAccess, requireManagerKept } from './page-grants.js';
import { assertValidSearchText } from './page-search.js';
import { isUuid } from './repository.js';
import type { InMemoryGroupDirectory, PageDto } from './repository.js';
import {
  ROLLUP_IN_USE_MESSAGE,
  computeRollup,
  requireRollupType,
  rollupTarget,
} from './rollups.js';

export type DatabaseRowsMembershipChecker = (userId: string, wsId: string) => Promise<void> | void;
export type DatabaseParentPages = {
  listPages(userId: string, workspaceId: string): Promise<readonly PageDto[]>;
  pageAccessLevel?(userId: string, workspaceId: string, pageId: string): Promise<AccessLevel>;
};

export type InMemoryDatabaseRowsStoreOptions = {
  checkMembership?: DatabaseRowsMembershipChecker;
  workspaces?: readonly { id: string; memberIds: readonly string[] }[];
  createId?: () => string;
  /** Every request that reads or changes rows reads it once, like the start of a transaction in Postgres. */
  now?: () => Date;
  /** The page store that holds the pages a database can be placed under. */
  pageStore?: DatabaseParentPages;
  /** Group membership of the in-memory page store, when both stores are wired together. */
  groupDirectory?: InMemoryGroupDirectory;
};

type Rec = { id: string; workspaceId: string };
type DbRec = Rec & { title: string; parentPageId: string | null };
type DsRec = Rec & { databaseId: string; title: string };
type PropRec = DatabasePropertyDto & { workspaceId: string; dataSourceId: string };
type PageRec = Rec & {
  title: string;
  parentId: string | null;
  kind: 'database_row';
  searchText: string;
};
type RowRec = Rec & {
  dataSourceId: string;
  pageId: string;
  values: RowValues;
  times: RowTimes;
  links: RowLinks;
};
type SortableRow = Pick<RowRec, 'id' | 'values'>;
type ViewRec = Rec & {
  dataSourceId: string;
  name: string;
  config: DatabaseViewConfigDto;
  position: number;
};
type DbGrantRec = DatabaseGrantDto & { workspaceId: string };
type DbGroupGrantRec = DatabaseGroupGrantDto & { workspaceId: string };

export type InMemoryDatabaseRowsSnapshot = {
  databases: DbRec[];
  dataSources: DsRec[];
  properties: PropRec[];
  pages: PageRec[];
  rows: Omit<RowRec, 'times' | 'links'>[];
};
export type InMemoryDatabaseRowsStore = DatabaseRowsStore & {
  snapshot(): InMemoryDatabaseRowsSnapshot;
  isRestrictedByDatabase(workspaceId: string, userId: string): boolean;
  forgetGroup(workspaceId: string, groupId: string): void;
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
function cutPage(matched: readonly RowRec[], page: ListRowsPage | undefined): ListRowsResult {
  const start = page?.offset ?? 0;
  const count = page === undefined ? MAX_LIST_ROWS_LIMIT : page.limit + 1;
  return toListRowsResult(matched.slice(start, start + count).map(toRowDto), page);
}

function renameInLayout(
  { groupBy, hidden, widths, ...layout }: DatabaseViewLayoutDto,
  newName: (name: string) => string,
): DatabaseViewLayoutDto {
  const sizes = Object.entries(widths ?? {}).map(
    ([name, width]) => [newName(name), width] as const,
  );
  return {
    ...layout,
    ...(groupBy === undefined ? {} : { groupBy: newName(groupBy) }),
    ...(hidden === undefined ? {} : { hidden: hidden.map(newName) }),
    ...(widths === undefined ? {} : { widths: Object.fromEntries(sizes) }),
  };
}

/** The value a row is sorted by, or `null` when the stored value cannot be used for this type. */
function sortValue(values: RowValues, sort: ListRowsSort): string | number | null {
  const v: unknown = Object.hasOwn(values, sort.prop) ? values[sort.prop] : undefined;
  switch (sort.type) {
    case 'number':
      return typeof v === 'number' && Number.isFinite(v) ? v : null;
    case 'checkbox':
      return typeof v === 'boolean' ? Number(v) : null;
    case 'date':
      return typeof v === 'string' && SORTABLE_DATE_PATTERN.test(v) ? v : null;
    case 'select':
    case 'status':
    case 'url':
    case 'email':
    case 'phone':
    case 'created_time':
    case 'last_edited_time':
      return typeof v === 'string' && v !== '' ? v : null;
    default:
      return typeof v === 'string' ? v : null;
  }
}

function compareBySort(a: SortableRow, b: SortableRow, sort: ListRowsSort): number {
  const av = sortValue(a.values, sort);
  const bv = sortValue(b.values, sort);
  if (av === null || bv === null) {
    if (av === bv) return 0;
    const isText = sort.type === undefined || sort.type === 'title' || sort.type === 'text';
    const nullsFirst = isText && sort.order === 'desc';
    return (av === null) === nullsFirst ? -1 : 1;
  }
  const c = av < bv ? -1 : av > bv ? 1 : 0;
  return sort.order === 'desc' ? -c : c;
}

/** In-memory counterpart of the `ORDER BY` of the row queries, with `id` as the last tie-break. */
export function compareRows(
  a: SortableRow,
  b: SortableRow,
  sorts: readonly ListRowsSort[],
): number {
  for (const sort of sorts) {
    const c = compareBySort(a, b, sort);
    if (c !== 0) return c;
  }
  return cmp(a.id, b.id);
}

export function createInMemoryDatabaseRowsStore(
  options: InMemoryDatabaseRowsStoreOptions = {},
): InMemoryDatabaseRowsStore {
  const createId = options.createId ?? randomUUID;
  const clock = options.now ?? (() => new Date());
  const now = (): string => clock().toISOString();
  const membersByWs = new Map<string, Set<string>>();
  for (const seed of options.workspaces ?? []) {
    membersByWs.set(seed.id.toLowerCase(), new Set(seed.memberIds));
  }
  const databases = new Map<string, DbRec>();
  const dataSources = new Map<string, DsRec>();
  const propsByDs = new Map<string, PropRec[]>();
  const pages = new Map<string, PageRec>();
  const rows = new Map<string, RowRec>();
  const views = new Map<string, ViewRec>();
  const databaseGrants = new Map<string, DbGrantRec>();
  const databaseGroupGrants = new Map<string, DbGroupGrantRec>();
  const key = (wsId: string, id: string): string => `${wsId}:${id}`;
  const grantKey = (wsId: string, dbId: string, targetId: string): string =>
    `dbgrant:${wsId}:${dbId}:${targetId.toLowerCase()}`;
  const groupGrantKey = (wsId: string, dbId: string, groupId: string): string =>
    `dbgroupgrant:${wsId}:${dbId}:${groupId.toLowerCase()}`;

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

  function groupIdsForUser(wsId: string, userId: string): readonly string[] {
    return options.groupDirectory?.groupIdsForUser(wsId, userId) ?? [];
  }

  function groupExists(wsId: string, groupId: string): boolean {
    return options.groupDirectory?.hasGroup(wsId, groupId) === true;
  }

  function levelOf(userId: string, wsId: string, dbId: string): AccessLevel {
    const uid = userId.toLowerCase();
    const userLevel = databaseGrants.get(grantKey(wsId, dbId, uid))?.level;
    const groupLevels: AccessLevel[] = [];
    for (const groupId of groupIdsForUser(wsId, uid)) {
      const granted = databaseGroupGrants.get(groupGrantKey(wsId, dbId, groupId));
      if (granted !== undefined) groupLevels.push(granted.level);
    }
    return databaseAccessLevel(mergeSubjectGrants(userLevel, groupLevels));
  }

  function isRestrictedByDatabase(wsId: string, userId: string): boolean {
    const uid = userId.toLowerCase();
    const groups = new Set(groupIdsForUser(wsId, uid));
    const dbIds = new Set<string>();
    for (const rec of databaseGrants.values()) {
      if (rec.workspaceId === wsId && rec.userId === uid) dbIds.add(rec.databaseId);
    }
    for (const rec of databaseGroupGrants.values()) {
      if (rec.workspaceId === wsId && groups.has(rec.groupId)) dbIds.add(rec.databaseId);
    }
    for (const dbId of dbIds) {
      if (levelOf(uid, wsId, dbId) !== 'manage') return true;
    }
    return false;
  }

  function forgetGroup(wsId: string, groupId: string): void {
    const gid = groupId.toLowerCase();
    for (const [grant, rec] of databaseGroupGrants) {
      if (rec.workspaceId === wsId && rec.groupId === gid) databaseGroupGrants.delete(grant);
    }
  }

  function requireDs(userId: string, wsId: string, dsId: string, required: AccessLevel): void {
    const rec = dataSources.get(key(wsId, dsId));
    const level = rec === undefined ? 'none' : levelOf(userId, wsId, rec.databaseId);
    if (level === 'none') {
      throw new NotNoteError('data_source_not_found', 'Data source not found');
    }
    requireDatabaseLevel(level, required);
  }

  function requireDatabase(
    userId: string,
    wsId: string,
    dbId: string,
    required: AccessLevel,
  ): DbRec {
    const rec = databases.get(key(wsId, dbId));
    const level = levelOf(userId, wsId, dbId);
    if (rec === undefined || level === 'none') {
      throw new NotNoteError('database_not_found', 'Database not found');
    }
    requireDatabaseLevel(level, required);
    return rec;
  }

  const NO_PARENT_PAGES: ReadonlySet<string> = new Set();

  async function visiblePageMap(userId: string, ws: string): Promise<ReadonlyMap<string, PageDto>> {
    const ps = options.pageStore;
    if (ps === undefined) return new Map();
    return new Map((await ps.listPages(userId, ws)).map((page) => [page.id, page]));
  }

  async function visibleParentPageIds(userId: string, ws: string): Promise<ReadonlySet<string>> {
    const pages = await visiblePageMap(userId, ws);
    return new Set(
      [...pages.values()].filter((page) => page.kind === 'page').map((page) => page.id),
    );
  }

  async function requireParentPageEdit(
    userId: string,
    ws: string,
    parentId: string,
  ): Promise<void> {
    const invalidParent = (): NotNoteError =>
      new NotNoteError('invalid_parent', 'Parent page does not belong to this workspace');
    const ps = options.pageStore;
    if (ps === undefined || ps.pageAccessLevel === undefined) throw invalidParent();
    // Row pages of this store are never a valid parent, even when the page store hides them.
    if (pages.has(key(ws, parentId))) throw invalidParent();
    let level: AccessLevel;
    try {
      level = await ps.pageAccessLevel(userId, ws, parentId);
    } catch (error) {
      if (error instanceof NotNoteError && error.code === 'page_not_found') throw invalidParent();
      throw error;
    }
    const page = (await visiblePageMap(userId, ws)).get(parentId);
    if (page !== undefined && page.kind !== 'page') throw invalidParent();
    if (page === undefined) throw new NotNoteError('forbidden', 'Forbidden');
    if (!atLeast(level, 'edit')) throw new NotNoteError('forbidden', 'Forbidden');
  }

  async function requireTargetMembership(wsId: string, targetId: string): Promise<void> {
    const fail = (): never => {
      throw new NotNoteError('invalid_body', 'Target user must be a member of this workspace');
    };
    if (options.checkMembership !== undefined) {
      try {
        await options.checkMembership(targetId, wsId);
      } catch (error) {
        if (error instanceof NotNoteError && error.code === 'workspace_not_found') return fail();
        throw error;
      }
      return;
    }
    if (options.workspaces !== undefined && !membersByWs.get(wsId)?.has(targetId)) {
      fail();
    }
  }

  function typeMap(wsId: string, dsId: string): Map<string, string> {
    return new Map((propsByDs.get(key(wsId, dsId)) ?? []).map((p) => [p.name, p.type]));
  }

  /** The data source of a relation column and whether the user may see its rows. */
  function relationTarget(
    userId: string,
    row: Pick<RowRec, 'workspaceId' | 'dataSourceId'>,
    name: string,
  ) {
    const ws = row.workspaceId;
    const column = (propsByDs.get(key(ws, row.dataSourceId)) ?? []).find((p) => p.name === name);
    const config = readRelationConfig(column?.config);
    const target = config && dataSources.get(key(ws, config.dataSourceId));
    const open = target !== undefined && levelOf(userId, ws, target.databaseId) !== 'none';
    return { config, open };
  }

  /** Row pages have no grants here, so the rows of a data source are all visible or all hidden. */
  function relationValue(userId: string, row: RowRec, name: string): RelationValueDto {
    const links = row.links.get(name) ?? [];
    if (!relationTarget(userId, row, name).open) return { items: [], hiddenCount: links.length };
    const items = links.map((rowId) => {
      const pageId = rows.get(key(row.workspaceId, rowId))?.pageId ?? '';
      return { rowId, title: pages.get(key(row.workspaceId, pageId))?.title ?? '' };
    });
    return { items, hiddenCount: 0 };
  }

  /** Counts only links to rows that the user may see, like the items of `relationValue`. */
  function rollupValue(userId: string, row: RowRec, name: string): RollupValueDto {
    const ws = row.workspaceId;
    const column = (propsByDs.get(key(ws, row.dataSourceId)) ?? []).find((p) => p.name === name);
    const rollup = readRollupConfig(column?.config);
    if (rollup === undefined) return null;
    const { config, open } = relationTarget(userId, row, rollup.relation);
    if (config === undefined) return null;
    const types = typeMap(ws, config.dataSourceId);
    const links = (open ? (row.links.get(rollup.relation) ?? []) : []).map((rowId) => {
      const linked = rows.get(key(ws, rowId));
      const values = linked === undefined ? {} : withRowTimes(linked.values, types, linked.times);
      return { value: Object.hasOwn(values, rollup.property) ? values[rollup.property] : null };
    });
    return computeRollup(rollup, types.get(rollup.property), links);
  }

  /** Adds the formulas to the rows of one answer. `time` is that of the request, if it is known. */
  function computed(
    [ws, ds]: readonly [ws: string, ds: string],
    found: readonly DatabaseRowDto[],
    time?: string,
  ): DatabaseRowDto[] {
    const types = typeMap(ws, ds);
    if (found.length === 0 || !hasFormulaColumns(types)) return [...found];
    const columns = propsByDs.get(key(ws, ds)) ?? [];
    const configs = new Map(columns.map(({ name, config }) => [name, config]));
    return withFormulaValues(found, types, configs, time ?? now());
  }

  function computedRow(row: RowRec, time?: string): DatabaseRowDto {
    const dto = toRowDto(row);
    return computed([row.workspaceId, row.dataSourceId], [dto], time)[0] ?? dto;
  }

  /** The row as it is answered, but without formulas. Its stored values have nothing computed. */
  function answered(
    userId: string,
    row: RowRec,
    types = typeMap(row.workspaceId, row.dataSourceId),
  ): RowRec {
    const linked = new Map<string, RelationValueDto | RollupValueDto>();
    for (const [name, type] of types) {
      if (type === 'relation') linked.set(name, relationValue(userId, row, name));
      if (type === 'rollup') linked.set(name, rollupValue(userId, row, name));
    }
    const values = withRowTimes(row.values, types, row.times);
    return { ...row, values: { ...values, ...Object.fromEntries(linked) } };
  }

  /** Checks changed links and returns all links of the row. Hidden links always stay. */
  function changedLinks(
    userId: string,
    row: Pick<RowRec, 'workspaceId' | 'dataSourceId' | 'links'>,
    changed: RowLinks = new Map(),
  ): RowLinks {
    const next = new Map(row.links);
    for (const [name, rowIds] of changed) {
      const { config, open } = relationTarget(userId, row, name);
      const hidden = open ? [] : (row.links.get(name) ?? []);
      requireLinkTargets(name, config, rowIds, hidden.length, (id) =>
        open ? rows.get(key(row.workspaceId, id))?.dataSourceId : undefined,
      );
      next.set(name, [...hidden, ...rowIds]);
    }
    return next;
  }

  /** The relation columns of a request may lead only to data sources that the caller may read. */
  function requireRelationTargets(
    userId: string,
    ws: string,
    properties: readonly CreateDatabasePropertyInput[],
  ): void {
    for (const { type, config } of properties) {
      const target = type === 'relation' ? readRelationConfig(config) : undefined;
      if (target !== undefined) requireDs(userId, ws, target.dataSourceId, 'read');
    }
  }

  /** `columns` are those of the data source of the rollups, or that it will have. */
  function requireRollups(
    userId: string,
    ws: string,
    properties: readonly CreateDatabasePropertyInput[],
    columns: readonly CreateDatabasePropertyInput[],
  ): void {
    for (const { type, config } of properties) {
      const rollup = type === 'rollup' ? readRollupConfig(config) : undefined;
      if (rollup === undefined) continue;
      const target = rollupTarget(rollup, columns);
      requireDs(userId, ws, target, 'read');
      requireRollupType(rollup, typeMap(ws, target).get(rollup.property));
    }
  }

  /** Which key in the config of a rollup names this column, if any. */
  function rollupKeyOf(
    { workspaceId, dataSourceId, type, config }: PropRec,
    [ws, ds, name]: readonly [ws: string, ds: string, name: string],
  ): 'relation' | 'property' | undefined {
    const rollup = type === 'rollup' && workspaceId === ws ? readRollupConfig(config) : undefined;
    if (rollup === undefined) return undefined;
    if (dataSourceId === ds && rollup.relation === name) return 'relation';
    const own = propsByDs.get(key(ws, dataSourceId)) ?? [];
    const relation = readRelationConfig(own.find((p) => p.name === rollup.relation)?.config);
    return relation?.dataSourceId === ds && rollup.property === name ? 'property' : undefined;
  }

  /** Every change of a stored row goes through here, so none forgets the time. */
  function editRow(row: RowRec, values: RowValues, last_edited_time: string): RowRec {
    const edited = { ...row, values, times: { ...row.times, last_edited_time } };
    rows.set(key(row.workspaceId, row.id), edited);
    return edited;
  }

  function toViewDto(v: ViewRec): DatabaseViewDto {
    return {
      id: v.id,
      dataSourceId: v.dataSourceId,
      name: v.name,
      config: readViewConfig(typeMap(v.workspaceId, v.dataSourceId), v.config),
      position: v.position,
    };
  }

  /** The complete column. `config` is what was stored; without options, they are read from the rows. */
  function propertyDto({ name, type, position, config, ...rec }: PropRec) {
    const used = [...(readsOptionsFromRows(type, config) ? rows.values() : [])]
      .filter((r) => r.workspaceId === rec.workspaceId && r.dataSourceId === rec.dataSourceId)
      .flatMap((r) => (Object.hasOwn(r.values, name) ? optionsInValue(r.values[name]) : []));
    return { name, type, position, config: readPropertyConfig(type, config, used) };
  }

  /** Must run before the values are stored, because the options that were in use before come first. */
  function storeNewOptions(ws: string, ds: string, values: readonly RowValues[]): void {
    const wanted = optionsInRows(typeMap(ws, ds), values);
    if (wanted.size === 0) return;
    propsByDs.set(
      key(ws, ds),
      (propsByDs.get(key(ws, ds)) ?? []).map((p) => {
        const names = wanted.get(p.name);
        return names === undefined || hasAllOptions(p.config, names)
          ? p
          : { ...p, config: addOptions(propertyDto(p).config, names) };
      }),
    );
  }

  function requireRow(ws: string, ds: string, rowId: string): RowRec {
    const row = rows.get(key(ws, rowId));
    if (row === undefined || row.workspaceId !== ws || row.dataSourceId !== ds)
      throw new NotNoteError('row_not_found', 'Row not found');
    return row;
  }

  function insertRow(
    [userId, ws, ds]: readonly [userId: string, ws: string, ds: string],
    { values, pageTitle }: ValidatedRowValues,
    links: RowLinks,
  ): DatabaseRowDto {
    const pageId = nextId((x) => pages.has(key(ws, x)));
    const id = nextId((x) => x === pageId || rows.has(key(ws, x)));
    storeNewOptions(ws, ds, [values]);
    const page: PageRec = {
      id: pageId,
      workspaceId: ws,
      title: pageTitle,
      parentId: null,
      kind: 'database_row',
      searchText: '',
    };
    pages.set(key(ws, pageId), page);
    const time = now();
    const row: RowRec = {
      id,
      workspaceId: ws,
      dataSourceId: ds,
      pageId,
      values: structuredClone(values),
      times: { created_time: time, last_edited_time: time },
      links,
    };
    rows.set(key(ws, id), row);
    return computedRow(answered(userId, row), time);
  }

  function insertValidatedRows(
    userId: string,
    ws: string,
    ds: string,
    validatedItems: readonly ValidatedRowValues[],
  ): DatabaseRowDto[] {
    const empty = { workspaceId: ws, dataSourceId: ds, links: new Map() };
    const newLinks = validatedItems.map(({ links }) => changedLinks(userId, empty, links));
    const staged: { row: RowRec; page: PageRec }[] = [];
    const time = now();
    const reservedIds = new Set<string>();
    for (const [index, vi] of validatedItems.entries()) {
      const pageId = nextId((x) => pages.has(key(ws, x)) || reservedIds.has(x));
      reservedIds.add(pageId);
      const id = nextId((x) => x === pageId || rows.has(key(ws, x)) || reservedIds.has(x));
      reservedIds.add(id);
      staged.push({
        page: {
          id: pageId,
          workspaceId: ws,
          title: vi.pageTitle,
          parentId: null,
          kind: 'database_row',
          searchText: '',
        },
        row: {
          id,
          workspaceId: ws,
          dataSourceId: ds,
          pageId,
          values: structuredClone(vi.values),
          times: { created_time: time, last_edited_time: time },
          links: newLinks[index] ?? new Map(),
        },
      });
    }
    const newValues = validatedItems.map((item) => item.values);
    storeNewOptions(ws, ds, newValues);
    const created: DatabaseRowDto[] = [];
    for (const { page, row } of staged) {
      pages.set(key(ws, page.id), page);
      rows.set(key(ws, row.id), row);
      created.push(toRowDto(answered(userId, row)));
    }
    return computed([ws, ds], created, time);
  }

  /** `row` has its new links already, because they are checked before anything is stored. */
  function storeRowChange(row: RowRec, change: RowChange, time: string): RowRec {
    const pageKey = key(row.workspaceId, row.pageId);
    const page = pages.get(pageKey);
    if (change.pageTitle !== undefined && page !== undefined)
      pages.set(pageKey, { ...page, title: change.pageTitle });
    return editRow(row, structuredClone(change.values), time);
  }

  /** `gone` holds the pages that the same request deletes before this one. */
  function requireNoChildPages(row: RowRec, gone?: ReadonlySet<string>): void {
    for (const page of pages.values()) {
      if (page.workspaceId !== row.workspaceId || page.parentId !== row.pageId) continue;
      if (!gone?.has(page.id)) throw new NotNoteError('page_has_children', 'Page has child pages');
    }
  }

  function removeRow(row: RowRec): void {
    rows.delete(key(row.workspaceId, row.id));
    pages.delete(key(row.workspaceId, row.pageId));
    for (const [rowKey, other] of rows) {
      if (other.workspaceId !== row.workspaceId) continue;
      if (![...other.links.values()].some((rowIds) => rowIds.includes(row.id))) continue;
      const left = [...other.links].map(
        ([name, rowIds]) => [name, rowIds.filter((id) => id !== row.id)] as const,
      );
      rows.set(rowKey, { ...other, links: new Map(left) });
    }
  }

  function selectRows(
    [userId, ws, ds]: readonly [userId: string, ws: string, ds: string],
    filters: readonly ValidatedListRowsFilter[],
    sorts: readonly ListRowsSort[],
  ): RowRec[] {
    const types = typeMap(ws, ds);
    return [...rows.values()]
      .filter((r) => r.workspaceId === ws && r.dataSourceId === ds)
      .map((r) => answered(userId, r, types))
      .filter((r) => filters.every((filter) => matchesValidatedFilter(r.values, filter)))
      .sort((a, b) => compareRows(a, b, sorts));
  }

  function readRows(
    target: readonly [userId: string, ws: string, ds: string],
    query: ValidatedViewRowsQuery,
    time: Date,
  ): ListRowsResult {
    const [, ws, ds] = target;
    const result = cutPage(selectRows(target, query.filters, query.sorts), query.page);
    return { ...result, rows: computed([ws, ds], result.rows, time.toISOString()) };
  }

  function storedQuery(
    [ws, ds, viewId]: readonly [ws: string, ds: string, viewId: string],
    time: Date,
    page?: ListRowsPage,
  ): ValidatedViewRowsQuery {
    const view = views.get(key(ws, viewId));
    if (view === undefined || view.workspaceId !== ws || view.dataSourceId !== ds)
      throw new NotNoteError('view_not_found', 'View not found');
    return validateStoredViewRowsQuery(typeMap(ws, ds), view.config, page, time);
  }

  function databaseDto(
    ws: string,
    d: DbRec,
    visibleParents: ReadonlySet<string> = NO_PARENT_PAGES,
  ): CreatedDatabaseDto | undefined {
    let dataSourceId: string | undefined;
    for (const ds of dataSources.values()) {
      if (ds.workspaceId !== ws || ds.databaseId !== d.id) continue;
      dataSourceId = ds.id;
      break;
    }
    if (dataSourceId === undefined) return undefined;
    const properties = (propsByDs.get(key(ws, dataSourceId)) ?? [])
      .slice()
      .sort((a, b) => a.position - b.position)
      .map(propertyDto);
    const parentId =
      d.parentPageId !== null && visibleParents.has(d.parentPageId) ? d.parentPageId : undefined;
    return {
      id: d.id,
      dataSourceId,
      title: d.title,
      properties,
      ...(parentId === undefined ? {} : { parentId }),
    };
  }

  return {
    async createDatabase(userId, wsId, body) {
      const ws = requireUuid(wsId, 'invalid_workspace_id', 'Workspace ID');
      const input = validateCreateDatabaseInput(body);
      await requireMembership(userId, ws);
      if (input.parentId !== undefined) await requireParentPageEdit(userId, ws, input.parentId);
      requireRelationTargets(userId, ws, input.properties);
      requireRollups(userId, ws, input.properties, input.properties);
      requireFormulas(input.properties, new Map(input.properties.map((p) => [p.name, p.type])));
      const id = nextId((x) => databases.has(key(ws, x)));
      const dsId = nextId((x) => x === id || dataSources.has(key(ws, x)));
      const properties = input.properties.map((p, position): PropRec => {
        return { config: {}, ...p, position, workspaceId: ws, dataSourceId: dsId };
      });
      const rec: DbRec = {
        id,
        workspaceId: ws,
        title: input.title,
        parentPageId: input.parentId ?? null,
      };
      databases.set(key(ws, id), rec);
      const dsRec: DsRec = { id: dsId, workspaceId: ws, databaseId: id, title: input.title };
      dataSources.set(key(ws, dsId), dsRec);
      propsByDs.set(key(ws, dsId), properties);
      const created = databaseDto(
        ws,
        rec,
        input.parentId === undefined ? NO_PARENT_PAGES : new Set([input.parentId]),
      );
      if (created === undefined) throw new Error('Created database is missing');
      return created;
    },

    async duplicateDatabase(userId, wsId, databaseId, options?: DuplicateDatabaseOptions) {
      const ws = requireUuid(wsId, 'invalid_workspace_id', 'Workspace ID');
      const dbId = requireUuid(databaseId, 'invalid_body', 'Database ID');
      await requireMembership(userId, ws);
      const rec = requireDatabase(userId, ws, dbId, 'read');
      const source = databaseDto(ws, rec);
      if (source === undefined) throw new NotNoteError('database_not_found', 'Database not found');
      const sourceParents =
        rec.parentPageId === null ? NO_PARENT_PAGES : await visibleParentPageIds(userId, ws);
      const copyParentId =
        rec.parentPageId !== null && sourceParents.has(rec.parentPageId) ? rec.parentPageId : null;
      const input = buildDuplicateDatabaseInput(source.title, source.properties);
      requireRelationTargets(userId, ws, input.properties);
      requireRollups(userId, ws, input.properties, input.properties);
      requireFormulas(input.properties, new Map(input.properties.map((p) => [p.name, p.type])));
      const includeRows = options?.includeRows !== false;
      const sourceRows = includeRows
        ? [...rows.values()].filter(
            (r) => r.workspaceId === ws && r.dataSourceId === source.dataSourceId,
          )
        : [];
      if (includeRows) assertDuplicateDatabaseRowLimit(sourceRows.length);
      const types = typeMap(ws, source.dataSourceId);
      const stagedRows = includeRows
        ? sourceRows.map((row) => {
            const valid = validateRowValues(row.values, types);
            const links = new Map<string, readonly string[]>(
              [...row.links].map(([name, ids]) => [name, [...ids]]),
            );
            return {
              sourcePageId: row.pageId,
              values: structuredClone(valid.values),
              pageTitle: valid.pageTitle,
              links,
            };
          })
        : [];
      const reservedIds = new Set<string>();
      const nextReservedId = (taken: (id: string) => boolean): string => {
        const id = nextId((x) => taken(x) || reservedIds.has(x));
        reservedIds.add(id);
        return id;
      };
      const id = nextReservedId((x) => databases.has(key(ws, x)));
      const dsId = nextReservedId((x) => x === id || dataSources.has(key(ws, x)));
      const properties = input.properties.map((p, position): PropRec => {
        return { ...p, config: p.config ?? {}, position, workspaceId: ws, dataSourceId: dsId };
      });
      const time = now();
      const staged: { page: PageRec; row: RowRec }[] = [];
      const pageCopies: DuplicateDatabaseRowCopy[] = [];
      for (const item of stagedRows) {
        const pageId = nextReservedId((x) => pages.has(key(ws, x)));
        const rowId = nextReservedId((x) => x === pageId || rows.has(key(ws, x)));
        staged.push({
          page: {
            id: pageId,
            workspaceId: ws,
            title: item.pageTitle,
            parentId: null,
            kind: 'database_row',
            searchText: '',
          },
          row: {
            id: rowId,
            workspaceId: ws,
            dataSourceId: dsId,
            pageId,
            values: item.values,
            times: { created_time: time, last_edited_time: time },
            links: item.links,
          },
        });
        pageCopies.push({ sourcePageId: item.sourcePageId, pageId });
      }
      const newDb: DbRec = {
        id,
        workspaceId: ws,
        title: input.title,
        parentPageId: copyParentId,
      };
      const newDs: DsRec = { id: dsId, workspaceId: ws, databaseId: id, title: input.title };
      databases.set(key(ws, id), newDb);
      dataSources.set(key(ws, dsId), newDs);
      propsByDs.set(key(ws, dsId), properties);
      for (const { page, row } of staged) {
        pages.set(key(ws, page.id), page);
        rows.set(key(ws, row.id), row);
      }
      const database = databaseDto(
        ws,
        newDb,
        copyParentId === null ? NO_PARENT_PAGES : new Set([copyParentId]),
      );
      if (database === undefined) throw new Error('Duplicated database is missing');
      const result: DuplicateDatabaseResult = {
        database,
        copiedRows: staged.length,
        skipped: 0,
        pageCopies,
      };
      return result;
    },

    async addRow(userId, wsId, dsId, values) {
      const ws = requireUuid(wsId, 'invalid_workspace_id', 'Workspace ID');
      const ds = requireUuid(dsId, 'invalid_data_source_id', 'Data source ID');
      if (!isPlainObject(values))
        throw new NotNoteError('invalid_body', 'values must be a plain object');
      await requireMembership(userId, ws);
      requireDs(userId, ws, ds, 'edit');
      const valid = validateRowValues(values, typeMap(ws, ds));
      const empty = { workspaceId: ws, dataSourceId: ds, links: new Map() };
      return insertRow([userId, ws, ds], valid, changedLinks(userId, empty, valid.links));
    },

    async duplicateRow(userId, wsId, dsId, rowId, body?: unknown) {
      const ws = requireUuid(wsId, 'invalid_workspace_id', 'Workspace ID');
      const ds = requireUuid(dsId, 'invalid_data_source_id', 'Data source ID');
      const rid = requireUuid(rowId, 'invalid_body', 'Row ID');
      await requireMembership(userId, ws);
      requireDs(userId, ws, ds, 'edit');
      const original = requireRow(ws, ds, rid);
      requireNoCopyOptions(body);
      const copy = copyRowValues(original.values, typeMap(ws, ds));
      return insertRow([userId, ws, ds], copy, original.links);
    },

    async preflightDuplicateRows(userId, wsId, dsId, rowIds) {
      const ws = requireUuid(wsId, 'invalid_workspace_id', 'Workspace ID');
      const ds = requireUuid(dsId, 'invalid_data_source_id', 'Data source ID');
      await requireMembership(userId, ws);
      requireDs(userId, ws, ds, 'edit');
      const ids = normalizeDuplicateRowIds(rowIds);
      let copyable = 0;
      for (const rid of ids) {
        const row = rows.get(key(ws, rid));
        if (row === undefined || row.workspaceId !== ws || row.dataSourceId !== ds) continue;
        copyable += 1;
      }
      return { copyable, skipped: ids.length - copyable };
    },

    async duplicateRows(userId, wsId, dsId, rowIds) {
      const ws = requireUuid(wsId, 'invalid_workspace_id', 'Workspace ID');
      const ds = requireUuid(dsId, 'invalid_data_source_id', 'Data source ID');
      await requireMembership(userId, ws);
      requireDs(userId, ws, ds, 'edit');
      const ids = normalizeDuplicateRowIds(rowIds);
      const types = typeMap(ws, ds);
      const staged: { sourcePageId: string; copy: ValidatedRowValues; links: RowLinks }[] = [];
      let skipped = 0;
      for (const rid of ids) {
        const row = rows.get(key(ws, rid));
        if (row === undefined || row.workspaceId !== ws || row.dataSourceId !== ds) {
          skipped += 1;
          continue;
        }
        const copy = copyDuplicateRowValues(row.values, types);
        const links = new Map([...row.links].map(([name, list]) => [name, [...list]] as const));
        staged.push({ sourcePageId: row.pageId, copy, links });
      }
      const time = now();
      const reservedIds = new Set<string>();
      const nextReservedId = (taken: (id: string) => boolean): string => {
        const id = nextId((x) => taken(x) || reservedIds.has(x));
        reservedIds.add(id);
        return id;
      };
      const created: DuplicateRowsCreated[] = [];
      const pending: { page: PageRec; row: RowRec }[] = [];
      for (const item of staged) {
        const pageId = nextReservedId((x) => pages.has(key(ws, x)));
        const rowId = nextReservedId((x) => x === pageId || rows.has(key(ws, x)));
        pending.push({
          page: {
            id: pageId,
            workspaceId: ws,
            title: item.copy.pageTitle,
            parentId: null,
            kind: 'database_row',
            searchText: '',
          },
          row: {
            id: rowId,
            workspaceId: ws,
            dataSourceId: ds,
            pageId,
            values: structuredClone(item.copy.values),
            times: { created_time: time, last_edited_time: time },
            links: item.links,
          },
        });
        created.push({ rowId, pageId, sourcePageId: item.sourcePageId });
      }
      storeNewOptions(
        ws,
        ds,
        staged.map((item) => item.copy.values),
      );
      for (const { page, row } of pending) {
        pages.set(key(ws, page.id), page);
        rows.set(key(ws, row.id), row);
      }
      return { created, skipped };
    },

    async bulkAddRows(userId, wsId, dsId, body: unknown) {
      const ws = requireUuid(wsId, 'invalid_workspace_id', 'Workspace ID');
      const ds = requireUuid(dsId, 'invalid_data_source_id', 'Data source ID');
      await requireMembership(userId, ws);
      requireDs(userId, ws, ds, 'edit');
      const validatedItems = validateBulkRowItems(body, typeMap(ws, ds));
      return insertValidatedRows(userId, ws, ds, validatedItems);
    },

    async updateRow(userId, wsId, dsId, rowId, body: unknown) {
      const ws = requireUuid(wsId, 'invalid_workspace_id', 'Workspace ID');
      const ds = requireUuid(dsId, 'invalid_data_source_id', 'Data source ID');
      const rid = requireUuid(rowId, 'invalid_body', 'Row ID');
      await requireMembership(userId, ws);
      requireDs(userId, ws, ds, 'edit');
      const existing = requireRow(ws, ds, rid);
      const patch = parseRowPatchBody(body);
      const change = mergeRowPatch(existing.values, patch, typeMap(ws, ds));
      const links = changedLinks(userId, existing, change.links);
      storeNewOptions(ws, ds, [patch]);
      const time = now();
      const updated = storeRowChange({ ...existing, links }, change, time);
      return computedRow(answered(userId, updated), time);
    },

    async bulkUpdateRows(userId, wsId, dsId, body: unknown) {
      const ws = requireUuid(wsId, 'invalid_workspace_id', 'Workspace ID');
      const ds = requireUuid(dsId, 'invalid_data_source_id', 'Data source ID');
      await requireMembership(userId, ws);
      requireDs(userId, ws, ds, 'edit');
      const types = typeMap(ws, ds);
      const items = parseBulkRowPatches(body);
      const changes = items.map(({ rowId, patch }, index) =>
        atBulkItem(index, () => {
          const row = requireRow(ws, ds, rowId);
          const change = mergeRowPatch(row.values, patch, types);
          return { row: { ...row, links: changedLinks(userId, row, change.links) }, change };
        }),
      );
      const patches = items.map((item) => item.patch);
      storeNewOptions(ws, ds, patches);
      const time = now();
      const updated = changes.map(({ row, change }) => storeRowChange(row, change, time));
      // Only now, because a row can show values of another row of the same request.
      const answers = updated.map((row) => toRowDto(answered(userId, row)));
      return computed([ws, ds], answers, time);
    },

    async deleteRow(userId, wsId, dsId, rowId) {
      const ws = requireUuid(wsId, 'invalid_workspace_id', 'Workspace ID');
      const ds = requireUuid(dsId, 'invalid_data_source_id', 'Data source ID');
      const rid = requireUuid(rowId, 'invalid_body', 'Row ID');
      await requireMembership(userId, ws);
      requireDs(userId, ws, ds, 'edit');
      const existing = requireRow(ws, ds, rid);
      requireNoChildPages(existing);
      removeRow(existing);
    },

    async bulkDeleteRows(userId, wsId, dsId, body: unknown) {
      const ws = requireUuid(wsId, 'invalid_workspace_id', 'Workspace ID');
      const ds = requireUuid(dsId, 'invalid_data_source_id', 'Data source ID');
      await requireMembership(userId, ws);
      requireDs(userId, ws, ds, 'edit');
      const gone = new Set<string>();
      const found = parseBulkRowIds(body).map((rowId, index) =>
        atBulkItem(index, () => {
          const row = requireRow(ws, ds, rowId);
          requireNoChildPages(row, gone);
          gone.add(row.pageId);
          return row;
        }),
      );
      for (const row of found) removeRow(row);
    },

    async getRow(userId, wsId, dsId, rowId) {
      const ws = requireUuid(wsId, 'invalid_workspace_id', 'Workspace ID');
      const ds = requireUuid(dsId, 'invalid_data_source_id', 'Data source ID');
      const rid = requireUuid(rowId, 'invalid_body', 'Row ID');
      await requireMembership(userId, ws);
      requireDs(userId, ws, ds, 'read');
      return computedRow(answered(userId, requireRow(ws, ds, rid)));
    },

    async listRows(userId, wsId, dsId, query: ListRowsQuery) {
      const ws = requireUuid(wsId, 'invalid_workspace_id', 'Workspace ID');
      const ds = requireUuid(dsId, 'invalid_data_source_id', 'Data source ID');
      await requireMembership(userId, ws);
      requireDs(userId, ws, ds, 'read');
      const time = clock();
      const { filter, sort, page } = validateListRowsQuery(typeMap(ws, ds), query, time);
      const wanted = { filters: filter ? [filter] : [], sorts: sort ? [sort] : [] };
      const paged = { ...wanted, ...(page === undefined ? {} : { page }) };
      return readRows([userId, ws, ds], paged, time);
    },

    async exportRows(userId, wsId, dsId, query) {
      const ws = requireUuid(wsId, 'invalid_workspace_id', 'Workspace ID');
      const ds = requireUuid(dsId, 'invalid_data_source_id', 'Data source ID');
      await requireMembership(userId, ws);
      requireDs(userId, ws, ds, 'read');
      const time = clock();
      const { filter, sort, page } = validateExportRowsQuery(typeMap(ws, ds), query, time);
      const matched = selectRows(
        [userId, ws, ds],
        filter === undefined ? [] : [filter],
        sort === undefined ? [] : [sort],
      );
      const window = matched.slice(page.offset, page.offset + page.limit + 1);
      const dtos = window.slice(0, page.limit).map(toRowDto);
      const result = computed([ws, ds], dtos, time.toISOString());
      const dsRec = dataSources.get(key(ws, ds));
      const dbRec = dsRec === undefined ? undefined : databases.get(key(ws, dsRec.databaseId));
      if (dsRec === undefined || dbRec === undefined)
        throw new NotNoteError('data_source_not_found', 'Data source not found');
      const properties = (propsByDs.get(key(ws, ds)) ?? [])
        .slice()
        .sort((a, b) => (a.position !== b.position ? a.position - b.position : cmp(a.name, b.name)))
        .map(({ name, type, position }): DatabasePropertyDto => ({ name, type, position }));
      return {
        title: dbRec.title,
        properties,
        rows: result,
        truncated: window.length > page.limit,
      };
    },

    async importCsvRows(userId, wsId, dsId, csv: string, options: CsvImportOptions) {
      const ws = requireUuid(wsId, 'invalid_workspace_id', 'Workspace ID');
      const ds = requireUuid(dsId, 'invalid_data_source_id', 'Data source ID');
      if (typeof csv !== 'string') throw new NotNoteError('invalid_csv', 'CSV body must be text');
      await requireMembership(userId, ws);
      requireDs(userId, ws, ds, 'edit');
      const properties = (propsByDs.get(key(ws, ds)) ?? []).map(
        ({ name, type, position }): DatabasePropertyDto => ({ name, type, position }),
      );
      const records = parseCsvCells(csv, CSV_IMPORT_MAX_ROWS + 1);
      const plan = planCsvImport(properties, records, options);
      const result = toCsvImportResult(plan, options.atomic);
      if (result.created > 0) insertValidatedRows(userId, ws, ds, plan.validItems);
      return result;
    },

    async listDatabases(userId, wsId) {
      const ws = requireUuid(wsId, 'invalid_workspace_id', 'Workspace ID');
      await requireMembership(userId, ws);
      const visibleParents = await visibleParentPageIds(userId, ws);
      const out: CreatedDatabaseDto[] = [];
      for (const d of databases.values()) {
        if (d.workspaceId !== ws || levelOf(userId, ws, d.id) === 'none') continue;
        const dto = databaseDto(ws, d, visibleParents);
        if (dto !== undefined) out.push(dto);
      }
      return out;
    },

    async pageAccessLevel(userId, wsId, pageId) {
      const ws = requireUuid(wsId, 'invalid_workspace_id', 'Workspace ID');
      const pid = requireUuid(pageId, 'invalid_page_id', 'Page ID');
      await requireMembership(userId, ws);
      const page = pages.get(key(ws, pid));
      if (page === undefined) throw new NotNoteError('page_not_found', 'Page not found');
      const row = [...rows.values()].find((r) => r.workspaceId === ws && r.pageId === pid);
      if (row === undefined) throw new NotNoteError('page_not_found', 'Page not found');
      const dsRec = dataSources.get(key(ws, row.dataSourceId));
      if (dsRec === undefined) throw new NotNoteError('page_not_found', 'Page not found');
      return levelOf(userId, ws, dsRec.databaseId);
    },

    async setPageSearchText(userId, wsId, pageId, text) {
      const ws = requireUuid(wsId, 'invalid_workspace_id', 'Workspace ID');
      const pid = requireUuid(pageId, 'invalid_page_id', 'Page ID');
      assertValidSearchText(text);
      await requireMembership(userId, ws);
      const page = pages.get(key(ws, pid));
      if (page === undefined) throw new NotNoteError('page_not_found', 'Page not found');
      const row = [...rows.values()].find((r) => r.workspaceId === ws && r.pageId === pid);
      if (row === undefined) throw new NotNoteError('page_not_found', 'Page not found');
      const dsRec = dataSources.get(key(ws, row.dataSourceId));
      if (dsRec === undefined) throw new NotNoteError('page_not_found', 'Page not found');
      assertPageUpdateAccess(levelOf(userId, ws, dsRec.databaseId), 'append');
      pages.set(key(ws, pid), { ...page, searchText: text });
    },

    async getDatabase(userId, wsId, databaseId) {
      const ws = requireUuid(wsId, 'invalid_workspace_id', 'Workspace ID');
      const dbId = requireUuid(databaseId, 'invalid_body', 'Database ID');
      await requireMembership(userId, ws);
      const rec = requireDatabase(userId, ws, dbId, 'read');
      const visibleParents =
        rec.parentPageId === null ? NO_PARENT_PAGES : await visibleParentPageIds(userId, ws);
      const dto = databaseDto(ws, rec, visibleParents);
      if (dto === undefined) throw new NotNoteError('database_not_found', 'Database not found');
      return dto;
    },

    async renameDatabase(userId, wsId, databaseId, body: unknown) {
      const ws = requireUuid(wsId, 'invalid_workspace_id', 'Workspace ID');
      const dbId = requireUuid(databaseId, 'invalid_body', 'Database ID');
      await requireMembership(userId, ws);
      const rec = requireDatabase(userId, ws, dbId, 'edit');
      const storedTitle = validateRenameDatabaseTitle(body);
      const updated: DbRec = { ...rec, title: storedTitle };
      databases.set(key(ws, dbId), updated);
      const visibleParents =
        updated.parentPageId === null ? NO_PARENT_PAGES : await visibleParentPageIds(userId, ws);
      const dto = databaseDto(ws, updated, visibleParents);
      if (dto === undefined) throw new NotNoteError('database_not_found', 'Database not found');
      return dto;
    },

    async listViews(userId, wsId, dsId) {
      const ws = requireUuid(wsId, 'invalid_workspace_id', 'Workspace ID');
      const ds = requireUuid(dsId, 'invalid_data_source_id', 'Data source ID');
      await requireMembership(userId, ws);
      requireDs(userId, ws, ds, 'read');
      return [...views.values()]
        .filter((v) => v.workspaceId === ws && v.dataSourceId === ds)
        .sort((a, b) => (a.position !== b.position ? a.position - b.position : cmp(a.id, b.id)))
        .map(toViewDto);
    },

    async reorderViews(userId, wsId, dsId, body: unknown) {
      const ws = requireUuid(wsId, 'invalid_workspace_id', 'Workspace ID');
      const ds = requireUuid(dsId, 'invalid_data_source_id', 'Data source ID');
      const viewIds = parseViewOrderBody(body);
      await requireMembership(userId, ws);
      requireDs(userId, ws, ds, 'edit');
      const existing = [...views.values()].filter(
        (v) => v.workspaceId === ws && v.dataSourceId === ds,
      );
      const existingIds = new Set(existing.map((v) => v.id));
      if (viewIds.length !== existing.length || viewIds.some((id) => !existingIds.has(id))) {
        throw new NotNoteError(
          'invalid_body',
          'viewIds must contain exactly all view IDs of this data source',
        );
      }
      for (const [position, id] of viewIds.entries()) {
        const rec = views.get(key(ws, id));
        if (rec === undefined) throw new Error('View missing during reorder');
        views.set(key(ws, id), { ...rec, position });
      }
      return [...views.values()]
        .filter((v) => v.workspaceId === ws && v.dataSourceId === ds)
        .sort((a, b) => (a.position !== b.position ? a.position - b.position : cmp(a.id, b.id)))
        .map(toViewDto);
    },

    async getView(userId, wsId, dsId, viewId) {
      const ws = requireUuid(wsId, 'invalid_workspace_id', 'Workspace ID');
      const ds = requireUuid(dsId, 'invalid_data_source_id', 'Data source ID');
      const vid = requireUuid(viewId, 'invalid_body', 'View ID');
      await requireMembership(userId, ws);
      requireDs(userId, ws, ds, 'read');
      const existing = views.get(key(ws, vid));
      if (existing === undefined || existing.workspaceId !== ws || existing.dataSourceId !== ds)
        throw new NotNoteError('view_not_found', 'View not found');
      return toViewDto(existing);
    },

    async listViewRows(userId, wsId, dsId, viewId, page) {
      const ws = requireUuid(wsId, 'invalid_workspace_id', 'Workspace ID');
      const ds = requireUuid(dsId, 'invalid_data_source_id', 'Data source ID');
      const vid = requireUuid(viewId, 'invalid_body', 'View ID');
      await requireMembership(userId, ws);
      requireDs(userId, ws, ds, 'read');
      const time = clock();
      const query = storedQuery([ws, ds, vid], time, page);
      const result = readRows([userId, ws, ds], query, time);
      return query.page === undefined ? result.rows : result;
    },

    async queryRows(userId, wsId, dsId, query) {
      const ws = requireUuid(wsId, 'invalid_workspace_id', 'Workspace ID');
      const ds = requireUuid(dsId, 'invalid_data_source_id', 'Data source ID');
      await requireMembership(userId, ws);
      requireDs(userId, ws, ds, 'read');
      const time = clock();
      return readRows([userId, ws, ds], validateRowsQuery(typeMap(ws, ds), query, time), time);
    },

    async countRows(userId, wsId, dsId, source) {
      const ws = requireUuid(wsId, 'invalid_workspace_id', 'Workspace ID');
      const ds = requireUuid(dsId, 'invalid_data_source_id', 'Data source ID');
      const wanted =
        'viewId' in source
          ? { viewId: requireUuid(source.viewId, 'invalid_body', 'View ID') }
          : source;
      await requireMembership(userId, ws);
      requireDs(userId, ws, ds, 'read');
      const filters =
        'viewId' in wanted
          ? storedQuery([ws, ds, wanted.viewId], clock()).filters
          : validateRowCountFilters(typeMap(ws, ds), wanted.filters, clock());
      return selectRows([userId, ws, ds], filters, []).length;
    },

    async createView(userId, wsId, dsId, body: unknown) {
      const ws = requireUuid(wsId, 'invalid_workspace_id', 'Workspace ID');
      const ds = requireUuid(dsId, 'invalid_data_source_id', 'Data source ID');
      await requireMembership(userId, ws);
      requireDs(userId, ws, ds, 'edit');
      const parsed = parseViewBody(body);
      const config = validateViewConfigForTypes(
        typeMap(ws, ds),
        parsed.hasConfig ? parsed.config : {},
      );
      let maxPosition = -1;
      for (const v of views.values()) {
        if (v.workspaceId !== ws || v.dataSourceId !== ds) continue;
        if (v.name === parsed.name)
          throw new NotNoteError('view_name_conflict', 'View name already exists in data source');
        if (v.position > maxPosition) maxPosition = v.position;
      }
      const id = nextId((x) => views.has(key(ws, x)));
      const rec: ViewRec = {
        id,
        workspaceId: ws,
        dataSourceId: ds,
        name: parsed.name,
        config,
        position: maxPosition + 1,
      };
      views.set(key(ws, id), rec);
      return toViewDto(rec);
    },

    async duplicateView(userId, wsId, dsId, viewId, body: unknown) {
      const ws = requireUuid(wsId, 'invalid_workspace_id', 'Workspace ID');
      const ds = requireUuid(dsId, 'invalid_data_source_id', 'Data source ID');
      const vid = requireUuid(viewId, 'invalid_body', 'View ID');
      await requireMembership(userId, ws);
      requireDs(userId, ws, ds, 'edit');
      const source = views.get(key(ws, vid));
      if (source === undefined || source.workspaceId !== ws || source.dataSourceId !== ds)
        throw new NotNoteError('view_not_found', 'View not found');
      if (!isPlainObject(body) || Object.keys(body).length !== 1 || !Object.hasOwn(body, 'name')) {
        throw new NotNoteError('invalid_body', 'Body must be an object with only name');
      }
      const parsed = parseViewBody(body);
      let maxPosition = -1;
      for (const v of views.values()) {
        if (v.workspaceId !== ws || v.dataSourceId !== ds) continue;
        if (v.name === parsed.name)
          throw new NotNoteError('view_name_conflict', 'View name already exists in data source');
        if (v.position > maxPosition) maxPosition = v.position;
      }
      const id = nextId((x) => views.has(key(ws, x)));
      const rec: ViewRec = {
        id,
        workspaceId: ws,
        dataSourceId: ds,
        name: parsed.name,
        config: structuredClone(source.config),
        position: maxPosition + 1,
      };
      views.set(key(ws, id), rec);
      return toViewDto(rec);
    },

    async updateView(userId, wsId, dsId, viewId, body: unknown) {
      const ws = requireUuid(wsId, 'invalid_workspace_id', 'Workspace ID');
      const ds = requireUuid(dsId, 'invalid_data_source_id', 'Data source ID');
      const vid = requireUuid(viewId, 'invalid_body', 'View ID');
      await requireMembership(userId, ws);
      requireDs(userId, ws, ds, 'edit');
      const existing = views.get(key(ws, vid));
      if (existing === undefined || existing.workspaceId !== ws || existing.dataSourceId !== ds)
        throw new NotNoteError('view_not_found', 'View not found');
      const parsed = parseViewBody(body);
      const { layout } = existing.config;
      const config = parsed.hasConfig
        ? {
            ...(layout === undefined ? {} : { layout }),
            ...validateViewConfigForTypes(typeMap(ws, ds), parsed.config),
          }
        : existing.config;
      for (const v of views.values()) {
        if (v.workspaceId !== ws || v.dataSourceId !== ds || v.id === vid) continue;
        if (v.name === parsed.name)
          throw new NotNoteError('view_name_conflict', 'View name already exists in data source');
      }
      const updated: ViewRec = { ...existing, name: parsed.name, config };
      views.set(key(ws, vid), updated);
      return toViewDto(updated);
    },

    async deleteView(userId, wsId, dsId, viewId) {
      const ws = requireUuid(wsId, 'invalid_workspace_id', 'Workspace ID');
      const ds = requireUuid(dsId, 'invalid_data_source_id', 'Data source ID');
      const vid = requireUuid(viewId, 'invalid_body', 'View ID');
      await requireMembership(userId, ws);
      requireDs(userId, ws, ds, 'edit');
      const existing = views.get(key(ws, vid));
      if (existing === undefined || existing.workspaceId !== ws || existing.dataSourceId !== ds)
        throw new NotNoteError('view_not_found', 'View not found');
      views.delete(key(ws, vid));
    },

    async addProperty(userId, wsId, dsId, body: unknown) {
      const ws = requireUuid(wsId, 'invalid_workspace_id', 'Workspace ID');
      const ds = requireUuid(dsId, 'invalid_data_source_id', 'Data source ID');
      await requireMembership(userId, ws);
      requireDs(userId, ws, ds, 'edit');
      const input = validateAddPropertyInput(body);
      const list = propsByDs.get(key(ws, ds)) ?? [];
      if (list.some((p) => p.name === input.name))
        throw new NotNoteError(
          'property_name_conflict',
          'Property name already exists in data source',
        );
      if (input.type === 'title' && list.some((p) => p.type === 'title'))
        throw new NotNoteError('invalid_body', 'Data source already has a title property');
      requireRelationTargets(userId, ws, [input]);
      requireRollups(userId, ws, [input], list);
      requireFormulas([input], typeMap(ws, ds));
      let maxPosition = -1;
      for (const p of list) {
        if (p.position > maxPosition) maxPosition = p.position;
      }
      const rec: PropRec = {
        name: input.name,
        type: input.type,
        position: maxPosition + 1,
        config: input.config ?? {},
        workspaceId: ws,
        dataSourceId: ds,
      };
      propsByDs.set(key(ws, ds), [...list, rec]);
      return propertyDto(rec);
    },

    async reorderProperties(userId, wsId, dsId, body: unknown) {
      const ws = requireUuid(wsId, 'invalid_workspace_id', 'Workspace ID');
      const ds = requireUuid(dsId, 'invalid_data_source_id', 'Data source ID');
      const names = parsePropertyOrderBody(body);
      await requireMembership(userId, ws);
      requireDs(userId, ws, ds, 'edit');
      const existing = new Map((propsByDs.get(key(ws, ds)) ?? []).map((p) => [p.name, p]));
      const reordered: PropRec[] = [];
      for (const [position, name] of names.entries()) {
        const rec = existing.get(name);
        if (rec !== undefined) reordered.push({ ...rec, position });
      }
      if (names.length !== existing.size || reordered.length !== existing.size) {
        throw new NotNoteError(
          'invalid_body',
          'names must contain exactly all property names of this data source',
        );
      }
      propsByDs.set(key(ws, ds), reordered);
      return reordered.map(propertyDto);
    },

    async renameProperty(userId, wsId, dsId, propertyName, body: unknown) {
      const ws = requireUuid(wsId, 'invalid_workspace_id', 'Workspace ID');
      const ds = requireUuid(dsId, 'invalid_data_source_id', 'Data source ID');
      const name = validateRenamePropertyName(body);
      await requireMembership(userId, ws);
      requireDs(userId, ws, ds, 'edit');
      const list = propsByDs.get(key(ws, ds)) ?? [];
      const current = list.find((p) => p.name === propertyName);
      if (current === undefined) throw new NotNoteError('property_not_found', 'Property not found');
      const renamed: DatabasePropertyDto = { ...propertyDto(current), name };
      if (name === propertyName) return renamed;
      if (list.some((p) => p.name === name))
        throw new NotNoteError(
          'property_name_conflict',
          'Property name already exists in data source',
        );
      const newName = (prop: string): string => (prop === propertyName ? name : prop);
      // Rollups of every data source can use the column. They are found by its old name.
      const changed = [...propsByDs].map(([dsKey, columns]) => {
        const next = columns.map((p): PropRec => {
          const used = rollupKeyOf(p, [ws, ds, propertyName]);
          const rollup = readRollupConfig(p.config);
          const isLocal = dsKey === key(ws, ds);
          const formula = isLocal && p.type === 'formula' ? readFormulaConfig(p.config) : undefined;
          const config =
            formula !== undefined
              ? { expression: renameInFormula(formula.expression, propertyName, name) }
              : used && rollup
                ? { ...rollup, [used]: name }
                : p.config;
          return {
            ...p,
            ...(config === undefined ? {} : { config }),
            name: isLocal ? newName(p.name) : p.name,
          };
        });
        return [dsKey, next] as const;
      });
      for (const [dsKey, columns] of changed) propsByDs.set(dsKey, columns);
      const time = now();
      for (const [rowKey, row] of rows) {
        if (row.workspaceId !== ws || row.dataSourceId !== ds) continue;
        const links = [...row.links].map(([prop, rowIds]) => [newName(prop), rowIds] as const);
        rows.set(rowKey, { ...row, links: new Map(links) });
        if (!Object.hasOwn(row.values, propertyName)) continue;
        const values = Object.entries(row.values).map(([prop, v]) => [newName(prop), v] as const);
        editRow({ ...row, links: new Map(links) }, Object.fromEntries(values), time);
      }
      for (const [viewKey, view] of views) {
        if (view.workspaceId !== ws || view.dataSourceId !== ds) continue;
        const { layout } = view.config;
        const config: DatabaseViewConfigDto = {
          ...(layout === undefined ? {} : { layout: renameInLayout(layout, newName) }),
          filters: view.config.filters.map((f) => ({ ...f, prop: newName(f.prop) })),
          sorts: view.config.sorts.map((s) => ({ ...s, prop: newName(s.prop) })),
        };
        views.set(viewKey, { ...view, config });
      }
      return renamed;
    },

    async updatePropertyConfig(userId, wsId, dsId, propertyName, body: unknown) {
      const ws = requireUuid(wsId, 'invalid_workspace_id', 'Workspace ID');
      const ds = requireUuid(dsId, 'invalid_data_source_id', 'Data source ID');
      await requireMembership(userId, ws);
      requireDs(userId, ws, ds, 'edit');
      const list = propsByDs.get(key(ws, ds)) ?? [];
      const current = list.find((p) => p.name === propertyName);
      if (current === undefined) throw new NotNoteError('property_not_found', 'Property not found');
      const { config, renames, removeFromRows } = parsePropertyConfigBody(current.type, body);
      requireRollups(userId, ws, [{ ...current, config }], list);
      requireFormulas([{ ...current, config }], typeMap(ws, ds));
      const removed = new Set<unknown>(
        removedOptions(propertyDto(current).config, config, renames),
      );
      const ownRows = [...rows.values()].filter(
        (r) => r.workspaceId === ws && r.dataSourceId === ds,
      );
      const used = ownRows.filter((row) => Object.hasOwn(row.values, propertyName));
      const uses = (row: RowRec, names: Pick<ReadonlySet<unknown>, 'has'>): boolean =>
        optionsInValue(row.values[propertyName]).some((name) => names.has(name));
      if (!removeFromRows && used.some((row) => uses(row, removed)))
        throw new NotNoteError('option_in_use', 'Rows still use an option that would be removed');
      const newName = (value: unknown): unknown =>
        typeof value === 'string' ? (renames.get(value) ?? value) : value;
      const time = now();
      for (const row of used) {
        if (!uses(row, removed) && !uses(row, renames)) continue;
        const { [propertyName]: old, ...values } = row.values;
        if (Array.isArray(old))
          values[propertyName] = old.filter((item) => !removed.has(item)).map(newName);
        else if (!removed.has(old)) values[propertyName] = newName(old);
        editRow(row, values, time);
      }
      for (const [viewKey, view] of views) {
        if (view.workspaceId !== ws || view.dataSourceId !== ds) continue;
        const filters = view.config.filters.map((f) => {
          const value = f.value === undefined ? undefined : renames.get(f.value);
          return f.prop === propertyName && value !== undefined ? { ...f, value } : f;
        });
        views.set(viewKey, { ...view, config: { ...view.config, filters } });
      }
      const updated: PropRec = { ...current, config };
      propsByDs.set(
        key(ws, ds),
        list.map((p) => (p === current ? updated : p)),
      );
      return propertyDto(updated);
    },

    async deleteProperty(userId, wsId, dsId, propertyName) {
      const ws = requireUuid(wsId, 'invalid_workspace_id', 'Workspace ID');
      const ds = requireUuid(dsId, 'invalid_data_source_id', 'Data source ID');
      await requireMembership(userId, ws);
      requireDs(userId, ws, ds, 'edit');
      const list = propsByDs.get(key(ws, ds)) ?? [];
      const current = list.find((p) => p.name === propertyName);
      if (current === undefined) throw new NotNoteError('property_not_found', 'Property not found');
      if (current.type === 'title')
        throw new NotNoteError('title_property_required', 'The title property cannot be deleted');
      for (const { workspaceId, dataSourceId, config } of views.values()) {
        if (workspaceId !== ws || dataSourceId !== ds) continue;
        if (
          [...config.filters, ...config.sorts].some((item) => item.prop === propertyName) ||
          config.layout?.groupBy === propertyName
        )
          throw new NotNoteError(
            'property_in_use',
            'Property is used by a filter, sort, or board of a view of this data source',
          );
      }
      if ([...propsByDs.values()].flat().some((p) => rollupKeyOf(p, [ws, ds, propertyName])))
        throw new NotNoteError('property_in_use', ROLLUP_IN_USE_MESSAGE);
      const formulas = list.filter((p) => p !== current && p.type === 'formula');
      if (formulas.some(({ config }) => formulaUses(config, propertyName)))
        throw new NotNoteError('property_in_use', FORMULA_IN_USE_MESSAGE);
      propsByDs.set(
        key(ws, ds),
        list
          .filter((p) => p !== current)
          .sort((a, b) => a.position - b.position)
          .map((p, position) => ({ ...p, position })),
      );
      const time = now();
      for (const [rowKey, row] of rows) {
        if (row.workspaceId !== ws || row.dataSourceId !== ds) continue;
        const links = new Map([...row.links].filter(([prop]) => prop !== propertyName));
        rows.set(rowKey, { ...row, links });
        if (!Object.hasOwn(row.values, propertyName)) continue;
        const values = Object.entries(row.values).filter(([prop]) => prop !== propertyName);
        editRow({ ...row, links }, Object.fromEntries(values), time);
      }
      for (const [viewKey, view] of views) {
        const { layout } = view.config;
        if (view.workspaceId !== ws || view.dataSourceId !== ds || layout === undefined) continue;
        const left = readViewLayout(typeMap(ws, ds), layout);
        views.set(viewKey, { ...view, config: { ...view.config, layout: left } });
      }
    },

    async listDataSourceProperties(userId, wsId, dsId) {
      const ws = requireUuid(wsId, 'invalid_workspace_id', 'Workspace ID');
      const ds = requireUuid(dsId, 'invalid_data_source_id', 'Data source ID');
      await requireMembership(userId, ws);
      requireDs(userId, ws, ds, 'read');
      return (propsByDs.get(key(ws, ds)) ?? [])
        .slice()
        .sort((a, b) => (a.position !== b.position ? a.position - b.position : cmp(a.name, b.name)))
        .map(propertyDto);
    },

    async putDatabaseGrant(userId, wsId, databaseId, targetUserId, level) {
      const ws = requireUuid(wsId, 'invalid_workspace_id', 'Workspace ID');
      const dbId = requireUuid(databaseId, 'invalid_body', 'Database ID');
      const targetId = requireUuid(targetUserId, 'invalid_body', 'userId');
      if (!isDatabaseGrantLevel(level))
        throw new NotNoteError('invalid_body', 'level must be none, read, comment, edit, manage');
      await requireMembership(userId, ws);
      requireDatabase(userId, ws, dbId, 'manage');
      await requireTargetMembership(ws, targetId);
      if (targetId === userId.toLowerCase()) requireManagerKept(level);
      const rec: DbGrantRec = { workspaceId: ws, databaseId: dbId, userId: targetId, level };
      databaseGrants.set(grantKey(ws, dbId, targetId), rec);
      return { databaseId: rec.databaseId, userId: rec.userId, level: rec.level };
    },

    async listDatabaseGrants(userId, wsId, databaseId) {
      const ws = requireUuid(wsId, 'invalid_workspace_id', 'Workspace ID');
      const dbId = requireUuid(databaseId, 'invalid_body', 'Database ID');
      await requireMembership(userId, ws);
      requireDatabase(userId, ws, dbId, 'manage');
      return [...databaseGrants.values()]
        .filter((g) => g.workspaceId === ws && g.databaseId === dbId)
        .sort((a, b) => cmp(a.userId, b.userId))
        .map((g) => ({ databaseId: g.databaseId, userId: g.userId, level: g.level }));
    },

    async deleteDatabaseGrant(userId, wsId, databaseId, targetUserId) {
      const ws = requireUuid(wsId, 'invalid_workspace_id', 'Workspace ID');
      const dbId = requireUuid(databaseId, 'invalid_body', 'Database ID');
      const targetId = requireUuid(targetUserId, 'invalid_body', 'userId');
      await requireMembership(userId, ws);
      requireDatabase(userId, ws, dbId, 'manage');
      const key = grantKey(ws, dbId, targetId);
      const removed = databaseGrants.get(key);
      if (removed === undefined) return;
      databaseGrants.delete(key);
      if (targetId !== userId.toLowerCase()) return;
      const left = levelOf(userId, ws, dbId);
      if (left !== 'manage') {
        databaseGrants.set(key, removed);
        requireManagerKept(left);
      }
    },

    async putDatabaseGroupGrant(userId, wsId, databaseId, groupId, level) {
      const ws = requireUuid(wsId, 'invalid_workspace_id', 'Workspace ID');
      const dbId = requireUuid(databaseId, 'invalid_body', 'Database ID');
      const gid = requireUuid(groupId, 'invalid_body', 'Group ID');
      if (!isDatabaseGrantLevel(level))
        throw new NotNoteError('invalid_body', 'level must be none, read, comment, edit, manage');
      await requireMembership(userId, ws);
      requireDatabase(userId, ws, dbId, 'manage');
      if (!groupExists(ws, gid)) throw new NotNoteError('group_not_found', 'Group not found');
      if (groupIdsForUser(ws, userId).includes(gid)) requireManagerKept(level);
      const rec: DbGroupGrantRec = {
        workspaceId: ws,
        databaseId: dbId,
        groupId: gid,
        level,
      };
      databaseGroupGrants.set(groupGrantKey(ws, dbId, gid), rec);
      return { databaseId: rec.databaseId, groupId: rec.groupId, level: rec.level };
    },

    async listDatabaseGroupGrants(userId, wsId, databaseId) {
      const ws = requireUuid(wsId, 'invalid_workspace_id', 'Workspace ID');
      const dbId = requireUuid(databaseId, 'invalid_body', 'Database ID');
      await requireMembership(userId, ws);
      requireDatabase(userId, ws, dbId, 'manage');
      return [...databaseGroupGrants.values()]
        .filter(
          (grant) =>
            grant.workspaceId === ws &&
            grant.databaseId === dbId &&
            (options.groupDirectory === undefined ||
              options.groupDirectory.hasGroup(ws, grant.groupId)),
        )
        .sort((a, b) => cmp(a.groupId, b.groupId))
        .map((grant) => ({
          databaseId: grant.databaseId,
          groupId: grant.groupId,
          level: grant.level,
        }));
    },

    async deleteDatabaseGroupGrant(userId, wsId, databaseId, groupId) {
      const ws = requireUuid(wsId, 'invalid_workspace_id', 'Workspace ID');
      const dbId = requireUuid(databaseId, 'invalid_body', 'Database ID');
      const gid = requireUuid(groupId, 'invalid_body', 'Group ID');
      await requireMembership(userId, ws);
      requireDatabase(userId, ws, dbId, 'manage');
      if (!groupExists(ws, gid)) throw new NotNoteError('group_not_found', 'Group not found');
      const inGroup = groupIdsForUser(ws, userId).includes(gid);
      const key = groupGrantKey(ws, dbId, gid);
      const removed = databaseGroupGrants.get(key);
      if (removed === undefined) return;
      databaseGroupGrants.delete(key);
      if (!inGroup) return;
      const left = levelOf(userId, ws, dbId);
      if (left !== 'manage') {
        databaseGroupGrants.set(key, removed);
        requireManagerKept(left);
      }
    },

    isRestrictedByDatabase,
    forgetGroup,

    snapshot() {
      return {
        databases: [...databases.values()].map((d) => ({ ...d })),
        dataSources: [...dataSources.values()].map((d) => ({ ...d })),
        properties: [...propsByDs.values()].flatMap((list) => list.map((p) => ({ ...p }))),
        pages: [...pages.values()].map((p) => ({ ...p })),
        rows: [...rows.values()].map(({ id, workspaceId, dataSourceId, pageId, values }) => {
          return { id, workspaceId, dataSourceId, pageId, values: structuredClone(values) };
        }),
      };
    },
  };
}
