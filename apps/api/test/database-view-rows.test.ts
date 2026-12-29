import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { Server } from 'node:http';
import type { Pool } from 'pg';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveStubUserId } from '../src/auth';
import {
  buildListRowsSql,
  buildViewRowsSql,
  type ValidatedViewRowsQuery,
  validateListRowsQuery,
  validateStoredViewRowsQuery,
} from '../src/database-rows';
import type {
  DatabaseRowDto,
  DatabaseRowsStore,
  ListRowsPage,
  ListRowsResult,
  RowValues,
} from '../src/database-rows';
import { createInMemoryDatabaseRowsStore } from '../src/in-memory-database-rows-store';
import {
  DATA_SOURCE_ID_SQL,
  DATA_SOURCE_PROPERTIES_SQL,
  SELECT_VIEW_SQL,
  createPostgresDatabaseRowsStore,
} from '../src/postgres-database-rows-store';
import { MEMBERSHIP_SQL } from '../src/postgres-store';
import { createApiServer } from '../src/server';

const USER = resolveStubUserId('view-rows-alice');
const NO_FILTERS: ValidatedViewRowsQuery = { filters: [], sorts: [] };
const STRANGER = resolveStubUserId('view-rows-bob');
const TOKEN = 'Bearer stub:view-rows-alice';
const PROPS = [
  { name: 'Name', type: 'title' as const },
  { name: 'Notes', type: 'text' as const },
  { name: 'Score', type: 'number' as const },
  { name: 'Done', type: 'checkbox' as const },
  { name: 'Tags', type: 'multi_select' as const },
];
const TYPES: ReadonlyMap<string, string> = new Map(PROPS.map((p) => [p.name, p.type]));
const BASE =
  'SELECT r.id, r.page_id, r.values FROM rows r WHERE r.workspace_id = $1 AND r.data_source_id = $2';
const ROWS: readonly RowValues[] = [
  { Name: 'a', Notes: 'x', Score: 2, Done: true },
  { Name: 'b', Notes: 'y', Score: 10, Done: true },
  { Name: 'c', Notes: 'x', Score: 2, Done: false },
  { Name: 'd', Notes: '', Score: 5, Done: true },
  { Name: 'e', Notes: 'x', Done: true },
  { Name: 'f', Score: 7, Done: true },
  { Name: 'g', Notes: 'y', Score: 2, Done: true },
];
const STALE_CONFIGS: readonly unknown[] = [
  { filters: [{ prop: 'Gone', op: 'eq', value: 'x' }], sorts: [] },
  { filters: [{ prop: 'Score', op: 'contains', value: '1' }] },
  { filters: [{ prop: 'Score', op: 'gt', value: 'abc' }] },
  { filters: [{ prop: 'Score', op: 'gt', value: 5 }] },
  { filters: [{ prop: 'Notes', op: 'eq' }] },
  { filters: [{ prop: 'Notes', op: 'within', value: 'x' }] },
  { filters: [{ prop: 'Notes', op: 'eq', value: 'x', not: true }] },
  { filters: [{ prop: 'Notes', op: 'eq', value: 'x' }, 'x'] },
  { filters: Array.from({ length: 21 }, () => ({ prop: 'Notes', op: 'is_empty' })) },
  { filters: 'none' },
  { filters: null },
  { sorts: [{ prop: 'Gone', order: 'asc' }] },
  { sorts: [{ prop: 'Tags', order: 'asc' }] },
  { sorts: [{ prop: 'Name', order: 'up' }] },
  { sorts: [{ prop: 'Name' }] },
  { sorts: [{ prop: 'Name', order: 'asc' }, null] },
  { sorts: Array.from({ length: 6 }, () => ({ prop: 'Name', order: 'asc' })) },
  [],
  null,
];
const servers: Server[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

function descendingIds(): () => string {
  let next = 999_999_999_999;
  return () => {
    next -= 1;
    return '00000000-0000-4000-8000-' + String(next);
  };
}

async function seeded(items: readonly RowValues[] = ROWS) {
  const ws = randomUUID();
  const store = createInMemoryDatabaseRowsStore({
    workspaces: [{ id: ws, memberIds: [USER] }],
    createId: descendingIds(),
  });
  const database = await store.createDatabase(USER, ws, { title: 'D', properties: PROPS });
  const ds = database.dataSourceId;
  for (const values of items) await store.addRow(USER, ws, ds, values);
  const { createView, listViewRows } = store;
  if (!createView || !listViewRows) throw new Error('view methods missing');
  let views = 0;
  const addView = async (config?: unknown): Promise<string> => {
    views += 1;
    const body = { name: 'V' + String(views), ...(config === undefined ? {} : { config }) };
    return (await createView.call(store, USER, ws, ds, body)).id;
  };
  const names = async (config: unknown): Promise<unknown[]> => {
    const rows = await listViewRows.call(store, USER, ws, ds, await addView(config));
    if ('rows' in rows) throw new Error('an unpaged call must return a plain list');
    return rows.map((row) => row.values['Name']);
  };
  return { store, ws, ds, addView, names, listViewRows };
}

async function serve(databaseRowsStore: DatabaseRowsStore) {
  const server: Server = createApiServer({ databaseRowsStore });
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('No TCP address');
  return async (path: string, method = 'GET', token: string | undefined = TOKEN) => {
    const res = await fetch(`http://127.0.0.1:${address.port}${path}`, {
      method,
      headers: token === '' ? {} : { authorization: token },
    });
    const json: unknown = await res.json();
    const code = (json as { error?: { code?: string } }).error?.code;
    return { status: res.status, allow: res.headers.get('allow'), json, code };
  };
}

const viewPath = (ws: string, ds: string, view: string): string =>
  `/v1/workspaces/${ws}/data-sources/${ds}/views/${view}`;

describe('rows of a saved view in the in-memory store', () => {
  it('combines filters of different types with AND', async () => {
    const { names } = await seeded();
    const filters = [
      { prop: 'Notes', op: 'eq', value: 'x' },
      { prop: 'Done', op: 'eq', value: 'true' },
    ];
    expect(await names({ filters, sorts: [{ prop: 'Name', order: 'asc' }] })).toEqual(['a', 'e']);
  });

  it('applies two filters on the same number property as a range', async () => {
    const { names } = await seeded();
    const filters = [
      { prop: 'Score', op: 'gte', value: '5' },
      { prop: 'Score', op: 'lte', value: '7' },
    ];
    expect(await names({ filters, sorts: [{ prop: 'Score', order: 'asc' }] })).toEqual(['d', 'f']);
  });

  it('uses the second sort only for ties and keeps missing numbers last', async () => {
    const { names } = await seeded();
    const sorted = (first: string, second: string) =>
      names({
        sorts: [
          { prop: 'Score', order: first },
          { prop: 'Name', order: second },
        ],
      });
    expect(await sorted('asc', 'desc')).toEqual(['g', 'c', 'a', 'd', 'f', 'b', 'e']);
    expect(await sorted('desc', 'asc')).toEqual(['b', 'f', 'd', 'a', 'c', 'g', 'e']);
  });

  it('breaks remaining ties by ascending row id for every sort order', async () => {
    const { names } = await seeded();
    const byScore = (order: string) => names({ sorts: [{ prop: 'Score', order }] });
    expect(await byScore('asc')).toEqual(['g', 'c', 'a', 'd', 'f', 'b', 'e']);
    expect(await byScore('desc')).toEqual(['b', 'f', 'd', 'g', 'c', 'a', 'e']);
  });

  it('keeps the null order of a text sort when another sort follows', async () => {
    const { names } = await seeded();
    const sorted = (order: string) =>
      names({
        sorts: [
          { prop: 'Notes', order },
          { prop: 'Name', order: 'asc' },
        ],
      });
    expect(await sorted('asc')).toEqual(['d', 'a', 'c', 'e', 'b', 'g', 'f']);
    expect(await sorted('desc')).toEqual(['f', 'b', 'g', 'a', 'c', 'e', 'd']);
  });

  it('supports is_empty without a value', async () => {
    const { names } = await seeded();
    const config = {
      filters: [{ prop: 'Notes', op: 'is_empty' }],
      sorts: [{ prop: 'Name', order: 'asc' }],
    };
    expect(await names(config)).toEqual(['d', 'f']);
  });

  it('returns the rows of the plain list, capped at 200, for a view without filters', async () => {
    const many = Array.from({ length: 201 }, (_, i) => ({ Name: 'r' + String(i) }));
    const { store, ws, ds, addView, listViewRows } = await seeded(many);
    const rows = await listViewRows.call(store, USER, ws, ds, await addView());
    expect(rows).toHaveLength(200);
    expect(rows).toEqual((await store.listRows(USER, ws, ds, {})).rows);
  });

  it('rejects a non-member and a view of another data source', async () => {
    const { store, ws, ds, addView, listViewRows } = await seeded();
    const view = await addView();
    const other = await store.createDatabase(USER, ws, { title: 'O', properties: PROPS });
    await expect(listViewRows.call(store, STRANGER, ws, ds, view)).rejects.toMatchObject({
      code: 'workspace_not_found',
    });
    await expect(
      listViewRows.call(store, USER, ws, other.dataSourceId, view),
    ).rejects.toMatchObject({ code: 'view_not_found' });
  });
});

describe('stored view config', () => {
  it('rejects every filter or sort that is not valid for the current properties', () => {
    for (const config of STALE_CONFIGS) {
      let code = '';
      try {
        validateStoredViewRowsQuery(TYPES, config);
      } catch (error) {
        code = (error as { code: string }).code;
      }
      expect(code, JSON.stringify(config)).toBe('invalid_query');
    }
  });

  it('accepts missing filters and sorts keys', () => {
    expect(validateStoredViewRowsQuery(TYPES, {})).toEqual({ filters: [], sorts: [] });
  });
});

describe('Postgres query of a saved view', () => {
  const build = (config: unknown) =>
    buildViewRowsSql('ws', 'ds', validateStoredViewRowsQuery(TYPES, config), null);

  it('binds two filters and two sorts to dense parameters', () => {
    const config = {
      filters: [
        { prop: 'Notes', op: 'eq', value: "x' OR 1=1" },
        { prop: 'Score', op: 'gte', value: '5' },
      ],
      sorts: [
        { prop: 'Score', order: 'desc' },
        { prop: 'Name', order: 'asc' },
      ],
    };
    expect(build(config)).toEqual({
      sql:
        BASE +
        ' AND (r.values ->> $3) = $4' +
        " AND (jsonb_typeof(r.values -> $5) = 'number' AND (r.values ->> $5)::numeric >= $6)" +
        " ORDER BY CASE WHEN jsonb_typeof(r.values -> $7) = 'number' THEN (r.values ->> $7)::numeric END DESC NULLS LAST," +
        ' (r.values ->> $8) ASC, r.id ASC LIMIT 200',
      params: ['ws', 'ds', 'Notes', "x' OR 1=1", 'Score', '5', 'Score', 'Name'],
    });
  });

  it('equals the plain list query for no filter and for one filter and one sort', () => {
    const filter = { prop: 'Notes', op: 'contains', value: 'x' };
    const sort = { prop: 'Score', order: 'asc' };
    const list = (query: object) =>
      buildListRowsSql('ws', 'ds', validateListRowsQuery(TYPES, query), null);
    expect(build({})).toEqual(list({}));
    expect(build({ filters: [filter], sorts: [sort] })).toEqual(list({ filter, sort }));
  });

  it('binds limit + 1 and offset after two filters and two sorts', () => {
    const config = {
      filters: [
        { prop: 'Notes', op: 'eq', value: 'x' },
        { prop: 'Score', op: 'gte', value: '5' },
      ],
      sorts: [
        { prop: 'Notes', order: 'desc' },
        { prop: 'Name', order: 'asc' },
      ],
    };
    const page = { limit: 200, offset: 7 };
    const unpaged = build(config);
    expect(unpaged.sql.endsWith(' r.id ASC LIMIT 200')).toBe(true);
    expect(
      buildViewRowsSql('ws', 'ds', validateStoredViewRowsQuery(TYPES, config, page), null),
    ).toEqual({
      sql: unpaged.sql.replace(' LIMIT 200', ' LIMIT $9 OFFSET $10'),
      params: [...unpaged.params, 201, 7],
    });
    expect(
      buildViewRowsSql('ws', 'ds', validateStoredViewRowsQuery(TYPES, {}, page), null),
    ).toEqual(buildListRowsSql('ws', 'ds', validateListRowsQuery(TYPES, { page }), null));
  });

  async function run(config: unknown, missing?: string, page?: ListRowsPage, found = 1) {
    const [ws, ds, view] = [randomUUID(), randomUUID(), randomUUID()];
    const queries: string[] = [];
    const rowParams: unknown[] = [];
    const client = {
      query: async (sql: string, params: unknown[] = []) => {
        queries.push(sql);
        if (sql.startsWith(BASE)) rowParams.push(...params.slice(2));
        if (sql === missing) return { rows: [] };
        if (sql === MEMBERSHIP_SQL || sql === DATA_SOURCE_ID_SQL) return { rows: [{ id: ds }] };
        if (sql === DATA_SOURCE_PROPERTIES_SQL) return { rows: PROPS };
        if (sql === SELECT_VIEW_SQL) return { rows: [{ id: view, config }] };
        if (sql.startsWith(BASE))
          return {
            rows: Array.from({ length: found }, (_, i) => ({
              id: 'R' + String(i + 1),
              page_id: 'P' + String(i + 1),
              values: {},
            })),
          };
        return { rows: [] };
      },
      release: () => undefined,
    };
    const connect = vi.fn(async () => client);
    const store = createPostgresDatabaseRowsStore({ pool: { connect } as unknown as Pool });
    const listViewRows = store.listViewRows;
    if (!listViewRows) throw new Error('listViewRows missing');
    const result: readonly DatabaseRowDto[] | ListRowsResult | { code: string } = await listViewRows
      .call(store, USER, ws, ds, view, page)
      .catch((error: { code: string }) => ({ code: error.code }));
    return { result, queries, connect, rowParams };
  }

  it('uses the extra row only to decide nextOffset', async () => {
    const page = { limit: 2, offset: 4 };
    const rows = [
      { id: 'r1', pageId: 'p1', values: {} },
      { id: 'r2', pageId: 'p2', values: {} },
    ];
    const more = await run({}, undefined, page, 3);
    expect(more.rowParams).toEqual([3, 4, USER]);
    expect(more.result).toEqual({ rows, nextOffset: 6 });
    expect((await run({}, undefined, page, 2)).result).toEqual({ rows, nextOffset: null });
    expect((await run({}, undefined, page, 0)).result).toEqual({ rows: [], nextOffset: null });
  });

  it('reads membership, data source, view and rows in one transaction', async () => {
    const { result, queries, connect } = await run({});
    expect(result).toEqual([{ id: 'r1', pageId: 'p1', values: {} }]);
    expect(connect).toHaveBeenCalledTimes(1);
    expect(queries[0]).toBe('BEGIN');
    expect(queries.slice(2)).toEqual([
      MEMBERSHIP_SQL,
      DATA_SOURCE_ID_SQL,
      DATA_SOURCE_PROPERTIES_SQL,
      SELECT_VIEW_SQL,
      buildViewRowsSql('ws', 'ds', NO_FILTERS, USER).sql,
      'COMMIT',
    ]);
  });

  it('never reads rows for a stale config or a missing parent', async () => {
    const cases: [unknown, string | undefined, string][] = [
      ...STALE_CONFIGS.map((config): [unknown, undefined, string] => [
        config,
        undefined,
        'invalid_query',
      ]),
      [{}, MEMBERSHIP_SQL, 'workspace_not_found'],
      [{}, DATA_SOURCE_ID_SQL, 'data_source_not_found'],
      [{}, SELECT_VIEW_SQL, 'view_not_found'],
    ];
    for (const [config, missing, code] of cases) {
      const { result, queries } = await run(config, missing);
      expect(result, JSON.stringify(config)).toEqual({ code });
      expect(queries.some((sql) => sql.startsWith(BASE))).toBe(false);
      expect(queries.at(-1)).toBe('ROLLBACK');
    }
  });
});

describe('GET /views/:viewId/rows', () => {
  it('returns only rows with exact row keys', async () => {
    const { store, ws, ds, addView } = await seeded();
    const request = await serve(store);
    const view = await addView({ filters: [{ prop: 'Score', op: 'gt', value: '7' }] });
    const res = await request(viewPath(ws, ds, view) + '/rows');
    expect(res.status).toBe(200);
    expect(Object.keys(res.json as object)).toEqual(['rows']);
    const { rows } = res.json as { rows: DatabaseRowDto[] };
    expect(rows.map((row) => row.values)).toEqual([ROWS[1]]);
    expect(Object.keys(rows[0] ?? {}).sort()).toEqual(['id', 'pageId', 'values']);
  });

  it('rejects any other query parameter before the store is called', async () => {
    const { store, ws, ds, addView } = await seeded();
    const listViewRows = vi.fn(store.listViewRows);
    const request = await serve({ ...store, listViewRows });
    const path = viewPath(ws, ds, await addView()) + '/rows';
    for (const query of [
      'filterProp=Name&op=eq&value=a',
      'sortProp=Name',
      'foo',
      'x=',
      'Limit=5',
      'limit=5&foo=1',
      'foo=1&limit=5&offset=0',
      'offset=0&order=asc',
    ]) {
      const res = await request(path + '?' + query);
      expect([res.status, res.code], query).toEqual([400, 'invalid_query']);
    }
    expect(listViewRows).not.toHaveBeenCalled();
    expect((await request(path + '?')).status).toBe(200);
  });

  it('allows only GET', async () => {
    const { store, ws, ds, addView } = await seeded();
    const request = await serve(store);
    const path = viewPath(ws, ds, await addView()) + '/rows';
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      const res = await request(path, method);
      expect([res.status, res.allow, res.code]).toEqual([405, 'GET', 'method_not_allowed']);
    }
  });

  it('answers auth, UUID, membership and not-found errors like GET of the view', async () => {
    const { store, ws, ds, addView } = await seeded();
    const request = await serve(store);
    const view = await addView();
    const other = (await store.createDatabase(USER, ws, { title: 'O', properties: PROPS }))
      .dataSourceId;
    const cases: [string, string, number, string][] = [
      [viewPath(ws, ds, view), '', 401, 'invalid_token'],
      [viewPath('bad', ds, view), TOKEN, 400, 'invalid_workspace_id'],
      [viewPath(ws, 'bad', view), TOKEN, 400, 'invalid_data_source_id'],
      [viewPath(ws, ds, 'bad'), TOKEN, 400, 'invalid_body'],
      [viewPath(ws, ds, view), 'Bearer stub:view-rows-bob', 404, 'workspace_not_found'],
      [viewPath(ws, randomUUID(), view), TOKEN, 404, 'data_source_not_found'],
      [viewPath(ws, ds, randomUUID()), TOKEN, 404, 'view_not_found'],
      [viewPath(ws, other, view), TOKEN, 404, 'view_not_found'],
    ];
    for (const [path, token, status, code] of cases) {
      const rows = await request(path + '/rows', 'GET', token);
      expect([rows.status, rows.code]).toEqual([status, code]);
      expect(rows.json).toEqual((await request(path, 'GET', token)).json);
    }
  });

  it('answers 404 view_not_found when a custom store has no listViewRows', async () => {
    const { store, ws, ds, addView } = await seeded();
    const view = await addView();
    const custom: DatabaseRowsStore = {
      createDatabase: store.createDatabase,
      addRow: store.addRow,
      listRows: store.listRows,
    };
    const request = await serve(custom);
    const res = await request(viewPath(ws, ds, view) + '/rows');
    expect([res.status, res.code]).toEqual([404, 'view_not_found']);
  });
});

describe('paging GET /views/:viewId/rows', () => {
  const TWO_BY_TWO = {
    filters: [
      { prop: 'Done', op: 'eq', value: 'true' },
      { prop: 'Score', op: 'lte', value: '7' },
    ],
    sorts: [
      { prop: 'Score', order: 'asc' },
      { prop: 'Name', order: 'desc' },
    ],
  };

  it('rejects the same limit and offset values as the rows endpoint', async () => {
    const { store, ws, ds, addView } = await seeded();
    const listViewRows = vi.fn(store.listViewRows);
    const request = await serve({ ...store, listViewRows });
    const path = viewPath(ws, ds, await addView()) + '/rows';
    const malformed = ['', '+5', '-1', '1.5', '1e2', ' 5', '5 ', '0x10', 'abc', '9'.repeat(400)];
    const cases: Record<string, string>[] = [
      ...malformed.flatMap((raw) => [{ limit: raw }, { offset: raw }]),
      { limit: '0' },
      { limit: '201' },
      { offset: '1000001' },
      { limit: '5', offset: '-1' },
      { limit: '0', offset: '0' },
    ];
    for (const params of cases) {
      const query = '?' + new URLSearchParams(params).toString();
      const res = await request(path + query);
      expect([res.status, res.code], query).toEqual([400, 'invalid_query']);
      const plain = await request(`/v1/workspaces/${ws}/data-sources/${ds}/rows` + query);
      expect(res.json, query).toEqual(plain.json);
    }
    expect(listViewRows).not.toHaveBeenCalled();
  });

  it('cuts exact pages after two filters and two sorts', async () => {
    const { store, ws, ds, addView } = await seeded();
    const request = await serve(store);
    const path = viewPath(ws, ds, await addView(TWO_BY_TWO)) + '/rows';
    const unpaged = await request(path);
    expect(Object.keys(unpaged.json as object)).toEqual(['rows']);
    const { rows } = unpaged.json as ListRowsResult;
    expect(rows.map((row) => row.values['Name'])).toEqual(['g', 'a', 'd', 'f']);
    const expected: [string, ListRowsResult][] = [
      ['limit=1', { rows: rows.slice(0, 1), nextOffset: 1 }],
      ['limit=1&offset=3', { rows: rows.slice(3), nextOffset: null }],
      ['limit=3', { rows: rows.slice(0, 3), nextOffset: 3 }],
      ['offset=2&limit=2', { rows: rows.slice(2), nextOffset: null }],
      ['limit=4', { rows, nextOffset: null }],
      ['offset=1', { rows: rows.slice(1), nextOffset: null }],
      ['limit=2&offset=4', { rows: [], nextOffset: null }],
      ['offset=1000000', { rows: [], nextOffset: null }],
    ];
    for (const [query, body] of expected) {
      const res = await request(path + '?' + query);
      expect(res.status, query).toBe(200);
      expect(res.json, query).toEqual(body);
    }
  });

  it('reads past the 200-row cap with the default limit', async () => {
    const many = Array.from({ length: 201 }, (_, i) => ({ Name: 'r' + String(i) }));
    const { store, ws, ds, addView } = await seeded(many);
    const request = await serve(store);
    const path = viewPath(ws, ds, await addView()) + '/rows';
    const first = (await request(path + '?offset=0')).json as ListRowsResult;
    const second = (await request(path + '?offset=200')).json as ListRowsResult;
    expect([first.rows.length, first.nextOffset]).toEqual([200, 200]);
    expect([second.rows.length, second.nextOffset]).toEqual([1, null]);
    expect(new Set([...first.rows, ...second.rows].map((row) => row.id)).size).toBe(201);
  });

  it('rejects a bad page from a direct store caller', async () => {
    const { store, ws, ds, addView, listViewRows } = await seeded();
    const view = await addView();
    for (const page of [
      { limit: 0, offset: 0 },
      { limit: 201, offset: 0 },
      { limit: 1, offset: 1_000_001 },
      { limit: 1, offset: Number.NaN },
    ])
      await expect(listViewRows.call(store, USER, ws, ds, view, page)).rejects.toMatchObject({
        code: 'invalid_query',
      });
  });

  it('answers a paged request with an error when a custom store ignores the page', async () => {
    const { store, ws, ds, addView } = await seeded();
    const path = viewPath(ws, ds, await addView()) + '/rows';
    const { rows } = await store.listRows(USER, ws, ds, {});
    for (const result of [rows, { rows }, []]) {
      const request = await serve({ ...store, listViewRows: async () => result });
      for (const query of ['limit=200', 'offset=0', 'limit=1&offset=1']) {
        const res = await request(path + '?' + query);
        expect([res.status, res.code], query).toEqual([400, 'invalid_query']);
      }
      const unpaged = await request(path);
      expect(unpaged.status).toBe(200);
      expect(unpaged.json).toEqual({ rows: Array.isArray(result) ? result : rows });
    }
    const tooLong = { rows, nextOffset: null };
    const request = await serve({ ...store, listViewRows: async () => tooLong });
    const res = await request(path + '?limit=1');
    expect([res.status, res.code]).toEqual([400, 'invalid_query']);
  });

  it('keeps 404 view_not_found for a paged request without listViewRows', async () => {
    const { store, ws, ds, addView } = await seeded();
    const path = viewPath(ws, ds, await addView()) + '/rows';
    const request = await serve({
      createDatabase: store.createDatabase,
      addRow: store.addRow,
      listRows: store.listRows,
    });
    const res = await request(path + '?limit=1');
    expect([res.status, res.code]).toEqual([404, 'view_not_found']);
  });
});
