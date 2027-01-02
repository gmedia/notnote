import { readFileSync } from 'node:fs';
import { NotNoteError } from '@notnote/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createClient,
  NotNoteHttpError,
  type DatabaseRow,
  type NotNoteClient,
  type RowsQuery,
  type SdkOptions,
  type SdkReadOptions,
  type ViewConfig,
} from '../src/index';

const BASE_URL = 'https://notnote.example';
const WORKSPACE_ID = '11111111-1111-4111-8111-111111111111';
const PAGE_ID = '22222222-2222-4222-8222-222222222222';
const PARENT_ID = '33333333-3333-4333-8333-333333333333';
const DATABASE_ID = '44444444-4444-4444-8444-444444444444';
const SOURCE_ID = '55555555-5555-4555-8555-555555555555';
const ROW_ID = '66666666-6666-4666-8666-666666666666';
const VIEW_ID = '77777777-7777-4777-8777-777777777777';
const GROUP_ID = '99999999-9999-4999-8999-999999999999';
const USER_ID = '88888888-8888-4888-8888-888888888888';
const PROPERTY_NAME = 'Due date';
const MARKER = 'private-response-content';

const WORKSPACE = {
  id: WORKSPACE_ID,
  name: 'Team',
  slug: 'team',
  createdAt: '2026-01-02T03:04:05.000Z',
};
const MEMBER = {
  userId: USER_ID,
  displayName: 'Alice',
  createdAt: '2026-01-02T03:04:05.000Z',
};
const COVER = 'https://images.example/plan.png?size=2';
const PAGE = {
  id: PAGE_ID,
  title: 'Plan',
  parentId: PARENT_ID,
  kind: 'page',
  icon: '\u{1f4c5}',
  cover: COVER,
};
/** As an API without icons and covers sends it. */
const ROOT_ROW = { id: PARENT_ID, title: '', parentId: null, kind: 'database_row' };
const TRASHED_PAGE = {
  id: PAGE_ID,
  title: 'Plan',
  icon: null,
  trashedAt: '2026-01-02T03:04:05.000Z',
  trashedBy: { userId: USER_ID, displayName: 'Alice' },
  parentId: PARENT_ID,
  restoresToRoot: false,
};

const PROPERTY = { name: 'Name', type: 'title', position: 0 };
const DATABASE = {
  id: DATABASE_ID,
  dataSourceId: SOURCE_ID,
  title: 'Tasks',
  properties: [PROPERTY, { name: 'Tags', type: 'multi_select', position: 1 }],
};
const VALUES = { Name: 'Plan', Cost: 1.5, Done: true, Tags: ['a', 'b'] };
const ROW: DatabaseRow = { id: ROW_ID, pageId: PAGE_ID, values: VALUES };
const QUERY: RowsQuery = {
  filter: { prop: 'Name', op: 'eq', value: 'a&b' },
  sort: { prop: 'Due', order: 'desc' },
};
const CONFIG: ViewConfig = {
  filters: [
    { prop: 'Cost', op: 'gte', value: '10' },
    { prop: 'Due', op: 'is_empty' },
  ],
  sorts: [{ prop: 'Name', order: 'asc' }],
};
const VIEW = {
  id: VIEW_ID,
  dataSourceId: SOURCE_ID,
  name: 'Open',
  config: CONFIG,
  position: 0,
};
const CSV_IMPORT_RESULT = {
  created: 1,
  failed: 0,
  skippedColumns: [],
  failures: [],
  warnings: [],
};
const WRONG_CSV_IMPORTS: readonly unknown[] = [
  null,
  MARKER,
  [],
  {},
  { ...CSV_IMPORT_RESULT, created: -1 },
  { ...CSV_IMPORT_RESULT, created: '1' },
  { ...CSV_IMPORT_RESULT, failed: 1.5 },
  { ...CSV_IMPORT_RESULT, skippedColumns: [1] },
  { ...CSV_IMPORT_RESULT, skippedColumns: MARKER },
  { ...CSV_IMPORT_RESULT, failures: [{ row: 0, reason: MARKER }] },
  { ...CSV_IMPORT_RESULT, failures: [{ row: 1, reason: 2 }] },
  { ...CSV_IMPORT_RESULT, warnings: [MARKER, 1] },
];
const WRONG_DUPLICATE_DATABASES: readonly unknown[] = [
  null,
  MARKER,
  [],
  {},
  { ...DATABASE, copiedRows: 2 },
  { ...DATABASE, copiedRows: -1, skipped: 0 },
  { ...DATABASE, copiedRows: 2, skipped: '1' },
  { ...DATABASE, copiedRows: 2, skipped: 1, properties: PROPERTY },
  { ...DATABASE, copiedRows: 2, skipped: 1, title: MARKER, id: 1 },
];

const WRONG_WORKSPACES: readonly unknown[] = [
  null,
  MARKER,
  [WORKSPACE],
  { ...WORKSPACE, id: 1 },
  { ...WORKSPACE, name: null },
  { ...WORKSPACE, slug: [MARKER] },
  { ...WORKSPACE, createdAt: 1_700_000_000 },
  { id: WORKSPACE_ID, name: MARKER, slug: MARKER },
];
const GROUP_MEMBER = { userId: USER_ID, displayName: 'Alice' };
const GROUP = { id: GROUP_ID, name: 'Editors', members: [GROUP_MEMBER] };
const PAGE_GRANT = { pageId: PAGE_ID, userId: USER_ID, level: 'read' };
const PAGE_GROUP_GRANT = { pageId: PAGE_ID, groupId: GROUP_ID, level: 'read' };
const DATABASE_GRANT = { databaseId: DATABASE_ID, userId: USER_ID, level: 'edit' };
const DATABASE_GROUP_GRANT = { databaseId: DATABASE_ID, groupId: GROUP_ID, level: 'edit' };
const WRONG_GROUPS: readonly unknown[] = [
  null,
  MARKER,
  [GROUP],
  {},
  { ...GROUP, id: 1 },
  { ...GROUP, name: null },
  { ...GROUP, members: [null] },
  { ...GROUP, members: [{ ...GROUP_MEMBER, userId: 1 }] },
  { ...GROUP, members: [{ ...GROUP_MEMBER, displayName: null }] },
  { id: GROUP_ID, name: MARKER },
];
const WRONG_GROUP_LISTS: readonly unknown[] = [
  null,
  MARKER,
  [GROUP],
  {},
  { groups: MARKER },
  ...WRONG_GROUPS.map((item) => ({ groups: [GROUP, item] })),
];
const WRONG_PAGE_GRANT_LISTS: readonly unknown[] = [
  null,
  MARKER,
  [],
  {},
  { grants: MARKER },
  { grants: [null] },
  { grants: [{ ...PAGE_GRANT, userId: 1 }] },
  { grants: [{ ...PAGE_GRANT, level: 'admin' }] },
  { grants: [PAGE_GRANT], groupGrants: MARKER },
  { grants: [PAGE_GRANT], groupGrants: [null] },
  { grants: [PAGE_GRANT], groupGrants: [{ ...PAGE_GROUP_GRANT, groupId: 1 }] },
  { grants: [PAGE_GRANT], groupGrants: [{ ...PAGE_GROUP_GRANT, level: 'admin' }] },
  { grants: [PAGE_GRANT], groupGrants: [{ ...PAGE_GROUP_GRANT, pageId: undefined }] },
];
const WRONG_PAGE_GROUP_GRANTS: readonly unknown[] = [
  null,
  MARKER,
  [],
  {},
  { ...PAGE_GROUP_GRANT, pageId: 1 },
  { ...PAGE_GROUP_GRANT, groupId: null },
  { ...PAGE_GROUP_GRANT, level: 'admin' },
  { pageId: PAGE_ID, groupId: GROUP_ID },
];
const WRONG_DATABASE_GRANT_LISTS: readonly unknown[] = [
  null,
  MARKER,
  [],
  {},
  { grants: MARKER },
  { grants: [null] },
  { grants: [{ ...DATABASE_GRANT, userId: 1 }] },
  { grants: [{ ...DATABASE_GRANT, level: 'admin' }] },
  { grants: [DATABASE_GRANT], groupGrants: MARKER },
  { grants: [DATABASE_GRANT], groupGrants: [null] },
  { grants: [DATABASE_GRANT], groupGrants: [{ ...DATABASE_GROUP_GRANT, groupId: 1 }] },
  { grants: [DATABASE_GRANT], groupGrants: [{ ...DATABASE_GROUP_GRANT, level: 'admin' }] },
  { grants: [DATABASE_GRANT], groupGrants: [{ ...DATABASE_GROUP_GRANT, databaseId: undefined }] },
];
const WRONG_DATABASE_GROUP_GRANTS: readonly unknown[] = [
  null,
  MARKER,
  [],
  {},
  { ...DATABASE_GROUP_GRANT, databaseId: 1 },
  { ...DATABASE_GROUP_GRANT, groupId: null },
  { ...DATABASE_GROUP_GRANT, level: 'admin' },
  { databaseId: DATABASE_ID, groupId: GROUP_ID },
];
const WRONG_MEMBERS: readonly unknown[] = [
  null,
  MARKER,
  [MEMBER],
  { member: MEMBER },
  { ...MEMBER, userId: 1 },
  { ...MEMBER, displayName: null },
  { ...MEMBER, createdAt: 1_700_000_000 },
  { userId: USER_ID, displayName: MARKER },
];
const WRONG_PAGES: readonly unknown[] = [
  null,
  MARKER,
  [PAGE],
  { ...PAGE, id: null },
  { ...PAGE, title: 1 },
  { ...PAGE, parentId: 1 },
  { ...PAGE, kind: MARKER },
  { ...PAGE, icon: 1 },
  { ...PAGE, cover: [MARKER] },
  { id: PAGE_ID, title: MARKER, kind: 'page' },
];
const WRONG_TRASHED_PAGES: readonly unknown[] = [
  null,
  MARKER,
  [TRASHED_PAGE],
  PAGE,
  { ...TRASHED_PAGE, id: 1 },
  { ...TRASHED_PAGE, title: null },
  { ...TRASHED_PAGE, icon: [MARKER] },
  { ...TRASHED_PAGE, trashedAt: 1_700_000_000 },
  { ...TRASHED_PAGE, trashedBy: MARKER },
  { ...TRASHED_PAGE, trashedBy: { displayName: MARKER } },
  { ...TRASHED_PAGE, trashedBy: { userId: USER_ID } },
  { ...TRASHED_PAGE, parentId: 1 },
  { ...TRASHED_PAGE, restoresToRoot: 'false' },
];

const WRONG_PROPERTIES: readonly unknown[] = [
  null,
  MARKER,
  [PROPERTY],
  { ...PROPERTY, name: 1 },
  { ...PROPERTY, type: [MARKER] },
  { ...PROPERTY, config: MARKER },
  { ...PROPERTY, type: 'number', config: { format: MARKER } },
  { ...PROPERTY, position: '0' },
];
const WRONG_DATABASES: readonly unknown[] = [
  null,
  MARKER,
  [DATABASE],
  { ...DATABASE, id: 1 },
  { ...DATABASE, dataSourceId: null },
  { ...DATABASE, title: [MARKER] },
  { ...DATABASE, parentId: 1 },
  { ...DATABASE, parentId: null },
  { ...DATABASE, properties: PROPERTY },
  ...WRONG_PROPERTIES.map((item) => ({ ...DATABASE, properties: [item] })),
];
const WRONG_ROWS: readonly unknown[] = [
  null,
  MARKER,
  [ROW],
  { ...ROW, id: 1 },
  { ...ROW, pageId: null },
  { ...ROW, values: [MARKER] },
  { ...ROW, values: { Tasks: { items: [MARKER], hiddenCount: 0 } } },
  { ...ROW, values: { Total: { type: 'number', value: MARKER } } },
  { ...ROW, values: { Tags: [MARKER, 1] } },
];
const WRONG_ROW_PAGES: readonly unknown[] = [
  null,
  [ROW],
  { rows: [ROW] },
  { rows: [ROW], nextOffset: '200' },
  { rows: [ROW], nextOffset: 1.5 },
  { nextOffset: null },
  ...WRONG_ROWS.map((item) => ({ rows: [item], nextOffset: null })),
];
const WRONG_COUNTS: readonly unknown[] = [
  null,
  3,
  [3],
  {},
  { count: '3' },
  { count: -1 },
  { count: 1.5 },
  { count: null, note: MARKER },
];
const WRONG_VIEWS: readonly unknown[] = [
  null,
  MARKER,
  [VIEW],
  { ...VIEW, id: 1 },
  { ...VIEW, dataSourceId: null },
  { ...VIEW, name: [MARKER] },
  { ...VIEW, position: null },
  { ...VIEW, config: null },
  { ...VIEW, config: { filters: [] } },
  { ...VIEW, config: { ...CONFIG, filters: [{ prop: 'Name', op: MARKER }] } },
  { ...VIEW, config: { ...CONFIG, filters: [{ prop: 'Name', op: 'eq', value: [MARKER] }] } },
  { ...VIEW, config: { ...CONFIG, filters: [{ op: 'is_empty' }] } },
  { ...VIEW, config: { ...CONFIG, sorts: [{ prop: 'Name', order: MARKER }] } },
  { ...VIEW, config: { ...CONFIG, sorts: [{ order: 'asc' }] } },
];

interface Ids {
  readonly workspaceId: string;
  readonly pageId: string;
  readonly parentId: string;
  readonly databaseId: string;
  readonly dataSourceId: string;
  readonly rowId: string;
  readonly viewId: string;
  readonly userId: string;
  readonly groupId: string;
}

interface MethodCase {
  readonly name: string;
  readonly verb: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  /** For a method that only reads, although its verb is not `GET`. */
  readonly onlyReads?: true;
  readonly path: string;
  readonly body?: unknown;
  readonly rawBody?: true;
  readonly rawResponse?: true;
  readonly contentType?: string;
  readonly status: number;
  readonly answer?: unknown;
  /** What the method returns, when that is not the answer itself. */
  readonly result?: unknown;
  readonly response?: () => Response;
  readonly wrong: readonly unknown[];
  readonly wrongResponses?: readonly (() => Response)[];
  readonly ids: readonly (keyof Ids)[];
  readonly call: (client: NotNoteClient, ids: Ids, options?: SdkReadOptions) => Promise<unknown>;
}

const IDS: Ids = {
  workspaceId: WORKSPACE_ID,
  pageId: PAGE_ID,
  parentId: PARENT_ID,
  databaseId: DATABASE_ID,
  dataSourceId: SOURCE_ID,
  rowId: ROW_ID,
  viewId: VIEW_ID,
  userId: USER_ID,
  groupId: GROUP_ID,
};

const METHODS: readonly MethodCase[] = [
  {
    name: 'workspaces.list',
    verb: 'GET',
    path: '/v1/workspaces',
    status: 200,
    answer: [WORKSPACE],
    wrong: [null, { workspaces: [WORKSPACE] }, ...WRONG_WORKSPACES.map((item) => [item])],
    ids: [],
    call: (client, _ids, options) => client.workspaces.list(options),
  },
  {
    name: 'workspaces.create',
    verb: 'POST',
    path: '/v1/workspaces',
    body: { name: 'Team', slug: 'team' },
    status: 201,
    answer: WORKSPACE,
    wrong: WRONG_WORKSPACES,
    ids: [],
    call: (client, _ids, options) =>
      client.workspaces.create({ name: 'Team', slug: 'team' }, options),
  },
  {
    name: 'workspaces.get',
    verb: 'GET',
    path: `/v1/workspaces/${WORKSPACE_ID}`,
    status: 200,
    answer: WORKSPACE,
    wrong: WRONG_WORKSPACES,
    ids: ['workspaceId'],
    call: (client, ids, options) => client.workspaces.get(ids.workspaceId, options),
  },
  {
    name: 'workspaces.rename',
    verb: 'PATCH',
    path: `/v1/workspaces/${WORKSPACE_ID}`,
    body: { name: 'Team' },
    status: 200,
    answer: WORKSPACE,
    wrong: WRONG_WORKSPACES,
    ids: ['workspaceId'],
    call: (client, ids, options) => client.workspaces.rename(ids.workspaceId, 'Team', options),
  },
  {
    name: 'members.list',
    verb: 'GET',
    path: `/v1/workspaces/${WORKSPACE_ID}/members`,
    status: 200,
    answer: { members: [MEMBER] },
    wrong: [null, [MEMBER], {}, ...WRONG_MEMBERS.map((item) => ({ members: [MEMBER, item] }))],
    ids: ['workspaceId'],
    call: (client, ids, options) => client.members.list(ids.workspaceId, options),
  },
  {
    name: 'members.add',
    verb: 'POST',
    path: `/v1/workspaces/${WORKSPACE_ID}/members`,
    body: { userId: USER_ID },
    status: 201,
    answer: MEMBER,
    result: { member: MEMBER, added: true },
    wrong: WRONG_MEMBERS,
    ids: ['workspaceId', 'userId'],
    call: (client, ids, options) => client.members.add(ids.workspaceId, ids.userId, options),
  },
  {
    name: 'pages.list',
    verb: 'GET',
    path: `/v1/workspaces/${WORKSPACE_ID}/pages`,
    status: 200,
    answer: [ROOT_ROW, PAGE],
    wrong: [null, { pages: [PAGE] }, ...WRONG_PAGES.map((item) => [PAGE, item])],
    ids: ['workspaceId'],
    call: (client, ids, options) => client.pages.list(ids.workspaceId, options),
  },
  {
    name: 'pages.create',
    verb: 'POST',
    path: `/v1/workspaces/${WORKSPACE_ID}/pages`,
    body: { title: 'Plan', parentId: PARENT_ID },
    status: 201,
    answer: PAGE,
    wrong: WRONG_PAGES,
    ids: ['workspaceId', 'parentId'],
    call: (client, ids, options) =>
      client.pages.create(ids.workspaceId, { title: 'Plan', parentId: ids.parentId }, options),
  },
  {
    name: 'pages.rename',
    verb: 'PATCH',
    path: `/v1/pages/${PAGE_ID}`,
    body: { title: 'Plan' },
    status: 200,
    answer: PAGE,
    wrong: WRONG_PAGES,
    ids: ['pageId'],
    call: (client, ids, options) => client.pages.rename(ids.pageId, 'Plan', options),
  },
  {
    name: 'pages.move',
    verb: 'PATCH',
    path: `/v1/pages/${PAGE_ID}`,
    body: { parentId: PARENT_ID },
    status: 200,
    answer: PAGE,
    wrong: WRONG_PAGES,
    ids: ['pageId', 'parentId'],
    call: (client, ids, options) => client.pages.move(ids.pageId, ids.parentId, options),
  },
  {
    name: 'pages.update',
    verb: 'PATCH',
    path: `/v1/pages/${PAGE_ID}`,
    body: { title: 'Plan', parentId: PARENT_ID, icon: PAGE.icon, cover: COVER },
    status: 200,
    answer: PAGE,
    wrong: WRONG_PAGES,
    ids: ['pageId', 'parentId'],
    call: (client, ids, options) =>
      client.pages.update(
        ids.pageId,
        { title: 'Plan', parentId: ids.parentId, icon: PAGE.icon, cover: COVER },
        options,
      ),
  },
  {
    name: 'pages.delete',
    verb: 'DELETE',
    path: `/v1/pages/${PAGE_ID}`,
    status: 204,
    wrong: [null, { deleted: MARKER }],
    ids: ['pageId'],
    call: (client, ids, options) => client.pages.delete(ids.pageId, options),
  },
  {
    name: 'pages.trash',
    verb: 'POST',
    path: `/v1/pages/${PAGE_ID}/trash`,
    status: 204,
    wrong: [null, { deleted: MARKER }],
    ids: ['pageId'],
    call: (client, ids, options) => client.pages.trash(ids.pageId, options),
  },
  {
    name: 'pages.restore',
    verb: 'POST',
    path: `/v1/pages/${PAGE_ID}/restore`,
    status: 200,
    answer: PAGE,
    wrong: WRONG_PAGES,
    ids: ['pageId'],
    call: (client, ids, options) => client.pages.restore(ids.pageId, options),
  },
  {
    name: 'pages.deletePermanently',
    verb: 'DELETE',
    path: `/v1/pages/${PAGE_ID}?permanent=true`,
    status: 204,
    wrong: [null, { deleted: MARKER }],
    ids: ['pageId'],
    call: (client, ids, options) => client.pages.deletePermanently(ids.pageId, options),
  },
  {
    name: 'pages.listTrash',
    verb: 'GET',
    path: `/v1/workspaces/${WORKSPACE_ID}/trash`,
    status: 200,
    answer: { pages: [TRASHED_PAGE] },
    wrong: [null, [TRASHED_PAGE], {}, ...WRONG_TRASHED_PAGES.map((item) => ({ pages: [item] }))],
    ids: ['workspaceId'],
    call: (client, ids, options) => client.pages.listTrash(ids.workspaceId, options),
  },
  {
    name: 'pages.breadcrumbs',
    verb: 'GET',
    path: `/v1/workspaces/${WORKSPACE_ID}/pages/${PAGE_ID}/breadcrumbs`,
    status: 200,
    answer: { ancestors: [ROOT_ROW] },
    wrong: [null, [PAGE], {}, ...WRONG_PAGES.map((item) => ({ ancestors: [item] }))],
    ids: ['workspaceId', 'pageId'],
    call: (client, ids, options) => client.pages.breadcrumbs(ids.workspaceId, ids.pageId, options),
  },
  {
    name: 'pages.duplicate',
    verb: 'POST',
    path: `/v1/workspaces/${WORKSPACE_ID}/pages/${PAGE_ID}/duplicate`,
    body: { includeChildren: false },
    status: 201,
    answer: { ...PAGE, copiedPageIds: [PAGE_ID], skipped: 1 },
    wrong: [
      null,
      MARKER,
      [],
      { id: PAGE_ID, title: 'Plan', parentId: null, kind: 'page' },
      { ...PAGE, copiedPageIds: [PAGE_ID, 1], skipped: 0 },
      { ...PAGE, copiedPageIds: null, skipped: 0 },
      { ...PAGE, copiedPageIds: [PAGE_ID], skipped: -1 },
      { ...PAGE, copiedPageIds: [PAGE_ID], skipped: 1.5 },
      { ...PAGE, kind: 'other', copiedPageIds: [PAGE_ID], skipped: 0 },
    ],
    ids: ['workspaceId', 'pageId'],
    call: (client, ids, options) =>
      client.pages.duplicate(ids.pageId, {
        ...options,
        workspaceId: ids.workspaceId,
        includeChildren: false,
      }),
  },
  {
    name: 'pages.bulkMove',
    verb: 'POST',
    path: `/v1/workspaces/${WORKSPACE_ID}/pages/bulk-move`,
    body: { pageIds: [PAGE_ID], parentId: PARENT_ID },
    status: 200,
    answer: { moved: [PAGE_ID], skipped: 1 },
    wrong: [
      null,
      MARKER,
      [],
      {},
      { moved: PAGE_ID, skipped: 0 },
      { moved: [1], skipped: 0 },
      { moved: [], skipped: -1 },
      { moved: [], skipped: '1' },
      { moved: [] },
    ],
    ids: ['workspaceId', 'parentId'],
    call: (client, ids, options) =>
      client.pages.bulkMove({
        pageIds: [ids.pageId],
        parentId: ids.parentId,
        workspaceId: ids.workspaceId,
        signal: options?.signal,
        timeoutMs: options?.timeoutMs,
      }),
  },
  {
    name: 'pages.emptyTrash',
    verb: 'POST',
    path: `/v1/workspaces/${WORKSPACE_ID}/trash/empty`,
    status: 200,
    answer: { deleted: 2, skipped: 1 },
    wrong: [
      null,
      MARKER,
      [],
      {},
      { deleted: '2', skipped: 0 },
      { deleted: 2, skipped: -1 },
      { deleted: 1.5, skipped: 0 },
      { deleted: 2 },
    ],
    ids: ['workspaceId'],
    call: (client, ids, options) =>
      client.pages.emptyTrash({ ...options, workspaceId: ids.workspaceId }),
  },
  {
    name: 'pages.setSearchText',
    verb: 'PUT',
    path: `/v1/workspaces/${WORKSPACE_ID}/pages/${PAGE_ID}/search-text`,
    body: { text: 'page body text' },
    status: 204,
    wrong: [null, { ok: true }],
    ids: ['workspaceId', 'pageId'],
    call: (client, ids, options) =>
      client.pages.setSearchText(ids.pageId, 'page body text', {
        ...options,
        workspaceId: ids.workspaceId,
      }),
  },
  {
    name: 'favorites.list',
    verb: 'GET',
    path: `/v1/workspaces/${WORKSPACE_ID}/favorites`,
    status: 200,
    answer: { favorites: [PAGE, ROOT_ROW] },
    wrong: [null, [PAGE], {}, ...WRONG_PAGES.map((item) => ({ favorites: [PAGE, item] }))],
    ids: ['workspaceId'],
    call: (client, ids, options) => client.favorites.list(ids.workspaceId, options),
  },
  {
    name: 'favorites.add',
    verb: 'PUT',
    path: `/v1/workspaces/${WORKSPACE_ID}/favorites/${PAGE_ID}`,
    status: 204,
    wrong: [null, { added: MARKER }],
    ids: ['workspaceId', 'pageId'],
    call: (client, ids, options) => client.favorites.add(ids.workspaceId, ids.pageId, options),
  },
  {
    name: 'favorites.remove',
    verb: 'DELETE',
    path: `/v1/workspaces/${WORKSPACE_ID}/favorites/${PAGE_ID}`,
    status: 204,
    wrong: [null, { deleted: MARKER }],
    ids: ['workspaceId', 'pageId'],
    call: (client, ids, options) => client.favorites.remove(ids.workspaceId, ids.pageId, options),
  },
  {
    name: 'favorites.reorder',
    verb: 'PUT',
    path: `/v1/workspaces/${WORKSPACE_ID}/favorites-order`,
    body: { pageIds: [PARENT_ID, PAGE_ID] },
    status: 200,
    answer: { favorites: [ROOT_ROW, PAGE] },
    wrong: [null, [PAGE], {}, ...WRONG_PAGES.map((item) => ({ favorites: [PAGE, item] }))],
    ids: ['workspaceId', 'pageId'],
    call: (client, ids, options) =>
      client.favorites.reorder(ids.workspaceId, [PARENT_ID, ids.pageId], options),
  },
  {
    name: 'search',
    verb: 'GET',
    path: `/v1/workspaces/${WORKSPACE_ID}/search?q=a%26b%2F..+%23`,
    status: 200,
    answer: { pages: [PAGE] },
    wrong: [
      null,
      [PAGE],
      {},
      ...WRONG_PAGES.map((item) => ({ pages: [item] })),
      { pages: [{ ...PAGE, snippet: 1 }] },
      { pages: [{ ...PAGE, snippet: null }] },
    ],
    ids: ['workspaceId'],
    call: (client, ids, options) => client.search(ids.workspaceId, 'a&b/.. #', options),
  },
  {
    name: 'databases.list',
    verb: 'GET',
    path: `/v1/workspaces/${WORKSPACE_ID}/databases`,
    status: 200,
    answer: { databases: [DATABASE] },
    wrong: [null, [DATABASE], {}, ...WRONG_DATABASES.map((item) => ({ databases: [item] }))],
    ids: ['workspaceId'],
    call: (client, ids, options) => client.databases.list(ids.workspaceId, options),
  },
  {
    name: 'databases.create',
    verb: 'POST',
    path: `/v1/workspaces/${WORKSPACE_ID}/databases`,
    body: { title: 'Tasks', properties: [{ name: 'Name', type: 'title' }] },
    status: 201,
    answer: DATABASE,
    wrong: WRONG_DATABASES,
    ids: ['workspaceId'],
    call: (client, ids, options) =>
      client.databases.create(
        ids.workspaceId,
        { title: 'Tasks', properties: [{ name: 'Name', type: 'title' }] },
        options,
      ),
  },
  {
    name: 'databases.get',
    verb: 'GET',
    path: `/v1/workspaces/${WORKSPACE_ID}/databases/${DATABASE_ID}`,
    status: 200,
    answer: DATABASE,
    wrong: WRONG_DATABASES,
    ids: ['workspaceId', 'databaseId'],
    call: (client, ids, options) => client.databases.get(ids.workspaceId, ids.databaseId, options),
  },
  {
    name: 'databases.rename',
    verb: 'PATCH',
    path: `/v1/workspaces/${WORKSPACE_ID}/databases/${DATABASE_ID}`,
    body: { title: 'Tasks' },
    status: 200,
    answer: DATABASE,
    wrong: WRONG_DATABASES,
    ids: ['workspaceId', 'databaseId'],
    call: (client, ids, options) =>
      client.databases.rename(ids.workspaceId, ids.databaseId, 'Tasks', options),
  },
  {
    name: 'databases.duplicate',
    verb: 'POST',
    path: `/v1/workspaces/${WORKSPACE_ID}/databases/${DATABASE_ID}/duplicate`,
    body: { includeRows: false },
    status: 201,
    answer: { ...DATABASE, copiedRows: 2, skipped: 1 },
    wrong: WRONG_DUPLICATE_DATABASES,
    ids: ['workspaceId', 'databaseId'],
    call: (client, ids, options) =>
      client.databases.duplicate(ids.workspaceId, ids.databaseId, {
        ...options,
        includeRows: false,
      }),
  },
  {
    name: 'databases.addProperty',
    verb: 'POST',
    path: `/v1/workspaces/${WORKSPACE_ID}/data-sources/${SOURCE_ID}/properties`,
    body: { name: 'Name', type: 'title' },
    status: 201,
    answer: PROPERTY,
    wrong: WRONG_PROPERTIES,
    ids: ['workspaceId', 'dataSourceId'],
    call: (client, ids, options) =>
      client.databases.addProperty(
        ids.workspaceId,
        ids.dataSourceId,
        { name: 'Name', type: 'title' },
        options,
      ),
  },
  {
    name: 'databases.reorderProperties',
    verb: 'PUT',
    path: `/v1/workspaces/${WORKSPACE_ID}/data-sources/${SOURCE_ID}/properties-order`,
    body: { names: ['Name'] },
    status: 200,
    answer: { properties: [PROPERTY] },
    wrong: [null, [PROPERTY], {}, ...WRONG_PROPERTIES.map((item) => ({ properties: [item] }))],
    ids: ['workspaceId', 'dataSourceId'],
    call: (client, ids, options) =>
      client.databases.reorderProperties(ids.workspaceId, ids.dataSourceId, ['Name'], options),
  },
  {
    name: 'databases.renameProperty',
    verb: 'PATCH',
    path: `/v1/workspaces/${WORKSPACE_ID}/data-sources/${SOURCE_ID}/properties/Due%20date`,
    body: { name: 'Name' },
    status: 200,
    answer: PROPERTY,
    wrong: WRONG_PROPERTIES,
    ids: ['workspaceId', 'dataSourceId'],
    call: (client, ids, options) =>
      client.databases.renameProperty(
        ids.workspaceId,
        ids.dataSourceId,
        PROPERTY_NAME,
        'Name',
        options,
      ),
  },
  {
    name: 'databases.updateProperty',
    verb: 'PUT',
    path: `/v1/workspaces/${WORKSPACE_ID}/data-sources/${SOURCE_ID}/properties/Due%20date/config`,
    body: { format: 'idr' },
    status: 200,
    answer: { name: PROPERTY_NAME, type: 'number', position: 1, config: { format: 'idr' } },
    wrong: WRONG_PROPERTIES,
    ids: ['workspaceId', 'dataSourceId'],
    call: (client, ids, options) =>
      client.databases.updateProperty(
        ids.workspaceId,
        ids.dataSourceId,
        PROPERTY_NAME,
        { format: 'idr' },
        options,
      ),
  },
  {
    name: 'databases.deleteProperty',
    verb: 'DELETE',
    path: `/v1/workspaces/${WORKSPACE_ID}/data-sources/${SOURCE_ID}/properties/Due%20date`,
    status: 204,
    wrong: [null, { deleted: MARKER }],
    ids: ['workspaceId', 'dataSourceId'],
    call: (client, ids, options) =>
      client.databases.deleteProperty(ids.workspaceId, ids.dataSourceId, PROPERTY_NAME, options),
  },
  {
    name: 'rows.list',
    verb: 'GET',
    path: `/v1/workspaces/${WORKSPACE_ID}/data-sources/${SOURCE_ID}/rows?filterProp=Name&op=eq&value=a%26b&sortProp=Due&order=desc`,
    status: 200,
    answer: { rows: [ROW] },
    wrong: [null, [ROW], {}, ...WRONG_ROWS.map((item) => ({ rows: [ROW, item] }))],
    ids: ['workspaceId', 'dataSourceId'],
    call: (client, ids, options) =>
      client.rows.list(ids.workspaceId, ids.dataSourceId, QUERY, options),
  },
  {
    name: 'rows.listPage',
    verb: 'GET',
    path: `/v1/workspaces/${WORKSPACE_ID}/data-sources/${SOURCE_ID}/rows?filterProp=Name&op=eq&value=a%26b&sortProp=Due&order=desc&limit=2&offset=4`,
    status: 200,
    answer: { rows: [ROW], nextOffset: 6 },
    wrong: WRONG_ROW_PAGES,
    ids: ['workspaceId', 'dataSourceId'],
    call: (client, ids, options) =>
      client.rows.listPage(
        ids.workspaceId,
        ids.dataSourceId,
        { ...QUERY, limit: 2, offset: 4 },
        options,
      ),
  },
  {
    name: 'rows.all',
    verb: 'GET',
    path: `/v1/workspaces/${WORKSPACE_ID}/data-sources/${SOURCE_ID}/rows?filterProp=Name&op=eq&value=a%26b&sortProp=Due&order=desc&limit=200&offset=0`,
    status: 200,
    answer: { rows: [ROW], nextOffset: null },
    result: [ROW],
    wrong: WRONG_ROW_PAGES,
    ids: ['workspaceId', 'dataSourceId'],
    call: (client, ids, options) =>
      collect(client.rows.all(ids.workspaceId, ids.dataSourceId, QUERY, options)),
  },
  {
    name: 'rows.query',
    verb: 'POST',
    onlyReads: true,
    path: `/v1/workspaces/${WORKSPACE_ID}/data-sources/${SOURCE_ID}/rows/query`,
    body: { ...CONFIG, limit: 2, offset: 4 },
    status: 200,
    answer: { rows: [ROW], nextOffset: 6 },
    wrong: WRONG_ROW_PAGES,
    ids: ['workspaceId', 'dataSourceId'],
    call: (client, ids, options) =>
      client.rows.query(
        ids.workspaceId,
        ids.dataSourceId,
        { ...CONFIG, limit: 2, offset: 4 },
        options,
      ),
  },
  {
    name: 'rows.queryAll',
    verb: 'POST',
    onlyReads: true,
    path: `/v1/workspaces/${WORKSPACE_ID}/data-sources/${SOURCE_ID}/rows/query`,
    body: { ...CONFIG, limit: 200, offset: 0 },
    status: 200,
    answer: { rows: [ROW], nextOffset: null },
    result: [ROW],
    wrong: WRONG_ROW_PAGES,
    ids: ['workspaceId', 'dataSourceId'],
    call: (client, ids, options) =>
      collect(client.rows.queryAll(ids.workspaceId, ids.dataSourceId, CONFIG, options)),
  },
  {
    name: 'rows.count',
    verb: 'POST',
    onlyReads: true,
    path: `/v1/workspaces/${WORKSPACE_ID}/data-sources/${SOURCE_ID}/rows/count`,
    body: { filters: CONFIG.filters },
    status: 200,
    answer: { count: 3 },
    wrong: WRONG_COUNTS,
    ids: ['workspaceId', 'dataSourceId'],
    call: (client, ids, options) =>
      client.rows.count(ids.workspaceId, ids.dataSourceId, { filters: CONFIG.filters }, options),
  },
  {
    name: 'rows.exportCsv',
    verb: 'GET',
    path: `/v1/workspaces/${WORKSPACE_ID}/data-sources/${SOURCE_ID}/rows.csv`,
    status: 200,
    rawResponse: true,
    answer: 'Name\r\nPlan\r\n',
    result: { csv: 'Name\r\nPlan\r\n', truncated: false, fileName: 'Tasks.csv' },
    response: () =>
      new Response('Name\r\nPlan\r\n', {
        status: 200,
        headers: {
          'content-type': 'text/csv; charset=utf-8',
          'x-truncated': 'false',
          'content-disposition': 'attachment; filename="Tasks.csv"',
        },
      }),
    wrong: [],
    wrongResponses: [
      () => new Response(new Uint8Array([0xff, 0xfe]), { status: 200 }),
      () => new Response(null, { status: 204 }),
      () =>
        new Response('Name\r\n', {
          status: 200,
          headers: { 'x-truncated': MARKER },
        }),
    ],
    ids: ['workspaceId', 'dataSourceId'],
    call: (client, ids, options) =>
      client.rows.exportCsv(ids.workspaceId, ids.dataSourceId, options),
  },
  {
    name: 'rows.importCsv',
    verb: 'POST',
    path: `/v1/workspaces/${WORKSPACE_ID}/data-sources/${SOURCE_ID}/rows.csv`,
    body: 'Name\r\nPlan\r\n',
    rawBody: true,
    contentType: 'text/csv; charset=utf-8',
    status: 201,
    answer: CSV_IMPORT_RESULT,
    wrong: WRONG_CSV_IMPORTS,
    ids: ['workspaceId', 'dataSourceId'],
    call: (client, ids, options) =>
      client.rows.importCsv(ids.workspaceId, ids.dataSourceId, 'Name\r\nPlan\r\n', options),
  },
  {
    name: 'rows.get',
    verb: 'GET',
    path: `/v1/workspaces/${WORKSPACE_ID}/data-sources/${SOURCE_ID}/rows/${ROW_ID}`,
    status: 200,
    answer: ROW,
    wrong: WRONG_ROWS,
    ids: ['workspaceId', 'dataSourceId', 'rowId'],
    call: (client, ids, options) =>
      client.rows.get(ids.workspaceId, ids.dataSourceId, ids.rowId, options),
  },
  {
    name: 'rows.add',
    verb: 'POST',
    path: `/v1/workspaces/${WORKSPACE_ID}/data-sources/${SOURCE_ID}/rows`,
    body: { values: VALUES },
    status: 201,
    answer: ROW,
    wrong: WRONG_ROWS,
    ids: ['workspaceId', 'dataSourceId'],
    call: (client, ids, options) =>
      client.rows.add(ids.workspaceId, ids.dataSourceId, VALUES, options),
  },
  {
    name: 'rows.addMany',
    verb: 'POST',
    path: `/v1/workspaces/${WORKSPACE_ID}/data-sources/${SOURCE_ID}/bulk-rows`,
    body: { items: [{ values: VALUES }, { values: {} }] },
    status: 201,
    answer: { rows: [ROW, ROW] },
    wrong: [null, [ROW], {}, ...WRONG_ROWS.map((item) => ({ rows: [ROW, item] }))],
    ids: ['workspaceId', 'dataSourceId'],
    call: (client, ids, options) =>
      client.rows.addMany(ids.workspaceId, ids.dataSourceId, [VALUES, {}], options),
  },
  {
    name: 'rows.update',
    verb: 'PATCH',
    path: `/v1/workspaces/${WORKSPACE_ID}/data-sources/${SOURCE_ID}/rows/${ROW_ID}`,
    body: { values: { Done: false } },
    status: 200,
    answer: ROW,
    wrong: WRONG_ROWS,
    ids: ['workspaceId', 'dataSourceId', 'rowId'],
    call: (client, ids, options) =>
      client.rows.update(ids.workspaceId, ids.dataSourceId, ids.rowId, { Done: false }, options),
  },
  {
    name: 'rows.delete',
    verb: 'DELETE',
    path: `/v1/workspaces/${WORKSPACE_ID}/data-sources/${SOURCE_ID}/rows/${ROW_ID}`,
    status: 204,
    wrong: [null, { deleted: MARKER }],
    ids: ['workspaceId', 'dataSourceId', 'rowId'],
    call: (client, ids, options) =>
      client.rows.delete(ids.workspaceId, ids.dataSourceId, ids.rowId, options),
  },
  {
    name: 'rows.updateMany',
    verb: 'POST',
    path: `/v1/workspaces/${WORKSPACE_ID}/data-sources/${SOURCE_ID}/bulk-rows/update`,
    body: { items: [{ rowId: ROW_ID, values: { Done: false, Cost: null } }] },
    status: 200,
    answer: { rows: [ROW] },
    wrong: [null, [ROW], {}, ...WRONG_ROWS.map((item) => ({ rows: [ROW, item] }))],
    ids: ['workspaceId', 'dataSourceId', 'rowId'],
    call: (client, ids, options) =>
      client.rows.updateMany(
        ids.workspaceId,
        ids.dataSourceId,
        [{ rowId: ids.rowId, values: { Done: false, Cost: null } }],
        options,
      ),
  },
  {
    name: 'rows.deleteMany',
    verb: 'POST',
    path: `/v1/workspaces/${WORKSPACE_ID}/data-sources/${SOURCE_ID}/bulk-rows/delete`,
    body: { rowIds: [ROW_ID] },
    status: 204,
    wrong: [null, { deleted: MARKER }],
    ids: ['workspaceId', 'dataSourceId', 'rowId'],
    call: (client, ids, options) =>
      client.rows.deleteMany(ids.workspaceId, ids.dataSourceId, [ids.rowId], options),
  },
  {
    name: 'rows.duplicate',
    verb: 'POST',
    path: `/v1/workspaces/${WORKSPACE_ID}/data-sources/${SOURCE_ID}/rows/${ROW_ID}/duplicate`,
    status: 201,
    answer: ROW,
    wrong: WRONG_ROWS,
    ids: ['workspaceId', 'dataSourceId', 'rowId'],
    call: (client, ids, options) =>
      client.rows.duplicate(ids.workspaceId, ids.dataSourceId, ids.rowId, options),
  },
  {
    name: 'views.list',
    verb: 'GET',
    path: `/v1/workspaces/${WORKSPACE_ID}/data-sources/${SOURCE_ID}/views`,
    status: 200,
    answer: { views: [VIEW] },
    wrong: [null, [VIEW], {}, ...WRONG_VIEWS.map((item) => ({ views: [item] }))],
    ids: ['workspaceId', 'dataSourceId'],
    call: (client, ids, options) => client.views.list(ids.workspaceId, ids.dataSourceId, options),
  },
  {
    name: 'views.create',
    verb: 'POST',
    path: `/v1/workspaces/${WORKSPACE_ID}/data-sources/${SOURCE_ID}/views`,
    body: { name: 'Open', config: CONFIG },
    status: 201,
    answer: VIEW,
    wrong: WRONG_VIEWS,
    ids: ['workspaceId', 'dataSourceId'],
    call: (client, ids, options) =>
      client.views.create(
        ids.workspaceId,
        ids.dataSourceId,
        { name: 'Open', config: CONFIG },
        options,
      ),
  },
  {
    name: 'views.update',
    verb: 'PUT',
    path: `/v1/workspaces/${WORKSPACE_ID}/data-sources/${SOURCE_ID}/views/${VIEW_ID}`,
    body: { name: 'Open' },
    status: 200,
    answer: VIEW,
    wrong: WRONG_VIEWS,
    ids: ['workspaceId', 'dataSourceId', 'viewId'],
    call: (client, ids, options) =>
      client.views.update(ids.workspaceId, ids.dataSourceId, ids.viewId, { name: 'Open' }, options),
  },
  {
    name: 'views.duplicate',
    verb: 'POST',
    path: `/v1/workspaces/${WORKSPACE_ID}/data-sources/${SOURCE_ID}/views/${VIEW_ID}/duplicate`,
    body: { name: 'Copy' },
    status: 201,
    answer: VIEW,
    wrong: WRONG_VIEWS,
    ids: ['workspaceId', 'dataSourceId', 'viewId'],
    call: (client, ids, options) =>
      client.views.duplicate(ids.workspaceId, ids.dataSourceId, ids.viewId, 'Copy', options),
  },
  {
    name: 'views.delete',
    verb: 'DELETE',
    path: `/v1/workspaces/${WORKSPACE_ID}/data-sources/${SOURCE_ID}/views/${VIEW_ID}`,
    status: 204,
    wrong: [null, { deleted: MARKER }],
    ids: ['workspaceId', 'dataSourceId', 'viewId'],
    call: (client, ids, options) =>
      client.views.delete(ids.workspaceId, ids.dataSourceId, ids.viewId, options),
  },
  {
    name: 'views.rows',
    verb: 'GET',
    path: `/v1/workspaces/${WORKSPACE_ID}/data-sources/${SOURCE_ID}/views/${VIEW_ID}/rows?limit=2&offset=4`,
    status: 200,
    answer: { rows: [ROW], nextOffset: null },
    wrong: WRONG_ROW_PAGES,
    ids: ['workspaceId', 'dataSourceId', 'viewId'],
    call: (client, ids, options) =>
      client.views.rows(
        ids.workspaceId,
        ids.dataSourceId,
        ids.viewId,
        { limit: 2, offset: 4 },
        options,
      ),
  },
  {
    name: 'views.allRows',
    verb: 'GET',
    path: `/v1/workspaces/${WORKSPACE_ID}/data-sources/${SOURCE_ID}/views/${VIEW_ID}/rows?limit=200&offset=0`,
    status: 200,
    answer: { rows: [ROW], nextOffset: null },
    result: [ROW],
    wrong: WRONG_ROW_PAGES,
    ids: ['workspaceId', 'dataSourceId', 'viewId'],
    call: (client, ids, options) =>
      collect(client.views.allRows(ids.workspaceId, ids.dataSourceId, ids.viewId, options)),
  },
  {
    name: 'views.countRows',
    verb: 'GET',
    path: `/v1/workspaces/${WORKSPACE_ID}/data-sources/${SOURCE_ID}/views/${VIEW_ID}/rows/count`,
    status: 200,
    answer: { count: 0 },
    wrong: WRONG_COUNTS,
    ids: ['workspaceId', 'dataSourceId', 'viewId'],
    call: (client, ids, options) =>
      client.views.countRows(ids.workspaceId, ids.dataSourceId, ids.viewId, options),
  },
  {
    name: 'groups.list',
    verb: 'GET',
    path: `/v1/workspaces/${WORKSPACE_ID}/groups`,
    status: 200,
    answer: { groups: [GROUP] },
    wrong: WRONG_GROUP_LISTS,
    ids: ['workspaceId'],
    call: (client, ids, options) => client.groups.list(ids.workspaceId, options),
  },
  {
    name: 'groups.create',
    verb: 'POST',
    path: `/v1/workspaces/${WORKSPACE_ID}/groups`,
    body: { name: 'Editors' },
    status: 201,
    answer: GROUP,
    wrong: WRONG_GROUPS,
    ids: ['workspaceId'],
    call: (client, ids, options) => client.groups.create(ids.workspaceId, 'Editors', options),
  },
  {
    name: 'groups.rename',
    verb: 'PATCH',
    path: `/v1/workspaces/${WORKSPACE_ID}/groups/${GROUP_ID}`,
    body: { name: 'Editors' },
    status: 200,
    answer: GROUP,
    wrong: WRONG_GROUPS,
    ids: ['workspaceId', 'groupId'],
    call: (client, ids, options) =>
      client.groups.rename(ids.workspaceId, ids.groupId, 'Editors', options),
  },
  {
    name: 'groups.remove',
    verb: 'DELETE',
    path: `/v1/workspaces/${WORKSPACE_ID}/groups/${GROUP_ID}`,
    status: 204,
    wrong: [null, { removed: MARKER }],
    ids: ['workspaceId', 'groupId'],
    call: (client, ids, options) => client.groups.remove(ids.workspaceId, ids.groupId, options),
  },
  {
    name: 'groups.addMember',
    verb: 'PUT',
    path: `/v1/workspaces/${WORKSPACE_ID}/groups/${GROUP_ID}/members/${USER_ID}`,
    status: 204,
    wrong: [null, { added: MARKER }],
    ids: ['workspaceId', 'groupId', 'userId'],
    call: (client, ids, options) =>
      client.groups.addMember(ids.workspaceId, ids.groupId, ids.userId, options),
  },
  {
    name: 'groups.removeMember',
    verb: 'DELETE',
    path: `/v1/workspaces/${WORKSPACE_ID}/groups/${GROUP_ID}/members/${USER_ID}`,
    status: 204,
    wrong: [null, { removed: MARKER }],
    ids: ['workspaceId', 'groupId', 'userId'],
    call: (client, ids, options) =>
      client.groups.removeMember(ids.workspaceId, ids.groupId, ids.userId, options),
  },
  {
    name: 'pages.listGrants',
    verb: 'GET',
    path: `/v1/workspaces/${WORKSPACE_ID}/pages/${PAGE_ID}/grants`,
    status: 200,
    answer: { grants: [PAGE_GRANT], groupGrants: [PAGE_GROUP_GRANT] },
    wrong: WRONG_PAGE_GRANT_LISTS,
    ids: ['workspaceId', 'pageId'],
    call: (client, ids, options) =>
      client.pages.listGrants(ids.pageId, { ...options, workspaceId: ids.workspaceId }),
  },
  {
    name: 'pages.setGroupGrant',
    verb: 'PUT',
    path: `/v1/workspaces/${WORKSPACE_ID}/pages/${PAGE_ID}/grants/group/${GROUP_ID}`,
    body: { level: 'read' },
    status: 200,
    answer: PAGE_GROUP_GRANT,
    wrong: WRONG_PAGE_GROUP_GRANTS,
    ids: ['workspaceId', 'pageId', 'groupId'],
    call: (client, ids, options) =>
      client.pages.setGroupGrant(ids.pageId, ids.groupId, 'read', {
        ...options,
        workspaceId: ids.workspaceId,
      }),
  },
  {
    name: 'pages.removeGroupGrant',
    verb: 'DELETE',
    path: `/v1/workspaces/${WORKSPACE_ID}/pages/${PAGE_ID}/grants/group/${GROUP_ID}`,
    status: 204,
    wrong: [null, { removed: MARKER }],
    ids: ['workspaceId', 'pageId', 'groupId'],
    call: (client, ids, options) =>
      client.pages.removeGroupGrant(ids.pageId, ids.groupId, {
        ...options,
        workspaceId: ids.workspaceId,
      }),
  },
  {
    name: 'databases.listGrants',
    verb: 'GET',
    path: `/v1/workspaces/${WORKSPACE_ID}/databases/${DATABASE_ID}/grants`,
    status: 200,
    answer: { grants: [DATABASE_GRANT], groupGrants: [DATABASE_GROUP_GRANT] },
    wrong: WRONG_DATABASE_GRANT_LISTS,
    ids: ['workspaceId', 'databaseId'],
    call: (client, ids, options) =>
      client.databases.listGrants(ids.workspaceId, ids.databaseId, options),
  },
  {
    name: 'databases.setGroupGrant',
    verb: 'PUT',
    path: `/v1/workspaces/${WORKSPACE_ID}/databases/${DATABASE_ID}/grants/group/${GROUP_ID}`,
    body: { level: 'edit' },
    status: 200,
    answer: DATABASE_GROUP_GRANT,
    wrong: WRONG_DATABASE_GROUP_GRANTS,
    ids: ['workspaceId', 'databaseId', 'groupId'],
    call: (client, ids, options) =>
      client.databases.setGroupGrant(ids.workspaceId, ids.databaseId, ids.groupId, 'edit', options),
  },
  {
    name: 'databases.removeGroupGrant',
    verb: 'DELETE',
    path: `/v1/workspaces/${WORKSPACE_ID}/databases/${DATABASE_ID}/grants/group/${GROUP_ID}`,
    status: 204,
    wrong: [null, { removed: MARKER }],
    ids: ['workspaceId', 'databaseId', 'groupId'],
    call: (client, ids, options) =>
      client.databases.removeGroupGrant(ids.workspaceId, ids.databaseId, ids.groupId, options),
  },
];

const READS = METHODS.filter(({ verb, onlyReads }) => verb === 'GET' || onlyReads);
const WRITES = METHODS.filter((method) => !READS.includes(method));

async function collect(rows: AsyncIterable<DatabaseRow>): Promise<readonly DatabaseRow[]> {
  const collected: DatabaseRow[] = [];
  for await (const row of rows) {
    collected.push(row);
  }
  return collected;
}

function resultOf({ answer, result = answer }: MethodCase): unknown {
  return result;
}

function answering(...answers: readonly (() => Response)[]) {
  let next = 0;
  return vi.fn<typeof fetch>(async () => {
    const answer = answers[Math.min(next, answers.length - 1)];
    next += 1;
    if (answer === undefined) {
      throw new Error('no answer was given');
    }
    return answer();
  });
}

function success({ answer, status, response }: MethodCase): () => Response {
  if (response !== undefined) return response;
  return () => new Response(answer === undefined ? null : JSON.stringify(answer), { status });
}

function clientWith(fetchImpl: typeof fetch, options: Partial<SdkOptions> = {}): NotNoteClient {
  return createClient({ baseUrl: BASE_URL, fetchImpl, ...options });
}

function requestsOf(fetchImpl: ReturnType<typeof answering>): Request[] {
  return fetchImpl.mock.calls.map(([input, init]) => new Request(String(input), init));
}

async function errorOf(promise: Promise<unknown>): Promise<NotNoteError> {
  const error: unknown = await promise.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  if (!(error instanceof NotNoteError)) {
    throw new Error('expected a NotNoteError');
  }
  return error;
}

describe.each(METHODS)('$name', (method) => {
  it('sends the method, path and body of the API and returns the answer', async () => {
    const fetchImpl = answering(success(method));

    await expect(method.call(clientWith(fetchImpl), IDS)).resolves.toEqual(resultOf(method));

    const [request, ...others] = requestsOf(fetchImpl);
    expect(others).toEqual([]);
    expect(request?.method).toBe(method.verb);
    expect(request?.url).toBe(`${BASE_URL}${method.path}`);
    const text = await request?.text();
    if (method.rawBody) {
      expect(text).toBe(method.body);
    } else {
      expect(text === '' ? undefined : JSON.parse(text ?? '')).toEqual(method.body);
    }
    expect(request?.headers.get('content-type')).toBe(
      method.contentType ?? (method.body === undefined ? null : 'application/json'),
    );
  });

  it('refuses a wrong shape without quoting the response', async () => {
    for (const wrong of method.wrong) {
      const fetchImpl = answering(() => new Response(JSON.stringify(wrong)));
      const error = await errorOf(method.call(clientWith(fetchImpl), IDS));

      expect(error.code).toBe('invalid_response');
      expect(error.message).toContain(method.name);
      expect(error.message).not.toContain(MARKER);
      expect('cause' in error).toBe(false);
    }
    for (const wrongResponse of method.wrongResponses ?? []) {
      const fetchImpl = answering(wrongResponse);
      const error = await errorOf(method.call(clientWith(fetchImpl), IDS));

      expect(error.code).toBe('invalid_response');
      expect(error.message).toContain(method.name);
      expect(error.message).not.toContain(MARKER);
      expect('cause' in error).toBe(false);
    }
  });

  it('refuses a body that is not JSON without quoting it', async () => {
    const fetchImpl = answering(
      method.rawResponse
        ? () => new Response(new Uint8Array([0xff, 0xfe]), { status: 200 })
        : () => new Response(MARKER),
    );
    const error = await errorOf(method.call(clientWith(fetchImpl), IDS));

    expect(error.code).toBe('invalid_response');
    expect(error.message).toContain(method.name);
    expect(error.message).not.toContain(MARKER);
    expect('cause' in error).toBe(false);
  });

  it('passes on an HTTP error', async () => {
    const fetchImpl = answering(() => new Response('{"error":{"code":"x"}}', { status: 404 }));
    const error = await errorOf(method.call(clientWith(fetchImpl), IDS));

    expect(error).toBeInstanceOf(NotNoteHttpError);
    expect(error).toMatchObject({ code: 'http_error', status: 404 });
  });

  it('passes on the signal and the time limit', async () => {
    const reason = new NotNoteError('invalid_response', 'the caller stopped');
    const fetchImpl = answering(success(method));
    const client = clientWith(fetchImpl);

    const aborted = method.call(client, IDS, { signal: AbortSignal.abort(reason) });
    await expect(errorOf(aborted)).resolves.toBe(reason);
    const error = await errorOf(method.call(client, IDS, { timeoutMs: 0 }));
    expect(error.code).toBe('invalid_timeout');
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('IDs of typed methods', () => {
  const cases = METHODS.flatMap((method) =>
    method.ids.map((field) => ({ name: method.name, field, method })),
  );

  it.each(cases)('$name refuses a $field that could change the path', async ({ method, field }) => {
    const fetchImpl = answering(success(method));
    const client = clientWith(fetchImpl);

    for (const id of ['', '..', '.', 'a/b', '/', '../x', 'a?b', 'a#b', '%2e%2e', 'a\\b', 'a\n']) {
      const error = await errorOf(method.call(client, { ...IDS, [field]: id }));
      expect(error.code).toBe('invalid_id');
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('repeated typed methods', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const unavailable = () => new Response(null, { status: 503 });

  it.each(READS)('$name repeats with the maxRetries of the call', async (method) => {
    const fetchImpl = answering(unavailable, success(method));
    const result = method.call(clientWith(fetchImpl), IDS, { maxRetries: 1 });
    await vi.advanceTimersByTimeAsync(500);

    await expect(result).resolves.toEqual(resultOf(method));
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it.each(WRITES)('$name is sent once, whatever maxRetries says', async (method) => {
    const lost = vi.fn<typeof fetch>(async () => {
      throw new TypeError('connection lost');
    });
    for (const fetchImpl of [answering(unavailable, success(method)), lost]) {
      const client = clientWith(fetchImpl, { maxRetries: 3 });
      const error = errorOf(method.call(client, IDS, { maxRetries: 3 }));
      await vi.advanceTimersByTimeAsync(30_000);

      expect(['http_error', 'network_error']).toContain((await error).code);
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    }
  });
});

describe('details of typed methods', () => {
  it('allows unknown extra fields', async () => {
    const page = { ...PAGE, color: 'blue' };
    const client = clientWith(answering(() => Response.json({ pages: [page], total: 1 })));

    await expect(client.search(WORKSPACE_ID, 'plan')).resolves.toEqual({ pages: [page], total: 1 });
  });

  it('keeps the snippet of a content search result and accepts its absence', async () => {
    const snippetPage = { ...PAGE, snippet: '…page body text…' };
    const client = clientWith(answering(() => Response.json({ pages: [snippetPage, ROOT_ROW] })));

    await expect(client.search(WORKSPACE_ID, 'body')).resolves.toEqual({
      pages: [snippetPage, ROOT_ROW],
    });
  });

  it('sends null to move a page to the root', async () => {
    const fetchImpl = answering(() => Response.json({ ...PAGE, parentId: null }));
    await clientWith(fetchImpl).pages.move(PAGE_ID, null);

    await expect(requestsOf(fetchImpl)[0]?.json()).resolves.toEqual({ parentId: null });
  });

  it('leaves parentId out of a new page unless it is given', async () => {
    const fetchImpl = answering(() => Response.json({ ...PAGE, parentId: null }));
    const { pages } = clientWith(fetchImpl);
    await pages.create(WORKSPACE_ID, { title: '' });
    await pages.create(WORKSPACE_ID, { title: '', parentId: null });

    const bodies = await Promise.all(requestsOf(fetchImpl).map((request) => request.json()));
    expect(bodies).toEqual([{ title: '' }, { title: '', parentId: null }]);
  });

  it('leaves parentId out of a new database unless it is given', async () => {
    const fetchImpl = answering(() => Response.json(DATABASE));
    const { databases } = clientWith(fetchImpl);
    await databases.create(WORKSPACE_ID, { title: 'Tasks', properties: DATABASE.properties });
    await databases.create(WORKSPACE_ID, {
      title: 'Tasks',
      properties: DATABASE.properties,
      parentId: PARENT_ID,
    });
    await databases.create(WORKSPACE_ID, {
      title: 'Tasks',
      properties: DATABASE.properties,
      parentId: null,
    });

    const bodies = await Promise.all(requestsOf(fetchImpl).map((request) => request.json()));
    expect(bodies).toEqual([
      { title: 'Tasks', properties: DATABASE.properties },
      { title: 'Tasks', properties: DATABASE.properties, parentId: PARENT_ID },
      { title: 'Tasks', properties: DATABASE.properties, parentId: null },
    ]);
  });

  it('keeps the parentId of a database and allows unknown fields', async () => {
    const database = { ...DATABASE, parentId: PARENT_ID, extra: 'kept' };
    const client = clientWith(answering(() => Response.json(database)));

    await expect(client.databases.get(WORKSPACE_ID, DATABASE_ID)).resolves.toEqual(database);
  });

  it('accepts a database of an older API without parentId and adds nothing to it', async () => {
    const client = clientWith(answering(() => Response.json(DATABASE)));

    const database = await client.databases.get(WORKSPACE_ID, DATABASE_ID);
    expect(Object.keys(database)).toEqual(['id', 'dataSourceId', 'title', 'properties']);
  });

  it('sends only the given fields of a page, and null as null', async () => {
    const fetchImpl = answering(() => Response.json(PAGE));
    const { pages } = clientWith(fetchImpl);
    const unset = { title: undefined, parentId: undefined, icon: undefined, cover: undefined };
    const inputs = [
      { title: '' },
      { parentId: null },
      { icon: PAGE.icon },
      { cover: COVER },
      { icon: null, cover: null },
    ];
    for (const input of inputs) {
      await pages.update(PAGE_ID, { ...unset, ...input });
      await pages.create(WORKSPACE_ID, { ...unset, title: 'Plan', ...input });
    }

    const bodies = await Promise.all(requestsOf(fetchImpl).map((request) => request.json()));
    expect(bodies).toEqual(inputs.flatMap((input) => [input, { title: 'Plan', ...input }]));
  });

  it('accepts a page of an older API without icon and cover, and adds nothing to it', async () => {
    const older = { id: PAGE_ID, title: 'Plan', parentId: null, kind: 'page' };
    const client = clientWith(answering(() => Response.json(older)));

    const page = await client.pages.rename(PAGE_ID, 'Plan');
    expect(Object.keys(page)).toEqual(['id', 'title', 'parentId', 'kind']);
  });

  it('accepts a page in the trash whose user or parent is not known', async () => {
    const pages = [
      { ...TRASHED_PAGE, trashedBy: null, parentId: null, restoresToRoot: true },
      { ...TRASHED_PAGE, trashedBy: { userId: USER_ID, displayName: null } },
    ];
    const client = clientWith(answering(() => Response.json({ pages })));

    await expect(client.pages.listTrash(WORKSPACE_ID)).resolves.toEqual({ pages });
  });

  it('refuses an order of favorites that is not a list before a request', async () => {
    const fetchImpl = answering(() => Response.json({ favorites: [] }));
    const pageIds: readonly string[] = JSON.parse(`"${PAGE_ID}"`);

    const error = await errorOf(clientWith(fetchImpl).favorites.reorder(WORKSPACE_ID, pageIds));
    expect(error.code).toBe('invalid_input');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('tells a new member from one who already was a member', async () => {
    const fetchImpl = answering(
      () => Response.json(MEMBER, { status: 201 }),
      () => Response.json(MEMBER, { status: 200 }),
      () => Response.json(MEMBER, { status: 202 }),
    );
    const { members } = clientWith(fetchImpl);

    const added = { member: MEMBER, added: true };
    await expect(members.add(WORKSPACE_ID, USER_ID)).resolves.toEqual(added);
    await expect(members.add(WORKSPACE_ID, USER_ID)).resolves.toEqual({ ...added, added: false });
    const error = await errorOf(members.add(WORKSPACE_ID, USER_ID));
    expect(error.code).toBe('invalid_response');
  });

  it('calls client.request for every JSON method but members.add and rows.exportCsv, which need the status or raw bytes', async () => {
    const direct: string[] = [];
    for (const method of METHODS) {
      const fetchImpl = answering(success(method));
      const client = clientWith(fetchImpl);
      const request = vi.spyOn(client, 'request');
      await method.call(client, IDS);

      expect(fetchImpl).toHaveBeenCalledTimes(1);
      if (request.mock.calls.length === 0) {
        direct.push(method.name);
      }
    }
    expect(direct).toEqual(['members.add', 'rows.exportCsv']);
  });
});

describe('property names in a path', () => {
  const PROPERTIES_PATH = `/v1/workspaces/${WORKSPACE_ID}/data-sources/${SOURCE_ID}/properties/`;

  function callsWith(client: NotNoteClient, name: string): (() => Promise<unknown>)[] {
    const { renameProperty, deleteProperty } = client.databases;
    return [
      () => renameProperty(WORKSPACE_ID, SOURCE_ID, name, 'Name'),
      () => deleteProperty(WORKSPACE_ID, SOURCE_ID, name),
    ];
  }

  it.each([
    ['Due date', 'Due%20date'],
    [' ', '%20'],
    ['a/b', 'a%2Fb'],
    ['/', '%2F'],
    ['../rows', '..%2Frows'],
    ['a..b', 'a..b'],
    ['...', '...'],
    ['a?b', 'a%3Fb'],
    ['a#b', 'a%23b'],
    ['100%', '100%25'],
    ['%2F', '%252F'],
    ['%2e%2e', '%252e%252e'],
    ['a\\b', 'a%5Cb'],
    ['a\n', 'a%0A'],
    ['\u{1f600}', '%F0%9F%98%80'],
  ])('encode %j once as one segment', async (name, segment) => {
    const fetchImpl = answering(
      () => Response.json(PROPERTY),
      () => new Response(null, { status: 204 }),
    );
    for (const call of callsWith(clientWith(fetchImpl), name)) {
      await call();
    }

    const requests = requestsOf(fetchImpl);
    expect(requests.map(({ method }) => method)).toEqual(['PATCH', 'DELETE']);
    for (const { url } of requests) {
      expect(url).toBe(`${BASE_URL}${PROPERTIES_PATH}${segment}`);
      expect(decodeURIComponent(new URL(url).pathname.slice(PROPERTIES_PATH.length))).toBe(name);
    }
  });

  it.each(['', '.', '..', '\ud800', 'a\udc00b'])('refuse %j before a request', async (name) => {
    const fetchImpl = answering(() => Response.json(PROPERTY));
    for (const call of callsWith(clientWith(fetchImpl), name)) {
      expect((await errorOf(call())).code).toBe('invalid_property_name');
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('routes of typed methods', () => {
  function documentedRoutes(): string[] {
    const readme = readFileSync(new URL('../../../apps/api/README.md', import.meta.url), 'utf8');
    return ['Endpoints', 'Database and row endpoints']
      .flatMap((title) => {
        const section = readme.split(`\n## ${title}\n`)[1]?.split('\n## ')[0] ?? '';
        return section.split('\n');
      })
      .map((line) => line.split('|').map((cell) => cell.trim()))
      .filter((cells) => cells[2]?.startsWith('`/v1/'))
      .map((cells) => `${cells[1]} ${cells[2]?.split('`')[1]?.split('?')[0]}`);
  }

  /** What `matchRoute` in the API accepts, read from its source, with `:id` for each parameter. */
  function servedRoutes(): string[] {
    const server = readFileSync(
      new URL('../../../apps/api/src/server.ts', import.meta.url),
      'utf8',
    );
    const source = server.split('\nfunction matchRoute(')[1]?.split('\n}\n')[0] ?? '';
    return source
      .split('/^')
      .slice(1)
      .flatMap((part) => {
        const path = part
          .split('$/')[0]
          ?.replaceAll('\\/', '/')
          .replaceAll('\\.', '.')
          .replaceAll('([^/]+)', ':id');
        const methods = part.split('methods: [')[1]?.split(']')[0]?.split(',') ?? [];
        // `bulk-rows/(update|delete)` stands for two paths.
        const [start = '', choices = '', end = ''] = path?.split(/[()]/) ?? [];
        const paths = choices.split('|').map((choice) => `${start}${choice}${end}`);
        return methods.flatMap((method) =>
          paths.map((each) => `${method.replaceAll("'", '').trim()} ${each}`),
        );
      });
  }

  function withoutNames(route: string): string {
    const parts = route.split('/');
    return parts.map((part) => (part.startsWith(':') ? ':id' : part)).join('/');
  }

  async function sentRoutes(): Promise<string[]> {
    const sent = new Set<string>();
    for (const method of METHODS) {
      const fetchImpl = answering(success(method));
      await method.call(clientWith(fetchImpl), IDS);
      for (const request of requestsOf(fetchImpl)) {
        const path = new URL(request.url).pathname
          .replace(WORKSPACE_ID, ':workspaceId')
          .replace(PAGE_ID, ':pageId')
          .replace(DATABASE_ID, ':databaseId')
          .replace(SOURCE_ID, ':dataSourceId')
          .replace(ROW_ID, ':rowId')
          .replace(VIEW_ID, ':viewId')
          .replace(GROUP_ID, ':groupId')
          .replace(USER_ID, ':userId')
          .replace(encodeURIComponent(PROPERTY_NAME), ':propertyName');
        sent.add(`${request.method} ${path}`);
      }
    }
    return [...sent];
  }

  // Routes without a typed method are fine: they work through `request()` until they get one.
  it('exist in the code of the API, and most of them in its endpoint tables', async () => {
    const served = servedRoutes();
    const documented = documentedRoutes();
    const sent = await sentRoutes();

    expect(sent.filter((route) => !served.includes(withoutNames(route)))).toEqual([]);
    expect(sent.filter((route) => documented.includes(route)).length).toBeGreaterThan(10);
  });

  it('are covered for every method of the client', () => {
    const client = clientWith(answering());
    const { workspaces, members, groups, pages, favorites, databases, rows, views } = client;
    const names = [
      ...Object.keys(workspaces).map((key) => `workspaces.${key}`),
      ...Object.keys(members).map((key) => `members.${key}`),
      ...Object.keys(groups).map((key) => `groups.${key}`),
      ...Object.keys(pages).map((key) => `pages.${key}`),
      ...Object.keys(favorites).map((key) => `favorites.${key}`),
      ...Object.keys(databases).map((key) => `databases.${key}`),
      ...Object.keys(rows).map((key) => `rows.${key}`),
      ...Object.keys(views).map((key) => `views.${key}`),
      'search',
    ];

    expect(METHODS.map(({ name }) => name).sort()).toEqual(names.sort());
  });
});
